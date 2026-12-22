/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import SQLiteDatabase from 'better-sqlite3';
import * as fs from 'fs';
import { NodeRepository } from '../db/node-repository';
import { DatabaseManager } from '../db/database';
import { readRegistry, toCanonical } from '../utils/paths';
import { CodeNode, SymbolType, Visibility } from '../types';
import { Logger } from '../utils/logger';

const log = new Logger('CrossProjectResolver');

/**
 * A-3(2): the lowest schema version we will run queries against. A remote DB
 * reporting `user_version` of 0 with no recognizable `nodes` table (or a value
 * far outside the range Cynapx has ever produced) is treated as untrusted —
 * a crafted file registered as a "remote project" — and skipped rather than
 * queried. The upper bound is generous so a remote project indexed by a
 * *newer* Cynapx (whose schema we still understand for the columns we read)
 * is not rejected; we only guard against absurd/garbage values.
 */
const MAX_TRUSTED_SCHEMA_VERSION = DatabaseManager.SCHEMA_VERSION + 100;

/**
 * Below this schema version an index may hold qualified names that are not
 * lowercase, so a lookup there ignores case (and cannot use the index).
 */
const CANONICAL_NAMES_SCHEMA_VERSION = 3;

/** Raw SQLite row from a remote project's nodes table */
interface RemoteNodeRow {
    qualified_name: string;
    symbol_type: SymbolType;
    language: string;
    file_path: string;
    start_line: number;
    end_line: number;
    visibility: Visibility;
    signature?: string;
    return_type?: string;
    tags?: string;
    history?: string;
    is_generated?: number;
    remote_project_path?: string | null;
}

/** An absolute canonical path: `c:/…` or a UNC/POSIX root. */
const ABSOLUTE = /^(?:[a-z]:\/|\/)/;

/** True when `file` is `root` or lies below it (both canonical). */
function isUnder(file: string, root: string): boolean {
    return file === root || file.startsWith(root.endsWith('/') ? root : `${root}/`);
}

/**
 * CrossProjectResolver handles resolution of symbols that live in other
 * registered Cynapx projects (Boundaryless Edge Discovery — Task 31).
 *
 * Responsibilities:
 *  - Read the global project registry
 *  - Open remote SQLite DBs (read-only, with try-finally for cleanup)
 *  - Create Shadow Nodes in the local DB for matched remote symbols
 *
 * A link needs evidence: the unresolved name must be the exact qualified name
 * of a symbol or file under another project's root (a parser resolved an
 * import there). A bare name is never looked up across projects: matching
 * `it` or `path` by name alone joined unrelated projects (vitest's `it` to a
 * Python function of another project). A project inside this one holds only
 * this project's own files, so it is never remote.
 */
export class CrossProjectResolver {
    // O-3: when a batch is open, remote DB connections are kept alive and
    // reused across resolve() calls instead of being opened/closed per symbol.
    private batchDbCache: Map<string, SQLiteDatabase.Database> | null = null;

    // The registry as it was when the batch's first lookup read it: every
    // unresolved absolute name asks, and each read is a file read and a parse.
    private batchRegistry?: ReturnType<typeof readRegistry>;

    // Remote DBs that failed the trust check during the batch: not opened (or
    // warned about) again until the next batch.
    private rejectedInBatch = new Set<string>();

    // Remote DBs whose schema predates canonical (lowercase) qualified names.
    private legacyDbs = new WeakSet<SQLiteDatabase.Database>();

    constructor(
        private nodeRepo: NodeRepository,
        private localProjectPath: string
    ) {}

    /**
     * Starts a batch: subsequent resolve() calls reuse cached remote DB
     * connections until endBatch() is called.
     */
    public beginBatch(): void {
        this.endBatch(); // a batch left open closes its connections first
        this.batchDbCache = new Map();
        this.batchRegistry = undefined;
        this.rejectedInBatch.clear();
    }

