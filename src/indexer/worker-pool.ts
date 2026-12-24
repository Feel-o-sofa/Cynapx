/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */

import { Worker } from 'worker_threads';
import * as path from 'path';
import * as os from 'os';
import { Disposable } from '../types';
import { Logger } from '../utils/logger';
import { STOP_WORKER } from './worker-messages';


const log = new Logger('WorkerPool');
/** How long (ms) a single task may run before it is forcibly cancelled. */
const TASK_TIMEOUT_MS = 30_000;
/**
 * The same for the first task of a thread, which waits until the thread has loaded: seconds, and
 * much longer on a busy computer. Cutting off a thread that loads can end the process (stopWorker).
 */
const FIRST_TASK_TIMEOUT_MS = 180_000;
/** After this time without a task all threads but the one used last end; after the longer one, that one too. */
const IDLE_MS = 60_000;
const LAST_IDLE_MS = 15 * 60_000;
/** How long after construction a worker thread starts when no task asked for them sooner. */
const WARM_UP_MS = 3_000;
/** How long (ms) a closing pool waits for its threads to end by themselves. Below LifecycleManager's limit for a dispose(). */
const STOP_TIMEOUT_MS = 3_500;

interface QueueEntry {
    task: any;
    resolve: Function;
    reject: Function;
    /** Guard against double-settle (timeout races message/error). */
    settled: boolean;
}

interface ActiveTask {
    entry: QueueEntry;
    timeoutHandle: ReturnType<typeof setTimeout>;
}

export class WorkerPool implements Disposable {
    private workers: Worker[] = [];
    private freeWorkers: Worker[] = [];
    private queue: QueueEntry[] = [];
    /** Maps each Worker to its currently executing task (replaces (worker as any).currentTask). */
    private readonly taskMap = new WeakMap<Worker, ActiveTask | null>();

    /** Maximum number of tasks that may sit in the pending queue. */
    private _maxQueueSize: number;

    /** Worker entry stored so replacement workers can be spawned identically. */
    private workerPath: string;
    /** When running from .ts source: a CJS bootstrap evaluated as the worker entry. */
    private workerSourceBootstrap?: string;
    private _disposed = false;

    /** Threads that have answered once, and so have loaded. */
    private readonly loaded = new WeakSet<Worker>();
    private readonly idleMs: number;
    private readonly lastIdleMs: number;
    private idleTimer?: ReturnType<typeof setTimeout>;
    /** Threads that were told to end because they were idle, until they have. */
    private readonly ending = new Set<Promise<unknown>>();
    private warmUpTimer?: ReturnType<typeof setTimeout>;

    constructor(
        private size: number = os.cpus().length,
        { maxQueueSize = 100, warmUpMs = WARM_UP_MS, idleMs = IDLE_MS, lastIdleMs = LAST_IDLE_MS }: { maxQueueSize?: number; warmUpMs?: number; idleMs?: number; lastIdleMs?: number } = {}
    ) {
        this._maxQueueSize = maxQueueSize;
        this.idleMs = idleMs;
        this.lastIdleMs = lastIdleMs;

        const runningFromSource = process.argv[1]?.endsWith('.ts')
            || process.execArgv.some(a => a.includes('tsx'));
        this.workerPath = path.resolve(__dirname, runningFromSource ? 'index-worker.ts' : 'index-worker.js');
        if (runningFromSource) {
            // tsx's ESM hooks do not take effect for a worker whose entry is a
            // .ts file (Node 22), so the worker resolves the worker's imports
            // with the plain resolver and fails. Registering tsx's CommonJS hook
            // first and then requiring the .ts entry works reliably.
            this.workerSourceBootstrap =
                `require(${JSON.stringify(require.resolve('tsx/cjs'))});` +
                `require(${JSON.stringify(this.workerPath)});`;
        }

        // Starting the threads at once made a server's first answer wait for
        // them: each loads the parsers (TypeScript alone is 9 MB) while the
        // main thread syncs. They start with the tasks that need them, and one
        // after WARM_UP_MS when none came, so that the first save finds it ready.
        this.warmUpTimer = setTimeout(() => {
            // Nobody waits for this start: the first task tries again and reports the reason.
            try { if (!this._disposed && this.workers.length === 0) { this.spawnWorker(); this.whenIdle(); } } catch (err) { log.error('Worker threads did not start:', { detail: err }); }
        }, warmUpMs);
        this.warmUpTimer.unref();
    }

