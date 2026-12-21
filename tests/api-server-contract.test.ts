/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 *
 * G4: REST API contract alignment with OpenAPI spec and MCP tools.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import * as http from 'http';
import Database from 'better-sqlite3';
import { ApiServer } from '../src/server/api-server';
import { openApiSpec } from '../src/server/openapi';
import { NodeRepository } from '../src/db/node-repository';

const TEST_TOKEN = 'g4-contract-test-token';
const AUTH = `Bearer ${TEST_TOKEN}`;

const openServers: http.Server[] = [];
const openApis: any[] = [];

function makeServer(mcpServer?: unknown): http.Server {
    const api = new ApiServer() as any;
    if (mcpServer) api.setMcpServer(mcpServer);
    const server = api.start(0, '127.0.0.1') as http.Server;
    openServers.push(server);
    openApis.push(api);
    return server;
}

function fakeMcpServer(ctx: unknown) {
    return {
        workspaceManager: { getActiveContext: () => ctx },
        createSdkServerForSession: () => ({ connect: async () => {}, close: async () => {} }),
    } as any;
}

beforeAll(() => { process.env.KNOWLEDGE_TOOL_TOKEN = TEST_TOKEN; });
afterAll(() => { delete process.env.KNOWLEDGE_TOOL_TOKEN; });

afterEach(async () => {
    for (const api of openApis.splice(0)) {
        try { api.stopSessionSweeper(); } catch { /* ignore */ }
    }
    for (const server of openServers.splice(0)) {
        await new Promise<void>((res) => server.close(() => res()));
    }
});

describe('G4 — REST API 503 NOT_INITIALIZED when pending', () => {
    it('returns 503 NOT_INITIALIZED instead of 500 when no project is initialized', async () => {
        const server = makeServer(fakeMcpServer(undefined));
        for (const [route, body] of [
            ['/api/symbol/get', { qualified_name: 'a#f' }],
            ['/api/graph/callers', { symbol: { qualified_name: 'a#f' } }],
            ['/api/graph/callees', { symbol: { qualified_name: 'a#f' } }],
            ['/api/search/symbols', { query: 'foo' }],
            ['/api/graph/export', {}],
        ] as const) {
            const res = await request(server).post(route).set('Authorization', AUTH).send(body);
            expect(res.status).toBe(503);
            expect(res.body.error_code).toBe('NOT_INITIALIZED');
        }
    });

    it('returns 503 NOT_INITIALIZED when context is mounted without graphEngine/dbManager', async () => {
        const server = makeServer(fakeMcpServer({ projectPath: '/tmp/p', projectHash: 'abc' }));
        const res = await request(server)
            .post('/api/analysis/hotspots')
            .set('Authorization', AUTH)
            .send({ metric: 'loc' });
        expect(res.status).toBe(503);
        expect(res.body.error_code).toBe('NOT_INITIALIZED');
    });
});

