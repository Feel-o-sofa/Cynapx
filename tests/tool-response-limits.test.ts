/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 *
 * G10: Bounded responses with deterministic ordering and truncation notices for
 * get_callers, get_callees, analyze_impact, and check_architecture_violations.
 */
import { describe, it, expect, vi } from 'vitest';
import { executeTool, ToolDeps } from '../src/server/tool-dispatcher';
import { NullEmbeddingProvider } from '../src/indexer/embedding-manager';

function makeDeps(ctx: any): ToolDeps {
    return {
        waitUntilReady: async () => {},
        getContext: () => ctx,
        isTerminal: () => false,
        getTerminalCoordinator: () => undefined,
        embeddingProvider: new NullEmbeddingProvider(),
        workspaceManager: { getAllContexts: () => [ctx], getActiveContext: () => ctx } as any,
        callerCwd: '/proj',
        visibleContexts: () => [ctx],
        remediationEngine: {} as any,
        onInitialize: async () => {},
        onPurge: async () => {},
        markReady: () => {},
        getIsInitialized: () => true,
        setIsInitialized: () => {},
        toolProfile: 'full',
    };
}

describe('G10 — MCP tool response limits and truncation notices', () => {
    it('get_callers sorts stably by call site, counts dispatch callers in total, and appends notice only when truncated', async () => {
        const target = { id: 1, qualified_name: 'a.ts#Impl.run' };
        const iface = { id: 2, qualified_name: 'i.ts#Iface.run' };
        const graphEngine = {
            getNodeByQualifiedName: () => target,
            overriddenMethods: () => [iface],
            getIncomingEdgesWithCallerNames: (id: number) =>
                id === 1
                    ? [
                        { qualified_name: 'c.ts#c', call_site_line: 30 },
                        { qualified_name: 'a.ts#a', call_site_line: 20 },
                        { qualified_name: 'a.ts#a', call_site_line: 10 },
                    ]
                    : [{ qualified_name: 'b.ts#b', call_site_line: 5 }],
        };
        const deps = makeDeps({ graphEngine });

        const cut = await executeTool('get_callers', { qualified_name: target.qualified_name, limit: 2 }, deps);
        expect(cut.content).toHaveLength(2);
        expect(JSON.parse(cut.content[0].text)).toEqual([
            { qname: 'a.ts#a', line: 10 },
            { qname: 'a.ts#a', line: 20 },
        ]);
        expect(cut.content[1].text).toContain('Showing 2 of 4 callers');

        const full = await executeTool('get_callers', { qualified_name: target.qualified_name, limit: 10 }, deps);
        expect(full.content).toHaveLength(1);
        expect(JSON.parse(full.content[0].text)).toHaveLength(4);
    });

    it('get_callees sorts stably and appends truncation notice only when truncated', async () => {
        const target = { id: 1, qualified_name: 'a.ts#main' };
        const graphEngine = {
            getNodeByQualifiedName: () => target,
            getOutgoingEdgesWithCalleeNames: () => [
                { qualified_name: 'z.ts#z', call_site_line: 20 },
                { qualified_name: 'b.ts#b', call_site_line: 5 },
                { qualified_name: 'a.ts#a', call_site_line: 5 },
            ],
        };
        const deps = makeDeps({ graphEngine });

        const cut = await executeTool('get_callees', { qualified_name: target.qualified_name, limit: 2 }, deps);
        expect(cut.content).toHaveLength(2);
        expect(JSON.parse(cut.content[0].text)).toEqual([
            { qname: 'a.ts#a', line: 5 },
            { qname: 'b.ts#b', line: 5 },
        ]);
        expect(cut.content[1].text).toContain('Showing 2 of 3 callees');

        const full = await executeTool('get_callees', { qualified_name: target.qualified_name }, deps);
        expect(full.content).toHaveLength(1);
    });

    it('analyze_impact orders nearest first then highest fan_in, and appends notice when truncated', async () => {
        const target = { id: 1, qualified_name: 'a.ts#core', fan_in: 10 };
        const lowFan = { id: 2, qualified_name: 'b.ts#low', fan_in: 1 };
        const highFan = { id: 3, qualified_name: 'c.ts#high', fan_in: 50 };
        const farNode = { id: 4, qualified_name: 'd.ts#far', fan_in: 999 };
        const byId = new Map([[1, target], [2, lowFan], [3, highFan], [4, farNode]]);
        const graphEngine = {
            getNodeByQualifiedName: () => target,
            getNodeById: (id: number) => byId.get(id),
            traverse: () => [
                { node: target, distance: 0, path: [{ nodeId: 1 }] },
                { node: lowFan, distance: 1, path: [{ nodeId: 1 }, { nodeId: 2 }] },
                { node: highFan, distance: 1, path: [{ nodeId: 1 }, { nodeId: 3 }] },
                { node: farNode, distance: 2, path: [{ nodeId: 1 }, { nodeId: 2 }, { nodeId: 4 }] },
            ],
        };
        const deps = makeDeps({ graphEngine });

        const cut = await executeTool('analyze_impact', { qualified_name: target.qualified_name, limit: 2 }, deps);
        expect(cut.content).toHaveLength(2);
        const rows = JSON.parse(cut.content[0].text);
        expect(rows.map((r: any) => r.node)).toEqual(['c.ts#high', 'b.ts#low']);
        expect(cut.content[1].text).toContain('Showing 2 of 3 impacted symbols');
    });

    it('check_architecture_violations puts declared rules before heuristics and includes per-policy counts when truncated', async () => {
        const mk = (policyId: string, i: number) => ({
            policyId,
            description: `desc ${i}`,
            source: { qualified_name: `s${i}` },
            target: { qualified_name: `t${i}` },
            edge: { edge_type: 'calls' },
        });
        const archEngine = {
            getIntent: () => ({ layers: [] }),
            hasCustomRules: true,
            loadErrors: [],
            unmatchedRules: () => [],
            checkViolations: vi.fn().mockResolvedValue([
                mk('layer-hierarchy', 1),
                mk('layer-hierarchy', 2),
                mk('custom:no-db-in-api', 3),
                mk('circular-dependency', 4),
            ]),
        };
        const deps = makeDeps({ archEngine });

        const cut = await executeTool('check_architecture_violations', { limit: 2 }, deps);
        expect(cut.content).toHaveLength(2);
        const parsed = JSON.parse(cut.content[0].text);
        expect(parsed.violations).toHaveLength(2);
        expect(parsed.violations[0].policyId).toBe('custom:no-db-in-api');
        expect(cut.content[1].text).toContain('Showing 2 of 4 violations');
        expect(cut.content[1].text).toContain('custom:no-db-in-api: 1');
        expect(cut.content[1].text).toContain('layer-hierarchy: 2');
        expect(cut.content[1].text).toContain('circular-dependency: 1');
    });

    it('rejects non-positive or non-integer limit', async () => {
        const deps = makeDeps({ graphEngine: {}, archEngine: {} });
        for (const [tool, args] of [
            ['get_callers', { qualified_name: 'a#f', limit: 0 }],
            ['get_callees', { qualified_name: 'a#f', limit: -1 }],
            ['analyze_impact', { qualified_name: 'a#f', limit: 1.5 }],
            ['check_architecture_violations', { limit: 0 }],
            ['get_annotations', { limit: 0 }],
            ['get_recent_changes', { limit: -3 }],
        ] as const) {
            const res = await executeTool(tool, args, deps);
            expect(res.isError).toBe(true);
            expect(res.content[0].text).toContain('limit');
        }
    });
});