    /**
     * Lets threads end that nobody needs. After an index each holds the TypeScript
     * programs of its share of the project: together 1 GB for as long as the
     * server ran, while the saves that follow use one of them.
     */
    private whenIdle(): void {
        clearTimeout(this.idleTimer);
        if (this._disposed || this.workers.length === 0) return;
        this.idleTimer = setTimeout(() => {
            if (this._disposed || this.queue.length > 0 || this.freeWorkers.length < this.workers.length) return;
            // The last of the free ones was used last (processNext takes it first), and knows the files in work.
            const spare = this.workers.length > 1 ? this.freeWorkers.slice(0, -1) : this.freeWorkers.slice();
            this.freeWorkers = this.freeWorkers.slice(spare.length);
            this.workers = this.workers.filter(worker => !spare.includes(worker));
            for (const worker of spare) {
                const ended = this.stopWorker(worker).finally(() => this.ending.delete(ended));
                this.ending.add(ended);
            }
            this.whenIdle();
        }, this.workers.length > 1 ? this.idleMs : this.lastIdleMs);
        this.idleTimer.unref();
    }

    /**
     * Expose the maximum queue size to allow callers to chunk task submission.
     */
    public get maxQueueSize(): number {
        return this._maxQueueSize;
    }

    /** True once the pool is closed: tasks fail because of that, not because of their file. */
    public get disposed(): boolean {
        return this._disposed;
    }

    /**
     * Spawn a single worker, wire all event handlers, and register it as free.
     * Called both during initial construction and when replacing a crashed/timed-out worker.
     */
    private spawnWorker(): Worker {
        const worker = this.workerSourceBootstrap
            ? new Worker(this.workerSourceBootstrap, { eval: true })
            : new Worker(this.workerPath, { execArgv: [] });

        worker.on('message', (result) => {
            const active: ActiveTask | null = this.taskMap.get(worker) ?? null;
            if (!active) return; // should not happen, but guard anyway

            clearTimeout(active.timeoutHandle);
            this.taskMap.set(worker, null);
            this.loaded.add(worker);

            // Return worker to the free pool before processing the next item
            this.freeWorkers.push(worker);
            this.processNext();
            this.whenIdle();

            if (!active.entry.settled) {
                active.entry.settled = true;
                if (result.status === 'success') active.entry.resolve(result.delta);
                else active.entry.reject(new Error(result.error));
            }
        });

        worker.on('error', (err) => {
            log.error('Worker error:', { detail: err });
            if (!this.workers.includes(worker)) return; // it was ending: needs no replacement
            const active: ActiveTask | null = this.taskMap.get(worker) ?? null;
            this.replaceWorker(worker, active, err);
        });

        this.workers.push(worker);
        this.freeWorkers.push(worker);
        return worker;
    }

