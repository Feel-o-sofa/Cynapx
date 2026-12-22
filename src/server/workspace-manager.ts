/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import * as fs from 'fs';
import * as path from 'path';
import { GraphEngine } from '../graph/graph-engine';
import { DatabaseManager } from '../db/database';
import { MetadataRepository } from '../db/metadata-repository';
import { VectorRepository } from '../db/vector-repository';
import { ArchitectureEngine } from '../graph/architecture-engine';
import { RefactoringEngine } from '../graph/refactoring-engine';
import { OptimizationEngine } from '../graph/optimization-engine';
import { PolicyDiscoverer } from '../graph/policy-discoverer';
import { NodeRepository } from '../db/node-repository';
import { EdgeRepository } from '../db/edge-repository';
import { getDatabasePath, getProjectHash, updateRegistryStats } from '../utils/paths';
import { loadProfile, ProjectProfile } from '../utils/profile';
import { getAuditLogger } from '../utils/audit-logger';
import { getVersion } from '../utils/version';
import { getIndexFingerprint } from '../utils/index-fingerprint';
import { GitService } from '../indexer/git-service';
import { UpdatePipeline } from '../indexer/update-pipeline';
import { SecurityProvider } from '../utils/security';
import { Disposable } from '../types';
import { Logger } from '../utils/logger';


const log = new Logger('Workspace');
export interface EngineContext {
    projectPath: string;
    projectHash: string;
    dbManager?: DatabaseManager;
    graphEngine?: GraphEngine;
    metadataRepo?: MetadataRepository;
    vectorRepo?: VectorRepository;
    archEngine?: ArchitectureEngine;
    refactorEngine?: RefactoringEngine;
    optEngine?: OptimizationEngine;
    policyDiscoverer?: PolicyDiscoverer;
    gitService?: GitService;
    updatePipeline?: UpdatePipeline;
    securityProvider?: SecurityProvider;
    /**
     * H-6: live host services attached to this context (file watcher, worker
     * pool). Held so {@link WorkspaceManager.unmountProject} can dispose them in
     * the correct order before the DB is closed — otherwise a watcher flush or a
     * queued worker job could write to a closed DB handle after purge.
     */
    watcher?: Disposable;
    workerPool?: Disposable;
    /** Project-specific indexing/analysis profile (loaded from ~/.cynapx/profiles/{hash}.json) */
    profile?: ProjectProfile;
    /** Set at init when another version built the index: the next sync must rebuild it. */
    reindexTriggeredByVersion?: boolean;
}

/**
 * WorkspaceManager orchestrates multiple project engines within a single session.
 */
export class WorkspaceManager {
    private contexts = new Map<string, EngineContext>();
    private activeProjectId: string | null = null;

    /**
     * Mounts a project into the workspace (Registration only, no DB open).
     */
    public async mountProject(projectPath: string): Promise<EngineContext> {
        const hash = getProjectHash(projectPath);
        if (this.contexts.has(hash)) {
            return this.contexts.get(hash)!;
        }

        const context: EngineContext = {
            projectPath,
            projectHash: hash
        };

        this.contexts.set(hash, context);
        if (!this.activeProjectId) {
            this.activeProjectId = hash;
        }

        return context;
    }

