/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 *
 * The declared architecture through the tools: what the files at the project
 * root say now is what is checked, and a rule that checks nothing says so.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseManager } from '../src/db/database';
import { NodeRepository } from '../src/db/node-repository';
import { EdgeRepository } from '../src/db/edge-repository';
import { GraphEngine } from '../src/graph/graph-engine';
import { ArchitectureEngine } from '../src/graph/architecture-engine';
import { layerMatcher, projectRelative } from '../src/graph/architecture-layers';
import { executeTool } from '../src/server/tool-dispatcher';

let root: string;
let manager: DatabaseManager;
let graph: GraphEngine;
let engine: ArchitectureEngine;

const forbid = (from: string, to: string, name = 'r') => ({ name, from, to, allowed: false });
const intent = (rules: object[], layers: object[] = []) => ({ layers, rules, responsibilities: {} });
const declare = (content: object | string, file = 'cynapx.architecture.json') =>
    fs.writeFileSync(path.join(root, file), typeof content === 'string' ? content : JSON.stringify(content));

async function run(tool: string, args: object = {}) {
    const ctx: any = { graphEngine: graph, archEngine: engine, projectPath: root };
    return executeTool(tool, args, {
        waitUntilReady: async () => {}, getContext: () => ctx, isTerminal: () => false,
        getTerminalCoordinator: () => undefined, workspaceManager: { getAllContexts: () => [ctx] },
    } as any);
}
const check = async () => JSON.parse((await run('check_architecture_violations')).content[0].text);
const found = async () => (await check()).violations.filter((v: any) => v.policyId.startsWith('custom:')).length;
const architecture = async () => (await run('get_architecture')).content[0].text as string;

beforeEach(() => {
    // The folder above the project is named like a layer: it must not count.
    root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-arch-')), 'api', 'project');
    fs.mkdirSync(root, { recursive: true });
    manager = new DatabaseManager(':memory:');
    const nodes = new NodeRepository(manager.getDb());
    const edges = new EdgeRepository(manager.getDb());
    const node = (file: string) => nodes.createNode({
        qualified_name: `${file}#f`, symbol_type: 'function', language: 'typescript', file_path: path.join(root, file),
        start_line: 1, end_line: 2, visibility: 'public', is_generated: false, last_updated_commit: 'c', version: 1,
    } as any);
    const [repo, http, util] = ['src/persistence/repo.ts', 'src/http/handler.ts', 'src/util/text.ts'].map(node);
    edges.createEdge({ from_id: repo, to_id: http, edge_type: 'calls', dynamic: false } as any);
    edges.createEdge({ from_id: util, to_id: repo, edge_type: 'calls', dynamic: false } as any);
    graph = new GraphEngine(nodes, edges);
    engine = new ArchitectureEngine(graph, root);
});
afterEach(() => {
    manager.dispose();
    fs.rmSync(path.dirname(path.dirname(root)), { recursive: true, force: true });
});

describe('declared architecture: rules follow the files', () => {
    it('counts an edited, added and deleted file without a restart', async () => {
        expect((await check()).status).toBe('NO_DECLARED_ARCHITECTURE');
        declare(intent([forbid('persistence', 'http')]));
        expect(await found()).toBe(1);
        declare(intent([{ ...forbid('persistence', 'http'), allowed: true }]));
        expect(await found()).toBe(0);
        declare(intent([forbid('persistence', 'http')]));
        expect(await found()).toBe(1);
        fs.rmSync(path.join(root, 'cynapx.architecture.json'));
        expect((await check()).status).toBe('NO_DECLARED_ARCHITECTURE');
        expect(await architecture()).toContain('No declared architecture intent');
    });

    it('does not bring back a deleted declaration after a restart', async () => {
        declare(intent([forbid('persistence', 'http')]));
        expect(await found()).toBe(1);
        fs.rmSync(path.join(root, 'cynapx.architecture.json'));
        engine = new ArchitectureEngine(graph, root);
        expect(engine.getIntent()).toBeNull();
        expect(manager.getDb().prepare('SELECT count(*) AS n FROM architecture_intent').get()).toEqual({ n: 0 });
    });

    it('reports a broken file as an error, not as a healthy or missing declaration', async () => {
        declare(intent([forbid('persistence', 'http')]));
        expect(await found()).toBe(1);
        declare('{ "layers": [');
        for (const tool of ['check_architecture_violations', 'get_architecture']) {
            const result = await run(tool);
            expect(result.isError).toBe(true);
            expect(result.content[0].text).toMatch(/could not be read[\s\S]*invalid JSON/);
        }
        declare(intent([forbid('persistence', 'http')]));
        expect(await found()).toBe(1);
        expect(engine.loadErrors).toEqual([]);
    });

    it('still checks one file when the other is broken, and says so', async () => {
        declare(intent([forbid('persistence', 'http')]));
        declare('[null]', 'arch-rules.json');
        const result = await check();
        expect(result.violations.some((v: any) => v.policyId === 'custom:r')).toBe(true);
        expect(result.loadErrors[0]).toContain('arch-rules.json');
        expect(await architecture()).toContain('Not loaded: arch-rules.json');
    });

    it('checks the rule it shows when both files have one of that name, and the older file\'s other rules', async () => {
        declare([{ ...forbid('persistence', 'http'), allowed: true }, forbid('util', 'persistence', 'old')], 'arch-rules.json');
        declare(intent([forbid('persistence', 'http')]));
        expect((await check()).violations.map((v: any) => v.policyId).filter((id: string) => id.startsWith('custom:')).sort()).toEqual(['custom:old', 'custom:r']);
        expect(await architecture()).toContain('**r** — violated (1 violation(s))');
    });

    it('accepts a file with a byte order mark', async () => {
        declare('\uFEFF' + JSON.stringify(intent([forbid('persistence', 'http')])));
        expect(await found()).toBe(1);
    });
});

