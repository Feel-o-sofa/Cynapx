/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 *
 * Phase 35 / TASK-020 S-3 (part): every external embedding fetch carries an
 * AbortSignal timeout (default 30 s, CYNAPX_EMBED_TIMEOUT_MS; NaN / 0 /
 * negative fall back to 30 s). A timed-out request rejects, and
 * search_symbols falls back to keyword results.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OpenAIEmbeddingProvider } from '../src/indexer/embedding-providers/openai';
import { OllamaEmbeddingProvider } from '../src/indexer/embedding-providers/ollama';
import { executeTool, ToolDeps } from '../src/server/tool-dispatcher';

function okJson(body: unknown) {
    return { ok: true, status: 200, statusText: 'OK', json: async () => body } as any;
}

/** A fetch that never answers on its own and rejects when its signal aborts. */
function hangingFetch() {
    return vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
        const signal = init.signal as AbortSignal;
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
}

let timeoutSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
    timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

describe('embedding fetch timeouts (S-3)', () => {
    const cases: Array<[string, () => Promise<unknown>, unknown]> = [
        ['OpenAI.generate', () => new OpenAIEmbeddingProvider({ provider: 'openai' }).generate('a'),
            { data: [{ embedding: [1], index: 0 }] }],
        ['OpenAI.generateBatch', () => new OpenAIEmbeddingProvider({ provider: 'openai' }).generateBatch(['a']),
            { data: [{ embedding: [1], index: 0 }] }],
        ['Ollama.generate', () => new OllamaEmbeddingProvider({ provider: 'ollama' }).generate('a'),
            { embeddings: [[1]] }],
        ['Ollama.generateBatch', () => new OllamaEmbeddingProvider({ provider: 'ollama' }).generateBatch(['a']),
            { embeddings: [[1]] }],
    ];

    for (const [name, call, body] of cases) {
        it(`${name} passes an AbortSignal with the 30 s default`, async () => {
            const fetchMock = vi.fn().mockResolvedValue(okJson(body));
            vi.stubGlobal('fetch', fetchMock);
            await call();
            expect(fetchMock).toHaveBeenCalledOnce();
            expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
            expect(timeoutSpy).toHaveBeenCalledWith(30_000);
        });
    }

    it('uses CYNAPX_EMBED_TIMEOUT_MS when it is a positive number', async () => {
        vi.stubEnv('CYNAPX_EMBED_TIMEOUT_MS', '1234');
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okJson({ embeddings: [[1]] })));
        await new OllamaEmbeddingProvider({ provider: 'ollama' }).generate('a');
        expect(timeoutSpy).toHaveBeenCalledWith(1234);
    });

    for (const bad of ['abc', '0', '-5', '', 'Infinity']) {
        it(`falls back to 30 s for CYNAPX_EMBED_TIMEOUT_MS=${JSON.stringify(bad)}`, async () => {
            vi.stubEnv('CYNAPX_EMBED_TIMEOUT_MS', bad);
            vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okJson({ embeddings: [[1]] })));
            await new OllamaEmbeddingProvider({ provider: 'ollama' }).generate('a');
            expect(timeoutSpy).toHaveBeenCalledWith(30_000);
        });
    }

    it('caps values above the Node timer limit instead of firing after 1 ms', async () => {
        vi.stubEnv('CYNAPX_EMBED_TIMEOUT_MS', '3000000000');
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okJson({ embeddings: [[1]] })));
        await new OllamaEmbeddingProvider({ provider: 'ollama' }).generate('a');
        expect(timeoutSpy).toHaveBeenCalledWith(2_147_483_647);
    });

    it('rejects when the endpoint does not answer within the timeout', async () => {
        vi.stubEnv('CYNAPX_EMBED_TIMEOUT_MS', '30');
        vi.stubGlobal('fetch', hangingFetch());
        await expect(new OpenAIEmbeddingProvider({ provider: 'openai' }).generateBatch(['a']))
            .rejects.toThrow(/timeout|abort/i);
    });

    it('search_symbols falls back to keyword results when the embedding request times out', async () => {
        vi.stubEnv('CYNAPX_EMBED_TIMEOUT_MS', '30');
        vi.stubGlobal('fetch', hangingFetch());
        const keywordNode = { qualified_name: 'pkg#Foo.bar', symbol_type: 'method', file_path: 'src/foo.ts' };
        const vectorSearch = vi.fn();
        const ctx = {
            projectPath: '/mock/project',
            graphEngine: {
                nodeRepo: { searchSymbols: vi.fn().mockReturnValue([keywordNode]) },
                getNodeById: vi.fn(),
            },
            vectorRepo: { search: vectorSearch },
        };
        const deps = {
            waitUntilReady: vi.fn().mockResolvedValue(undefined),
            getContext: vi.fn().mockReturnValue(ctx),
            isTerminal: vi.fn().mockReturnValue(false),
            getTerminalCoordinator: vi.fn().mockReturnValue(undefined),
            embeddingProvider: new OllamaEmbeddingProvider({ provider: 'ollama' }),
            workspaceManager: { getAllContexts: vi.fn().mockReturnValue([ctx]) } as any,
            remediationEngine: {} as any,
            onInitialize: undefined,
            onPurge: undefined,
            markReady: vi.fn(),
            getIsInitialized: vi.fn().mockReturnValue(true),
            setIsInitialized: vi.fn(),
        } as unknown as ToolDeps;

        const result = await executeTool('search_symbols', { query: 'bar', semantic: true }, deps);
        expect(result.isError).toBeUndefined();
        const parsed = JSON.parse(result.content[0].text);
        expect(parsed).toHaveLength(1);
        expect(JSON.stringify(parsed[0])).toContain('pkg#Foo.bar');
        expect(vectorSearch).not.toHaveBeenCalled();
    });
});