    /**
     * Ends the current batch, closing any remote DB connections opened
     * during it.
     */
    public endBatch(): void {
        if (!this.batchDbCache) return;
        for (const db of this.batchDbCache.values()) {
            try { db.close(); } catch { /* ignore */ }
        }
        this.batchDbCache = null;
        this.batchRegistry = undefined;
        this.rejectedInBatch.clear();
    }

    private openRemoteDb(dbPath: string): SQLiteDatabase.Database | undefined {
        if (this.batchDbCache) {
            const cached = this.batchDbCache.get(dbPath);
            if (cached) return cached;
            if (this.rejectedInBatch.has(dbPath) || !fs.existsSync(dbPath)) return undefined;
            let db: SQLiteDatabase.Database;
            try {
                db = new SQLiteDatabase(dbPath, { readonly: true });
            } catch (err) {
                // Not a database, or not readable: no retry in this batch.
                this.rejectedInBatch.add(dbPath);
                throw err;
            }
            if (!this.isTrustedRemoteDb(db, dbPath)) {
                try { db.close(); } catch { /* ignore */ }
                this.rejectedInBatch.add(dbPath);
                return undefined;
            }
            this.batchDbCache.set(dbPath, db);
            return db;
        }
        if (!fs.existsSync(dbPath)) return undefined;
        const db = new SQLiteDatabase(dbPath, { readonly: true });
        if (!this.isTrustedRemoteDb(db, dbPath)) {
            try { db.close(); } catch { /* ignore */ }
            return undefined;
        }
        return db;
    }

    /**
     * A-3(2): trust/sanity check run immediately after opening a remote DB.
     * Guards against a crafted/garbage file registered as a "remote project":
     *  - `user_version` must be a sane integer within the expected range
     *    (not negative, and not absurdly far in the future).
     *  - the `nodes` table must exist with the columns we read.
     * Returns false (and logs a warning) when the DB should be skipped.
     */
    private isTrustedRemoteDb(db: SQLiteDatabase.Database, dbPath: string): boolean {
        try {
            const userVersion = db.pragma('user_version', { simple: true }) as number;
            // An out-of-range / non-integer user_version is a strong signal of a
            // crafted or unrelated file — reject outright. (A version of 0 is
            // allowed only if the nodes table below checks out, to support
            // legitimate pre-migration legacy remote DBs.)
            if (typeof userVersion !== 'number' || !Number.isInteger(userVersion)
                || userVersion < 0 || userVersion > MAX_TRUSTED_SCHEMA_VERSION) {
                log.warn('Skipping remote DB: unexpected schema version', {
                    dbPath,
                    userVersion,
                    expectedMax: MAX_TRUSTED_SCHEMA_VERSION
                });
                return false;
            }

            // Confirm the `nodes` table exists with the columns we read. A
            // missing/garbage nodes table (e.g. a crafted DB with user_version
            // spoofed to 0) is skipped.
            const cols = db.prepare('PRAGMA table_info(nodes)').all() as { name: string }[];
            if (cols.length === 0 || !cols.some(c => c.name === 'qualified_name')) {
                log.warn('Skipping remote DB: missing nodes table or qualified_name column', { dbPath });
                return false;
            }
            if (userVersion < CANONICAL_NAMES_SCHEMA_VERSION) this.legacyDbs.add(db);
            return true;
        } catch (err) {
            log.warn('Skipping remote DB: sanity check failed', {
                dbPath,
                error: err instanceof Error ? err.message : String(err)
            });
            return false;
        }
    }

