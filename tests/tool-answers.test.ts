/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 *
 * Answers an agent would act on: each of these once was wrong or misleading.
 * Real in-memory graph, called through executeTool.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseManager } from '../src/db/database';
import { NodeRepository } from '../src/db/node-repository';
import { EdgeRepository } from '../src/db/edge-repository';
import { GraphEngine } from '../src/graph/graph-engine';
import { ArchitectureEngine } from '../src/graph/architecture-engine';
import { RefactoringEngine } from '../src/graph/refactoring-engine';
import { executeTool } from '../src/server/tool-dispatcher';

const managers: DatabaseManager[] = [];
afterEach(() => { while (managers.length) managers.pop()!.dispose(); });

function setup(context: object = {}) {
    const manager = new DatabaseManager(':memory:');
    managers.push(manager);
    const db = manager.getDb();
    const nodeRepo = new NodeRepository(db);
    const edgeRepo = new EdgeRepository(db);
    const engine = new GraphEngine(nodeRepo, edgeRepo);
    const ctx: any = {
        graphEngine: engine, dbManager: manager, refactorEngine: new RefactoringEngine(engine),
        securityProvider: null, projectPath: 'c:/p', ...context,
    };
    const deps: any = {
        waitUntilReady: async () => {}, getContext: () => ctx, isTerminal: () => false,
        getTerminalCoordinator: () => undefined, workspaceManager: { getAllContexts: () => [ctx] },
    };
    const node = (qname: string, symbol_type: any = 'function', extra: any = {}) => nodeRepo.createNode({
        qualified_name: qname, symbol_type, language: 'typescript', file_path: 'c:/p/src/app.ts',
        start_line: 1, end_line: 3, visibility: 'public', is_generated: false,
        last_updated_commit: 'c', version: 1, loc: 3, cyclomatic: 1, ...extra,
    } as any);
    const edge = (from_id: number, to_id: number, edge_type: any, dynamic = false) =>
        edgeRepo.createEdge({ from_id, to_id, edge_type, dynamic, call_site_line: 2 });
    const run = (tool: string, args: any) => executeTool(tool, args, deps);
    return { db, engine, nodeRepo, node, edge, run };
}
const text = (r: any) => r.content.map((c: any) => c.text).join('\n');

