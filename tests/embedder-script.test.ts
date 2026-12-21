/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 *
 * The shipped Jina sidecar (scripts/cynapx_embedder.py) speaks the protocol
 * PythonEmbeddingProvider expects. torch and transformers are replaced by the
 * stubs in tests/fixtures/embedder-stub, so no model and no ML package is
 * needed. Skipped when no Python interpreter is installed.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawn, ChildProcess } from 'child_process';
import * as path from 'path';
import * as readline from 'readline';
import { PythonEmbeddingProvider, resolvePythonCommand } from '../src/indexer/embedding-manager';

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'cynapx_embedder.py');
const STUB_DIR = path.join(ROOT, 'tests', 'fixtures', 'embedder-stub');
const PYTHON = resolvePythonCommand();

// The model card's nl2code instructions, and the name vectors are stored under.
const QUERY_PREFIX = 'Find the most relevant code snippet given the following query:\n';
const DOCUMENT_PREFIX = 'Candidate code snippet:\n';
const MODEL_ID = 'jinaai/jina-code-embeddings-0.5b@4db2351 last-token nl2code';

/**
 * The stub's last-token vector of a text: [characters seen by the model, 1, 0].
 * A wrong or missing prefix, or a pooled padding column, gives another value.
 */
const doc = (text: string) => [DOCUMENT_PREFIX.length + [...text].length, 1, 0];
const query = (text: string) => [QUERY_PREFIX.length + [...text].length, 1, 0];

function stubEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    const pythonPath = [STUB_DIR, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter);
    return { ...process.env, PYTHONPATH: pythonPath, PYTHONIOENCODING: '', PYTHONUTF8: '0', PYTHONDONTWRITEBYTECODE: '1', ...extra };
}

/** Starts the script and returns a function that reads its next stdout line as JSON. */
function startScript(env: NodeJS.ProcessEnv): { child: ChildProcess; next: () => Promise<any> } {
    const child = spawn(PYTHON!, [SCRIPT], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const lines: string[] = [];
    const waiters: ((line: string) => void)[] = [];
    readline.createInterface({ input: child.stdout! }).on('line', (line) => {
        const waiter = waiters.shift();
        if (waiter) waiter(line); else lines.push(line);
    });
    const next = () => new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no line from the sidecar within 10 s')), 10_000);
        const take = (line: string) => { clearTimeout(timer); resolve(JSON.parse(line)); };
        const line = lines.shift();
        if (line !== undefined) take(line); else waiters.push(take);
    });
    return { child, next };
}

function exitCode(child: ChildProcess): Promise<number | null> {
    if (child.exitCode !== null) return Promise.resolve(child.exitCode);
    return new Promise((resolve) => child.on('exit', (code) => resolve(code)));
}

const started: ChildProcess[] = [];
let provider: PythonEmbeddingProvider | null = null;

afterEach(() => {
    provider?.dispose();
    provider = null;
    for (const child of started.splice(0)) {
        if (child.exitCode === null) child.kill();
    }
});