    /**
     * Resolves a qualified name that points into another registered project.
     * Only an exact qualified name counts: `c:/other/src/util.ts#helper` or the
     * file `c:/other/src/util.ts`, under that project's root. If the remote
     * index has it, a Shadow Node is created in the local DB.
     * @returns the local shadow node ID, or undefined if not found
     */
    public resolve(qname: string, canonicalQName: string): number | undefined {
        // `file#` names nothing; a relative name points into no project.
        if (!canonicalQName || canonicalQName.endsWith('#') || !ABSOLUTE.test(canonicalQName)) return undefined;
        const hash = canonicalQName.indexOf('#');
        const file = hash === -1 ? canonicalQName : canonicalQName.slice(0, hash);

        const localRoot = toCanonical(this.localProjectPath);
        if (isUnder(file, localRoot)) return undefined;
        // The projects whose root holds the file, deepest first: when roots nest,
        // the inner project owns the file, and the outer one indexes it too.
        // A project inside this one holds only this project's files.
        const registry = this.batchDbCache ? (this.batchRegistry ??= readRegistry()) : readRegistry();
        const holders = registry
            .map(p => ({ p, root: toCanonical(p.path) }))
            .filter(({ root }) => root && !isUnder(root, localRoot) && isUnder(file, root))
            .sort((a, b) => b.root.length - a.root.length)
            .map(({ p }) => p);

        for (const project of holders) {
            const remoteMatch = this.findRemoteNode(project.db_path, canonicalQName);
            // Never re-export a node that is itself a copy from elsewhere.
            if (!remoteMatch || remoteMatch.is_generated || remoteMatch.remote_project_path
                || remoteMatch.qualified_name.startsWith('remote:')) continue;
            try {
                return this.nodeRepo.createNode({
                    qualified_name: `remote:${project.name}:${remoteMatch.qualified_name}`,
                    symbol_type: remoteMatch.symbol_type,
                    language: remoteMatch.language,
                    file_path: remoteMatch.file_path,
                    start_line: remoteMatch.start_line,
                    end_line: remoteMatch.end_line,
                    visibility: remoteMatch.visibility,
                    is_generated: true,
                    last_updated_commit: 'remote',
                    version: 0,
                    remote_project_path: project.path,
                    signature: remoteMatch.signature,
                    return_type: remoteMatch.return_type,
                    tags: remoteMatch.tags ? JSON.parse(remoteMatch.tags) : undefined,
                    history: remoteMatch.history ? JSON.parse(remoteMatch.history) : undefined
                });
            } catch (err) {
                // Bad tags/history JSON in the remote row, or a failed local write:
                // the remote connection is fine, so it stays cached.
                log.debug('Could not copy a remote symbol', {
                    qname: canonicalQName, project: project.name,
                    error: err instanceof Error ? err.message : String(err)
                });
                return undefined;
            }
        }
        return undefined;
    }

    /** The remote index's node with exactly this qualified name, if any. */
    private findRemoteNode(dbPath: string, canonicalQName: string): RemoteNodeRow | undefined {
        let remoteDb: SQLiteDatabase.Database | undefined;
        try {
            remoteDb = this.openRemoteDb(dbPath);
            if (!remoteDb) return undefined;
            // Qualified names are stored canonical, so the BINARY index applies.
            const row = remoteDb.prepare('SELECT * FROM nodes WHERE qualified_name = ?')
                .get(canonicalQName) as RemoteNodeRow | undefined;
            if (row || !this.legacyDbs.has(remoteDb)) return row;
            return remoteDb.prepare('SELECT * FROM nodes WHERE qualified_name = ? COLLATE NOCASE LIMIT 1')
                .get(canonicalQName) as RemoteNodeRow | undefined;
        } catch (err) {
            log.debug('Remote DB lookup failed', { dbPath, error: err instanceof Error ? err.message : String(err) });
            // M1: unconditionally close AND evict the cached connection for
            // this path — leaving it open leaks a file handle, and leaving
            // a broken connection cached makes every later resolve() in
            // the batch fail for this project.
            const broken = this.batchDbCache?.get(dbPath);
            if (broken) {
                try { broken.close(); } catch { /* ignore */ }
                this.batchDbCache?.delete(dbPath);
            }
            return undefined;
        } finally {
            if (remoteDb && !this.batchDbCache) {
                try { remoteDb.close(); } catch { /* ignore */ }
            }
        }
    }
}