describe('declared architecture: which files a rule means', () => {
    const layers = (data: string, api: string) => [{ name: 'data', pathPattern: data }, { name: 'api', pathPattern: api }];

    it.each([
        ['src/persistence/', 'src/http/'],
        ['^src/persistence/', '^src/http/.*\\.ts$'],
        ['src/persistence/**', '**/http/**'],
        ['src/persist*/*.ts', 'src/{http,rest}'],
    ])('finds the files of a layer by its pathPattern: %s, %s', async (data, api) => {
        declare(intent([forbid('data', 'api')], layers(data, api)));
        expect(await found()).toBe(1);
        expect(await architecture()).toContain('**r** — violated');
    });

    it.each(['dynamic_calls', 'inherits', 'implements', 'implements_trait', 'depends_on', 'reads', 'writes'])('counts a dependency by %s', async type => {
        manager.getDb().prepare('UPDATE edges SET edge_type = ?').run(type);
        declare(intent([forbid('persistence', 'http')]));
        expect(await found()).toBe(1);
        expect(await architecture()).toContain('**r** — violated');
    });

    it('takes the layer, not a folder that happens to have its name', async () => {
        declare(intent([forbid('persistence', 'http')], [{ name: 'persistence', pathPattern: '^src/util/' }]));
        expect(await found()).toBe(0);
    });

    it('does not take a folder above the project for a layer', async () => {
        declare(intent([forbid('util', 'api')]));
        expect(await found()).toBe(0);
    });

    it('does not call a rule healthy that no file can break', async () => {
        declare(intent([forbid('data', 'http')], layers('src/databse/', 'src/http/')));
        const result = await check();
        expect(result.unmatchedRules).toEqual([{ rule: 'r', reason: expect.stringContaining("'data'") }]);
        const text = await architecture();
        expect(text).toContain('**r** — unmatched (no indexed file belongs to `data`');
        expect(text).not.toContain('**r** — healthy');
    });

    it('calls a kept rule healthy', async () => {
        declare(intent([forbid('http', 'util')]));
        expect((await check()).unmatchedRules).toBeUndefined();
        expect(await architecture()).toContain('**r** — healthy (0 violation(s))');
    });

    it('reads patterns as a regular expression or a glob', () => {
        const matches = (pattern: string, file: string) => layerMatcher(pattern)(file);
        expect(matches('src/api/**', 'src/api/v1/a.ts')).toBe(true);
        expect(matches('src/api/**', 'lib/src/api/a.ts')).toBe(false);
        expect(matches('**/*.ts', 'a.ts')).toBe(true);
        expect(matches('src/*/api', 'src/shop/api/a.ts')).toBe(true);
        expect(matches('src/*/api', 'src/shop/cart/api/a.ts')).toBe(false);
        expect(matches('src/*.ts', 'src/deep/a.ts')).toBe(false);
        expect(matches('(^|/)api/', 'src/api/a.ts')).toBe(true);
        expect(matches('src/[api', 'src/[api/a.ts')).toBe(true);
        expect(matches('^v\\d{1,2}/', 'v12/a.ts')).toBe(true);
        expect(matches('src/api/.*\\.ts', 'src/api/v1/a.ts')).toBe(true);
        expect(matches('src/repo*.ts', 'src/repository.ts')).toBe(true);
        expect(matches('src/persist*', 'src/persis/a.ts')).toBe(false);
        expect(matches('./src/api/', 'src/api/a.ts')).toBe(true);
        expect(matches('./src/api/**', 'src/api/a.ts')).toBe(true);
        expect(matches('src/{api,core/*}', 'src/api/a.ts')).toBe(true);
        expect(matches('src/{api,core/*}', 'src/core/a.ts')).toBe(true);
        expect(matches('src/{a,{b,c}}/x', 'src/c/x/a.ts')).toBe(true);
        expect(matches('src/v[12]/*.ts', 'src/v1/a.ts')).toBe(true);
        expect(matches('src/v[!12]/*.ts', 'src/v1/a.ts')).toBe(false);
        expect(matches('src/[id]/*.ts', 'src/[id]/a.ts')).toBe(true);
    });

    it('makes paths relative to the project only inside it', () => {
        expect(projectRelative('/p/app/src/a.ts', '/p/app/')).toBe('src/a.ts');
        expect(projectRelative('/p/app2/src/a.ts', '/p/app')).toBe('/p/app2/src/a.ts');
        expect(projectRelative('src\\a.ts', undefined)).toBe('src/a.ts');
    });
});
