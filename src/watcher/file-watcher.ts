/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as chokidar from 'chokidar';
import { UpdatePipeline } from '../indexer/update-pipeline';
import { ChangeType } from '../indexer/types';
import { Disposable } from '../types';
import { LanguageRegistry } from '../indexer/language-registry';
import { FileFilter } from '../utils/file-filter';
import { ProjectProfile } from '../utils/profile';
import { Logger } from '../utils/logger';
import { toCanonical } from '../utils/paths';


const log = new Logger('FileWatcher');
// H-2: Extensions handled by metadata parsers (CompositeParser) that are not
// part of LanguageRegistry's tree-sitter providers, but should still trigger
// re-indexing on change.
const METADATA_EXTENSIONS = ['yaml', 'yml', 'md', 'mdx', 'json', 'jsonc'];

/**
 * File times go by a clock that moves on every 16 ms, Date.now() by a finer one: a file can
 * be dated before the moment it was written. Without this, such a file is missed for good.
 */
const CLOCK_TICK_MS = 50;

const extensionOf = (file: string): string => file.slice(file.lastIndexOf('.') + 1).toLowerCase();

function statOf(file: string): fs.Stats | undefined {
    try { return fs.statSync(file); } catch { return undefined; }
}

/** Gone, and not merely unreadable at the moment. */
function isGone(file: string): boolean {
    try { fs.lstatSync(file); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
}

/**
 * FileWatcher monitors the file system for changes and triggers the update pipeline.
 */
export class FileWatcher implements Disposable {
    private watcher: { close(): unknown } | null = null;
    private queue: { event: ChangeType, path: string }[] = [];
    private timer: NodeJS.Timeout | null = null;
    private readonly BATCH_THRESHOLD = 50;
    private readonly BATCH_WINDOW_MS = 1000;
    private syncFailedCount = 0;
    private static readonly MAX_SYNC_RETRIES = 3;
    // H-3: guards against concurrent flush()/syncWithGit() runs.
    private flushing = false;
    private disposed = false;
    private readonly watchedExtensions: Set<string>;
    // A-6: .gitignore-aware (+ profile excludePatterns/maxFileSize) filter so the
    // watcher ignores the same files the indexer's discovery (ConsistencyChecker)
    // ignores — gitignored build output (dist/, build/) no longer leaks into the
    // index via edits and desync git-based sync.
    private readonly fileFilter: FileFilter;

    constructor(
        private pipeline: UpdatePipeline,
        private projectPath: string,
        profile?: ProjectProfile
    ) {
        this.watchedExtensions = new Set([
            ...LanguageRegistry.getInstance().getAllExtensions(),
            ...METADATA_EXTENSIONS,
        ]);
        this.fileFilter = new FileFilter(this.projectPath, {
            excludePatterns: profile?.excludePatterns,
            maxFileSize: profile?.maxFileSize,
        });
    }

    /**
     * Starts watching the target directory. `since` is when the indexing began:
     * a file written after that, but before the watch is in place, is taken as changed.
     */
    public start(watchPath: string, since = Date.now()): void {
        log.info(`Starting file watcher on: ${watchPath}`);

        if (process.platform === 'win32') {
            this.watchTree(watchPath, since);
            log.info('File watcher is active.');
            return;
        }

        // A-6: .gitignore-aware ignore predicate. chokidar invokes this for both
        // directories (during traversal — so gitignored trees like dist/ are
        // pruned, not just filtered per-event) and files. Keep the dotfile rule
        // as a cheap first check, then defer to FileFilter (pattern-level only —
        // no fs.stat here; chokidar passes stats separately and unlink paths may
        // not exist). Per-file size limits are enforced in handleChange().
        let ready = false;
        const watcher = chokidar.watch(watchPath, {
            ignored: (testPath: string) => {
                return this.isLeftOut(watchPath, testPath);
            },
            persistent: true,
            // As in the first scan. A link back to a parent folder also ended all watching, without an error.
            followSymlinks: false,
            // Initial scan is handled separately in bootstrap, except what came after it
            ignoreInitial: false
        });

        this.watcher = watcher;
        watcher
            .on('ready', () => { ready = true; })
            .on('add', (path, stats) => {
                if (ready || (stats && Math.max(Number(stats.mtimeMs), Number(stats.ctimeMs)) >= since - CLOCK_TICK_MS)) this.handleChange('ADD', path);
            })
            .on('change', (path) => this.handleChange('MODIFY', path))
            .on('unlink', (path) => this.handleChange('DELETE', path));

        log.info('File watcher is active.');
    }

    /** Dotted names below the project (the project itself may lie in .claude/worktrees) and what the filter ignores. */
    private isLeftOut(root: string, target: string): boolean {
        return /(^|[\/\\])\../.test(path.relative(root, target)) || this.fileFilter.isIgnored(target);
    }

    /**
     * Watches the whole tree with one handle, which Windows offers. chokidar opens
     * one for each file: that held up the server for 10 s in a project of 3,000
     * files, and Windows does not let go of a folder while they are open.
     */
    private watchTree(root: string, since: number): void {
        const changed = new Map<string, boolean>();
        let timer: NodeJS.Timeout | undefined, rescan: NodeJS.Timeout | undefined;
        let scannedAt = since, pause = 1000;
        const catchUp = () => {
            rescan = undefined;
            const start = Date.now();
            this.queueNewerThan(root, scannedAt);
            scannedAt = start;
            pause = Math.max(1000, 10 * (Date.now() - start)); // an installation of packages goes on for long
        };
        const settle = () => {
            timer = undefined;
            const batch = [...changed];
            changed.clear();
            let indexed: string[] | undefined;
            for (const [target, renamed] of batch) {
                const stat = statOf(target);
                if (stat?.isFile()) this.handleChange(renamed ? 'ADD' : 'MODIFY', target);
                // Only a folder that is new here: one also "changes" with each file in it. Its files give no events when it was moved.
                else if (stat?.isDirectory()) { if (renamed && !fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) this.queueFilesIn(root, target); }
                else if (renamed && isGone(target)) {
                    this.handleChange('DELETE', target);
                    indexed ??= this.pipeline.indexedFiles();
                    const inside = toCanonical(target) + '/';
                    for (const file of indexed) if (toCanonical(file).startsWith(inside)) this.handleChange('DELETE', file);
                }
            }
        };
        const failed = (error: unknown) => log.error('File watcher stopped:', { detail: error });
        const onEvent = (event: string, name: string | null) => {
            // No name: more happened at once than Windows could note down.
            if (name === null) { rescan ??= setTimeout(catchUp, pause); return; }
            const target = path.join(root, name);
            if (this.isLeftOut(root, target)) return;
            changed.set(target, event === 'rename' || changed.get(target) === true);
            timer ??= setTimeout(settle, 50);
        };
        let watcher: fs.FSWatcher;
        try { watcher = fs.watch(root, { recursive: true }, onEvent); } catch (error) { failed(error); return; }
        watcher.on('error', failed);
        this.watcher = { close: () => { clearTimeout(timer); clearTimeout(rescan); watcher.close(); } };
        catchUp(); // what was written while the index was being built
    }

    /** Queues the files written, moved or made since a time, and the indexed ones that are gone. */
    private queueNewerThan(root: string, since: number): void {
        this.queueFilesIn(root, root, since - CLOCK_TICK_MS);
        for (const file of this.pipeline.indexedFiles()) {
            if (!isGone(file)) continue;
            if (!fs.existsSync(root)) return; // the drive or share is away, not the files
            this.handleChange('DELETE', file);
        }
    }

    private queueFilesIn(root: string, folder: string, since = 0): void {
        let entries: fs.Dirent[];
        try { entries = fs.readdirSync(folder, { withFileTypes: true }); } catch { return; } // gone again, or not ours to read
        for (const entry of entries) {
            const target = path.join(folder, entry.name);
            if (this.isLeftOut(root, target)) continue;
            if (entry.isDirectory()) { this.queueFilesIn(root, target, since); continue; }
            if (!this.watchedExtensions.has(extensionOf(target))) continue;
            const stat = statOf(target);
            if (stat?.isFile() && Math.max(stat.mtimeMs, stat.ctimeMs) >= since) this.handleChange('ADD', target);
        }
    }

    private handleChange(event: ChangeType, filePath: string): void {
        if (this.disposed) return;
        if (!this.watchedExtensions.has(extensionOf(filePath))) return;

        // A-6: defence-in-depth — chokidar's `ignored` predicate already prunes
        // gitignored paths, but re-check (and enforce the profile's maxFileSize)
        // here too. The size check is skipped for DELETE since the file is gone.
        if (event === 'DELETE') {
            if (this.fileFilter.isIgnored(filePath)) return;
        } else if (this.fileFilter.shouldIgnoreFile(filePath)) {
            return;
        }

        this.queue.push({ event, path: filePath });

        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }

        if (this.queue.length >= this.BATCH_THRESHOLD) {
            void this.flush();
        } else {
            // H1: null the handle inside the callback BEFORE flushing. If the
            // timer fires while a flush is in-flight (flush() early-returns on
            // the `flushing` guard), `this.timer` must not keep holding the
            // stale fired handle — otherwise the post-flush re-scheduler sees
            // a truthy timer and never schedules a follow-up flush, stranding
            // queued events.
            this.timer = setTimeout(() => {
                this.timer = null;
                void this.flush();
            }, this.BATCH_WINDOW_MS);
        }
    }

    private async flush(): Promise<void> {
        // H-3: if a flush is already running, let the in-flight run pick up
        // newly queued events afterwards rather than racing on this.queue.
        if (this.disposed || this.flushing) return;
        if (this.queue.length === 0) return;

        this.flushing = true;
        try {
            const currentQueue = [...this.queue];
            this.queue = [];
            if (this.timer) {
                clearTimeout(this.timer);
                this.timer = null;
            }

            let events = currentQueue.map(q => ({
                event: q.event,
                file_path: q.path,
                commit: 'watcher-change'
            }));

            // Many changes at once usually are a checkout or a pull, which a git
            // sync stores with their commits. It covers committed changes only:
            // what it left out, or all of it when the sync fails, is processed
            // below like a small batch.
            const gitSync = currentQueue.length >= this.BATCH_THRESHOLD || this.syncFailedCount > 0;
            if (gitSync) {
                if (this.syncFailedCount > 0) {
                    log.info(`Retrying failed Git sync (attempt after ${this.syncFailedCount} failure(s))...`);
                } else {
                    log.info(`Large change detected (${currentQueue.length} files). Triggering Git sync first.`);
                }
                try {
                    await this.pipeline.syncWithGit(this.projectPath);
                    this.syncFailedCount = 0;
                } catch (error) {
                    this.syncFailedCount++;
                    if (this.syncFailedCount >= FileWatcher.MAX_SYNC_RETRIES) {
                        log.error(`[ERROR] Git sync has failed ${this.syncFailedCount} consecutive time(s) — index may be inconsistent. Manual intervention may be required.`, { detail: error });
                    } else {
                        log.error(`Error during Git-based catch-up from watcher (failure ${this.syncFailedCount}/${FileWatcher.MAX_SYNC_RETRIES}):`, { detail: error });
                    }
                }
            }

            if (this.disposed) return;
            try {
                if (gitSync) events = this.pipeline.findUnindexed(events);
                if (events.length > 0) {
                    log.info(`Processing ${events.length} buffered file changes...`);
                    await this.pipeline.processBatch(events, Date.now());
                }
            } catch (error) {
                log.error(`Error processing buffered watcher events:`, { detail: error });
            }
        } finally {
            this.flushing = false;
        }

        // H-3: process any events queued while this flush was running.
        if (this.disposed || this.queue.length === 0) return;
        if (this.queue.length >= this.BATCH_THRESHOLD || this.syncFailedCount > 0) {
            void this.flush();
        } else {
            // H1: unconditionally reschedule. A timer that fired during the
            // in-flight flush would otherwise leave a stale handle behind.
            if (this.timer) clearTimeout(this.timer);
            this.timer = setTimeout(() => {
                this.timer = null;
                void this.flush();
            }, this.BATCH_WINDOW_MS);
        }
    }

    /**
     * Stops the watcher.
     */
    public dispose(): void {
        this.disposed = true;
        this.queue = [];
        // M-8: Clear the flush timer before stopping to prevent post-dispose callbacks
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        if (this.watcher) {
            this.watcher.close();
            this.watcher = null;
        }
    }
}

