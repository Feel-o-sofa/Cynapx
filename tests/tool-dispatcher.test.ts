/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 *
 * Unit tests for executeTool() in tool-dispatcher.ts.
 * Focuses on input validation behavior (C-1 metric whitelist, purge safety guard).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { executeTool, ToolDeps } from '../src/server/tool-dispatcher';

// ---------------------------------------------------------------------------
// Minimal mock ToolDeps
// ---------------------------------------------------------------------------

function makeDeps(overrides: Partial<ToolDeps> = {}): ToolDeps {
    const mockGraphEngine = {
        getNodeByQualifiedName: vi.fn().mockReturnValue(null),
        nodeRepo: { searchSymbols: vi.fn().mockReturnValue([]) },
        // export_graph fixture: a tiny 2-node / 1-edge graph so json/graphml/dot
        // branches all produce non-trivial output.
        exportToMermaid: vi.fn().mockResolvedValue('```mermaid\ngraph TD\n  A-->B\n```'),
        getGraphData: vi.fn().mockResolvedValue({
            nodes: [
                { id: 1, qualified_name: '/src/a.ts#A' },
                { id: 2, qualified_name: '/src/b.ts#B' },
            ],
            edges: [
                { from_id: 1, to_id: 2 },
            ],
        }),
    };

    const mockDb = {
        prepare: vi.fn().mockReturnValue({ all: vi.fn().mockReturnValue([]) }),
    };

    const mockCtx = {
        graphEngine: mockGraphEngine,
        dbManager: { getDb: vi.fn().mockReturnValue(mockDb) },
        projectPath: '/mock/project',
        securityProvider: null,
        archEngine: null,
        refactorEngine: null,
        optEngine: null,
        policyDiscoverer: null,
        gitService: null,
        updatePipeline: null,
        vectorRepo: null,
    };

    const base: ToolDeps = {
        waitUntilReady: vi.fn().mockResolvedValue(undefined),
        getContext: vi.fn().mockReturnValue(mockCtx),
        isTerminal: vi.fn().mockReturnValue(false),
        getTerminalCoordinator: vi.fn().mockReturnValue(undefined),
        embeddingProvider: {
            generate: vi.fn().mockResolvedValue([]),
            generateBatch: vi.fn().mockResolvedValue([]),
            getDimensions: vi.fn().mockReturnValue(0),
            getModelName: vi.fn().mockReturnValue('mock'),
        },
        workspaceManager: {
            getAllContexts: vi.fn().mockReturnValue([]),
        } as any,
        remediationEngine: {} as any,
        onInitialize: undefined,
        onPurge: undefined,
        markReady: vi.fn(),
        getIsInitialized: vi.fn().mockReturnValue(false),
        setIsInitialized: vi.fn(),
    };

    return { ...base, ...overrides };
}

describe('executeTool while the project is being indexed', () => {
    beforeEach(() => { vi.stubEnv('CYNAPX_READY_WAIT_MS', '50'); });
    afterEach(() => { vi.unstubAllEnvs(); });

    it('says so after a while in place of holding the call for minutes', async () => {
        const result = await executeTool('get_callers', { qualified_name: 'a' }, makeDeps({ waitUntilReady: () => new Promise(() => {}) }));
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('still being indexed');
    });

    it('waits as long as it takes for initialize_project, and passes on why a project is not ready', async () => {
        let ready = () => {};
        const call = executeTool('initialize_project', { mode: 'nonsense' }, makeDeps({ waitUntilReady: () => new Promise<void>(r => { ready = r; }) }));
        await new Promise(r => setTimeout(r, 120));
        ready();
        expect((await call).content[0].text).toContain('Unknown mode');
        await expect(executeTool('get_callers', { qualified_name: 'a' }, makeDeps({ waitUntilReady: () => Promise.reject(new Error('not initialized')) }))).rejects.toThrow('not initialized');
    });

    it('search_symbols without a project is an error, not an empty list', async () => {
        const result = await executeTool('search_symbols', { query: 'a' }, makeDeps());
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('initialize_project');
    });
});

// ---------------------------------------------------------------------------
// get_hotspots — metric validation (C-1 fix)
// ---------------------------------------------------------------------------

describe('executeTool: get_hotspots metric validation', () => {
    const VALID_METRICS = ['cyclomatic', 'fan_in', 'fan_out', 'loc'];

    for (const metric of VALID_METRICS) {
        it(`accepts valid metric "${metric}" without returning isError`, async () => {
            const deps = makeDeps();
            const result = await executeTool('get_hotspots', { metric, threshold: 0 }, deps);
            expect(result.isError).toBeUndefined();
            expect(result.content).toBeDefined();
        });
    }

    it('rejects SQL-injection-style metric and returns isError: true', async () => {
        const deps = makeDeps();
        const result = await executeTool('get_hotspots', { metric: 'loc; DROP TABLE--' }, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/Invalid metric/i);
    });

    it('rejects an unknown metric string and returns isError: true', async () => {
        const deps = makeDeps();
        const result = await executeTool('get_hotspots', { metric: 'unknown_column' }, deps);
        expect(result.isError).toBe(true);
    });
});