    /**
     * Fully initializes the engine for a project (Opens DB).
     * Should only be called by the Host process.
     *
     * Version check (Req-3): compares the Cynapx version stored in the DB against the
     * running binary's version, and the indexer fingerprint with this installation's.
     * On a major or minor version change, or another indexer, a full reindex is
     * requested by setting ctx.reindexTriggeredByVersion = true. The old index stays
     * until that reindex replaces it, so a start that cannot rebuild it loses nothing.
     */
    public async initializeEngine(hash: string): Promise<EngineContext> {
        const ctx = this.contexts.get(hash);
        if (!ctx) throw new Error(`Project ${hash} not mounted.`);
        if (ctx.dbManager) return ctx; // Already initialized

        // Load project profile (A-2)
        ctx.profile = loadProfile(ctx.projectPath);

        const dbPath = getDatabasePath(ctx.projectPath);
        const dbManager = new DatabaseManager(dbPath);
        const db = dbManager.getDb();

        const nodeRepo = new NodeRepository(db);
        const edgeRepo = new EdgeRepository(db);
        // M3/A-11: if runMigrations() is ever invoked again on this connection
        // (after the constructor-time run), drop EdgeRepository's cached
        // prepared statements so they get re-prepared against the new schema.
        dbManager.onMigration(() => {
            edgeRepo.invalidateStatementCache();
            nodeRepo.invalidateStatementCache();
        });
        const metadataRepo = new MetadataRepository(db);
        const graphEngine = new GraphEngine(nodeRepo, edgeRepo);
        const vectorRepo = new VectorRepository(db);

        ctx.dbManager = dbManager;
        ctx.graphEngine = graphEngine;
        ctx.metadataRepo = metadataRepo;
        ctx.vectorRepo = vectorRepo;
        ctx.archEngine = new ArchitectureEngine(graphEngine);

        // Version mismatch detection (Req-3)
        const audit = getAuditLogger();
        try {
            const currentVersion: string = getVersion();
            const storedVersion = metadataRepo.getCynapxVersion();
            if (storedVersion && storedVersion !== '' && storedVersion !== currentVersion) {
                const storedMajorMinor = storedVersion.split('.').slice(0, 2).join('.');
                const currentMajorMinor = currentVersion.split('.').slice(0, 2).join('.');
                if (storedMajorMinor !== currentMajorMinor) {
                    audit.log('version_mismatch', {
                        project: ctx.projectPath,
                        storedVersion,
                        currentVersion
                    });
                    audit.log('reindex_triggered', {
                        project: ctx.projectPath,
                        reason: `version mismatch: ${storedVersion} → ${currentVersion}`
                    });
                    log.warn('Version mismatch — triggering full reindex', {
                        project: ctx.projectPath,
                        storedVersion,
                        currentVersion
                    });
                    ctx.reindexTriggeredByVersion = true;
                }
            }
            const fingerprint = getIndexFingerprint();
            if (storedVersion && fingerprint && !ctx.reindexTriggeredByVersion && metadataRepo.getIndexFingerprint() !== fingerprint) {
                audit.log('reindex_triggered', { project: ctx.projectPath, reason: 'the indexer changed' });
                log.warn('The indexer changed — triggering full reindex', { project: ctx.projectPath });
                ctx.reindexTriggeredByVersion = true;
            }
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            log.error(`[WorkspaceManager] Version check failed (non-fatal): ${msg}`);
        }

        // Load optional custom architecture rules
        const archRulesPath = path.join(ctx.projectPath, 'arch-rules.json');
        if (fs.existsSync(archRulesPath)) {
            try {
                ctx.archEngine.loadRules(archRulesPath);
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err);
                log.error(`[WorkspaceManager] Warning: failed to load arch-rules.json: ${msg}`);
            }
        }