describe.skipIf(!PYTHON)('scripts/cynapx_embedder.py protocol', () => {
    it('announces readiness, echoes the request id and answers errors with the id', async () => {
        const { child, next } = startScript(stubEnv());
        started.push(child);

        expect(await next()).toEqual({ status: 'ready', dim: 896, device: 'cpu', model: MODEL_ID });

        // The stub's vector counts characters, so a UTF-8 text read in
        // another code page would show a different count (only on a machine
        // whose code page is not UTF-8).
        child.stdin!.write(JSON.stringify({ id: 7, texts: ['ab', '한글 코드'] }) + '\n');
        expect(await next()).toEqual({ id: 7, vectors: [doc('ab'), doc('한글 코드')] });

        child.stdin!.write(JSON.stringify({ id: 8, texts: ['__raise__'] }) + '\n');
        const failed = await next();
        expect(failed.id).toBe(8);
        expect(failed.error).toContain('stub model failure');
        expect(failed.vectors).toBeUndefined();

        child.stdin!.write(JSON.stringify({ id: 9, texts: [] }) + '\n');
        expect(await next()).toEqual({ id: 9, vectors: [] });

        child.stdin!.write(JSON.stringify({ id: 10, text: 'abc' }) + '\n');
        expect(await next()).toEqual({ id: 10, vectors: [doc('abc')] });

        child.stdin!.write(JSON.stringify({ id: 11, texts: 'not a list' }) + '\n');
        const invalid = await next();
        expect(invalid.id).toBe(11);
        expect(invalid.error).toContain('list of strings');

        child.stdin!.write('not json\n');
        const unparsable = await next();
        expect(unparsable.id).toBeUndefined();
        expect(unparsable.error).toContain('invalid request');

        // Still serving after the errors.
        child.stdin!.write(JSON.stringify({ id: 12, texts: ['x'] }) + '\n');
        expect(await next()).toEqual({ id: 12, vectors: [doc('x')] });

        child.stdin!.end();
        expect(await exitCode(child)).toBe(0);
    }, 30_000);

    it.each(['0', '1'])('runs a large request in small groups and keeps its order (cuda=%s)', async cuda => {
        const { child, next } = startScript(stubEnv({ EMBEDDER_STUB_CUDA: cuda }));
        started.push(child);
        expect((await next()).status).toBe('ready');

        const texts = Array.from({ length: 50 }, (_, i) => 'x'.repeat((i * 37) % 53));
        child.stdin!.write(JSON.stringify({ id: 1, texts }) + '\n');
        expect(await next()).toEqual({ id: 1, vectors: texts.map(doc) });
        child.stdin!.end();
        expect(await exitCode(child)).toBe(0);
    }, 30_000);

    it('prefixes each task with its instruction and refuses an unknown task', async () => {
        const { child, next } = startScript(stubEnv());
        started.push(child);
        expect((await next()).status).toBe('ready');

        child.stdin!.write(JSON.stringify({ id: 1, texts: ['find x'], task: 'query' }) + '\n');
        expect(await next()).toEqual({ id: 1, vectors: [query('find x')] });
        child.stdin!.write(JSON.stringify({ id: 2, texts: ['find x'], task: 'document' }) + '\n');
        expect(await next()).toEqual({ id: 2, vectors: [doc('find x')] });
        // An older server sends no task: its texts are code.
        child.stdin!.write(JSON.stringify({ id: 3, texts: ['find x'] }) + '\n');
        expect(await next()).toEqual({ id: 3, vectors: [doc('find x')] });

        for (const [id, task] of [[4, 'passage'], [5, ['query']]] as const) {
            child.stdin!.write(JSON.stringify({ id, texts: ['find x'], task }) + '\n');
            const refused = await next();
            expect(refused.id).toBe(id);
            expect(refused.error).toContain('"task"');
            expect(refused.vectors).toBeUndefined();
        }

        child.stdin!.end();
        expect(await exitCode(child)).toBe(0);
    }, 30_000);

    it('gives a text the same vector whatever else is in its batch (padding is not pooled)', async () => {
        const { child, next } = startScript(stubEnv());
        started.push(child);
        expect((await next()).status).toBe('ready');

        child.stdin!.write(JSON.stringify({ id: 1, texts: ['xy'] }) + '\n');
        const alone = (await next()).vectors[0];
        child.stdin!.write(JSON.stringify({ id: 2, texts: ['xy', 'a much longer text'] }) + '\n');
        const padded = (await next()).vectors[0];

        expect(alone).toEqual(doc('xy'));
        expect(padded).toEqual(alone);
        child.stdin!.end();
        expect(await exitCode(child)).toBe(0);
    }, 30_000);

    // The stub model refuses to run in the wrong type for its device.
    it.each([['cpu', '0'], ['cuda', '1']])('runs the model in the right type on %s', async (device, cuda) => {
        const { child, next } = startScript(stubEnv({ EMBEDDER_STUB_CUDA: cuda }));
        started.push(child);
        expect(await next()).toEqual({ status: 'ready', dim: 896, device, model: MODEL_ID });

        child.stdin!.write(JSON.stringify({ id: 1, texts: ['ab'] }) + '\n');
        expect(await next()).toEqual({ id: 1, vectors: [doc('ab')] });
        child.stdin!.end();
        expect(await exitCode(child)).toBe(0);
    }, 30_000);

    it('reports a failed start on stdout and exits 1 when torch is missing', async () => {
        const { child, next } = startScript(stubEnv({ EMBEDDER_STUB_NO_TORCH: '1' }));
        started.push(child);

        const message = await next();
        expect(message.status).toBe('failed');
        expect(message.error).toContain('torch');
        expect(await exitCode(child)).toBe(1);
    }, 30_000);

    it('serves PythonEmbeddingProvider end to end', async () => {
        const saved = { PYTHONPATH: process.env.PYTHONPATH, PYTHONDONTWRITEBYTECODE: process.env.PYTHONDONTWRITEBYTECODE };
        process.env.PYTHONPATH = stubEnv().PYTHONPATH;
        process.env.PYTHONDONTWRITEBYTECODE = '1';
        try {
            provider = new PythonEmbeddingProvider();
            expect(await provider.generateBatch(['abcd', 'é'])).toEqual([doc('abcd'), doc('é')]);
            expect(await provider.generate('xy')).toEqual(doc('xy'));
            expect(await provider.generate('xy', { task: 'query' })).toEqual(query('xy'));
            expect(provider.getModelName()).toBe(MODEL_ID);
            await expect(provider.generateBatch(['__raise__'])).rejects.toThrow('stub model failure');
            // The provider keeps working after an error reply.
            expect(await provider.generateBatch(['abc'], { background: true })).toEqual([doc('abc')]);
            expect(provider.getDimensions()).toBe(896);
        } finally {
            for (const [name, value] of Object.entries(saved)) {
                if (value === undefined) delete process.env[name];
                else process.env[name] = value;
            }
        }
    }, 60_000);
});
