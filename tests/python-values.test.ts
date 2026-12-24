/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 *
 * Python functions used as values (`command=self.apply`, `Thread(target=run)`):
 * a `dynamic_calls` edge to the function, and none to anything else.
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
import { GraphEngine } from '../src/graph/graph-engine';
import { getCallersHandler } from '../src/server/tools/get-callers';
import { toCanonical } from '../src/utils/paths';

let dir: string, manager: DatabaseManager;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-pyval-')); manager = new DatabaseManager(':memory:'); });
afterEach(() => { manager.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });

async function index(files: Record<string, string>) {
    const db = manager.getDb(), nodes = new NodeRepository(db), edges = new EdgeRepository(db);
    const pipeline = new UpdatePipeline(db, nodes, edges, createDefaultParser(), undefined, undefined, undefined, dir);
    (pipeline as any).embeddingManager = { refreshAll: async () => {}, isAvailable: false };
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
    await pipeline.processBatch(Object.keys(files).map(f => ({ event: 'ADD' as const, file_path: path.join(dir, f), commit: 'c' })), 1);
    const short = (q: string) => q.replace(`${toCanonical(dir)}/`, '').replace('app.py#', '');
    return {
        values: (db.prepare(`SELECT f.qualified_name AS f, t.qualified_name AS t FROM edges e JOIN nodes f ON f.id = e.from_id
            JOIN nodes t ON t.id = e.to_id WHERE e.edge_type = 'dynamic_calls' ORDER BY e.id`).all() as { f: string; t: string }[]).map(r => `${short(r.f)} -> ${short(r.t)}`),
        calls: (db.prepare(`SELECT f.qualified_name AS f, t.qualified_name AS t, e.call_site_line AS l FROM edges e JOIN nodes f ON f.id = e.from_id
            JOIN nodes t ON t.id = e.to_id WHERE e.edge_type = 'calls' ORDER BY e.id`).all() as { f: string; t: string; l: number }[]).map(r => `${short(r.f)} -> ${short(r.t)} @${r.l}`),
        fanIn: (name: string) => nodes.getNodeByQualifiedName(`${toCanonical(dir)}/${name}`)!.fan_in,
        callers: async (name: string) => JSON.parse((await getCallersHandler.execute({ qualified_name: `${toCanonical(dir)}/${name}` },
            { getContext: () => ({ graphEngine: new GraphEngine(nodes, edges) }) } as any)).content[0].text),
    };
}

const UTIL = 'def helper():\n    pass\n\nclass Client:\n    def go(self):\n        pass\n\nsvc = Client()\n';

describe('Python functions used as values', () => {
    it('are linked from an argument, a container, a default, a returned or assigned value', async () => {
        const g = await index({ 'util.py': UTIL, 'app.py': `from util import helper, Client, svc
import util as u

def run(): pass

class App(Client):
    def build(self, c: Client):
        Button(command=self.apply)
        table = {"a": u.helper, "b": [self.go, c.go]}
        Thread(target=run if c else helper)
        self.cb = svc.go

    def apply(self): return lambda: helper

def outer(cb=run):
    def inner(): pass
    return inner

handlers = (run,)
` });
        expect(g.values.sort()).toEqual([
            'app.apply -> util.py#helper', 'app.build -> app.apply', 'app.build -> run', 'app.build -> util.py#client.go', 'app.build -> util.py#client.go',
            'app.build -> util.py#client.go', 'app.build -> util.py#helper', 'app.build -> util.py#helper', 'app.py -> run', 'outer -> outer.inner', 'outer -> run',
        ]);
        expect(await g.callers('app.py#run')).toContainEqual({ qname: `${toCanonical(dir)}/app.py#app.build`, line: 10, as_value: true });
        expect(g.fanIn('app.py#run')).toBe(0);
    });

    it('are not a parameter, a local, a loop variable, a class, or a function of a file that is not imported', async () => {
        const g = await index({ 'util.py': UTIL, 'app.py': `from util import Client

def run(): pass
def size(): pass

def shadow(run): return run
def local():
    run = 1
    use(run)
def loop():
    use([run for run in xs], lambda size: size)
def types(x):
    use(helper, Client, x.run, x.size)
    return isinstance(x, Client)
def outer(run):
    def inner():
        use(run)
class Box(Client):
    size = 1
    def go(self):
        use(self.size, self.width)
` });
        expect(g.values).toEqual([]);
    });

    it('a name that is a builtin here is not a function of an imported file, but an imported one is', async () => {
        const g = await index({ 'util.py': 'def max(): pass\ndef low(): pass\nclass Client: pass\n', 'app.py': 'from util import Client\nsorted(xs, key=max)\n' });
        expect(g.values).toEqual([]);
        const star = await index({ 'app.py': 'from util import *\nsorted(xs, key=low)\n' });
        expect(star.values).toEqual(['app.py -> util.py#low']);
    });
});

describe('Python properties', () => {
    it('are called by whoever reads or writes them, as a value or not', async () => {
        const g = await index({ 'util.py': `from functools import cached_property
class Identity:
    name = "x"
    @property
    def label(self): return self.name
    @label.setter
    def label(self, v): pass
    @cached_property
    def big(self): return 1
    def run(self): pass
`, 'app.py': `from util import Identity
def show(me: Identity, other):
    print(me.label, me.name, me.run)
    text = f"{me.label}"
    if me.big == 1: pass
    me.label = "y"
    me.label.upper()
    me.run.x
    other.label
    me.run()
` });
        const calls = g.calls.filter(c => c.startsWith('show'));
        expect(calls.filter(c => c.includes('.label')).map(c => c.split('@')[1]).sort()).toEqual(['3', '4', '6', '7']);
        expect(calls.filter(c => c.includes('.big'))).toEqual(['show -> util.py#identity.big @5']);
        expect(calls.filter(c => c.includes('.run'))).toEqual(['show -> util.py#identity.run @10']);
        expect(g.values).toEqual(['show -> util.py#identity.run']);
    });
});