describe('G4 — REST API bounds, hotspots limit, impact dispatch, export formats', () => {
    it('honours limit on /api/analysis/hotspots and clamps limit > 200', async () => {
        const db = new Database(':memory:');
        db.exec(`
            CREATE TABLE nodes (
                id INTEGER PRIMARY KEY, qualified_name TEXT, symbol_type TEXT, file_path TEXT,
                start_line INTEGER, end_line INTEGER, loc INTEGER, cyclomatic INTEGER,
                fan_in INTEGER, fan_out INTEGER, last_updated_commit TEXT
            );
        `);
        const ins = db.prepare(`INSERT INTO nodes VALUES (?, ?, 'function', 'a.ts', 1, 5, ?, 1, 0, 0, 'c')`);
        for (let i = 1; i <= 5; i++) ins.run(i, `a.ts#fn${i}`, i * 10);

        const ctx = {
            dbManager: { getDb: () => db },
            graphEngine: { nodeRepo: new NodeRepository(db) },
        };
        const server = makeServer(fakeMcpServer(ctx));

        const res = await request(server)
            .post('/api/analysis/hotspots')
            .set('Authorization', AUTH)
            .send({ metric: 'loc', limit: 2 });
        expect(res.status).toBe(200);
        expect(res.body.hotspots).toHaveLength(2);
        expect(res.body.hotspots[0].metric_value).toBe(50);

        const clamped = await request(server)
            .post('/api/analysis/hotspots')
            .set('Authorization', AUTH)
            .send({ metric: 'loc', limit: 500 });
        expect(clamped.status).toBe(200);
        expect(clamped.body.hotspots).toHaveLength(5);
        db.close();
    });

    it('clamps max_depth > 20 and search limit > 200, and filters callers/callees to call edges only', async () => {
        const target = { id: 1, qualified_name: 'a.ts#f', symbol_type: 'function', file_path: 'a.ts', start_line: 1, end_line: 2, loc: 1, cyclomatic: 1, fan_in: 0, fan_out: 0 };
        const traverse = vi.fn().mockReturnValue([]);
        const searchSymbols = vi.fn().mockReturnValue([]);
        const exportToMermaid = vi.fn().mockResolvedValue('graph LR');
        const ctx = { graphEngine: { getNodeByQualifiedName: () => target, traverse, exportToMermaid, nodeRepo: { searchSymbols } } };
        const server = makeServer(fakeMcpServer(ctx));

        expect((await request(server).post('/api/graph/callers').set('Authorization', AUTH)
            .send({ symbol: { qualified_name: 'a.ts#f' }, max_depth: 50 })).status).toBe(200);
        expect(traverse).toHaveBeenLastCalledWith(1, 'BFS', expect.objectContaining({
            direction: 'incoming', maxDepth: 20, edgeTypes: ['calls', 'dynamic_calls'],
        }));

        expect((await request(server).post('/api/graph/callees').set('Authorization', AUTH)
            .send({ symbol: { qualified_name: 'a.ts#f' }, max_depth: 50 })).status).toBe(200);
        expect(traverse).toHaveBeenLastCalledWith(1, 'BFS', expect.objectContaining({
            direction: 'outgoing', maxDepth: 20, edgeTypes: ['calls', 'dynamic_calls'],
        }));

        expect((await request(server).post('/api/graph/export').set('Authorization', AUTH)
            .send({ max_depth: 50 })).status).toBe(200);
        expect(exportToMermaid).toHaveBeenLastCalledWith(expect.objectContaining({ maxDepth: 20 }));

        expect((await request(server).post('/api/search/symbols').set('Authorization', AUTH)
            .send({ query: 'foo', limit: 500 })).status).toBe(200);
        expect(searchSymbols).toHaveBeenLastCalledWith('foo', 200);
    });

    it('/api/analysis/impact uses dispatch: true, excludes self, and sets via_dispatch', async () => {
        const target = { id: 1, qualified_name: 'a.ts#Impl.run', symbol_type: 'method', file_path: 'a.ts', start_line: 1, end_line: 2, loc: 1, cyclomatic: 1, fan_in: 1, fan_out: 0 };
        const caller = { id: 2, qualified_name: 'b.ts#main', symbol_type: 'function', file_path: 'b.ts', start_line: 1, end_line: 2, loc: 1, cyclomatic: 1, fan_in: 0, fan_out: 1 };
        const traverse = vi.fn().mockReturnValue([
            { node: target, distance: 0, path: [{ nodeId: 1 }] },
            { node: caller, distance: 1, path: [{ nodeId: 1 }, { nodeId: 2, edge: { edge_type: 'overrides', dynamic: true } }] },
        ]);
        const ctx = {
            graphEngine: {
                getNodeByQualifiedName: () => target,
                getNodeById: (id: number) => (id === 1 ? target : caller),
                traverse,
            },
        };
        const server = makeServer(fakeMcpServer(ctx));
        const res = await request(server)
            .post('/api/analysis/impact')
            .set('Authorization', AUTH)
            .send({ symbol: { qualified_name: target.qualified_name }, max_depth: 3 });

        expect(res.status).toBe(200);
        expect(traverse).toHaveBeenCalledWith(1, 'BFS', expect.objectContaining({ dispatch: true, maxDepth: 3 }));
        expect(res.body.affected_nodes).toHaveLength(1);
        expect(res.body.affected_nodes[0].node.symbol.qualified_name).toBe('b.ts#main');
        expect(res.body.affected_nodes[0].via_dispatch).toBe(true);
    });

    it('/api/graph/export supports graphml and dot formats, and rejects unknown format', async () => {
        const ctx = {
            graphEngine: {
                exportToMermaid: async () => 'graph LR',
                getGraphData: async () => ({
                    nodes: [
                        { id: 1, qualified_name: 'a.ts#A' },
                        { id: 2, qualified_name: 'b.ts#B' },
                    ],
                    edges: [{ from_id: 1, to_id: 2, edge_type: 'calls' }],
                }),
            },
        };
        const server = makeServer(fakeMcpServer(ctx));

        const gml = await request(server).post('/api/graph/export').set('Authorization', AUTH).send({ format: 'graphml' });
        expect(gml.status).toBe(200);
        expect(gml.body.format).toBe('graphml');
        expect(gml.body.content).toContain('<graphml');
        expect(gml.body.content).toContain('source="a.ts#A" target="b.ts#B"');

        const dot = await request(server).post('/api/graph/export').set('Authorization', AUTH).send({ format: 'dot' });
        expect(dot.status).toBe(200);
        expect(dot.body.format).toBe('dot');
        expect(dot.body.content).toContain('"a.ts#A" -> "b.ts#B"');

        const bad = await request(server).post('/api/graph/export').set('Authorization', AUTH).send({ format: 'yaml' });
        expect(bad.status).toBe(400);
    });

    it('includes message on 404 SYMBOL_NOT_FOUND responses matching OpenAPI ErrorResponse', async () => {
        const ctx = { graphEngine: { getNodeByQualifiedName: () => null } };
        const server = makeServer(fakeMcpServer(ctx));
        const res = await request(server).post('/api/graph/callers').set('Authorization', AUTH)
            .send({ symbol: { qualified_name: 'missing#fn' } });
        expect(res.status).toBe(404);
        expect(res.body).toMatchObject({ error_code: 'SYMBOL_NOT_FOUND', message: expect.any(String) });
    });

    it('OpenAPI spec matches updated schemas (hotspots limit, max_depth cap, export format, /mcp 429)', () => {
        const hotspotsProps = openApiSpec.paths['/api/analysis/hotspots'].post.requestBody.content['application/json'].schema.properties;
        expect(hotspotsProps.limit.maximum).toBe(200);
        const callersProps = openApiSpec.paths['/api/graph/callers'].post.requestBody.content['application/json'].schema.properties;
        expect(callersProps.max_depth.maximum).toBe(20);
        const exportProps = openApiSpec.paths['/api/graph/export'].post.requestBody.content['application/json'].schema.properties;
        expect(exportProps.format.enum).toEqual(['mermaid', 'graphml', 'dot']);
        expect(openApiSpec.paths['/mcp'].post.responses).toHaveProperty('429');
    });
});