        // Load optional declared architecture intent (P6)
        const archIntentPath = path.join(ctx.projectPath, 'cynapx.architecture.json');
        if (fs.existsSync(archIntentPath)) {
            try {
                ctx.archEngine.loadIntent(archIntentPath);
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err);
                console.error(`[WorkspaceManager] Warning: failed to load cynapx.architecture.json: ${msg}`);
            }
        }

        ctx.refactorEngine = new RefactoringEngine(graphEngine);
        ctx.optEngine = new OptimizationEngine(graphEngine, ctx.projectPath);
        ctx.policyDiscoverer = new PolicyDiscoverer(graphEngine);

        return ctx;
    }

    /**
     * Called by the indexing pipeline after a successful full index run.
     * Persists version + timestamp into DB metadata and updates the registry (Req-1+3).
     */
    public async onIndexComplete(hash: string, nodeCount: number, edgeCount: number): Promise<void> {
        const ctx = this.contexts.get(hash);
        if (!ctx || !ctx.metadataRepo) return;

        try {
            const currentVersion: string = getVersion();
            const now = new Date().toISOString();
            ctx.metadataRepo.setCynapxVersion(currentVersion);
            ctx.metadataRepo.setIndexFingerprint(getIndexFingerprint());
            ctx.metadataRepo.setIndexedAt(now);

            updateRegistryStats(ctx.projectPath, {
                node_count: nodeCount,
                edge_count: edgeCount,
                cynapx_version: currentVersion
            });

            getAuditLogger().log('index_complete', {
                project: ctx.projectPath,
                nodeCount,
                edgeCount,
                version: currentVersion
            });
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            log.error(`[WorkspaceManager] onIndexComplete failed (non-fatal): ${msg}`);
        }
    }

    public getActiveContext(): EngineContext | null {
        if (!this.activeProjectId) return null;
        return this.contexts.get(this.activeProjectId) || null;
    }

    public setActiveProject(hash: string): boolean {
        if (this.contexts.has(hash)) {
            this.activeProjectId = hash;
            return true;
        }
        return false;
    }

    public getAllContexts(): EngineContext[] {
        return Array.from(this.contexts.values());
    }

    public getContextByHash(hash: string): EngineContext | undefined {
        return this.contexts.get(hash);
    }

    /**
     * H-6: Tears down all live host services for a project and releases its DB
     * handle, leaving a "bare" mounted context (path + hash only) that can be
     * re-initialized via {@link initializeEngine} again.
     *
     * Dispose ordering mirrors Phase 12-4 H-5's LifecycleManager reverse order
     * (watcher → pipeline → worker pool → DB): stop the file watcher first so no
     * further flushes are scheduled, drop the pipeline (it owns no OS resources
     * but must not be invoked after the DB closes), terminate the worker pool so
     * no queued parse job can write to the DB, and only then dispose the
     * DatabaseManager. Every engine field that wraps the now-closed connection
     * is nulled out so:
     *   1. no engine keeps a reference to a closed handle ("database connection
     *      is not open" on later calls), and
     *   2. {@link initializeEngine}'s `if (ctx.dbManager) return ctx` guard (and
     *      bootstrap's `startHostServicesForContext` guard) no longer mistakes a
     *      disposed-but-non-null dbManager for a live engine and short-circuits
     *      re-initialization.
     *
     * The context entry itself is retained (path/hash) so the project stays
     * mounted and `initialize_project` can rebuild it; pass `remove: true` to
     * delete the entry entirely.
     */
    public async unmountProject(hash: string, opts: { remove?: boolean } = {}): Promise<void> {
        const ctx = this.contexts.get(hash);
        if (!ctx) return;

        // 1. Stop the file watcher (no further debounced flushes).
        try { ctx.watcher?.dispose(); } catch (err) {
            log.error(`[WorkspaceManager] watcher dispose failed (non-fatal): ${err instanceof Error ? err.message : err}`);
        }

        // 2. Terminate the worker pool (reject any in-flight/queued parse jobs).
        try { await ctx.workerPool?.dispose(); } catch (err) {
            log.error(`[WorkspaceManager] workerPool dispose failed (non-fatal): ${err instanceof Error ? err.message : err}`);
        }

        // 3. Close the DB connection LAST — after everything that might write.
        try { ctx.dbManager?.dispose(); } catch (err) {
            log.error(`[WorkspaceManager] dbManager dispose failed (non-fatal): ${err instanceof Error ? err.message : err}`);
        }

        // 4. Null every field that wraps the closed connection / disposed
        //    services so nothing references a dead handle and the init guards
        //    correctly see an un-initialized context.
        ctx.dbManager = undefined;
        ctx.graphEngine = undefined;
        ctx.metadataRepo = undefined;
        ctx.vectorRepo = undefined;
        ctx.archEngine = undefined;
        ctx.refactorEngine = undefined;
        ctx.optEngine = undefined;
        ctx.policyDiscoverer = undefined;
        ctx.gitService = undefined;
        ctx.updatePipeline = undefined;
        ctx.securityProvider = undefined;
        ctx.watcher = undefined;
        ctx.workerPool = undefined;
        ctx.reindexTriggeredByVersion = undefined;

        if (opts.remove) {
            this.contexts.delete(hash);
            if (this.activeProjectId === hash) {
                const next = this.contexts.keys().next();
                this.activeProjectId = next.done ? null : next.value;
            }
        }
    }

    public async dispose() {
        for (const ctx of this.contexts.values()) {
            if (ctx.dbManager) ctx.dbManager.dispose();
        }
        this.contexts.clear();
    }
}