// ---------------------------------------------------------------------------
// get_symbol_details — missing qualified_name
// ---------------------------------------------------------------------------

describe('executeTool: get_symbol_details', () => {
    it('returns isError when symbol is not found (missing qualified_name)', async () => {
        const deps = makeDeps();
        // getContext().graphEngine.getNodeByQualifiedName returns null (default mock)
        const result = await executeTool('get_symbol_details', { qualified_name: undefined }, deps);
        // M-4 validation: empty/undefined qualified_name is caught before DB lookup
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/qualified_name|not found/i);
    });
});

// ---------------------------------------------------------------------------
// purge_index — safety guard
// ---------------------------------------------------------------------------

describe('executeTool: purge_index', () => {
    it('returns a warning and does NOT purge when confirm is missing', async () => {
        const deps = makeDeps();
        const result = await executeTool('purge_index', {}, deps);
        // Should not call setIsInitialized (which would indicate actual purge ran)
        expect(deps.setIsInitialized).not.toHaveBeenCalled();
        const text: string = result.content[0].text;
        expect(text).toMatch(/WARNING|confirm/i);
    });

    it('returns a warning and does NOT purge when confirm is false', async () => {
        const deps = makeDeps();
        const result = await executeTool('purge_index', { confirm: false }, deps);
        expect(deps.setIsInitialized).not.toHaveBeenCalled();
        const text: string = result.content[0].text;
        expect(text).toMatch(/WARNING|confirm/i);
    });
});

// ---------------------------------------------------------------------------
// get_related_tests
// ---------------------------------------------------------------------------

describe('executeTool: get_related_tests', () => {
    it('returns isError when context is missing', async () => {
        const deps = makeDeps({ getContext: vi.fn().mockReturnValue(null) });
        const result = await executeTool('get_related_tests', { qualified_name: 'some#Symbol' }, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/No active project/i);
    });

    it('returns isError when qualified_name is missing', async () => {
        const deps = makeDeps();
        const result = await executeTool('get_related_tests', {}, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/Invalid argument: qualified_name must be a non-empty string/i);
    });

    it('returns isError for a non-string qualified_name', async () => {
        const deps = makeDeps();
        const result = await executeTool('get_related_tests', { qualified_name: 123 }, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/non-empty string/i);
    });

    it('returns isError for an empty-string qualified_name', async () => {
        const deps = makeDeps();
        const result = await executeTool('get_related_tests', { qualified_name: '' }, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/non-empty string/i);
    });

    it('returns empty tests/specs (not error) for a valid symbol with no tests edges', async () => {
        const emptyStmt = { all: vi.fn().mockReturnValue([]) };
        const mockGraphEngine = {
            getNodeByQualifiedName: vi.fn().mockReturnValue({ id: 42, symbol_type: 'class', file_path: '/src/foo.ts', qualified_name: '/src/foo.ts#MyClass' }),
            getNodeById: vi.fn().mockReturnValue(null),
            traverse: () => [],
            getIncomingEdges: vi.fn().mockReturnValue([]),
            // P7: get_related_tests now also queries the test_specs table.
            nodeRepo: { getDb: vi.fn().mockReturnValue({ prepare: vi.fn().mockReturnValue(emptyStmt) }) },
        };
        const deps = makeDeps({
            getContext: vi.fn().mockReturnValue({
                graphEngine: mockGraphEngine,
                dbManager: { getDb: vi.fn().mockReturnValue({ prepare: vi.fn().mockReturnValue(emptyStmt) }) },
                projectPath: '/mock/project',
            }),
        });
        const result = await executeTool('get_related_tests', { qualified_name: '/src/foo.ts#MyClass' }, deps);
        expect(result.isError).toBeUndefined();
        const parsed = JSON.parse(result.content[0].text);
        // P7: shape is now { tests: [], specs: [] }.
        expect(parsed.tests).toEqual([]);
        expect(parsed.specs).toEqual([]);
    });
});

// ---------------------------------------------------------------------------
// backfill_history
// ---------------------------------------------------------------------------

describe('executeTool: backfill_history', () => {
    it('returns isError when context is missing', async () => {
        const deps = makeDeps({ getContext: vi.fn().mockReturnValue(null) });
        const result = await executeTool('backfill_history', {}, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/No active project/i);
    });

    it('returns isError in Terminal mode', async () => {
        const deps = makeDeps({ isTerminal: vi.fn().mockReturnValue(true) });
        const result = await executeTool('backfill_history', {}, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/Terminal mode/i);
    });

    it('calls mapHistoryToProject and returns success when context + pipeline exist', async () => {
        const mapHistoryToProject = vi.fn().mockResolvedValue(undefined);
        const deps = makeDeps({
            getContext: vi.fn().mockReturnValue({
                graphEngine: {
                    getNodeByQualifiedName: vi.fn().mockReturnValue(null),
                    nodeRepo: { searchSymbols: vi.fn().mockReturnValue([]) },
                },
                updatePipeline: { mapHistoryToProject },
                projectPath: '/mock/project',
            }),
        });
        const result = await executeTool('backfill_history', {}, deps);
        expect(mapHistoryToProject).toHaveBeenCalledOnce();
        expect(result.isError).toBeUndefined();
    });
});

