/**
 * Calls through an interface, trait or base type resolve to the method that
 * type declares (their static target; see the gold set's interface_call
 * cases). get_callers and analyze_impact on an implementation then also
 * report the callers that may reach it through dispatch, so an agent about to
 * change `FileRepo.save` learns about `persist(r: Repo)`.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseManager } from '../src/db/database';
import { NodeRepository } from '../src/db/node-repository';
import { EdgeRepository } from '../src/db/edge-repository';
import { UpdatePipeline } from '../src/indexer/update-pipeline';
import { createDefaultParser } from '../src/indexer/default-parser';
import { GraphEngine } from '../src/graph/graph-engine';
import { getCallersHandler } from '../src/server/tools/get-callers';
import { analyzeImpactHandler } from '../src/server/tools/analyze-impact';
import { toCanonical } from '../src/utils/paths';

const GOLDSET = path.resolve(__dirname, 'fixtures', 'goldset');
const managers: DatabaseManager[] = [];
afterEach(() => { while (managers.length) managers.pop()!.dispose(); });

function listFiles(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
        e.isDirectory() ? listFiles(path.join(dir, e.name)) : e.name === 'gold.json' ? [] : [path.join(dir, e.name)]);
}

async function index(root: string, files = listFiles(root)) {
    const manager = new DatabaseManager(':memory:');
    managers.push(manager);
    const db = manager.getDb();
    const nodeRepo = new NodeRepository(db);
    const edgeRepo = new EdgeRepository(db);
    const pipeline = new UpdatePipeline(db, nodeRepo, edgeRepo, createDefaultParser());
    (pipeline as any).embeddingManager = { refreshAll: async () => {}, isAvailable: false };
    await pipeline.processBatch(files.map(file_path => ({ event: 'ADD' as const, file_path, commit: 'c' })), 1);
    const engine = new GraphEngine(nodeRepo, edgeRepo);
    const q = (rel: string) => `${toCanonical(root)}/${rel}`;
    const node = (rel: string) => {
        const n = engine.getNodeByQualifiedName(q(rel));
        if (!n) throw new Error(`no node ${rel}`);
        return n;
    };
    const rel = (qname: string | null) => qname?.slice(toCanonical(root).length + 1);
    const deps = { getContext: () => ({ graphEngine: engine }) } as any;
    const callersOf = async (relName: string) =>
        (JSON.parse((await getCallersHandler.execute({ qualified_name: q(relName) }, deps)).content[0].text) as { qname: string; via?: string }[])
            .map(c => ({ qname: rel(c.qname), via: rel(c.via ?? null) }));
    const impactOf = async (relName: string) =>
        JSON.parse((await analyzeImpactHandler.execute({ qualified_name: q(relName), use_cache: false }, deps)).content[0].text) as { node: string; via_dispatch?: boolean }[];
    return { engine, node, rel, callersOf, impactOf, q };
}

describe('dispatch-aware callers and impact', () => {
    const cases: [string, string, string, string][] = [
        // language, implementation, declared method, caller through the interface
        ['java', 'src/gold/filerepo.java#filerepo.save', 'src/gold/repo.java#repo.save', 'src/gold/store.java#store.persist'],
        ['go', 'store.go#filerepo.save', 'store.go#repo.save', 'store.go#persist'],
        ['rust', 'src/store.rs#filerepo.save', 'src/store.rs#repo.save', 'src/store.rs#persist'],
        ['python', 'pkg/store.py#filerepo.save', 'pkg/store.py#repo.save', 'pkg/store.py#persist'],
        ['typescript', 'src/store.ts#filerepo.save', 'src/store.ts#repo.save', 'src/store.ts#persist'],
        // FileRepo is declared in repo.h, its methods defined out of line in repo.cpp.
        ['cpp', 'src/repo.cpp#filerepo.save', 'src/repo.h#repo.save', 'src/main.cpp#viapointer'],
    ];

    for (const [language, impl, declared, caller] of cases) {
        it(`${language}: an implementation's callers include callers through its interface`, async () => {
            const ix = await index(path.join(GOLDSET, language));
            expect(ix.engine.overriddenMethods(ix.node(impl)).map(m => ix.rel(m.qualified_name))).toEqual([declared]);
            expect(await ix.callersOf(impl)).toContainEqual({ qname: caller, via: declared });
            const impacted = await ix.impactOf(impl);
            expect(impacted.find(r => r.node === ix.q(caller))).toMatchObject({ via_dispatch: true });
        });
    }

    it('finds a symbol by the path as written on disk, not only its canonical qname', async () => {
        const root = path.join(GOLDSET, 'cpp');
        const ix = await index(root);
        // GOLDSET lies under /home/user/Cynapx: the canonical form is lowercase.
        expect(ix.engine.getNodeByQualifiedName(`${root}/src/repo.cpp#filerepo.save`)?.qualified_name).toBe(ix.q('src/repo.cpp#filerepo.save'));
    });

    it('cpp: an out-of-line override reaches the base method defined out of line too', async () => {
        const ix = await index(path.join(GOLDSET, 'cpp'));
        expect(ix.engine.overriddenMethods(ix.node('src/repo.cpp#filerepo.setup')).map(m => ix.rel(m.qualified_name))).toEqual(['src/repo.cpp#base.setup']);
    });

    it('go: a type missing one of the interface\'s methods does not implement it', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-dispatch-'));
        try {
            fs.writeFileSync(path.join(dir, 'go.mod'), 'module example.com/d\n');
            fs.writeFileSync(path.join(dir, 'repo.go'), 'package d\n\ntype Repo interface {\n\tSave() error\n\tLoad() error\n}\n');
            fs.writeFileSync(path.join(dir, 'half.go'), 'package d\n\ntype Half struct{}\n');
            // The full type's methods live in another file of the package.
            fs.writeFileSync(path.join(dir, 'full.go'), 'package d\n\ntype Full struct{}\n\ntype Half2 = Half\n');
            fs.writeFileSync(path.join(dir, 'methods.go'), 'package d\n\nfunc (f *Full) Save() error { return nil }\n\nfunc (f *Full) Load() error { return nil }\n\nfunc (h *Half) Save() error { return nil }\n');
            const ix = await index(dir);
            expect(ix.engine.overriddenMethods(ix.node('methods.go#full.save')).map(m => ix.rel(m.qualified_name))).toEqual(['repo.go#repo.save']);
            expect(ix.engine.overriddenMethods(ix.node('methods.go#half.save'))).toEqual([]);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('go: a method promoted through embedding implements the interface its embedder satisfies', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-dispatch-'));
        try {
            fs.writeFileSync(path.join(dir, 'go.mod'), 'module example.com/d\n');
            fs.writeFileSync(path.join(dir, 'node.go'), [
                'package d', '',
                'type Node interface {', '\tKind() int', '\tString() string', '}', '',
                'type Base struct{}', '', 'func (b Base) Kind() int { return 1 }', '',
                'type Leaf struct {', '\tBase', '}', '', 'func (l *Leaf) String() string { return "" }', '',
            ].join('\n'));
            const ix = await index(dir);
            expect(ix.engine.overriddenMethods(ix.node('node.go#base.kind')).map(m => ix.rel(m.qualified_name))).toEqual(['node.go#node.kind']);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('typescript: a base class and an interface imported from other files count, under another name and through a barrel', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-dispatch-'));
        try {
            const files: Record<string, string> = {
                'base.ts': 'export class Base { run() {} }\nexport interface Repo { save(): void }\nexport default class Deep { dig() {} }\n',
                'index.ts': "export { Repo } from './base';\n",
                'box.ts': "import Deep, { Base as B } from './base';\nimport { Repo } from './index';\nexport class Box extends B implements Repo { save() {} run() {} }\nexport class Pit extends Deep { dig() {} }\n",
                'use.ts': "import { Repo, Base } from './base';\nexport function keep(r: Repo) { r.save(); }\nexport function start(b: Base) { b.run(); }\n",
            };
            for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
            const ix = await index(dir);
            expect(ix.engine.overriddenMethods(ix.node('box.ts#pit.dig')).map(m => ix.rel(m.qualified_name))).toEqual(['base.ts#deep.dig']);
            expect(await ix.callersOf('box.ts#box.save')).toContainEqual({ qname: 'use.ts#keep', via: 'base.ts#repo.save' });
            expect(await ix.callersOf('box.ts#box.run')).toContainEqual({ qname: 'use.ts#start', via: 'base.ts#base.run' });
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('typescript: a constructor is called via its class, and never through a subclass', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-dispatch-'));
        try {
            fs.writeFileSync(path.join(dir, 'a.ts'), [
                'function low() {}',
                'class Base { constructor() { low(); } get size() { return 1; } }',
                'class Kid extends Base { constructor() { super(); } get size() { return 2; } }',
                'function useBase() { return new Base().size; }',
                'function useKid() { new Kid(); }',
            ].join('\n'));
            const ix = await index(dir);
            expect((await ix.callersOf('a.ts#base.constructor')).filter(c => c.qname?.includes('.') && c.via)).toEqual([
                { qname: 'a.ts#kid.constructor', via: 'a.ts#base' }, { qname: 'a.ts#usebase', via: 'a.ts#base' },
            ]);
            expect((await ix.callersOf('a.ts#kid.constructor')).filter(c => c.via)).toEqual([{ qname: 'a.ts#usekid', via: 'a.ts#kid' }]);
            expect(await ix.callersOf('a.ts#kid.size')).toContainEqual({ qname: 'a.ts#usebase', via: 'a.ts#base.size' });
            expect((await ix.impactOf('a.ts#low')).map(r => ix.rel(r.node))).toEqual(expect.arrayContaining(['a.ts#usebase', 'a.ts#usekid']));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('an interface method\'s own callers carry no via marker', async () => {
        const ix = await index(path.join(GOLDSET, 'java'));
        // (get_callers also lists the defining file's `defines` edge.)
        const callers = (await ix.callersOf('src/gold/repo.java#repo.save')).filter(c => c.qname?.includes('#'));
        // Direct callers only (the gold set adds more as it grows), none through dispatch.
        expect(callers).toContainEqual({ qname: 'src/gold/store.java#store.persist', via: undefined });
        expect(callers.every(c => c.via === undefined)).toBe(true);
    });
});
