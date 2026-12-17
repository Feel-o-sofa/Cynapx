/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 *
 * One embedding provider serves the whole process. These tests drive the real
 * PythonEmbeddingProvider with fake child processes: no Python, no model.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { Readable } from 'stream';
import { spawn } from 'child_process';
import { EmbeddingManager, EmbeddingProvider, PythonEmbeddingProvider } from '../src/indexer/embedding-manager';
import { UpdatePipeline } from '../src/indexer/update-pipeline';

vi.mock('child_process', async importOriginal => ({
    ...await importOriginal<typeof import('child_process')>(),
    spawn: vi.fn(),
    spawnSync: vi.fn(() => ({ status: 0 })),
}));

const REQUEST_TIMEOUT = 120_000;
const background = { background: true };

class FakeSidecar extends EventEmitter {
    stdout = new Readable({ read() {} });
    stderr = new Readable({ read() {} });
    sent: { id: number; texts: string[] }[] = [];
    stdin = Object.assign(new EventEmitter(), { write: (s: string) => { this.sent.push(JSON.parse(s)); return true; } });
    exitCode: number | null = null;
    signalCode = null;
    kill = vi.fn((signal: string) => { if (signal === 'SIGKILL') this.emit('exit', null); return true; });
    /** Texts in the order the sidecar received them. */
    get order() { return this.sent.map(r => r.texts[0]); }
}

let sidecars: FakeSidecar[];
let provider: PythonEmbeddingProvider;

/** Delivers a message the way a line from the sidecar is. */
const receive = (message: object) => (provider as any).handleSidecarMessage(message);
const ready = () => receive({ status: 'ready', device: 'fake', dim: 2 });
function answer(sidecar = sidecars[sidecars.length - 1]) {
    const last = sidecar.sent[sidecar.sent.length - 1];
    receive({ id: last.id, vectors: last.texts.map(() => [last.id, 0]) });
}
/** Settles a promise into a value, so a later rejection is never unhandled. */
const outcome = (p: Promise<unknown>) => p.then(v => v, (e: Error) => e.message);
async function start() {
    const first = outcome(provider.generateBatch(['warm-up']));
    ready();
    await vi.advanceTimersByTimeAsync(100);
    answer();
    await first;
    sidecars[0].sent = [];
    return sidecars[0];
}

beforeEach(() => {
    vi.useFakeTimers();
    sidecars = [];
    vi.mocked(spawn).mockReset().mockImplementation((() => { const s = new FakeSidecar(); sidecars.push(s); return s; }) as any);
    provider = new PythonEmbeddingProvider();
});
afterEach(() => {
    provider.dispose();
    vi.useRealTimers();
});