// ---------------------------------------------------------------------------
// H-1: requireEngine() guard — uninitialized engine components must produce
// an isError ToolResult (EngineNotReadyError) instead of crashing on
// `ctx.xxx!` against undefined/null.
// ---------------------------------------------------------------------------

describe('executeTool: H-1 requireEngine guard (EngineNotReadyError)', () => {
    it('check_architecture_violations returns isError when archEngine is not ready', async () => {
        const deps = makeDeps();
        const result = await executeTool('check_architecture_violations', {}, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/archEngine.*not ready/i);
    });

    it('find_dead_code returns isError when optEngine is not ready', async () => {
        const deps = makeDeps();
        const result = await executeTool('find_dead_code', {}, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/optEngine.*not ready/i);
    });

    it('get_risk_profile returns isError when refactorEngine is not ready', async () => {
        const deps = makeDeps();
        const result = await executeTool('get_risk_profile', { qualified_name: '/src/foo.ts#Bar' }, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/refactorEngine.*not ready/i);
    });

    it('propose_refactor returns isError when refactorEngine is not ready', async () => {
        const deps = makeDeps();
        const result = await executeTool('propose_refactor', { qualified_name: '/src/foo.ts#Bar' }, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/refactorEngine.*not ready/i);
    });

    it('discover_latent_policies returns isError when policyDiscoverer is not ready', async () => {
        const deps = makeDeps();
        const result = await executeTool('discover_latent_policies', {}, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/policyDiscoverer.*not ready/i);
    });

    // Phase 24-1 (M-2 v21): handler arg validation aligned to the real
    // threshold / min_count args (previously dead-validated min_confidence /
    // max_policies). Validation runs after the ctx check and before the engine
    // call, so a working policyDiscoverer stub is injected.
    function depsWithPolicyDiscoverer() {
        return makeDeps({
            getContext: vi.fn().mockReturnValue({
                policyDiscoverer: { discoverPolicies: async () => [] },
            }),
        });
    }

    it('discover_latent_policies returns isError for threshold out of 0-1 range', async () => {
        const deps = depsWithPolicyDiscoverer();
        const result = await executeTool('discover_latent_policies', { threshold: 1.5 }, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/threshold must be a number between 0 and 1/i);
    });

    it('discover_latent_policies returns isError for non-positive-integer min_count', async () => {
        const deps = depsWithPolicyDiscoverer();
        const result = await executeTool('discover_latent_policies', { min_count: -1 }, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/min_count must be a positive integer/i);
    });

    it('discover_latent_policies accepts valid threshold/min_count args', async () => {
        const deps = depsWithPolicyDiscoverer();
        const result = await executeTool('discover_latent_policies', { threshold: 0.5, min_count: 2 }, deps);
        expect(result.isError).toBeUndefined();
        expect(result.content[0].text).toBeDefined();
    });

    it('backfill_history returns isError when updatePipeline is not ready', async () => {
        const deps = makeDeps({
            getContext: vi.fn().mockReturnValue({
                graphEngine: {
                    getNodeByQualifiedName: vi.fn().mockReturnValue(null),
                    nodeRepo: { searchSymbols: vi.fn().mockReturnValue([]) },
                },
                projectPath: '/mock/project',
                // updatePipeline intentionally absent — engine still initializing
            }),
        });
        const result = await executeTool('backfill_history', {}, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/updatePipeline.*not ready/i);
    });

    it('check_consistency returns isError when graphEngine is not ready', async () => {
        const deps = makeDeps({
            getContext: vi.fn().mockReturnValue({
                projectPath: '/mock/project',
                // graphEngine, gitService, updatePipeline all absent
            }),
        });
        const result = await executeTool('check_consistency', {}, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/graphEngine.*not ready/i);
    });
});

// ---------------------------------------------------------------------------
// check_architecture_violations — a missing declaration comes first
// ---------------------------------------------------------------------------

