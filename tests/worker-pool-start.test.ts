/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 *
 * The worker threads start with the tasks that need them, or one after a delay
 * when none came, not in the constructor: each loads every parser, which made a
 * server's first answer wait for them. Idle ones end: each holds a lot of memory.
 */
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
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
        expect(threads(pool)).toBe(1);
        const others = [1, 2].map(() => pool.runTask({ filePath: 'x', commit: 'c', version: 1 }));
        others.forEach(other => other.catch(() => {}));
        expect(threads(pool)).toBe(2);
        await pool.dispose();
        await expect(task).rejects.toThrow('WorkerPool disposed');
    });

    it('lets idle threads end, the one used last after the others, and starts new ones for new tasks', async () => {
        const file = path.join(os.tmpdir(), `cynapx-pool-${process.pid}.py`);
        fs.writeFileSync(file, 'def f():\n    return 1\n');
        process.execArgv.push('tsx'); // real threads, from the source
        const pool = new WorkerPool(3, { warmUpMs: 60_000, idleMs: 300, lastIdleMs: 1500 });
        process.execArgv.pop();
        const parse = () => pool.runTask({ filePath: file, commit: 'c', version: 1 });
        try {
            await Promise.all([parse(), parse(), parse()]);
            expect(threads(pool)).toBe(3);
            await vi.waitFor(() => expect(threads(pool)).toBe(1), { timeout: 5000 });
            const last = (pool as any).workers[0];
            expect((await parse()).nodes.length).toBeGreaterThan(0);
            expect((pool as any).workers).toEqual([last]);
            await vi.waitFor(() => expect(threads(pool)).toBe(0), { timeout: 5000 });
            await vi.waitFor(() => expect((pool as any).ending.size).toBe(0), { timeout: 5000 });
            expect((await Promise.all([parse(), parse()])).every(delta => delta.nodes.length > 0)).toBe(true);
            expect(threads(pool)).toBe(2);
        } finally {
            await pool.dispose();
            fs.rmSync(file, { force: true });
        }
    }, 60_000);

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

    it('gives a thread more time for its first task, in which it loads', async () => {
        const { EventEmitter } = await import('events');
        const thread = Object.assign(new EventEmitter(), { threadId: -1, postMessage() {}, terminate: async () => {} });
        const pool = new WorkerPool(1, { warmUpMs: 60_000 });
        (pool as any).workers = [thread];
        (pool as any).freeWorkers = [thread];
        const limits: unknown[] = [];
        const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((_: unknown, ms: number) => { limits.push(ms); return { unref() {} }; }) as any);
        try {
            for (const loaded of [false, true]) {
                if (loaded) { (pool as any).loaded.add(thread); (pool as any).freeWorkers = [thread]; }
                pool.runTask({ filePath: 'x' }).catch(() => {});
            }
        } finally { timer.mockRestore(); }
        expect(limits).toEqual([180_000, 30_000]);
        await pool.dispose();
    });

    it('starts none when it is disposed before the delay ends', async () => {
        const pool = new WorkerPool(2, { warmUpMs: 30 });
        await pool.dispose();
        await wait(150);
        expect(threads(pool)).toBe(0);
    });
});
