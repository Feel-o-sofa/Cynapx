/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */

import { Database } from 'better-sqlite3';
import { NodeRepository } from '../db/node-repository';
import { GitService, ListFilesFailedError } from './git-service';
import { UpdatePipeline, SyncOutcome, COMPLETE, refuse } from './update-pipeline';
import { FileFilter } from '../utils/file-filter';
import { loadProfile } from '../utils/profile';
import { calculateFileChecksum } from '../utils/checksum';
import { SecurityProvider } from '../utils/security';
import { FileChangeEvent } from './types';
import * as fs from 'fs';
import * as path from 'path';
import { Logger } from '../utils/logger';


const log = new Logger('ConsistencyChecker');
/**
 * ConsistencyChecker validates the integrity of the knowledge graph against the file system and Git.
 */
export class ConsistencyChecker {
    private securityProvider: SecurityProvider;

    constructor(
        private nodeRepo: NodeRepository,
        private gitService: GitService,
        private pipeline: UpdatePipeline,
        private projectPath: string
    ) { 
        this.securityProvider = new SecurityProvider(projectPath);
    }

    /**
     * Performs a full consistency check and returns the results.
     * If 'repair' is true, it triggers re-indexing for inconsistent files.
     * If 'force' is true, it treats all files as outdated to trigger a full re-index.
     */
    public async validate(repair: boolean = false, force: boolean = false): Promise<{
        totalFiles: number;
        missingFiles: string[];
        outdatedFiles: string[];
        orphanedNodes: string[];
    }> {
        log.info(`Starting Consistency Check (Repair: ${repair}, Force: ${force})...`);
        
        const results = {
            totalFiles: 0,
            missingFiles: [] as string[],
            outdatedFiles: [] as string[],
            orphanedNodes: [] as string[]
        };

        // With its drive or share away every file looks deleted, and repair would empty the index.
        if (!fs.existsSync(this.projectPath)) throw new Error(`The project folder cannot be reached: ${this.projectPath}`);
        const allPhysicalFiles = await this.sourceFiles(force);
        results.totalFiles = allPhysicalFiles.length;

        if (force) {
            results.outdatedFiles = [...allPhysicalFiles];
        } else {
            // 1. Check for Outdated or Missing files (Throttled Parallelization)
            const latestCommits = await this.latestCommits();
            const CONCURRENCY_LIMIT = 10;
            const chunks = [];
            for (let i = 0; i < allPhysicalFiles.length; i += CONCURRENCY_LIMIT) {
                chunks.push(allPhysicalFiles.slice(i, i + CONCURRENCY_LIMIT));
            }

            for (const chunk of chunks) {
                await Promise.all(chunk.map(async (fullPath) => {
                    const nodes = this.nodeRepo.getNodesByFilePath(fullPath);
                    const fileNode = nodes.find(n => n.symbol_type === 'file');

                    if (!fileNode) {
                        results.missingFiles.push(fullPath);
                        return;
                    }

                    const currentGitCommit = latestCommits(fullPath);
                    const currentChecksum = calculateFileChecksum(fullPath);

                    // Advanced Consistency Logic:
                    // 1. If checksum differs, it's definitely outdated.
                    // 2. If checksum matches, but DB has a placeholder 'watcher-change', it's considered consistent with disk.
                    //    So is a file git has no commit for, or when git cannot be asked.
                    // 3. If checksum matches, but DB has an old Git hash, it's outdated relative to Git (needs commit metadata update).
                    const checksumMatches = fileNode.checksum === currentChecksum;
                    const isWatcherChange = fileNode.last_updated_commit === 'watcher-change';
                    
                    let isOutdated = !checksumMatches;
                    if (checksumMatches && !isWatcherChange && currentGitCommit !== undefined && fileNode.last_updated_commit !== currentGitCommit) {
                        isOutdated = true;
                    }

                    if (isOutdated) {
                        results.outdatedFiles.push(fullPath);
                    }
                }));
            }
        }

        // 2. Check for Orphaned nodes in DB (Files that no longer exist on disk)
        const allDbFiles = this.nodeRepo.getAllFilePaths();
        for (const dbPath of allDbFiles) {
            if (!fs.existsSync(dbPath)) {
                results.orphanedNodes.push(dbPath);
            }
        }

        log.info('Consistency check results', {
            missing: results.missingFiles.length,
            outdated: results.outdatedFiles.length,
            orphaned: results.orphanedNodes.length
        });

        if (repair) {
            await this.repair(results);
        }

        return results;
    }