describe('executeTool: check_architecture_violations', () => {
    const violation = { source: { qualified_name: '/p/util/env.cc#env.f' }, target: { qualified_name: '/p/db/x.cc#g' }, policyId: 'clean-architecture' };
    const withArch = (intent: object | null, customRules: boolean) => {
        const archEngine = {
            getIntent: vi.fn().mockReturnValue(intent),
            hasCustomRules: customRules,
            loadErrors: [],
            unmatchedRules: () => [],
            checkViolations: vi.fn().mockResolvedValue([violation]),
        };
        const deps = makeDeps();
        (deps.getContext as any)().archEngine = archEngine;
        return { deps, archEngine };
    };

    it('says the project declares no architecture instead of reporting heuristic violations', async () => {
        const { deps, archEngine } = withArch(null, false);
        const result = await executeTool('check_architecture_violations', {}, deps);
        const parsed = JSON.parse(result.content[0].text);
        expect(parsed).toMatchObject({ declared: false, status: 'NO_DECLARED_ARCHITECTURE' });
        expect(parsed.message).toMatch(/cynapx\.architecture\.json/);
        expect(parsed).not.toHaveProperty('violations');
        expect(archEngine.checkViolations).not.toHaveBeenCalled();
    });

    it('runs the heuristic policies when asked, and labels their findings as heuristic', async () => {
        const { deps } = withArch(null, false);
        const parsed = JSON.parse((await executeTool('check_architecture_violations', { include_heuristic: true }, deps)).content[0].text);
        expect(parsed).toMatchObject({ declared: false, heuristic: true });
        expect(parsed.violations).toHaveLength(1);
    });

    it('checks a declared architecture (cynapx.architecture.json or arch-rules.json) as before', async () => {
        for (const [intent, rules] of [[{ layers: [], rules: [] }, false], [null, true]] as const) {
            const { deps } = withArch(intent, rules);
            const parsed = JSON.parse((await executeTool('check_architecture_violations', {}, deps)).content[0].text);
            expect(parsed.declared).toBe(true);
            expect(parsed.violations).toHaveLength(1);
            expect(parsed).not.toHaveProperty('heuristic');
        }
    });
});

// ---------------------------------------------------------------------------
// get_setup_context — embeddings field
// ---------------------------------------------------------------------------

describe('executeTool: get_setup_context', () => {
    it('includes an embeddings field in the response when context exists', async () => {
        const deps = makeDeps();
        const result = await executeTool('get_setup_context', {}, deps);
        expect(result.isError).toBeUndefined();
        const parsed = JSON.parse(result.content[0].text);
        expect(parsed).toHaveProperty('embeddings');
    });

    it('answers before any project is registered, when there is no context to read', async () => {
        // The real server's getContext throws in that state (see McpServer.getContext).
        const deps = makeDeps({
            getContext: vi.fn().mockImplementation(() => { throw new Error('No active project in workspace.'); }),
            getIsInitialized: vi.fn().mockReturnValue(false),
        } as any);
        const result = await executeTool('get_setup_context', {}, deps);
        expect(result.isError).toBeUndefined();
        const parsed = JSON.parse(result.content[0].text);
        expect(parsed.status).toBe('INITIALIZATION_REQUIRED');
        expect(parsed.embeddings).toBe('disabled');
    });

    // S-7 (TASK-020): PENDING — no active project, but the host is already marked ready.
    it('reports INITIALIZATION_REQUIRED in PENDING even though getIsInitialized() is true', async () => {
        const deps = makeDeps({
            getContext: vi.fn().mockImplementation(() => { throw new Error('No active project in workspace.'); }),
            getIsInitialized: vi.fn().mockReturnValue(true),
        } as any);
        const result = await executeTool('get_setup_context', {}, deps);
        expect(result.isError).toBeUndefined();
        expect(JSON.parse(result.content[0].text).status).toBe('INITIALIZATION_REQUIRED');
    });

    it('reports ALREADY_INITIALIZED and the embeddings state when a project is active', async () => {
        const deps = makeDeps({
            getContext: vi.fn().mockReturnValue({ updatePipeline: { embeddingsAvailable: true } }),
            getIsInitialized: vi.fn().mockReturnValue(false),
        } as any);
        const parsed = JSON.parse((await executeTool('get_setup_context', {}, deps)).content[0].text);
        expect(parsed.status).toBe('ALREADY_INITIALIZED');
        expect(parsed.embeddings).toBe('enabled');
    });
});

// ---------------------------------------------------------------------------
// Phase 18-1 (M-1 v15): dispatcher-level coverage for the 6 tools that were
// previously exercised only by scripts/integration-test.js (not run in CI).
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// export_graph — pure branching (no-context guard, json/graphml/dot formats,
// unknown-format error). Priority 1 per the plan.
// ---------------------------------------------------------------------------

describe('executeTool: export_graph', () => {
    it('returns isError when context is missing', async () => {
        const deps = makeDeps({ getContext: vi.fn().mockReturnValue(null) });
        const result = await executeTool('export_graph', {}, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/No active project/i);
    });

    it('defaults to json format and emits the graph-export skeleton', async () => {
        const deps = makeDeps();
        const result = await executeTool('export_graph', {}, deps);
        expect(result.isError).toBeUndefined();
        const text: string = result.content[0].text;
        expect(text).toContain('### Graph Export');
        expect(text).toContain('Nodes:');
        expect(text).toContain('Edges:');
        expect(text).toContain('```mermaid');
    });

    it('produces a GraphML document for format=graphml', async () => {
        const deps = makeDeps();
        const result = await executeTool('export_graph', { format: 'graphml' }, deps);
        expect(result.isError).toBeUndefined();
        const text: string = result.content[0].text;
        expect(text).toContain('<?xml');
        expect(text).toContain('<graphml');
        expect(text).toContain('<node');
        expect(text).toContain('<edge');
    });

    it('produces a DOT digraph for format=dot', async () => {
        const deps = makeDeps();
        const result = await executeTool('export_graph', { format: 'dot' }, deps);
        expect(result.isError).toBeUndefined();
        const text: string = result.content[0].text;
        expect(text).toContain('digraph G {');
        expect(text).toContain('->');
        expect(text).toContain('}');
    });

    it('returns isError for an unsupported format', async () => {
        const deps = makeDeps();
        const result = await executeTool('export_graph', { format: 'bogus' }, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/Supported: json, graphml, dot/);
    });
});

