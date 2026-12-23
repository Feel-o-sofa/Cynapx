/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 *
 * The worker threads start with the first task, or after a delay when none
 * came, not in the constructor: each loads every parser, which made a server's
 * first answer wait for them.
 */
import { describe, it, expect } from 'vitest';
import { WorkerPool } from '../src/indexer/worker-pool';

const threads = (pool: WorkerPool): number => (pool as any).workers.length;
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

describe('WorkerPool start', () => {
    it('starts no thread in the constructor', () => {
        const pool = new WorkerPool(2, { warmUpMs: 60_000 });
        expect(threads(pool)).toBe(0);
        void pool.dispose();
    });

    it('starts them when the first task arrives', async () => {
        const pool = new WorkerPool(2, { warmUpMs: 60_000 });
        const task = pool.runTask({ filePath: 'x', commit: 'c', version: 1 });
        task.catch(() => {});
        expect(threads(pool)).toBe(2);
        await pool.dispose();
        await expect(task).rejects.toThrow('WorkerPool disposed');
    });

    it('starts them after the warm-up delay when no task came', async () => {
        const pool = new WorkerPool(1, { warmUpMs: 30 });
        await wait(200);
        expect(threads(pool)).toBeGreaterThan(0);
        await pool.dispose();
    });

    it('a thread that cannot be created fails the task, and the next task tries again', async () => {
        const pool = new WorkerPool(1, { warmUpMs: 60_000 });
        const spawn = (pool as any).spawnWorker;
        (pool as any).spawnWorker = () => { throw new Error('EAGAIN'); };
        await expect(pool.runTask({ filePath: 'x', commit: 'c', version: 1 })).rejects.toThrow('EAGAIN');
        (pool as any).spawnWorker = spawn;
        const task = pool.runTask({ filePath: 'x', commit: 'c', version: 1 });
        task.catch(() => {});
        expect(threads(pool)).toBe(1);
        await pool.dispose();
    });

    it('asks a thread to end when it closes, and cuts off only one that does not', async () => {
        // Cutting off a thread that loads the native parsers ends the process (exit code 134).
        const { EventEmitter } = await import('events');
        const thread = (obeys: boolean) => Object.assign(new EventEmitter(), {
            cutOff: false,
            postMessage(message: unknown) { if (message === 'stop' && obeys) setTimeout(() => (this as any).emit('exit', 0), 20); },
            async terminate() { this.cutOff = true; },
        });
        const good = thread(true), stuck = thread(false);
        const pool = new WorkerPool(2, { warmUpMs: 60_000 });
        (pool as any).workers = [good, stuck];
        await pool.dispose();
        expect([good.cutOff, stuck.cutOff]).toEqual([false, true]);
    });

    it('starts none when it is disposed before the delay ends', async () => {
        const pool = new WorkerPool(2, { warmUpMs: 30 });
        await pool.dispose();
        await wait(150);
        expect(threads(pool)).toBe(0);
    });
});