    /**
     * Brings the index of a folder outside git up to the files on disk; `full`
     * replaces it. The outcome says whether that was done.
     */
    public async indexFromDisk(full: boolean): Promise<SyncOutcome> {
        if (!fs.existsSync(this.projectPath)) return refuse('no-files', `the project folder cannot be reached: ${this.projectPath}`);
        if (!full) return this.repair(await this.validate());
        const events = (await this.sourceFiles(true)).map(f => ({ event: 'ADD' as const, file_path: f, commit: 'not-in-git' }));
        const indexed = this.nodeRepo.getAllFilePaths().length;
        if (events.length === 0) return indexed === 0 ? COMPLETE : refuse('no-files', `the folder has no source files, but the index holds ${indexed}.`);
        return this.pipeline.processBatch(events, Date.now(), undefined, { replaceAll: true });
    }

    /**
     * The files that belong in the index: what git tracks, and what it neither tracks nor ignores
     * outside dotted folders, as the watcher has it. The disk is searched only where git cannot say:
     * a project may hold whole copies of itself (.claude/worktrees) that git knows not to be its own.
     */
    private async sourceFiles(force: boolean): Promise<string[]> {
        // A-6: with the profile's excludePatterns / maxFileSize, the filter set the watcher applies too.
        const profile = loadProfile(this.projectPath);
        const filter = new FileFilter(this.projectPath, { excludePatterns: profile.excludePatterns, maxFileSize: profile.maxFileSize });
        if (!this.gitService.isRepository()) return this.getFiles(this.projectPath, filter);
        let tracked: string[], untracked: string[];
        try {
            tracked = await this.gitService.getAllTrackedFiles();
            untracked = await this.gitService.getUntrackedFiles();
        } catch (error) {
            if (!(error instanceof ListFilesFailedError)) throw error;
            // Nothing can be called missing then. Only `force` asks for the files on disk all the same.
            return force ? this.getFiles(this.projectPath, filter) : this.nodeRepo.getAllFilePaths().filter(file => fs.existsSync(file));
        }
        const isSource = (file: string) => this.pipeline.supports(file) && !!fs.statSync(file, { throwIfNoEntry: false })?.isFile();
        const inProject = (name: string) => path.resolve(this.projectPath, name);
        return [
            ...tracked.map(inProject).filter(isSource),
            ...untracked.filter(name => !/(^|\/)\./.test(name)).map(inProject).filter(file => isSource(file) && !filter.shouldIgnoreFile(file)),
        ];
    }

    /**
     * The latest commit of each file, from one pass over the log, as the indexing reads it: one
     * `git log` for each file took minutes in a project of a few hundred.
     */
    private async latestCommits(): Promise<(file: string) => string | undefined> {
        const commits = this.gitService.isRepository() ? await this.gitService.getLatestCommitsForFiles() : new Map<string, string>();
        return file => commits.get(path.relative(this.projectPath, file).replace(/\\/g, '/'));
    }

    private async repair(results: {
        missingFiles: string[];
        outdatedFiles: string[];
        orphanedNodes: string[];
    }): Promise<SyncOutcome> {
        log.info('Repairing inconsistencies...');
        const version = Date.now();

        const repairFiles = [...results.missingFiles, ...results.outdatedFiles];
        const latestCommits = repairFiles.length > 0 ? await this.latestCommits() : () => undefined;
        const noCommit = this.gitService.isRepository() ? 'unknown' : 'not-in-git';
        const events: FileChangeEvent[] = repairFiles.map(f => ({ event: 'MODIFY' as const, file_path: f, commit: latestCommits(f) ?? noCommit }));

        // Add delete events
        for (const f of results.orphanedNodes) {
            events.push({ event: 'DELETE' as const, file_path: f, commit: 'deleted' });
        }

        if (events.length > 0) {
            const outcome = await this.pipeline.processBatch(events, version);
            log.info(`Repair ended: ${outcome.status}. ${events.length} files.`);
            return outcome;
        }
        log.info('Nothing to repair.');
        return COMPLETE;
    }

    /**
     * The source files below a folder, without dotted names. As git does, it does not go into linked
     * folders: such a link may lead back to a parent. What cannot be read, or is
     * gone by the time it is looked at, is left out and the rest is still found.
     */
    private getFiles(directory: string, filter: FileFilter): string[] {
        this.securityProvider.validatePath(directory);
        const results: string[] = [];
        const visit = (folder: string) => {
            for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
                if (entry.name.startsWith('.')) continue; // .venv, .git: the watcher leaves them out too
                const fullPath = path.resolve(folder, entry.name);
                // Pattern-level prune for both dirs and files (cheap, no stat).
                if (filter.isIgnored(fullPath)) continue;
                try {
                    if (entry.isDirectory()) { visit(fullPath); continue; }
                    if (!this.pipeline.supports(fullPath) || !fs.statSync(fullPath).isFile()) continue;
                    // A-6: honour the profile's maxFileSize during discovery.
                    if (!filter.shouldIgnoreFile(fullPath)) results.push(fullPath);
                } catch (error) {
                    log.warn(`Left out, cannot be read: ${fullPath}`, { detail: error });
                }
            }
        };
        if (fs.existsSync(directory)) visit(directory);
        return results;
    }
}