// ---------------------------------------------------------------------------
// search_symbols — empty-result and EngineNotReadyError branches.
// ---------------------------------------------------------------------------

describe('executeTool: search_symbols', () => {
    it('returns isError when query is missing (undefined)', async () => {
        const deps = makeDeps();
        const result = await executeTool('search_symbols', {}, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/non-empty string/i);
    });

    it('returns isError when query is a non-string (number)', async () => {
        const deps = makeDeps();
        const result = await executeTool('search_symbols', { query: 123 }, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/non-empty string/i);
    });

    it('returns isError when query is an empty string', async () => {
        const deps = makeDeps();
        const result = await executeTool('search_symbols', { query: '' }, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/non-empty string/i);
    });

    it('returns isError when query is whitespace only', async () => {
        const deps = makeDeps();
        const result = await executeTool('search_symbols', { query: '   ' }, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/non-empty string/i);
    });

    it('surfaces an error when every context is not ready (O-12)', async () => {
        // A context whose graphEngine is absent -> requireEngine throws
        // EngineNotReadyError, which search_symbols converts to isError.
        const deps = makeDeps({
            workspaceManager: {
                getAllContexts: vi.fn().mockReturnValue([{ projectPath: '/mock/project' }]),
            } as any,
        });
        const result = await executeTool('search_symbols', { query: 'foo' }, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/not ready|initializing/i);
    });

    // P9-5: structured output includes signature/docstring/tags/fan_in, not
    // just qname/type/file.
    it('emits rich structured fields (P9-5)', async () => {
        const node = {
            qualified_name: 'pkg#Foo.bar',
            symbol_type: 'method',
            file_path: 'src/foo.ts',
            signature: 'bar(): void',
            docstring: 'Does a thing.',
            tags: ['public'],
            fan_in: 5,
        };
        const ctx = {
            projectPath: '/mock/project',
            graphEngine: {
                nodeRepo: { searchSymbols: vi.fn().mockReturnValue([node]) },
            },
        };
        const deps = makeDeps({
            workspaceManager: {
                getAllContexts: vi.fn().mockReturnValue([ctx]),
            } as any,
        });
        const result = await executeTool('search_symbols', { query: 'bar' }, deps);
        expect(result.isError).toBeUndefined();
        const parsed = JSON.parse(result.content[0].text);
        expect(parsed).toHaveLength(1);
        expect(parsed[0]).toEqual({
            qname: 'pkg#Foo.bar',
            type: 'method',
            file: 'src/foo.ts',
            signature: 'bar(): void',
            docstring_snippet: 'Does a thing.',
            tags: ['public'],
            fan_in: 5,
            // P9-4: single keyword-only hit -> positional confidence score of 1.
            score: 1,
        });
    });

    // -----------------------------------------------------------------------
    // P9-2: query-time embedding pass-through.
    // -----------------------------------------------------------------------

    // A context wired for the semantic path: keyword search returns nothing,
    // vectorRepo.search records its calls and yields one node id mapped back
    // through getNodeById.
    function makeSemanticCtx() {
        const vectorSearch = vi.fn().mockReturnValue([{ id: 7 }]);
        const node = { qualified_name: 'pkg#Foo.bar', symbol_type: 'method', file_path: 'src/foo.ts' };
        const ctx = {
            projectPath: '/mock/project',
            graphEngine: {
                nodeRepo: { searchSymbols: vi.fn().mockReturnValue([]) },
                getNodeById: vi.fn().mockReturnValue(node),
            },
            vectorRepo: { search: vectorSearch },
        };
        return { ctx, vectorSearch };
    }

    it('uses query_embedding directly and does NOT call embeddingProvider.generate (P9-2)', async () => {
        const { ctx, vectorSearch } = makeSemanticCtx();
        const deps = makeDeps({
            workspaceManager: { getAllContexts: vi.fn().mockReturnValue([ctx]) } as any,
        });
        const result = await executeTool('search_symbols', { query: 'bar', semantic: true, query_embedding: [0.1, 0.2, 0.3] }, deps);
        expect(result.isError).toBeUndefined();
        expect(deps.embeddingProvider.generate).not.toHaveBeenCalled();
        expect(vectorSearch).toHaveBeenCalledWith([0.1, 0.2, 0.3], 10);
    });

    it('triggers semantic search when query_embedding is provided without semantic: true (P9-2)', async () => {
        const { ctx, vectorSearch } = makeSemanticCtx();
        const deps = makeDeps({
            workspaceManager: { getAllContexts: vi.fn().mockReturnValue([ctx]) } as any,
        });
        const result = await executeTool('search_symbols', { query: 'bar', query_embedding: [0.5, 0.6] }, deps);
        expect(result.isError).toBeUndefined();
        expect(vectorSearch).toHaveBeenCalledOnce();
        expect(vectorSearch).toHaveBeenCalledWith([0.5, 0.6], 10);
        expect(deps.embeddingProvider.generate).not.toHaveBeenCalled();
    });

    it('falls back to server-side generation when semantic: true and no query_embedding (P9-2)', async () => {
        const { ctx, vectorSearch } = makeSemanticCtx();
        const deps = makeDeps({
            workspaceManager: { getAllContexts: vi.fn().mockReturnValue([ctx]) } as any,
        });
        await executeTool('search_symbols', { query: 'bar', semantic: true }, deps);
        expect(deps.embeddingProvider.generate).toHaveBeenCalledWith('bar', { task: 'query' });
        expect(vectorSearch).toHaveBeenCalledOnce();
    });

    it('returns isError for an empty query_embedding array (P9-2)', async () => {
        const deps = makeDeps();
        const result = await executeTool('search_symbols', { query: 'bar', query_embedding: [] }, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/query_embedding/i);
        expect(deps.embeddingProvider.generate).not.toHaveBeenCalled();
    });

    it('returns isError for a query_embedding with non-number elements (P9-2)', async () => {
        const deps = makeDeps();
        const result = await executeTool('search_symbols', { query: 'bar', query_embedding: [0.1, 'oops', 0.3] }, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/query_embedding/i);
    });

    it('returns isError for a non-array query_embedding (P9-2)', async () => {
        const deps = makeDeps();
        const result = await executeTool('search_symbols', { query: 'bar', query_embedding: 'not-an-array' }, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/query_embedding/i);
    });

    it('does keyword-only search (no embedding) when neither query_embedding nor semantic provided (P9-2)', async () => {
        const { ctx, vectorSearch } = makeSemanticCtx();
        const deps = makeDeps({
            workspaceManager: { getAllContexts: vi.fn().mockReturnValue([ctx]) } as any,
        });
        const result = await executeTool('search_symbols', { query: 'bar' }, deps);
        expect(result.isError).toBeUndefined();
        expect(deps.embeddingProvider.generate).not.toHaveBeenCalled();
        expect(vectorSearch).not.toHaveBeenCalled();
    });
});

