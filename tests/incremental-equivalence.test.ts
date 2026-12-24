/**
 * An index kept up to date by incremental batches must hold the same graph as
 * an index built from scratch. Storing a changed file deletes its nodes, and
 * with them the edges that *other*, unchanged files have to its symbols: those
 * have to come back, or `get_callers` and `analyze_impact` lose callers with
 * every save.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseManager } from '../src/db/database';
import { NodeRepository } from '../src/db/node-repository';
import { EdgeRepository } from '../src/db/edge-repository';
import { UpdatePipeline } from '../src/indexer/update-pipeline';
import { createDefaultParser } from '../src/indexer/default-parser';
import { toCanonical } from '../src/utils/paths';
import type { ChangeType } from '../src/indexer/types';

let dir: string;
let open: DatabaseManager[];

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-equiv-'));
    open = [];
    unreadable.clear();
});
afterEach(() => {
    for (const manager of open) manager.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
});

/** Files the parser refuses, as if they could not be read. */
const unreadable = new Set<string>();

const at = (rel: string) => path.join(dir, rel);
const write = (files: Record<string, string>) => {
    for (const [rel, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
        fs.writeFileSync(at(rel), content);
    }
};

function openIndex() {
    const manager = new DatabaseManager(':memory:');
    open.push(manager);
    const db = manager.getDb();
    const parser = createDefaultParser();
    const pipeline = new UpdatePipeline(db, new NodeRepository(db), new EdgeRepository(db), parser, undefined, undefined, undefined, dir);
    // Keep the background refresh from starting the Python sidecar.
    (pipeline as any).embeddingManager = { refreshAll: async () => {}, isAvailable: false };
    const parse = parser.parse.bind(parser);
    parser.parse = async (file, commit, version) => {
        if (unreadable.has(path.basename(file))) throw new Error('unreadable');
        return parse(file, commit, version);
    };
    const root = `${toCanonical(dir)}/`;
    const storeList = (changes: [string, ChangeType][]) => pipeline.processBatch(
        changes.map(([rel, event]) => ({ event, file_path: at(rel), commit: 'watcher-change' })), 1); // the same version each time, as two batches in one millisecond have
    return {
        store: (changes: Record<string, ChangeType>) => storeList(Object.entries(changes)),
        storeList,
        edges: () => (db.prepare(`
            SELECT e.edge_type AS type, f.qualified_name AS f, t.qualified_name AS t, e.call_site_line AS line, e.dynamic AS dyn
            FROM edges e JOIN nodes f ON f.id = e.from_id JOIN nodes t ON t.id = e.to_id`).all() as any[])
            .map(r => `${r.type} ${r.f.replace(root, '')} -> ${r.t.replace(root, '')} @${r.line ?? '-'}${r.dyn ? ' dynamic' : ''}`).sort(),
        totalCalls: () => Number((db.prepare("SELECT value AS v FROM index_metadata WHERE key = 'total_calls_count'").get() as any).v),
        fans: () => (db.prepare('SELECT qualified_name AS q, fan_in AS i, fan_out AS o FROM nodes ORDER BY q').all() as any[])
            .map(r => `${r.q.replace(root, '')} ${r.i}/${r.o}`),
    };
}

/** Indexes `before`, applies `after` (null deletes) as one incremental batch, and compares with a fresh index. */
async function expectSameAsFresh(before: Record<string, string>, after: Record<string, string | null>) {
    write(before);
    const incremental = openIndex();
    await incremental.store(Object.fromEntries(Object.keys(before).map(f => [f, 'ADD' as const])));

    const changes: Record<string, ChangeType> = {};
    for (const [rel, content] of Object.entries(after)) {
        changes[rel] = content === null ? 'DELETE' : rel in before ? 'MODIFY' : 'ADD';
        if (content === null) fs.rmSync(at(rel)); else write({ [rel]: content });
    }
    await incremental.store(changes);

    const fresh = openIndex();
    const all = new Set([...Object.keys(before), ...Object.keys(after)].filter(f => after[f] !== null));
    await fresh.store(Object.fromEntries([...all].map(f => [f, 'ADD' as const])));

    expect(fresh.edges().length).toBeGreaterThan(0);
    expect(incremental.edges()).toEqual(fresh.edges());
    expect(incremental.fans()).toEqual(fresh.fans());
    expect(incremental.totalCalls()).toBe(fresh.totalCalls());
}

const PY = {
    'util.py': 'def helper():\n    return 1\n\ndef other():\n    return 2\n',
    'main.py': 'from util import helper\n\ndef run():\n    return helper()\n',
};
const TS = {
    'util.ts': 'export function helper() { return 1; }\nexport class Base { go() { return 1; } }\n',
    'main.ts': "import { helper, Base } from './util';\nexport class Child extends Base {}\nexport function run() { return helper() + new Child().go(); }\n",
};

describe('incremental index equals a fresh index', () => {
    it('Python: the body of a called function changes', () =>
        expectSameAsFresh(PY, { 'util.py': 'def helper():\n    return 100\n\ndef other():\n    return 2\n' }));

    it('TypeScript: the body of a called function changes', () =>
        expectSameAsFresh(TS, { 'util.ts': TS['util.ts'].replace('return 1; }\n', 'return 100; }\n') }));

    it('a called function is renamed away', () =>
        expectSameAsFresh(PY, { 'util.py': 'def renamed():\n    return 1\n' }));

    it('a called function appears after its caller', () =>
        expectSameAsFresh({ 'util.py': 'def other():\n    return 2\n', 'main.py': PY['main.py'] }, { 'util.py': PY['util.py'] }));

    it('TypeScript: a called function appears after its caller', () =>
        expectSameAsFresh({ 'util.ts': 'export const x = 1;\n', 'main.ts': TS['main.ts'] }, { 'util.ts': TS['util.ts'] }));

    it('the whole file of a called function appears after its caller', async () => {
        await expectSameAsFresh({ 'main.py': PY['main.py'] }, { 'util.py': PY['util.py'] });
        await expectSameAsFresh({ 'main.ts': TS['main.ts'] }, { 'util.ts': TS['util.ts'] });
    });

    it('a base class and a method of an imported type appear later', () =>
        expectSameAsFresh({ 'u.py': 'x = 1\n', 'm.py': 'from u import Base\n\nclass C(Base):\n    pass\n\ndef run(b: Base):\n    return b.go()\n' },
            { 'u.py': 'class Base:\n    def go(self):\n        return 1\n' }));

    it('the file of a called function is deleted', () =>
        expectSameAsFresh({ ...PY, 'keep.py': 'def a():\n    return b()\n\ndef b():\n    return 1\n' }, { 'util.py': null }));

    it('a called function moves to another file', () =>
        expectSameAsFresh({ 'a.py': 'def helper():\n    return 1\n', 'main.py': 'def run():\n    return helper()\n' },
            { 'a.py': 'x = 1\n', 'b.py': 'def helper():\n    return 1\n' }));

    it('two changed files that call each other, in one batch', () =>
        expectSameAsFresh({ 'a.py': 'from b import g\n\ndef f():\n    return g()\n', 'b.py': 'from a import f\n\ndef g():\n    return f()\n', 'c.py': 'from a import f\n\ndef h():\n    return f()\n' },
            { 'a.py': 'from b import g\n\ndef f():\n    return g() + 1\n', 'b.py': 'from a import f\n\ndef g():\n    return f() + 1\n' }));

    it('TypeScript: the imported file is deleted', () =>
        expectSameAsFresh(TS, { 'util.ts': null }));

    it('TypeScript: a called function is no longer exported', () =>
        expectSameAsFresh(TS, { 'util.ts': TS['util.ts'].replace('export function', 'function') }));

    it('TypeScript: an imported file changes, then its importer', async () => {
        write(TS);
        const index = openIndex();
        await index.store({ 'util.ts': 'ADD', 'main.ts': 'ADD' });
        write({ 'util.ts': `${TS['util.ts']}export function added() { return 2; }\n` });
        await index.store({ 'util.ts': 'MODIFY' });
        write({ 'main.ts': TS['main.ts'].replace('{ helper,', '{ added, helper,').replace('helper() +', 'added() + helper() +') });
        await index.store({ 'main.ts': 'MODIFY' });
        const fresh = openIndex();
        await fresh.store({ 'util.ts': 'ADD', 'main.ts': 'ADD' });
        expect(fresh.edges().join()).toContain('util.ts#added');
        expect(index.edges()).toEqual(fresh.edges());
    });

    describe('TypeScript: a property of a class', () => {
        const box = (members: string) => `export function helper() { return 1; }\nexport class Box {\n${members}\n}\n`;
        const user = {
            'user.ts': "import { Box } from './box';\nexport function read(b: Box) { return b.size; }\nexport function write(b: Box) { b.size = 2; }\nexport function unpack({ size }: Box) { return size; }\n",
            'make.ts': "import { Box } from './box';\nexport const make = () => new Box();\n",
        };
        const forms = {
            field: 'size = 1;',
            parameter: 'constructor(public size = 1) {}',
            getter: 'get size() { return helper(); }',
            pair: 'get size() { return helper(); }\nset size(n: number) { helper(); }',
            constructor_: 'size = 1;\nconstructor() { helper(); }',
            absent: '',
        };
        const names = Object.keys(forms) as (keyof typeof forms)[];
        it.each(names.flatMap((a, i) => [names[(i + 1) % names.length], names[(i + 2) % names.length]].map(b => [a, b] as const)))('%s becomes %s', (a, b) =>
            expectSameAsFresh({ 'box.ts': box(forms[a]), ...user }, { 'box.ts': box(forms[b]) }));
    });

    it('TypeScript: a method that a class was called without appears', () =>
        expectSameAsFresh({
            'box.ts': 'export class Box {}\nexport class Kid extends Box {}\n',
            'user.ts': "import { Box, Kid } from './box';\nexport const a = (b: Box) => b.open();\nexport const c = (b?: Kid) => b?.open();\n",
        }, { 'box.ts': 'export class Box { open() {} }\nexport class Kid extends Box {}\n' }));

    it('a name changes from a function to a variable, and from a class to a function', async () => {
        await expectSameAsFresh(PY, { 'util.py': 'helper = 42\n\ndef other():\n    return 2\n' });
        await expectSameAsFresh({ 'u.py': 'class Base:\n    pass\n', 'm.py': 'from u import Base\n\nclass C(Base):\n    pass\n' },
            { 'u.py': 'def Base():\n    pass\n' });
    });

    it('a removed definition leaves the only other one of that name', () =>
        expectSameAsFresh({ 'x/a.py': 'def helper():\n    return 1\n', 'y/b.py': 'def helper():\n    return 2\n', 'x/main.py': 'def run():\n    return helper()\n' },
            { 'x/a.py': null }));

    it('a caller that cannot be parsed keeps its edges to what still exists', async () => {
        write(PY);
        const index = openIndex();
        await index.store({ 'util.py': 'ADD', 'main.py': 'ADD' });
        const before = index.edges();
        unreadable.add('main.py');
        await index.store({ 'util.py': 'MODIFY', 'main.py': 'MODIFY' });
        expect(index.edges()).toEqual(before);

        // `helper` is gone: main.py would be resolved again, but cannot be.
        write({ 'util.py': 'def renamed():\n    return 1\n' });
        await index.store({ 'util.py': 'MODIFY' });
        expect(index.edges()).toEqual([
            'defines main.py -> main.py#run @-', 'defines util.py -> util.py#renamed @-', 'depends_on main.py -> util.py @-',
        ]);
    });

    it('a caller that is gone from disk, but not reported yet, is not stored as an empty file', async () => {
        write(TS);
        const index = openIndex();
        await index.store({ 'util.ts': 'ADD', 'main.ts': 'ADD' });
        fs.rmSync(at('main.ts'));
        write({ 'util.ts': 'export function renamed() { return 1; }\n' });
        await index.store({ 'util.ts': 'MODIFY' });
        expect(index.fans().join()).toContain('main.ts#run');
        await index.store({ 'main.ts': 'DELETE' });
        expect(index.fans().join()).not.toContain('main.ts');
    });

    it('the same file twice in one batch stores its edges once', async () => {
        write(PY);
        const index = openIndex();
        await index.store({ 'util.py': 'ADD', 'main.py': 'ADD' });
        const before = index.edges();
        await index.storeList([['main.py', 'ADD'], ['main.py', 'MODIFY']]);
        expect(index.edges()).toEqual(before);
    });
});