describe('request queue of the shared provider', () => {
    it('sends one request at a time, and a search before waiting index batches', async () => {
        const sidecar = await start();
        const results = [
            provider.generateBatch(['batch 1'], background), provider.generateBatch(['batch 2'], background),
            provider.generate('search 1'), provider.generate('search 2'),
        ].map(outcome);
        expect(sidecar.order).toEqual(['batch 1']);
        for (let i = 0; i < 4; i++) answer();
        expect(sidecar.order).toEqual(['batch 1', 'search 1', 'search 2', 'batch 2']);
        const ids = sidecar.sent.map(r => r.id);
        // Everyone got the answer to their own request; batch 1 was not cancelled.
        expect(await Promise.all(results)).toEqual([[[ids[0], 0]], [[ids[3], 0]], [ids[1], 0], [ids[2], 0]]);
    });

    it('starts one sidecar for requests that arrive while it is starting', async () => {
        const results = [provider.generateBatch(['batch'], background), provider.generate('search')].map(outcome);
        await vi.advanceTimersByTimeAsync(1000);
        ready();
        await vi.advanceTimersByTimeAsync(100);
        expect(sidecars).toHaveLength(1);
        answer(); answer();
        await Promise.all(results);
        expect(sidecars[0].order).toEqual(['search', 'batch']);
    });

    it('does not count waiting time against a request', async () => {
        const sidecar = await start();
        const results = ['a', 'b'].map(t => outcome(provider.generateBatch([t], background)));
        await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT - 1000);
        answer();
        await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT - 1000); // b: 238 s since it was asked for
        answer();
        expect(await Promise.all(results)).toEqual([[[expect.any(Number), 0]], [[expect.any(Number), 0]]]);
        expect(sidecar.order).toEqual(['a', 'b']);
    });

    it('replaces a sidecar that does not answer, and goes on with the queue', async () => {
        const hung = await start();
        const lost = outcome(provider.generateBatch(['hangs'], background));
        const next = outcome(provider.generateBatch(['next'], background));
        await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT);
        expect(await lost).toMatch(/timed out after 120000ms/);
        expect(hung.kill).toHaveBeenCalledWith('SIGKILL');

        await vi.advanceTimersByTimeAsync(1000); // restart backoff
        expect(sidecars).toHaveLength(2);
        ready();
        await vi.advanceTimersByTimeAsync(100);
        expect(sidecars[1].order).toEqual(['next']);
        answer();
        expect(await next).toEqual([[expect.any(Number), 0]]);
    });

    it('fails the request in flight when the sidecar dies, and keeps the restart backoff', async () => {
        const sidecar = await start();
        const lost = outcome(provider.generateBatch(['a'], background));
        const next = outcome(provider.generateBatch(['b'], background));
        sidecar.emit('exit', 1);
        expect(await lost).toMatch(/exited before answering/);
        await vi.advanceTimersByTimeAsync(900);
        expect(sidecars).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(200);
        expect(sidecars).toHaveLength(2);
        ready();
        await vi.advanceTimersByTimeAsync(100);
        answer();
        expect(await next).toEqual([[expect.any(Number), 0]]);
    });

    it('rejects what waits when the sidecar never becomes ready', async () => {
        const results = [provider.generateBatch(['a'], background), provider.generate('b')].map(outcome);
        await vi.advanceTimersByTimeAsync(31_000);
        expect(await Promise.all(results)).toEqual(Array(2).fill('Python sidecar startup timed out.'));
    });

    it('answers what waits with no vectors when the sidecar gives up', async () => {
        const waiting = outcome(provider.generateBatch(['a'], background));
        for (const delay of [1000, 2000, 4000, 0]) {
            sidecars[sidecars.length - 1].emit('exit', 1);
            await vi.advanceTimersByTimeAsync(delay);
        }
        expect(provider.fallbackMode).toBe(true);
        expect(await waiting).toEqual([]);
        expect(sidecars).toHaveLength(4);
    });

    it('dispose() rejects the running and the waiting requests and leaves no timer behind', async () => {
        const sidecar = await start();
        const results = [provider.generateBatch(['a'], background), provider.generateBatch(['b'], background), provider.generate('c')].map(outcome);
        provider.dispose();
        sidecar.kill('SIGKILL');
        expect(await Promise.all(results)).toEqual(Array(3).fill('PythonEmbeddingProvider disposed'));
        expect(await outcome(provider.generate('late'))).toBe('PythonEmbeddingProvider disposed');
        await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT);
        expect(vi.getTimerCount()).toBe(0);
        expect(sidecars).toHaveLength(1);
    });
});

describe('several projects on one provider', () => {
    function project(open = true) {
        const nodes = Array.from({ length: 120 }, (_, id) => ({ id, qualified_name: `n${id}`, symbol_type: 'file', checksum: 'c' }));
        const db = {
            open,
            prepare: (sql: string) => ({ get: () => undefined, all: () => sql.includes('SELECT n.*') ? nodes : [], run: () => {} }),
            exec: () => {},
            transaction: (fn: () => void) => fn,
        } as any;
        return { db, manager: new EmbeddingManager(db, {} as any, provider) };
    }

    it('does not time out a batch that waits behind another project', async () => {
        const sidecar = await start();
        const a = outcome((project().manager as any).enqueuedBatch(['a']));
        const b = outcome((project().manager as any).enqueuedBatch(['b']));
        await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT - 1000);
        answer();
        await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT - 1000);
        answer();
        expect(await a).toEqual([[expect.any(Number), 0]]);
        expect(await b).toEqual([[expect.any(Number), 0]]);
        expect(sidecar.order).toEqual(['a', 'b']);
    });

    it('stops asking for a project whose database was closed', async () => {
        const sidecar = await start();
        const { db, manager } = project();
        const refresh = manager.refreshAll();
        await vi.advanceTimersByTimeAsync(0);
        answer(); // the dimension check
        await vi.advanceTimersByTimeAsync(0);
        expect(sidecar.sent).toHaveLength(2);
        db.open = false; // unmountProject closes it while a batch is running
        answer();
        await refresh;
        expect(sidecar.sent).toHaveLength(2); // not the other two batches
        expect(provider.disposed).toBe(false);
    });
});

it('a pipeline uses the provider it is given', () => {
    const shared: EmbeddingProvider = { generate: vi.fn(), generateBatch: vi.fn(), getDimensions: () => 2, getModelName: () => 'shared' };
    const pipelines = [1, 2].map(() => new UpdatePipeline({} as any, {} as any, {} as any, {} as any,
        undefined, undefined, undefined, undefined, undefined, shared));
    for (const p of pipelines) expect((p as any).embeddingManager.provider).toBe(shared);
});