// ---------------------------------------------------------------------------
// analyze_impact — arg validation and symbol-not-found branches.
// ---------------------------------------------------------------------------

describe('executeTool: analyze_impact', () => {
    it('returns isError for a missing/non-string qualified_name', async () => {
        const deps = makeDeps();
        const result = await executeTool('analyze_impact', {}, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/qualified_name/i);
    });

    it('returns isError when the symbol is not found', async () => {
        // Default mock: getNodeByQualifiedName -> null
        const deps = makeDeps();
        const result = await executeTool('analyze_impact', { qualified_name: '/src/a.ts#A' }, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/not found/i);
    });
});

// ---------------------------------------------------------------------------
// get_callers — arg validation and symbol-not-found branches.
// ---------------------------------------------------------------------------

describe('executeTool: get_callers', () => {
    it('returns isError for a missing/non-string qualified_name', async () => {
        const deps = makeDeps();
        const result = await executeTool('get_callers', {}, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/qualified_name/i);
    });

    it('returns isError when the symbol is not found', async () => {
        const deps = makeDeps();
        const result = await executeTool('get_callers', { qualified_name: '/src/a.ts#A' }, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/not found/i);
    });
});

// ---------------------------------------------------------------------------
// get_callees — arg validation and symbol-not-found branches.
// ---------------------------------------------------------------------------

describe('executeTool: get_callees', () => {
    it('returns isError for a missing/non-string qualified_name', async () => {
        const deps = makeDeps();
        const result = await executeTool('get_callees', {}, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/qualified_name/i);
    });

    it('returns isError when the symbol is not found', async () => {
        const deps = makeDeps();
        const result = await executeTool('get_callees', { qualified_name: '/src/a.ts#A' }, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/not found/i);
    });
});

// ---------------------------------------------------------------------------
// get_remediation_strategy — required-argument guards.
// ---------------------------------------------------------------------------

describe('executeTool: get_remediation_strategy', () => {
    it('returns isError when the violation argument is missing', async () => {
        const deps = makeDeps();
        const result = await executeTool('get_remediation_strategy', {}, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/violation/i);
    });

    it('returns isError when the violation object lacks source/target', async () => {
        const deps = makeDeps();
        const result = await executeTool('get_remediation_strategy', { violation: {} }, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/source.*target|required/i);
    });
});