describe('tool answers', () => {
    it('get_risk_profile reports an unknown symbol as an error, not the success "null"', async () => {
        const s = setup();
        const r = await s.run('get_risk_profile', { qualified_name: 'c:/p/src/app.ts#nope' });
        expect(r.isError, `got: ${text(r)}`).toBe(true);
    });

    it('propose_refactor reports an unknown symbol as an error, not the success "null"', async () => {
        const s = setup();
        const r = await s.run('propose_refactor', { qualified_name: 'c:/p/src/app.ts#nope' });
        expect(r.isError, `got: ${text(r)}`).toBe(true);
    });

    it('get_callees lists only called symbols, not contains/imports edges', async () => {
        const s = setup();
        const f = s.node('c:/p/src/app.ts#f'); const g = s.node('c:/p/src/app.ts#g');
        const field = s.node('c:/p/src/app.ts#f.inner', 'variable');
        s.edge(f, g, 'calls'); s.edge(f, field, 'contains');
        const r = JSON.parse(text(await s.run('get_callees', { qualified_name: 'c:/p/src/app.ts#f' })));
        expect(r.map((x: any) => x.qname)).toEqual(['c:/p/src/app.ts#g']);
    });

    it('get_callers finds dynamic_calls callers that analyze_impact reports', async () => {
        const s = setup();
        const a = s.node('c:/p/src/app.ts#a'); const x = s.node('c:/p/src/app.ts#x');
        s.edge(x, a, 'dynamic_calls', true);
        const impact = JSON.parse(text(await s.run('analyze_impact', { qualified_name: 'c:/p/src/app.ts#a', use_cache: false })));
        const callers = JSON.parse(text(await s.run('get_callers', { qualified_name: 'c:/p/src/app.ts#a' })));
        expect(impact.map((i: any) => i.node)).toContain('c:/p/src/app.ts#x');
        expect(callers.map((c: any) => c.qname)).toContain('c:/p/src/app.ts#x');
    });

    it('analyze_impact of a function leaves out who only imports its file, and says so', async () => {
        const s = setup();
        const nodes = (...names: string[]) => names.map(n => s.node(`c:/p/src/${n}.ts`, 'file', { file_path: `c:/p/src/${n}.ts` }));
        const [util, user, importer, loads, last] = nodes('util', 'user', 'importer', 'loads', 'last');
        const inUtil = { file_path: 'c:/p/src/util.ts' };
        const fn = s.node('c:/p/src/util.ts#fn', 'function', inUtil), type = s.node('c:/p/src/util.ts#opts', 'interface', inUtil), unused = s.node('c:/p/src/util.ts#unused', 'function', inUtil);
        const go = s.node('c:/p/src/user.ts#go', 'function', { file_path: 'c:/p/src/user.ts' });
        for (const n of [fn, type, unused]) s.edge(util, n, 'defines');
        s.edge(user, go, 'defines'); s.edge(go, fn, 'calls');
        // loads.ts calls it when it is loaded, which its importers cause.
        s.edge(loads, fn, 'calls'); s.edge(last, loads, 'depends_on');
        for (const f of [user, importer, loads]) s.edge(f, util, 'depends_on');
        const impact = async (name: string) => (await s.run('analyze_impact', { qualified_name: `c:/p/src/util.ts#${name}` })).content.map((c: { text: string }) => c.text);
        const names = (json: string) => JSON.parse(json).map((r: { node: string }) => r.node.replace('c:/p/src/', '')).sort();

        const [list, note] = await impact('fn');
        expect(names(list)).toEqual(['last.ts', 'loads.ts', 'user.ts#go']);
        expect(note).toMatch(/^Not listed: 1 file\(s\) that import .*util\.ts.*: c:\/p\/src\/importer\.ts\.$/);

        // The use of a type leaves no edge: its file's importers are all there is to go by.
        expect(names((await impact('opts'))[0])).toEqual(['importer.ts', 'last.ts', 'loads.ts', 'user.ts', 'util.ts']);

        const [none, why] = await impact('unused');
        expect(JSON.parse(none)).toEqual([]);
        expect(why).toContain('Not listed: 3 file(s)');
        expect((await impact('fn'))[0]).toBe(list); // from the cache
    });

    it('analyze_impact says that an empty list is no proof', async () => {
        const s = setup();
        s.node('c:/p/src/app.ts#alone');
        const answer = await s.run('analyze_impact', { qualified_name: 'c:/p/src/app.ts#alone' });
        expect(answer.content.map((c: { text: string }) => c.text)).toEqual(['[]', expect.stringContaining('No use is known. That is no proof')]);
    });

    it('analyze_impact does not list the symbol itself as impacted', async () => {
        const s = setup();
        const a = s.node('c:/p/src/app.ts#a'); const x = s.node('c:/p/src/app.ts#x');
        s.edge(x, a, 'calls');
        const impact = JSON.parse(text(await s.run('analyze_impact', { qualified_name: 'c:/p/src/app.ts#a', use_cache: false })));
        expect(impact.map((i: any) => i.node)).not.toContain('c:/p/src/app.ts#a');
    });

    it('analyze_impact rejects a non-numeric or negative max_depth instead of silently using 5', async () => {
        const s = setup();
        const ids = Array.from({ length: 8 }, (_, i) => s.node(`c:/p/src/app.ts#n${i}`));
        for (let i = 1; i < 8; i++) s.edge(ids[i], ids[i - 1], 'calls');
        const r = await s.run('analyze_impact', { qualified_name: 'c:/p/src/app.ts#n0', max_depth: '2', use_cache: false });
        const n = r.isError ? 0 : JSON.parse(text(r)).length;
        expect(r.isError === true || n <= 3, `max_depth "2" returned ${n} nodes`).toBe(true);
    });

    it('get_hotspots says when it cuts the list at 20', async () => {
        const s = setup();
        for (let i = 0; i < 25; i++) s.node(`c:/p/src/app.ts#h${i}`, 'function', { loc: 100 + i });
        const r = await s.run('get_hotspots', { metric: 'loc' });
        const t = text(r);
        let n = 0; try { n = JSON.parse(t).length; } catch { n = -1; }
        expect(n === 25 || /truncat|more|of 25|limit/i.test(t), `returned ${n} of 25 with no notice`).toBe(true);
    });

    it('get_hotspots leaves out data files', async () => {
        const s = setup();
        s.node('c:/p/schema.json', 'file', { file_path: 'c:/p/schema.json', language: 'json', loc: 9000 });
        s.node('c:/p/src/app.ts#run');
        const found = JSON.parse(text(await s.run('get_hotspots', { metric: 'loc' })));
        expect(found.map((h: any) => h.qualified_name)).toEqual(['c:/p/src/app.ts#run']);
    });

    it('get_remediation_strategy refuses ends that are no symbols', async () => {
        const r = await setup().run('get_remediation_strategy', { violation: { policyId: 'x', source: 'a', target: 'b' } });
        expect(r.isError).toBe(true);
    });

    it('get_hotspots honours limit and refuses a bad one', async () => {
        const s = setup();
        for (let i = 0; i < 25; i++) s.node(`c:/p/src/app.ts#h${i}`, 'function', { loc: 100 + i });
        const all = await s.run('get_hotspots', { metric: 'loc', limit: 25 });
        expect(JSON.parse(all.content[0].text)).toHaveLength(25);
        expect(all.content).toHaveLength(1);
        expect((await s.run('get_hotspots', { metric: 'loc', limit: 0 })).isError).toBe(true);
    });

    it('get_related_tests finds the tests that reach a helper through other functions, the nearest first', async () => {
        const s = setup();
        const inTest = (file: string) => ({ file_path: `c:/p/tests/${file}` });
        const helper = s.node('c:/p/src/app.ts#helper'), api = s.node('c:/p/src/app.ts#api'), route = s.node('c:/p/src/app.ts#route'), other = s.node('c:/p/src/app.ts#other');
        const near = s.node('c:/p/tests/api.test.ts#near', 'function', inTest('api.test.ts')), far = s.node('c:/p/tests/route.test.ts#far', 'function', inTest('route.test.ts'));
        const direct = s.node('c:/p/tests/helper.test.ts#direct', 'function', inTest('helper.test.ts'));
        s.node('c:/p/tests/other.test.ts#no', 'function', inTest('other.test.ts'));
        s.edge(api, helper, 'calls'); s.edge(route, api, 'dynamic_calls'); s.edge(near, api, 'calls'); s.edge(far, route, 'calls'); s.edge(direct, helper, 'calls'); s.edge(other, api, 'contains');
        const answer = JSON.parse(text(await s.run('get_related_tests', { qualified_name: 'c:/p/src/app.ts#helper' })));
        expect(answer.calling_tests).toEqual(['c:/p/tests/helper.test.ts#direct']);
        expect(answer.indirect_tests).toEqual([
            { through: 'c:/p/src/app.ts#api', distance: 2, tests: ['c:/p/tests/api.test.ts#near'] },
            { through: 'c:/p/src/app.ts#route', distance: 3, tests: ['c:/p/tests/route.test.ts#far'] },
        ]);
        expect(answer.test_files).toEqual(['c:/p/tests/helper.test.ts', 'c:/p/tests/api.test.ts', 'c:/p/tests/route.test.ts']);
        expect(answer.indirect_tests_total).toBeUndefined();
        expect(answer.calling_tests_total).toBeUndefined();

        for (let i = 0; i < 40; i++) s.edge(s.node(`c:/p/tests/many${i}.test.ts#t`, 'function', inTest(`many${i}.test.ts`)), other, 'calls');
        const many = JSON.parse(text(await s.run('get_related_tests', { qualified_name: 'c:/p/src/app.ts#other' })));
        expect([many.calling_tests.length, many.calling_tests_total, many.test_files.length]).toEqual([30, 40, 40]);
    });

    it('get_related_tests keeps tests behind an interface apart from those that certainly reach the symbol', async () => {
        const s = setup();
        const inTest = (file: string) => ({ file_path: `c:/p/tests/${file}` });
        const repo = s.node('c:/p/src/app.ts#repo', 'interface'), save = s.node('c:/p/src/app.ts#repo.save', 'method');
        const file = s.node('c:/p/src/app.ts#filerepo', 'class'), own = s.node('c:/p/src/app.ts#filerepo.save', 'method');
        s.edge(file, repo, 'implements'); s.edge(repo, save, 'contains'); s.edge(file, own, 'contains');
        const helper = s.node('c:/p/src/app.ts#helper'); s.edge(own, helper, 'calls');
        s.edge(s.node('c:/p/tests/file.test.ts#t', 'function', inTest('file.test.ts')), own, 'calls');
        s.edge(s.node('c:/p/tests/any.test.ts#t', 'function', inTest('any.test.ts')), save, 'calls');
        const answer = JSON.parse(text(await s.run('get_related_tests', { qualified_name: 'c:/p/src/app.ts#helper' })));
        expect(answer.indirect_tests).toEqual([{ through: 'c:/p/src/app.ts#filerepo.save', distance: 2, tests: ['c:/p/tests/file.test.ts#t'] }]);
        expect(answer.test_files).toEqual(['c:/p/tests/file.test.ts']);
        expect(answer.possible_test_files).toEqual({ through_interface: ['c:/p/src/app.ts#repo.save'], files: ['c:/p/tests/any.test.ts'] });
    });

    it('get_related_tests finds specs when the symbol is written as on disk (mixed case)', async () => {
        const s = setup();
        s.node('c:/p/src/app.ts#app.handle', 'method');
        s.db.prepare('INSERT INTO test_specs (test_qname,title,target_qname,assertions,file_path,start_line) VALUES (?,?,?,?,?,?)')
            .run('c:/p/t.ts', 'handles', 'c:/p/src/app.ts#app.handle', '["x"]', 'c:/p/t.ts', 1);
        const lower = JSON.parse(text(await s.run('get_related_tests', { qualified_name: 'c:/p/src/app.ts#app.handle' })));
        const mixed = JSON.parse(text(await s.run('get_related_tests', { qualified_name: 'C:/p/src/app.ts#App.handle' })));
        expect(lower.specs.length).toBe(1);
        expect(mixed.specs.length).toBe(lower.specs.length);
    });

    it('add_annotation / get_annotations accept the same spelling that get_symbol_details accepts', async () => {
        const s = setup();
        s.node('c:/p/src/app.ts#app.handle', 'method');
        const d = await s.run('get_symbol_details', { qualified_name: 'C:/p/src/app.ts#App.handle', include_source: false });
        expect(d.isError).not.toBe(true);
        const a = await s.run('add_annotation', { qualified_name: 'C:/p/src/app.ts#App.handle', kind: 'gotcha', body: 'careful' });
        expect(a.isError, `add_annotation: ${text(a)}`).not.toBe(true);
    });

    it('get_annotations by a spelling that resolves finds annotations stored under the canonical name', async () => {
        const s = setup();
        s.node('c:/p/src/app.ts#app.handle', 'method');
        await s.run('add_annotation', { qualified_name: 'c:/p/src/app.ts#app.handle', kind: 'gotcha', body: 'careful' });
        const r = await s.run('get_annotations', { qualified_name: 'C:/p/src/app.ts#App.handle' });
        expect(text(r)).toContain('careful');
    });

    it('get_symbol_details lists what a class defines when its source is cut', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-members-'));
        try {
            const file = path.join(dir, 'app.ts');
            const lines = ['export class App {', ...Array(60).fill('  // a field'), '  @Log()', '  openAll(id: string): void {', '  }', ...Array(50).fill('  //'), '  close() {', '    const inner = () => 1;', '  }', '}'];
            fs.writeFileSync(file, lines.join('\n'));
            const s = setup({ securityProvider: { validatePath: () => {} } });
            const at = (start_line: number, end_line: number, extra = {}) => ({ file_path: file, start_line, end_line, ...extra });
            s.node('c:/p/app.ts#app', 'class', at(1, lines.length));
            s.node('c:/p/app.ts#app.close', 'method', at(115, 117));
            s.node('c:/p/app.ts#app.openall', 'method', at(62, 64, { signature: '(id: string): void' }));
            s.node('c:/p/app.ts#app.close.inner', 'function', at(116, 116));
            s.node('c:/p/app.ts#application', 'function', at(118, 118));
            const answer = text(await s.run('get_symbol_details', { qualified_name: 'c:/p/app.ts#app' }));
            expect(answer).toContain('#### Defined Inside (2):\n- `openAll` (method, line 62-64) (id: string): void\n- `close` (method, line 115-117)\n\n');
            expect(answer).toContain(`[cut: lines 51-${lines.length} of the file are not shown]`);
            expect(text(await s.run('get_symbol_details', { qualified_name: 'c:/p/app.ts#app.close' }))).not.toContain('Defined Inside');
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });

    it('search_symbols advises English words when a Korean question finds no code', async () => {
        const s = setup();
        s.node('c:/p/src/app.ts#load', 'function', { docstring: '설정을 읽는다' });
        s.node('c:/p/docs/plan.md#cache', 'section', { docstring: '번역 결과를 캐시에 둔다', file_path: 'c:/p/docs/plan.md' });
        const ask = async (query: string, more = {}) => text(await s.run('search_symbols', { query, ...more }));
        expect(await ask('번역 캐시')).toContain('search again with English words');
        expect(await ask('없는 낱말')).toContain('search again with English words');
        expect(await ask('번역 캐시', { symbol_type: 'section' })).not.toContain('English');
        expect(await ask('설정을 읽는 곳')).not.toContain('English');
        expect(await ask('nothing here')).not.toContain('English');
    });

    it('get_symbol_details tells when annotations are cut at 5', async () => {
        const s = setup();
        s.node('c:/p/src/app.ts#a');
        for (let i = 0; i < 8; i++) await s.run('add_annotation', { qualified_name: 'c:/p/src/app.ts#a', kind: 'todo', body: `note ${i}` });
        const t = text(await s.run('get_symbol_details', { qualified_name: 'c:/p/src/app.ts#a', include_source: false }));
        const shown = (t.match(/note \d/g) || []).length;
        expect(shown === 8 || /more|of 8|\+3/i.test(t), `shows ${shown} of 8, no notice`).toBe(true);
    });

    it('get_recent_changes does not tell to run backfill_history when history exists but since_days excludes it', async () => {
        const s = setup();
        s.node('c:/p/src/app.ts#a', 'function', { history: [{ hash: 'abcdef1234', message: 'old', author: 'me', date: '2020-01-01T00:00:00Z' }] });
        const t = text(await s.run('get_recent_changes', { since_days: 7 }));
        expect(t).not.toMatch(/backfill_history/);
    });

    it('propose_refactor does not count the symbol itself', async () => {
        const s = setup();
        const a = s.node('c:/p/src/app.ts#a'); const x = s.node('c:/p/src/app.ts#x');
        s.edge(x, a, 'calls');
        const r = JSON.parse(text(await s.run('propose_refactor', { qualified_name: 'c:/p/src/app.ts#a' })));
        expect(r.impactedNodeCount).toBe(1);
        const alone = JSON.parse(text(await s.run('propose_refactor', { qualified_name: 'c:/p/src/app.ts#x' })));
        expect(alone.impactedNodeCount).toBe(0);
        expect(alone.steps.join('\n')).not.toContain('focusing on');
    });

    it('a new dependency cycle is reported as soon as the graph was written', async () => {
        const s = setup();
        const arch = new ArchitectureEngine(s.engine);
        const a = s.node('c:/p/src/a.ts', 'file'); const b = s.node('c:/p/src/b.ts', 'file');
        s.edge(a, b, 'depends_on');
        const cycles = async () => (await arch.checkViolations()).filter(v => v.policyId === 'circular-dependency');
        expect(await cycles()).toHaveLength(0);
        s.edge(b, a, 'depends_on');
        s.engine.invalidateCache(); // what the indexer does after a write
        expect(await cycles()).toHaveLength(1);
    });

    it('a search for % or _ is text, not a wildcard', () => {
        const s = setup();
        s.node('c:/p/src/app.ts#alpha'); s.node('c:/p/src/app.ts#beta');
        s.node('c:/p/src/app.ts#100%');
        expect(s.nodeRepo.searchSymbols('%').map(n => n.qualified_name)).toEqual(['c:/p/src/app.ts#100%']);
    });
});