    /**
     * Terminate a failed/timed-out worker, remove it from all registries,
     * reject its in-flight task (if any), and spawn a fresh replacement.
     */
    private replaceWorker(worker: Worker, active: ActiveTask | null, reason: Error): void {
        // Remove from the workers list
        const wIdx = this.workers.indexOf(worker);
        if (wIdx !== -1) this.workers.splice(wIdx, 1);

        // Remove from freeWorkers if it somehow ended up there
        const fIdx = this.freeWorkers.indexOf(worker);
        if (fIdx !== -1) this.freeWorkers.splice(fIdx, 1);

        // Terminate silently — the worker may already be dead. A closing pool ends its threads itself (stopWorker).
        if (!this._disposed) worker.terminate().catch(() => { /* ignore */ });

        // Reject the task that was running when the failure occurred
        if (active && !active.entry.settled) {
            clearTimeout(active.timeoutHandle);
            active.entry.settled = true;
            active.entry.reject(reason);
        }

        if (this._disposed) return;

        // Spawn a replacement so the pool keeps its target size
        this.spawnWorker();

        // Defer processNext to the next event loop tick to avoid re-entrant
        // synchronous call chains (processNext → replaceWorker → spawnWorker → processNext)
        setImmediate(() => { this.processNext(); this.whenIdle(); });
    }

    public runTask(task: any): Promise<any> {
        // With no worker left to take it, the task would stay pending forever.
        if (this._disposed) return Promise.reject(new Error('WorkerPool disposed'));

        // Backpressure: reject immediately when the queue is full
        if (this.queue.length >= this._maxQueueSize) {
            return Promise.reject(new Error(
                `WorkerPool queue is full (maxQueueSize=${this._maxQueueSize}). Task rejected.`
            ));
        }

        return new Promise((resolve, reject) => {
            if (this.freeWorkers.length <= this.queue.length && this.workers.length < this.size) {
                try {
                    this.spawnWorker();
                } catch (err) {
                    if (this.workers.length === 0) throw err; // the system gives no thread: the task fails
                }
            }
            const entry: QueueEntry = { task, resolve, reject, settled: false };
            this.queue.push(entry);
            this.processNext();
        });
    }

    private processNext(): void {
        if (this.queue.length === 0 || this.freeWorkers.length === 0) return;

        const worker = this.freeWorkers.pop()!;
        const entry = this.queue.shift()!;

        const limit = this.loaded.has(worker) ? TASK_TIMEOUT_MS : FIRST_TASK_TIMEOUT_MS;
        const timeoutHandle = setTimeout(() => {
            const timeoutErr = new Error(
                `WorkerPool task timed out after ${limit}ms`
            );
            this.replaceWorker(worker, this.taskMap.get(worker) ?? null, timeoutErr);
        }, limit);

        const active: ActiveTask = { entry, timeoutHandle };
        this.taskMap.set(worker, active);
        worker.postMessage(entry.task);
    }

    /**
     * Asks a thread to end, and cuts it off only when it does not. A thread that is cut
     * off while it loads the native parsers takes the whole process down with it.
     */
    private stopWorker(worker: Worker): Promise<unknown> {
        if (worker.threadId === -1) return Promise.resolve(); // it has ended already
        return new Promise(resolve => {
            const timer = setTimeout(() => resolve(worker.terminate()), STOP_TIMEOUT_MS);
            worker.once('exit', () => { clearTimeout(timer); resolve(undefined); });
            worker.postMessage(STOP_WORKER);
        });
    }

    /** Resolves once the workers have ended: they run native code, which must not be cut off by the process's end. */
    public async dispose(): Promise<void> {
        this._disposed = true;
        clearTimeout(this.warmUpTimer);
        clearTimeout(this.idleTimer);
        // Cancel any queued tasks that never started
        for (const entry of this.queue) {
            if (!entry.settled) {
                entry.settled = true;
                entry.reject(new Error('WorkerPool disposed'));
            }
        }
        this.queue = [];

        // Terminate all workers (clear in-flight timeouts first)
        for (const worker of this.workers) {
            const active: ActiveTask | null = this.taskMap.get(worker) ?? null;
            if (active) {
                clearTimeout(active.timeoutHandle);
                if (!active.entry.settled) {
                    active.entry.settled = true;
                    active.entry.reject(new Error('WorkerPool disposed'));
                }
            }
        }
        const ended = this.workers.map(worker => this.stopWorker(worker));
        this.workers = [];
        this.freeWorkers = [];
        await Promise.allSettled([...ended, ...this.ending]);
    }
}