// ---------------------------------------------------------------------------
// Helper to build deps whose graphEngine.nodeRepo.getDb() returns a custom db
// ---------------------------------------------------------------------------

function makeDepsWithDb(db: any, graphOverrides: any = {}) {
    const mockGraphEngine = {
        getNodeByQualifiedName: vi.fn().mockReturnValue(null),
        nodeRepo: { getDb: vi.fn().mockReturnValue(db) },
        ...graphOverrides,
    };
    return makeDeps({
        getContext: vi.fn().mockReturnValue({
            graphEngine: mockGraphEngine,
            projectPath: '/mock/project',
            securityProvider: null,
        }),
    });
}

// ---------------------------------------------------------------------------
// get_recent_changes (P4)
// ---------------------------------------------------------------------------

describe('executeTool: get_recent_changes', () => {
    it('returns isError when context is missing', async () => {
        const deps = makeDeps({ getContext: vi.fn().mockReturnValue(null) });
        const result = await executeTool('get_recent_changes', {}, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/No active project/i);
    });

    it('reports no changes when no history rows exist', async () => {
        const db = { prepare: vi.fn().mockReturnValue({ all: vi.fn().mockReturnValue([]) }) };
        const result = await executeTool('get_recent_changes', {}, makeDepsWithDb(db));
        expect(result.isError).toBeUndefined();
        expect(result.content[0].text).toMatch(/No recent changes/i);
    });

    it('groups commits by hash and lists changed symbols, sorted by date desc', async () => {
        const rows = [
            {
                qualified_name: 'src/a.ts#foo', symbol_type: 'function', language: 'ts', file_path: 'src/a.ts',
                history: JSON.stringify([{ hash: 'abc1234def', message: 'fix bug', author: 'Alice', date: '2026-06-15T10:00:00' }]),
            },
            {
                qualified_name: 'src/a.ts#Bar', symbol_type: 'class', language: 'ts', file_path: 'src/a.ts',
                history: JSON.stringify([
                    { hash: 'abc1234def', message: 'fix bug', author: 'Alice', date: '2026-06-15T10:00:00' },
                    { hash: 'old9999', message: 'old change', author: 'Bob', date: '2026-06-01T10:00:00' },
                ]),
            },
        ];
        const db = { prepare: vi.fn().mockReturnValue({ all: vi.fn().mockReturnValue(rows) }) };
        const result = await executeTool('get_recent_changes', {}, makeDepsWithDb(db));
        expect(result.isError).toBeUndefined();
        const text = result.content[0].text;
        expect(text).toMatch(/abc1234/);
        expect(text).toMatch(/fix bug/);
        expect(text).toMatch(/src\/a\.ts#foo/);
        expect(text).toMatch(/src\/a\.ts#Bar/);
        // Newest commit appears before the older one
        expect(text.indexOf('abc1234')).toBeLessThan(text.indexOf('old9999'));
    });

    it('filters out commits older than since_days', async () => {
        const recent = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString();
        const old = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000).toISOString();
        const rows = [{
            qualified_name: 'src/a.ts#foo', symbol_type: 'function', language: 'ts', file_path: 'src/a.ts',
            history: JSON.stringify([
                { hash: 'recent1', message: 'recent', author: 'A', date: recent },
                { hash: 'ancient1', message: 'ancient', author: 'B', date: old },
            ]),
        }];
        const db = { prepare: vi.fn().mockReturnValue({ all: vi.fn().mockReturnValue(rows) }) };
        const result = await executeTool('get_recent_changes', { since_days: 7 }, makeDepsWithDb(db));
        expect(result.content[0].text).toMatch(/recent1/);
        expect(result.content[0].text).not.toMatch(/ancient1/);
    });
});

// ---------------------------------------------------------------------------
// get_symbol_history (P4)
// ---------------------------------------------------------------------------

describe('executeTool: get_symbol_history', () => {
    it('returns isError when qualified_name is missing', async () => {
        const result = await executeTool('get_symbol_history', {}, makeDeps());
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/qualified_name/i);
    });

    it('returns isError when symbol not found', async () => {
        const deps = makeDepsWithDb({}, { getNodeByQualifiedName: vi.fn().mockReturnValue(null) });
        const result = await executeTool('get_symbol_history', { qualified_name: 'x#y' }, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/Symbol not found/i);
    });

    it('prompts to backfill when history is empty', async () => {
        const node = { qualified_name: 'src/a.ts#foo', history: [] };
        const deps = makeDepsWithDb({}, { getNodeByQualifiedName: vi.fn().mockReturnValue(node) });
        const result = await executeTool('get_symbol_history', { qualified_name: 'src/a.ts#foo' }, deps);
        expect(result.isError).toBeUndefined();
        expect(result.content[0].text).toMatch(/No history recorded/i);
    });

    it('formats the recorded history of the file when git cannot be asked', async () => {
        const node = {
            qualified_name: 'src/a.ts#foo',
            history: [
                { hash: 'abc1234def', message: 'fix expiry', author: 'Alice', date: '2026-06-15T10:00:00' },
                { hash: 'xyz9876', message: 'initial', author: 'Bob', date: '2026-06-01T09:00:00' },
            ],
        };
        const deps = makeDepsWithDb({}, { getNodeByQualifiedName: vi.fn().mockReturnValue(node) });
        const result = await executeTool('get_symbol_history', { qualified_name: 'src/a.ts#foo' }, deps);
        const text = result.content[0].text;
        expect(text).toMatch(/abc1234/);
        expect(text).toMatch(/latest commits of its file/); // no git here: not claimed for the symbol
        expect(text).toMatch(/Most recent change: "fix expiry"/);
    });
});

// ---------------------------------------------------------------------------
// add_annotation (P5)
// ---------------------------------------------------------------------------

describe('executeTool: add_annotation', () => {
    it('rejects missing qualified_name', async () => {
        const result = await executeTool('add_annotation', { kind: 'decision', body: 'x' }, makeDeps());
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/qualified_name/i);
    });

    it('rejects invalid kind', async () => {
        const db = { prepare: vi.fn() };
        const result = await executeTool('add_annotation', { qualified_name: 'a#b', kind: 'bogus', body: 'x' }, makeDepsWithDb(db));
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/kind must be one of/i);
    });

    it('rejects empty body', async () => {
        const db = { prepare: vi.fn() };
        const result = await executeTool('add_annotation', { qualified_name: 'a#b', kind: 'todo', body: '  ' }, makeDepsWithDb(db));
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/body must be/i);
    });

    it('returns error when the symbol does not exist', async () => {
        const db = { prepare: vi.fn().mockReturnValue({ get: vi.fn().mockReturnValue(undefined), run: vi.fn() }) };
        const result = await executeTool('add_annotation', { qualified_name: 'missing#x', kind: 'todo', body: 'do it' }, makeDepsWithDb(db));
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/Symbol not found: missing#x.*not saved/i);
    });

    it('inserts the annotation and returns a preview on success', async () => {
        const runMock = vi.fn();
        const db = {
            prepare: vi.fn().mockReturnValueOnce({ run: runMock }), // insert
        };
        const graph = { getNodeByQualifiedName: vi.fn().mockReturnValue({ id: 1, qualified_name: 'a#b' }) };
        const result = await executeTool('add_annotation', { qualified_name: 'a#b', kind: 'gotcha', body: 'retry limit is 3 not 5' }, makeDepsWithDb(db, graph));
        expect(result.isError).toBeUndefined();
        expect(runMock).toHaveBeenCalledWith('a#b', 'gotcha', 'retry limit is 3 not 5', 'agent');
        expect(result.content[0].text).toMatch(/Annotation added to `a#b`: \[gotcha\]/);
    });
});

// ---------------------------------------------------------------------------
// get_annotations (P5)
// ---------------------------------------------------------------------------

describe('executeTool: get_annotations', () => {
    it('reports none found when empty', async () => {
        const db = { prepare: vi.fn().mockReturnValue({ all: vi.fn().mockReturnValue([]) }) };
        const result = await executeTool('get_annotations', { qualified_name: 'a#b' }, makeDepsWithDb(db));
        expect(result.isError).toBeUndefined();
        expect(result.content[0].text).toMatch(/No annotations found/i);
    });

    it('rejects an invalid kind filter', async () => {
        const db = { prepare: vi.fn() };
        const result = await executeTool('get_annotations', { kind: 'bogus' }, makeDepsWithDb(db));
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/kind must be one of/i);
    });

    it('formats annotations for a symbol', async () => {
        const rows = [
            { id: 2, node_qname: 'a#b', kind: 'decision', body: 'stay sync', author: 'agent', created_at: 1750000000, commit_hash: null },
            { id: 1, node_qname: 'a#b', kind: 'gotcha', body: 'limit is 3', author: 'agent', created_at: 1749000000, commit_hash: null },
        ];
        const db = { prepare: vi.fn().mockReturnValue({ all: vi.fn().mockReturnValue(rows) }) };
        const result = await executeTool('get_annotations', { qualified_name: 'a#b' }, makeDepsWithDb(db));
        const text = result.content[0].text;
        expect(text).toMatch(/Annotations for `a#b`/);
        expect(text).toMatch(/\[decision\] by agent/);
        expect(text).toMatch(/stay sync/);
    });

    it('builds an unfiltered query when no qualified_name is given', async () => {
        const allMock = vi.fn().mockReturnValue([]);
        const prepareMock = vi.fn().mockReturnValue({ all: allMock });
        const db = { prepare: prepareMock };
        await executeTool('get_annotations', {}, makeDepsWithDb(db));
        const sql = prepareMock.mock.calls[0][0];
        expect(sql).not.toMatch(/WHERE/);
        expect(sql).toMatch(/ORDER BY created_at DESC/);
    });
});
