/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 *
 * Symbol and edge extraction for declarations the tree-sitter languages used
 * to miss or to name twice: Rust impl blocks, Java and Kotlin anonymous
 * classes, enums, records and structs, Go generics, Python nested functions.
 * Each case also states what must not appear, since a wrong node or edge
 * misleads callers more than a missing one.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TypeScriptParser } from '../src/indexer/typescript-parser';
import { TreeSitterParser } from '../src/indexer/tree-sitter-parser';
import { createDefaultParser } from '../src/indexer/default-parser';
import { DatabaseManager } from '../src/db/database';
import { NodeRepository } from '../src/db/node-repository';
import { EdgeRepository } from '../src/db/edge-repository';
import { UpdatePipeline } from '../src/indexer/update-pipeline';
import { importPathKey, toCanonical } from '../src/utils/paths';
import type { DeltaGraph } from '../src/indexer/types';

let dir: string;
const parser = new TreeSitterParser();

beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-gaps-')); });
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

async function parse(name: string, src: string): Promise<DeltaGraph> {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, src);
    return parser.parse(file, 'c', 1);
}

/** Member path after `#` of every non-file node, lowercase as qualified names are. */
const symbols = (g: DeltaGraph) => g.nodes.filter(n => n.symbol_type !== 'file').map(n => n.qualified_name.slice(n.qualified_name.indexOf('#') + 1));
const tail = (q: string) => (q.includes('#') ? q.slice(q.indexOf('#') + 1) : q);
/** "from -> to" of every edge of a type; qualified names are cut to their member path. */
const edges = (g: DeltaGraph, type: string) => g.edges.filter(e => e.edge_type === type).map(e => `${tail(e.from_qname)} -> ${tail(e.to_qname)}`);
const duplicates = (xs: string[]) => xs.filter((x, i) => xs.indexOf(x) !== i);

describe('Rust impl blocks', () => {
    it('qualifies methods of a generic impl by the type name and adds no node of its own', async () => {
        const g = await parse('rs1.rs', 'pub struct S<T> { v: T }\nimpl<T: Clone> S<T> {\n    pub fn get(&self) -> T { self.v.clone() }\n}\n');
        expect(symbols(g).sort()).toEqual(['s', 's.get']);
        expect(symbols(g).filter(s => s.includes('<'))).toEqual([]);
    });

    it('keeps the struct\'s own line range and visibility when impl blocks follow it', async () => {
        const g = await parse('rs2.rs', 'pub struct S { v: i32 }\nimpl S { fn a(&self) {} }\nimpl Default for S { fn default() -> Self { S { v: 0 } } }\n');
        expect(duplicates(symbols(g))).toEqual([]);
        const s = g.nodes.find(n => n.qualified_name.endsWith('#s'))!;
        expect([s.start_line, s.end_line, s.visibility]).toEqual([1, 1, 'public']);
    });

    it('gives the type, not the impl block, the implements edge', async () => {
        const g = await parse('rs3.rs', 'trait Shape { fn area(&self) -> f64; }\nstruct Sq<T>(T);\nstruct Ref;\nimpl<T> Shape for Sq<T> { fn area(&self) -> f64 { 1.0 } }\nimpl Shape for &Ref { fn area(&self) -> f64 { 1.0 } }\n');
        expect(edges(g, 'implements').sort()).toEqual(['ref -> Shape', 'sq -> Shape']);
        expect(symbols(g)).toContain('sq.area');
        expect(symbols(g)).toContain('ref.area');
    });

    it('starts the implements edge of a type inside a module at the module-qualified type', async () => {
        const g = await parse('rs4.rs', 'mod m {\n    pub trait T {}\n    pub struct S;\n    impl T for S {}\n}\n');
        expect(symbols(g)).toContain('m.s');
        expect(edges(g, 'implements')).toEqual(['m.s -> T']);
    });

    it('still qualifies methods of an impl for a type declared in another file', async () => {
        const g = await parse('rs5.rs', 'use crate::model::Repo;\nimpl Repo { pub fn load(&self) {} }\nfn load() {}\n');
        expect(g.nodes.filter(n => n.symbol_type === 'function').map(n => tail(n.qualified_name)).sort()).toEqual(['load', 'repo.load']);
        expect(g.nodes.filter(n => n.symbol_type === 'class')).toEqual([]);
    });
});

describe('Java and Kotlin anonymous classes', () => {
    it('does not give an anonymous class\'s method the name of the enclosing type\'s method', async () => {
        const g = await parse('Anon.java', 'public class B {\n  void go() {}\n  public void run() {\n    Runnable r = new Runnable() { public void run() { go(); } };\n  }\n}\n');
        expect(symbols(g).sort()).toEqual(['b', 'b.go', 'b.run']);
        // The call inside the anonymous method belongs to the method that creates it.
        expect(edges(g, 'calls')).toEqual(['b.run -> Runnable', 'b.run -> b.go']);
    });

    it('keeps real nested and local classes', async () => {
        const g = await parse('Nest.java', 'public class O {\n  class In { void a() {} }\n  static class SN { void b() {} }\n}\n');
        expect(symbols(g).sort()).toEqual(['o', 'o.in', 'o.in.a', 'o.sn', 'o.sn.b']);
    });

    it('does the same for a Kotlin object expression', async () => {
        const g = await parse('anon.kt', 'class K {\n    fun go() {}\n    fun run() {\n        val r = object : Runnable { override fun run() { go() } }\n    }\n}\n');
        expect(duplicates(symbols(g))).toEqual([]);
        expect(symbols(g).sort()).toEqual(['k', 'k.go', 'k.run']);
    });
});

describe('enums, records and structs', () => {
    it('indexes Java enums and records as classes that own their methods', async () => {
        const g = await parse('Types.java', 'public enum Level implements Ranked { LOW; public int w() { return 1; } }\npublic record Point(int x, int y) implements Ranked { public int sum() { return x + y; } }\ninterface Ranked {}\n');
        expect(symbols(g).sort()).toEqual(['level', 'level.w', 'point', 'point.sum', 'ranked']);
        expect(g.nodes.filter(n => /#(level|point)$/.test(n.qualified_name)).map(n => n.symbol_type)).toEqual(['class', 'class']);
        expect(edges(g, 'implements').sort()).toEqual(['level -> Ranked', 'point -> Ranked']);
    });

    it('indexes C# structs, enums and records, with a record struct', async () => {
        const g = await parse('Types.cs', 'namespace N;\npublic record R(int A) { public int Sum() => A; }\npublic record struct RS(int A);\npublic struct S : IDisposable { public void M() { } }\npublic enum E { A, B }\n');
        expect(symbols(g).sort()).toEqual(['e', 'r', 'r.sum', 'rs', 's', 's.m']);
        expect(edges(g, 'inherits')).toEqual(['s -> IDisposable']);
    });

    it('indexes PHP enums that implement an interface, without orphaning their methods', async () => {
        const g = await parse('Status.php', '<?php\ninterface HasLabel {}\nenum Status: string implements HasLabel { case A = "a"; public function label(): string { return "x"; } }\nfunction label() {}\n');
        expect(symbols(g).sort()).toEqual(['haslabel', 'label', 'status', 'status.label']);
        expect(edges(g, 'implements')).toEqual(['status -> HasLabel']);
    });
});

describe('Go', () => {
    it('types a local built from a generic composite literal like a plain one', async () => {
        const g = await parse('gen.go', 'package main\ntype Stack[T any] struct{ items []T }\nfunc (s *Stack[T]) Push(x T) {}\ntype Plain struct{}\nfunc (p *Plain) Push() {}\nfunc a() { s := &Stack[int]{}; s.Push(1) }\nfunc b() { p := &Plain{}; p.Push() }\n');
        expect(edges(g, 'calls').sort()).toEqual(['a -> Stack.Push', 'b -> Plain.Push']);
    });

    it('does not turn an import into a symbol, and still records the dependency once', async () => {
        const g = await parse('imp.go', 'package main\nimport (\n  "fmt"\n  alias "github.com/x/y"\n)\nfunc run() { fmt.Println() }\n');
        expect(symbols(g)).toEqual(['run']);
        const deps = g.edges.filter(e => e.edge_type === 'depends_on').map(e => `${e.from_qname.includes('#') ? tail(e.from_qname) : 'file'} -> ${e.to_qname}`);
        expect(deps.sort()).toEqual([`file -> package:fmt`, `file -> package:github.com/x/y`]);
    });
});

describe('Python nested functions and super()', () => {
    it('keeps same-named nested functions of different functions apart', async () => {
        const g = await parse('nest.py', 'def a():\n    def wrapper():\n        return 1\n    return wrapper()\ndef b():\n    def wrapper():\n        return 2\n    return wrapper()\n');
        expect(symbols(g).sort()).toEqual(['a', 'a.wrapper', 'b', 'b.wrapper']);
        expect(edges(g, 'calls').sort()).toEqual(['a -> a.wrapper', 'b -> b.wrapper']);
    });

    it('resolves a call between sibling nested functions and qualifies a method\'s nested function', async () => {
        const g = await parse('sib.py', 'def outer():\n    def one():\n        return two()\n    def two():\n        return 1\n    return one()\nclass C:\n    def m(self):\n        def inner():\n            return 1\n        return inner()\n')
        expect(symbols(g).sort()).toEqual(['c', 'c.m', 'c.m.inner', 'outer', 'outer.one', 'outer.two']);
        expect(edges(g, 'calls').sort()).toEqual(['c.m -> c.m.inner', 'outer -> outer.one', 'outer.one -> outer.two']);
    });

    it('keeps the members of a class inside a function under the class', async () => {
        const g = await parse('local_class.py', 'def outer():\n    class C:\n        def m(self):\n            def helper(): pass\n            helper()\n');
        const own = g.nodes.filter(n => n.symbol_type !== 'file').map(n => n.qualified_name.split('#')[1]);
        expect(own).toEqual(['outer', 'c', 'c.m', 'c.m.helper']);
    });

    it('does not resolve a bare call in a nested function to a method of the enclosing class', async () => {
        const g = await parse('bare.py', 'class C:\n    def helper(self): pass\n    def m(self):\n        def inner():\n            return helper()\n        return inner()\n');
        expect(edges(g, 'calls')).not.toContain('c.m.inner -> c.helper');
    });

    it('makes no edge to `super` itself and keeps the edge to the base method', async () => {
        const g = await parse('sup.py', 'class A:\n    def helper(self): pass\nclass B(A):\n    def helper(self):\n        super().helper()\n');
        expect(edges(g, 'calls')).toEqual(['b.helper -> A.helper']);
    });
});

describe('imports are dependencies, not symbols', () => {
    /** depends_on edges as "from -> to", with `file` for an edge that starts at the file node. */
    const deps = (g: DeltaGraph) => g.edges.filter(e => e.edge_type === 'depends_on')
        .map(e => `${e.from_qname.includes('#') ? tail(e.from_qname) : 'file'} -> ${e.to_qname}`).sort();

    it('Java', async () => {
        const g = await parse('Imp.java', 'package p;\nimport java.util.List;\nimport static java.lang.Math.*;\npublic class A { void f() { g(); } void g() {} }\n');
        expect(symbols(g).sort()).toEqual(['a', 'a.f', 'a.g']);
        expect(deps(g)).toEqual(['file -> java.lang.Math', 'file -> java.util.List']);
        expect(edges(g, 'calls')).toEqual(['a.f -> a.g']);
    });

    it('C#', async () => {
        const g = await parse('imp.cs', 'using System;\nusing static System.Math;\nclass A { void F() { G(); } void G() { } }\n');
        expect(symbols(g).sort()).toEqual(['a', 'a.f', 'a.g']);
        expect(deps(g)).toEqual(['file -> System', 'file -> System.Math']);
    });

    it('Kotlin', async () => {
        const g = await parse('imp.kt', 'package p\nimport java.util.List\nimport a.b.C as D\nclass A {\n    fun f() { g() }\n    fun g() {}\n}\n');
        expect(symbols(g).sort()).toEqual(['a', 'a.f', 'a.g']);
        expect(deps(g)).toEqual(['file -> package:a.b.C', 'file -> package:java.util.List']);
    });

    it('C and C++ includes', async () => {
        for (const [name, lib] of [['imp.c', 'stdio.h'], ['imp.cpp', 'vector']]) {
            const g = await parse(name, `#include <${lib}>\n#include "missing.h"\nint g() { return 1; }\nint f() { return g(); }\n`);
            expect(symbols(g).sort()).toEqual(['f', 'g']);
            expect(deps(g)).toEqual(['file -> header:missing.h', `file -> header:${lib}`]);
        }
    });

    it('a quoted include of a file in the project is one edge to that file', async () => {
        fs.writeFileSync(path.join(dir, 'util.h'), 'int g();\n');
        const g = await parse('use.c', '#include "util.h"\nint f() { return g(); }\n');
        expect(g.edges.filter(e => e.edge_type === 'depends_on').map(e => [e.from_qname, e.to_qname])).toEqual([[toCanonical(path.join(dir, 'use.c')), toCanonical(path.join(dir, 'util.h'))]]);
    });

    it('Rust `use` and `mod`', async () => {
        const g = await parse('imp.rs', 'use std::collections::HashMap;\nuse crate::foo::{bar, baz};\nmod inner;\nmod body { pub fn h() {} }\nfn g() {}\nfn f() { g(); }\n');
        expect(g.nodes.filter(n => n.symbol_type === 'field')).toEqual([]);
        expect(symbols(g).sort()).toEqual(['body', 'body.h', 'f', 'g', 'inner']);
        const d = deps(g);
        // `mod inner;` names a file; an inline module is no dependency at all.
        expect(d.filter(x => /inner/.test(x)).sort()).toEqual([`file -> ${toCanonical(path.join(dir, 'inner.rs'))}`, `file -> ${toCanonical(path.join(dir, 'inner', 'mod.rs'))}`].sort());
        expect(d.filter(x => x.includes('body'))).toEqual([]);
        expect(d.filter(x => x.startsWith('file -> crate:'))).toEqual(['file -> crate:HashMap', 'file -> crate:baz']);
    });

    it('GDScript `extends` keeps its inherits edge and is no symbol', async () => {
        const g = await parse('imp.gd', 'extends Node\nclass_name Foo\nfunc g():\n\tpass\n');
        expect(symbols(g).sort()).toEqual(['foo', 'g']);
        expect(g.edges.filter(e => e.edge_type === 'inherits').map(e => e.to_qname)).toEqual(['class:Node']);
    });

    it('PHP and Python never made import symbols', async () => {
        const php = await parse('imp.php', '<?php\nnamespace A;\nuse Foo\\Bar;\nfunction g() {}\n');
        expect(symbols(php)).toEqual(['g']);
        const py = await parse('imp.py', 'import os\nfrom . import s\ndef g(): pass\n');
        expect(symbols(py)).toEqual(['g']);
        expect(deps(py)).toContain('file -> pypi:os');
    });
});

describe('Go generic parameter types', () => {
    it('types a parameter declared `*Stack[int]`, a value `Stack[int]` and a two-argument generic', async () => {
        const g = await parse('par.go', 'package main\ntype Stack[T any] struct{}\nfunc (s *Stack[T]) Push(x T) { s.other() }\nfunc (s *Stack[T]) other() {}\ntype Pair[K comparable, V any] struct{}\nfunc (p Pair[K, V]) A() {}\nfunc use(s *Stack[int]) { s.Push(1) }\nfunc use2(s Stack[int]) { s.Push(1) }\nfunc use3(p *Pair[string, int]) { p.A() }\n');
        expect(edges(g, 'calls').sort()).toEqual(['stack.push -> stack.other', 'use -> Stack.Push', 'use2 -> Stack.Push', 'use3 -> Pair.A']);
    });

    it('does not type a Python parameter annotated with a subscript, nor a Go slice or map', async () => {
        const py = await parse('sub.py', 'def f(c: Box[int], rs: List[Repo]):\n    c.m()\n    rs.append(1)\n');
        expect(edges(py, 'calls').sort()).toEqual(['f -> c.m', 'f -> rs.append']);
        const go = await parse('sl.go', 'package main\ntype Repo struct{}\nfunc (r *Repo) Load() {}\nfunc use(rs []Repo, m map[string]Repo) { rs.Load(); m.Load() }\n');
        expect(edges(go, 'calls').sort()).toEqual(['use -> m.Load', 'use -> rs.Load']);
    });
});

describe('through the update pipeline', () => {
    async function index(files: Record<string, string>) {
        const root = fs.mkdtempSync(path.join(dir, 'proj-'));
        for (const [name, src] of Object.entries(files)) fs.writeFileSync(path.join(root, name), src);
        const manager = new DatabaseManager(':memory:');
        const db = manager.getDb();
        const pipeline = new UpdatePipeline(db, new NodeRepository(db), new EdgeRepository(db), createDefaultParser());
        (pipeline as any).embeddingManager = { refreshAll: async () => {}, isAvailable: false };
        return { root, manager, db, pipeline };
    }
    const callPairs = (db: any) => (db.prepare(`SELECT f.qualified_name AS f, t.qualified_name AS t FROM edges e JOIN nodes f ON f.id = e.from_id JOIN nodes t ON t.id = e.to_id WHERE e.edge_type = 'calls'`).all() as { f: string; t: string }[])
        .map(r => `${tail(r.f)} -> ${tail(r.t)}`).sort();

    it('links a method call through a generic constructor\'s return type', async () => {
        const { root, manager, db, pipeline } = await index({ 'g.go': 'package main\ntype Pair[K any] struct{ k K }\nfunc (p Pair[K]) String() string { return "" }\nfunc NewPair[K any](k K) *Pair[K] { return &Pair[K]{k} }\nfunc run() { p := NewPair(1); p.String() }\n' });
        try {
            await pipeline.processBatch([{ event: 'ADD', file_path: path.join(root, 'g.go'), commit: 'c' }], 1);
            expect(callPairs(db)).toEqual(['run -> newpair', 'run -> pair.string']);
        } finally { manager.dispose(); }
    });

    it('links a call into a Rust impl of a type from another file, and the implements edge from the type', async () => {
        const { root, manager, db, pipeline } = await index({
            'model.rs': 'pub trait Shape { fn area(&self) -> f64; }\npub struct Sq;\n',
            'imp.rs': 'use crate::model::{Shape, Sq};\nimpl Shape for Sq { fn area(&self) -> f64 { 1.0 } }\n',
        });
        try {
            await pipeline.processBatch(['model.rs', 'imp.rs'].map(f => ({ event: 'ADD' as const, file_path: path.join(root, f), commit: 'c' })), 1);
            const nodes = (db.prepare('SELECT qualified_name AS q, symbol_type AS t FROM nodes').all() as { q: string; t: string }[]).map(r => `${r.t} ${tail(r.q)}`);
            expect(nodes).toContain('function sq.area');
            expect(nodes.filter(n => n.startsWith('class'))).toEqual(['class sq']);
        } finally { manager.dispose(); }
    });

    it('resolves a call to a function of an included header', async () => {
        const { root, manager, db, pipeline } = await index({
            'b.h': 'int shared_helper(int x) { return x; }\n',
            'a.c': '#include "b.h"\nint f() { return shared_helper(1); }\n',
        });
        try {
            await pipeline.processBatch(['b.h', 'a.c'].map(f => ({ event: 'ADD' as const, file_path: path.join(root, f), commit: 'c' })), 1);
            expect(callPairs(db)).toEqual(['f -> shared_helper']);
            const symbolsOfA = (db.prepare("SELECT symbol_type AS t FROM nodes WHERE file_path LIKE '%a.c'").all() as { t: string }[]).map(r => r.t).sort();
            expect(symbolsOfA).toEqual(['file', 'function']);
        } finally { manager.dispose(); }
    });

    it('scopes a call to the file a Rust `use` names, where the name alone would be ambiguous', async () => {
        const { root, manager, db, pipeline } = await index({});
        try {
            const w = (name: string, src: string) => { fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), src); };
            w('Cargo.toml', '[package]\nname = "x"\n');
            w('src/lib.rs', 'mod a;\nmod b;\nmod c;\n');
            w('src/a.rs', 'pub fn helper() {}\n');
            w('src/b.rs', 'pub fn helper() {}\n');
            w('src/c.rs', 'use crate::b::helper;\npub fn run() { helper(); }\n');
            const names = ['lib', 'a', 'b', 'c'].map(n => path.join(root, 'src', `${n}.rs`));
            await pipeline.processBatch(names.map(f => ({ event: 'ADD' as const, file_path: f, commit: 'c' })), 1);
            expect((db.prepare(`SELECT f.qualified_name AS f, t.qualified_name AS t FROM edges e JOIN nodes f ON f.id = e.from_id JOIN nodes t ON t.id = e.to_id WHERE e.edge_type = 'calls'`).all() as { f: string; t: string }[])
                .map(r => `${path.basename(r.f.split('#')[0])}#${tail(r.f)} -> ${path.basename(r.t.split('#')[0])}#${tail(r.t)}`)).toEqual(['c.rs#run -> b.rs#helper']);
        } finally { manager.dispose(); }
    });

    it('moves an annotation on a nested Python function to its new qualified name', async () => {
        const { root, manager, db, pipeline } = await index({ 'n.py': 'def outer():\n    def inner():\n        return 1\n    return inner()\n' });
        try {
            const file = path.join(root, 'n.py');
            const legacy = toCanonical(`${file}#inner`);
            db.prepare('INSERT INTO annotations (node_qname, kind, body, author, created_at, commit_hash) VALUES (?, ?, ?, ?, ?, ?)').run(legacy, 'note', 'keep me', 'test', 1, null);
            await pipeline.processBatch([{ event: 'ADD', file_path: file, commit: 'c' }], 1);
            const rows = db.prepare('SELECT node_qname AS q FROM annotations').all() as { q: string }[];
            expect(rows.map(r => tail(r.q))).toEqual(['outer.inner']);
        } finally { manager.dispose(); }
    });
});

describe('TypeScript and JavaScript: imports of files of the project', () => {
    const ts = new TypeScriptParser();
    let n = 0;
    /** Writes `files` (name to source) into a fresh folder, parses `main` and returns its depends_on targets relative to that folder. */
    async function deps(files: Record<string, string>, main = 'main.ts'): Promise<string[]> {
        const root = fs.mkdtempSync(path.join(dir, `ts${n++}-`));
        for (const [name, src] of Object.entries(files)) {
            fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
            fs.writeFileSync(path.join(root, name), src);
        }
        const g = await ts.parse(path.join(root, main), 'c', n);
        const prefix = toCanonical(root) + '/';
        return g.edges.filter(e => e.edge_type === 'depends_on').map(e => e.to_qname.startsWith(prefix) ? e.to_qname.slice(prefix.length) : e.to_qname).sort();
    }

    it('links a relative import, an index file and a type-only import', async () => {
        expect(await deps({
            'main.ts': "import { a } from './a';\nimport type { B } from './lib';\nimport './side';\nexport const x = a;\n",
            'a.ts': 'export const a = 1;\n', 'lib/index.ts': 'export type B = number;\n', 'side.ts': 'export {};\n',
        })).toEqual(['a.ts', 'lib/index.ts', 'side.ts']);
    });

    it('links `export … from`, `import x = require()`, `import()` and an import type', async () => {
        expect(await deps({
            'main.ts': "export * from './re';\nexport { c } from './c';\nimport d = require('./d');\nexport const lazy = () => import('./lazy');\nexport type T = typeof import('./ty');\n",
            're.ts': 'export const r = 1;\n', 'c.ts': 'export const c = 1;\n', 'd.ts': 'export = 1;\n', 'lazy.ts': 'export const l = 1;\n', 'ty.ts': 'export const t = 1;\n',
        })).toEqual(['c.ts', 'd.ts', 'lazy.ts', 're.ts', 'ty.ts']);
    });

    it('links a require() with a string literal in a JavaScript file', async () => {
        expect(await deps({ 'main.js': "const u = require('./util');\nmodule.exports = u;\n", 'util.js': 'module.exports = 1;\n' }, 'main.js')).toEqual(['util.js']);
    });

    it('emits one edge however often a file is imported, and none for itself', async () => {
        expect(await deps({
            'main.ts': "import { a } from './a';\nexport { a } from './a';\nimport { m } from './main';\nexport const x = a + (m ?? 0);\n",
            'a.ts': 'export const a = 1;\n',
        })).toEqual(['a.ts']);
    });

    it('keeps a package as `package:` and links nothing in node_modules or for a missing file', async () => {
        const d = await deps({
            'main.ts': "import { x } from 'somepkg';\nimport { y } from './missing';\nexport const z = [x, y];\n",
            'node_modules/somepkg/index.ts': 'export const x = 1;\n',
        });
        expect(d).toEqual(['package:somepkg']);
    });
});

describe('Rust: `use` of a module of the crate depends on its file', () => {
    let crate: string;
    // `mod x;` lists both files it may be in, and the pipeline drops the one that does not exist.
    const rel = (g: DeltaGraph) => [...new Set(g.edges.filter(e => e.edge_type === 'depends_on' && !e.to_qname.startsWith('crate:'))
        .filter(e => fs.existsSync(path.join(crate, e.to_qname.replace(toCanonical(crate) + '/', ''))))
        .map(e => e.to_qname.replace(toCanonical(crate) + '/', '')))].sort();
    const write = (name: string, src: string) => {
        fs.mkdirSync(path.dirname(path.join(crate, name)), { recursive: true });
        fs.writeFileSync(path.join(crate, name), src);
    };
    const parseRs = (name: string) => parser.parse(path.join(crate, name), 'c', 1);

    beforeAll(() => {
        crate = fs.mkdtempSync(path.join(dir, 'crate-'));
        write('Cargo.toml', '[package]\nname = "x"\n');
        write('src/lib.rs', 'mod a;\nmod b;\nuse a::inner::X;\nuse std::collections::HashMap;\nuse serde::Serialize;\npub fn root() {}\n');
        write('src/a.rs', 'use crate::b::Item;\nuse super::root;\nuse self::inner::X;\nuse crate::b::{helper as h, Other, self};\nuse crate::missing::Thing;\nmod inner;\n');
        write('src/a/inner.rs', 'use super::super::b::Item;\npub struct X;\n');
        write('src/b/mod.rs', 'pub struct Item;\npub fn helper() {}\npub struct Other;\nuse crate::a::*;\n');
    });

    it('resolves `crate::`, `self::`, `super::`, groups, aliases and wildcards by walking mod files', async () => {
        expect(rel(await parseRs('src/a.rs'))).toEqual(['src/a/inner.rs', 'src/b/mod.rs', 'src/lib.rs'].sort());
        expect(rel(await parseRs('src/a/inner.rs'))).toEqual(['src/b/mod.rs']);
        expect(rel(await parseRs('src/b/mod.rs'))).toEqual(['src/a.rs']);
    });

    it('resolves a 2018 path through a child module, and nothing for std or other crates', async () => {
        // `mod a; mod b;` give src/a.rs and src/b/mod.rs; only `use a::inner::X` reaches src/a/inner.rs.
        expect(rel(await parseRs('src/lib.rs'))).toEqual(['src/a.rs', 'src/a/inner.rs', 'src/b/mod.rs']);
    });

    it('an unknown module resolves to the deepest file that exists, not to a guess', async () => {
        const g = await parseRs('src/a.rs');
        expect(rel(g)).not.toContain('src/missing.rs');
    });

    it('makes no file edge for a file outside src, and none when lib.rs and main.rs both exist for a root item', async () => {
        write('src/bin/tool.rs', 'use crate::b::Item;\nfn main() {}\n');
        expect(rel(await parseRs('src/bin/tool.rs'))).toEqual([]);
        write('src/main.rs', 'fn main() {}\n');
        write('src/c.rs', 'use crate::root_item;\n');
        expect(rel(await parseRs('src/c.rs'))).toEqual([]);
        fs.rmSync(path.join(crate, 'src/main.rs'));
    });
});

describe('Java and Kotlin: an import of a type of the project depends on its file', () => {
    let root: string;
    const write = (name: string, src: string) => {
        fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
        fs.writeFileSync(path.join(root, name), src);
    };
    // Qualified names are lower case.
    const files = async (name: string) => (await parser.parse(path.join(root, name), 'c', 1)).edges
        .filter(e => e.edge_type === 'depends_on' && e.to_qname.startsWith(toCanonical(root)))
        .map(e => e.to_qname.replace(toCanonical(root) + '/', '')).sort();

    beforeAll(() => {
        root = fs.mkdtempSync(path.join(dir, 'jvm-'));
        write('src/main/java/a/b/C.java', 'package a.b;\npublic class C { public static class In {} public static void f() {} }\n');
        write('src/main/java/a/b/D.java', 'package a.b;\npublic class D {}\n');
        write('src/main/java/a/x/Main.java', 'package a.x;\nimport a.b.C;\nimport a.b.C.In;\nimport static a.b.C.f;\nimport a.b.*;\nimport java.util.List;\nimport a.b.Missing;\npublic class Main {}\n');
        write('src/test/java/a/x/MainTest.java', 'package a.x;\nimport a.b.D;\nimport a.x.Main;\nclass MainTest {}\n');
        write('src/main/kotlin/k/Util.kt', 'package k\nclass Util\nfun helper() {}\n');
        write('src/main/kotlin/k/Other.kt', 'package k\nclass Elsewhere\n');
        write('src/main/kotlin/k/User.kt', 'package k\nimport k.Util\nimport k.Elsewhere\nimport k.helper\nimport a.b.C\nimport kotlin.io.*\nclass User\n');
        write('src/main/java/dup/One.java', 'package dup;\npublic class One {}\n');
        write('src/main/kotlin/dup/One.kt', 'package dup;\nclass One\n');
        write('src/main/java/dup/Use.java', 'package dup;\nimport dup.One;\nclass Use {}\n');
    });

    it('Java: finds the file of a type, of a nested type and of a static member, and nothing for a wildcard, a library or a missing type', async () => {
        expect(await files('src/main/java/a/x/Main.java')).toEqual(['src/main/java/a/b/c.java']);
    });

    it('Java: a test imports from main, and its own package-mate file by name', async () => {
        expect(await files('src/test/java/a/x/MainTest.java')).toEqual(['src/main/java/a/b/d.java', 'src/main/java/a/x/main.java']);
    });

    it('Kotlin: finds a file declaring the type, also a Java one; a function, a library and a type in another file give none', async () => {
        expect(await files('src/main/kotlin/k/User.kt')).toEqual(['src/main/java/a/b/c.java', 'src/main/kotlin/k/util.kt']);
    });

    it('two files that could be the one give no edge', async () => {
        expect(await files('src/main/java/dup/Use.java')).toEqual([]);
    });

    it('a file without a package gives no edge, and the existing name edges stay', async () => {
        write('loose/Loose.java', 'import a.b.C;\nclass Loose {}\n');
        const g = await parser.parse(path.join(root, 'loose/Loose.java'), 'c', 1);
        expect(g.edges.filter(e => e.edge_type === 'depends_on').map(e => e.to_qname)).toEqual(['a.b.C']);
    });
});

describe('PHP: `use` through composer PSR-4 and `require` of a spelled-out path', () => {
    let root: string;
    const write = (name: string, src: string) => {
        fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
        fs.writeFileSync(path.join(root, name), src);
    };
    const files = async (name: string) => (await parser.parse(path.join(root, name), 'c', 1)).edges
        .filter(e => e.edge_type === 'depends_on').map(e => e.to_qname.replace(toCanonical(root) + '/', '')).sort();

    beforeAll(() => {
        root = fs.mkdtempSync(path.join(dir, 'php-'));
        write('composer.json', JSON.stringify({ autoload: { 'psr-4': { 'App\\': 'app/', 'App\\Models\\': ['models/', 'more/'] } }, 'autoload-dev': { 'psr-4': { 'Tests\\': 'tests/' } } }));
        write('app/Service/Mailer.php', '<?php\nnamespace App\\Service;\nclass Mailer {}\n');
        write('models/User.php', '<?php\nnamespace App\\Models;\nclass User {}\n');
        write('app/Models/User.php', '<?php\nnamespace App\\Models;\nclass User {}\n');
        write('app/helpers.php', '<?php\nfunction h() {}\n');
        write('lib/x.php', '<?php\n');
        write('app/Main.php', '<?php\nnamespace App;\nuse App\\Service\\Mailer;\nuse App\\Models\\{User, Missing};\nuse Vendor\\Pkg\\Thing;\nuse function App\\helpers\\f;\nuse App\\Service\\Mailer as M2;\nrequire __DIR__ . \'/helpers.php\';\nrequire_once dirname(__DIR__) . \'/lib/x.php\';\ninclude \'helpers.php\';\nrequire $dynamic;\nclass Main {}\n');
    });

    it('resolves a class by the PSR-4 prefix (the longest first, directories in order) and a path spelled with __DIR__ or dirname()', async () => {
        expect(await files('app/Main.php')).toEqual(['app/helpers.php', 'app/service/mailer.php', 'lib/x.php', 'models/user.php']);
    });

    it('resolves nothing for a project without composer.json, and nothing for a path that is not spelled out', async () => {
        const bare = fs.mkdtempSync(path.join(dir, 'php-bare-'));
        fs.writeFileSync(path.join(bare, 'a.php'), '<?php\nuse App\\Service\\Mailer;\nrequire "b.php";\nrequire "package.json";\nrequire $x;\n');
        fs.writeFileSync(path.join(bare, 'b.php'), '<?php\n');
        const g = await parser.parse(path.join(bare, 'a.php'), 'c', 1);
        expect(g.edges.filter(e => e.edge_type === 'depends_on')).toEqual([]);
    });
});

describe('TypeScript: imports through `paths`, `baseUrl` and linked workspace packages', () => {
    let n = 0;
    /** A fresh project folder with `files` written into it, and a parser of its own. */
    function project(files: Record<string, string>) {
        const root = fs.mkdtempSync(path.join(dir, `tsp${n++}-`));
        for (const [name, src] of Object.entries(files)) {
            fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
            fs.writeFileSync(path.join(root, name), src);
        }
        const parser = new TypeScriptParser();
        let version = 0;
        return {
            root,
            async parse(file: string, newBatch = true): Promise<DeltaGraph> {
                return parser.parse(path.join(root, file), 'c', newBatch ? ++version : version);
            },
        };
    }
    const rel = (root: string, q: string) => q.replace(toCanonical(root) + '/', '');
    const deps = (root: string, g: DeltaGraph) => g.edges.filter(e => e.edge_type === 'depends_on').map(e => rel(root, e.to_qname)).sort();
    const calls = (root: string, g: DeltaGraph) => g.edges.filter(e => e.edge_type === 'calls').map(e => rel(root, e.to_qname)).sort();
    const lib = 'export function helper() { return 1; }\n';
    const useAlias = (spec: string) => `import { helper } from '${spec}';\nexport const x = helper();\n`;

    it('resolves `paths` aliases: the file edge and the call, and no package edge for the alias', async () => {
        const p = project({
            'tsconfig.json': '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } } }',
            'src/lib/x.ts': lib, 'src/app.ts': useAlias('@/lib/x'),
        });
        const g = await p.parse('src/app.ts');
        expect(deps(p.root, g)).toEqual(['src/lib/x.ts']);
        expect(calls(p.root, g)).toEqual(['src/lib/x.ts#helper']);
    });

    it('resolves a bare `baseUrl` import, and `extends` with comments and trailing commas in the config', async () => {
        const p = project({
            'base.json': '{\n  // shared\n  "compilerOptions": { "baseUrl": "src", "paths": { "~/*": ["lib/*",], }, },\n}\n',
            'tsconfig.json': '{ "extends": "./base.json", /* none */ }',
            'src/lib/y.ts': lib, 'src/app.ts': "import { helper } from 'lib/y';\nimport { helper as h2 } from '~/y';\nexport const x = [helper(), h2()];\n",
        });
        expect(deps(p.root, await p.parse('src/app.ts'))).toEqual(['src/lib/y.ts']);
    });

    it('reads jsconfig.json for JavaScript files', async () => {
        const p = project({
            'jsconfig.json': '{ "compilerOptions": { "baseUrl": ".", "paths": { "#/*": ["lib/*"] } } }',
            'lib/z.js': 'export function helper() { return 1; }\n', 'app.js': useAlias('#/z'),
        });
        expect(deps(p.root, await p.parse('app.js'))).toEqual(['lib/z.js']);
    });

    it('leaves an alias to a missing file as a package edge and links nothing', async () => {
        const p = project({
            'tsconfig.json': '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } } }',
            'src/app.ts': useAlias('@/lib/missing'),
        });
        expect(deps(p.root, await p.parse('src/app.ts'))).toEqual(['package:@/lib/missing']);
    });

    it('lets an alias shadow a package of the same name inside its config only', async () => {
        const p = project({
            'shimmed/tsconfig.json': '{ "compilerOptions": { "baseUrl": ".", "paths": { "lodash": ["shim/lodash.ts"] } } }',
            'shimmed/shim/lodash.ts': lib, 'shimmed/app.ts': useAlias('lodash'),
            'plain/app.ts': useAlias('lodash'),
            'node_modules/lodash/index.d.ts': 'export function helper(): number;\n',
        });
        expect(deps(p.root, await p.parse('shimmed/app.ts'))).toEqual(['shimmed/shim/lodash.ts']);
        expect(deps(p.root, await p.parse('plain/app.ts', false))).toEqual(['package:lodash']);
    });

    it('keeps two configs of one repository apart, in one batch and one parser', async () => {
        const config = '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } } }';
        const p = project({
            'packages/a/tsconfig.json': config, 'packages/a/src/util.ts': lib, 'packages/a/src/app.ts': useAlias('@/util'),
            'packages/b/tsconfig.json': config, 'packages/b/src/util.ts': lib, 'packages/b/src/app.ts': useAlias('@/util'),
        });
        const a = await p.parse('packages/a/src/app.ts');
        const b = await p.parse('packages/b/src/app.ts', false);
        const a2 = await p.parse('packages/a/src/app.ts', false);
        expect(deps(p.root, a)).toEqual(['packages/a/src/util.ts']);
        expect(deps(p.root, b)).toEqual(['packages/b/src/util.ts']);
        expect(deps(p.root, a2)).toEqual(['packages/a/src/util.ts']);
        expect(calls(p.root, b)).toEqual(['packages/b/src/util.ts#helper']);
    });

    it('takes the settings from the referenced config of a Vite-style solution tsconfig', async () => {
        const p = project({
            'tsconfig.json': '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }, { "path": "./tsconfig.node.json" }] }',
            'tsconfig.app.json': '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } }, "include": ["src"] }',
            'tsconfig.node.json': '{ "include": ["vite.config.ts"] }',
            'src/c/x.ts': lib, 'src/app.ts': useAlias('@/c/x'),
        });
        expect(deps(p.root, await p.parse('src/app.ts'))).toEqual(['src/c/x.ts']);
    });

    it('follows a workspace package linked into node_modules when it is inside the repository, and not one outside it', async () => {
        const p = project({
            '.git/HEAD': 'ref: refs/heads/main\n',
            'packages/core/package.json': '{ "name": "@app/core", "main": "src/index.ts" }',
            'packages/core/src/index.ts': lib,
            'apps/web/app.ts': useAlias('@app/core'),
            'apps/web/other.ts': useAlias('@outside/lib'),
        });
        const outside = fs.mkdtempSync(path.join(dir, 'outside-'));
        fs.writeFileSync(path.join(outside, 'package.json'), '{ "name": "@outside/lib", "main": "index.ts" }');
        fs.writeFileSync(path.join(outside, 'index.ts'), lib);
        try {
            fs.mkdirSync(path.join(p.root, 'node_modules/@app'), { recursive: true });
            fs.mkdirSync(path.join(p.root, 'node_modules/@outside'), { recursive: true });
            fs.symlinkSync(path.join(p.root, 'packages/core'), path.join(p.root, 'node_modules/@app/core'), 'junction');
            fs.symlinkSync(outside, path.join(p.root, 'node_modules/@outside/lib'), 'junction');
        } catch {
            return; // links cannot be made here
        }
        expect(deps(p.root, await p.parse('apps/web/app.ts'))).toEqual(['packages/core/src/index.ts']);
        expect(deps(p.root, await p.parse('apps/web/other.ts', false))).toEqual(['package:@outside/lib']);
    });

    it('a project reached through a link to its folder still follows its workspace packages', async () => {
        const p = project({
            '.git/HEAD': 'ref: refs/heads/main\n',
            'packages/core/package.json': '{ "name": "@app/core", "main": "src/index.ts" }',
            'packages/core/src/index.ts': lib,
            'apps/web/app.ts': useAlias('@app/core'),
        });
        const through = path.join(dir, `through${n++}`);
        try {
            fs.mkdirSync(path.join(p.root, 'node_modules/@app'), { recursive: true });
            fs.symlinkSync(path.join(p.root, 'packages/core'), path.join(p.root, 'node_modules/@app/core'), 'junction');
            fs.symlinkSync(p.root, through, 'junction');
        } catch {
            return; // links cannot be made here
        }
        const g = await new TypeScriptParser().parse(path.join(through, 'apps/web/app.ts'), 'c', 1);
        // By the path the project was opened with, which is how the index names its files.
        expect(deps(through, g)).toEqual(['packages/core/src/index.ts']);
        expect(g.edges.filter(e => e.edge_type === 'calls').map(e => e.to_qname)).toEqual([expect.stringMatching(new RegExp(`^${toCanonical(through)}/packages/core/src/index\\.ts#`))]);
    });

    it('lists the folder of a linked package in importWords, so a file added to it later is found', async () => {
        const p = project({
            '.git/HEAD': 'ref: refs/heads/main\n',
            'packages/core/package.json': '{ "name": "@app/core" }',
            'packages/core/index.ts': lib,
            'apps/web/app.ts': useAlias('@app/core/sub'),
        });
        try {
            fs.mkdirSync(path.join(p.root, 'node_modules/@app'), { recursive: true });
            fs.symlinkSync(path.join(p.root, 'packages/core'), path.join(p.root, 'node_modules/@app/core'), 'junction');
        } catch {
            return;
        }
        const g = await p.parse('apps/web/app.ts');
        expect(g.importWords).toContain(importPathKey(path.join(p.root, 'packages/core/sub')));
        // A package that is not a link has no folder of the project to name.
        const plain = project({ 'a.ts': useAlias('lodash/fp') });
        expect((await plain.parse('a.ts')).importWords).toEqual([]);
    });

    it('reports every path an alias could stand for in importWords, so a file created later is linked; a plain package is not', async () => {
        const p = project({
            'tsconfig.json': '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*", "generated/*"] } } }',
            'src/app.ts': useAlias('@/lib/Late') + "import { other } from 'lodash';\nexport const y = other;\n",
        });
        const g = await p.parse('src/app.ts');
        expect(g.importWords).toContain(importPathKey(path.join(p.root, 'src/lib/Late')));
        expect(g.importWords).toContain(importPathKey(path.join(p.root, 'generated/lib/Late')));
        // baseUrl makes `lodash` a candidate too: the file `<root>/lodash`.
        expect(g.importWords!.filter(w => w.includes('lodash'))).toEqual([importPathKey(path.join(p.root, 'lodash'))]);
    });

    it('has no alias words without a config', async () => {
        const p = project({ 'src/app.ts': useAlias('@/lib/Late') });
        expect((await p.parse('src/app.ts')).importWords).toEqual([]);
    });

    it('sees an edited tsconfig in the next batch', async () => {
        const p = project({
            'tsconfig.json': '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } } }',
            'src/a/x.ts': lib, 'src/b/x.ts': lib, 'src/app.ts': useAlias('@/x'),
        });
        expect(deps(p.root, await p.parse('src/app.ts'))).toEqual(['package:@/x']);
        fs.writeFileSync(path.join(p.root, 'tsconfig.json'), '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/b/*"] } } }');
        expect(deps(p.root, await p.parse('src/app.ts'))).toEqual(['src/b/x.ts']);
    });
});

describe('Markdown headings: annotations written under the old ASCII slug', () => {
    async function indexMarkdown(src: string, annotatedAs: string[]) {
        const root = fs.mkdtempSync(path.join(dir, 'md-'));
        const file = path.join(root, 'plan.md');
        fs.writeFileSync(file, src);
        const manager = new DatabaseManager(':memory:');
        const db = manager.getDb();
        const pipeline = new UpdatePipeline(db, new NodeRepository(db), new EdgeRepository(db), createDefaultParser());
        (pipeline as any).embeddingManager = { refreshAll: async () => {}, isAvailable: false };
        const insert = db.prepare('INSERT INTO annotations (node_qname, kind, body, author, created_at, commit_hash) VALUES (?, ?, ?, ?, ?, ?)');
        for (const slug of annotatedAs) insert.run(`${toCanonical(file)}#${slug}`, 'note', `on ${slug}`, 'test', 1, null);
        await pipeline.processBatch([{ event: 'ADD', file_path: file, commit: 'c' }], 1, undefined, { replaceAll: true });
        const rows = (db.prepare('SELECT node_qname AS q, body FROM annotations ORDER BY id').all() as { q: string; body: string }[])
            .map(r => `${r.q.slice(r.q.indexOf('#') + 1)} <- ${r.body}`);
        manager.dispose();
        return rows;
    }

    it('moves an annotation to the one heading that had that old slug', async () => {
        expect(await indexMarkdown('# Plan\n## Café menu\ntext\n', ['caf-menu'])).toEqual(['café-menu <- on caf-menu']);
    });

    it('leaves it when two headings had that old slug', async () => {
        expect(await indexMarkdown('## Café menu\na\n## Cafè menu\nb\n', ['caf-menu'])).toEqual(['caf-menu <- on caf-menu']);
    });

    it('leaves it when a heading is named that way now', async () => {
        expect(await indexMarkdown('## Café menu\na\n## Caf menu\nb\n', ['caf-menu'])).toEqual(['caf-menu <- on caf-menu']);
    });

    it('does not touch an annotation of an ASCII heading, and loses none', async () => {
        expect(await indexMarkdown('## Plan\na\n## Café\nb\n', ['plan', 'caf', 'gone'])).toEqual(['plan <- on plan', 'café <- on caf', 'gone <- on gone']);
    });

    it('an annotation of a heading that is deleted stays where it is, and does not move to a heading that shares its old slug', async () => {
        const root = fs.mkdtempSync(path.join(dir, 'md-del-'));
        const file = path.join(root, 'plan.md');
        fs.writeFileSync(file, '## Caf menu\na\n## Café menu\nb\n');
        const manager = new DatabaseManager(':memory:');
        const db = manager.getDb();
        const pipeline = new UpdatePipeline(db, new NodeRepository(db), new EdgeRepository(db), createDefaultParser());
        (pipeline as any).embeddingManager = { refreshAll: async () => {}, isAvailable: false };
        await pipeline.processBatch([{ event: 'ADD', file_path: file, commit: 'c' }], 1, undefined, { replaceAll: true });
        db.prepare('INSERT INTO annotations (node_qname, kind, body, author, created_at, commit_hash) VALUES (?, ?, ?, ?, ?, ?)')
            .run(`${toCanonical(file)}#caf-menu`, 'note', 'on the heading Caf menu', 'test', 1, null);
        fs.writeFileSync(file, '## Café menu\nb\n');
        await pipeline.processBatch([{ event: 'MODIFY', file_path: file, commit: 'd' }], 2);
        const rows = (db.prepare('SELECT node_qname AS q FROM annotations').all() as { q: string }[]).map(r => r.q.slice(r.q.indexOf('#') + 1));
        manager.dispose();
        expect(rows).toEqual(['caf-menu']);
    });
});

describe('C, C++, PHP, C# and Kotlin parser gaps', () => {
    it('C: extracts pointer-returning functions and attributes calls inside them, without indexing prototypes', async () => {
        const g = await parse('ptrs.c', [
            'char *proto_only(const char *s);',
            'void helper(void) {}',
            'char *dup_str(const char *s) { helper(); return 0; }',
            'int **get_matrix(void) { return 0; }',
        ].join('\n'));
        expect(symbols(g).sort()).toEqual(['dup_str', 'get_matrix', 'helper']);
        expect(edges(g, 'calls')).toEqual(['dup_str -> helper']);
    });

    it('C++: captures template base classes without inventing inherits edges from template fields', async () => {
        const g = await parse('tmpl.cpp', [
            'template <typename T> class Base {};',
            'template <typename T> class Box {};',
            'class Derived : public Base<int> {',
            '    Box<int> field;',
            '    void run() {}',
            '};',
        ].join('\n'));
        expect(edges(g, 'inherits')).toEqual(['derived -> Base<int>']);
    });

    it('PHP: resolves qualified extends/implements/trait use via PSR-4 and skips vendor classes of the same short name', async () => {
        const root = fs.mkdtempSync(path.join(dir, 'php-qual-'));
        fs.mkdirSync(path.join(root, 'app'), { recursive: true });
        fs.writeFileSync(path.join(root, 'composer.json'), JSON.stringify({ autoload: { 'psr-4': { 'App\\': 'app/' } } }));
        const modelFile = path.join(root, 'app', 'Model.php');
        const repoFile = path.join(root, 'app', 'Repo.php');
        const traitFile = path.join(root, 'app', 'LogTrait.php');
        const userFile = path.join(root, 'app', 'User.php');
        const vendorChildFile = path.join(root, 'app', 'VendorChild.php');
        fs.writeFileSync(modelFile, '<?php\nnamespace App;\nclass Model { public function save() {} }\n');
        fs.writeFileSync(repoFile, '<?php\nnamespace App;\ninterface Repo {}\n');
        fs.writeFileSync(traitFile, '<?php\nnamespace App;\ntrait LogTrait {}\n');
        fs.writeFileSync(userFile, '<?php\nnamespace App;\nclass User extends \\App\\Model implements \\App\\Repo {\n    use \\App\\LogTrait;\n    public function go() { $this->save(); }\n}\n');
        fs.writeFileSync(vendorChildFile, '<?php\nnamespace App;\nclass VendorChild extends \\Vendor\\Orm\\Model {\n    public function go() { $this->save(); }\n}\n');

        const manager = new DatabaseManager(':memory:');
        const db = manager.getDb();
        const nodeRepo = new NodeRepository(db);
        const edgeRepo = new EdgeRepository(db);
        const pipeline = new UpdatePipeline(db, nodeRepo, edgeRepo, createDefaultParser());
        (pipeline as any).embeddingManager = { refreshAll: async () => {}, isAvailable: false };
        await pipeline.processBatch(
            [modelFile, repoFile, traitFile, userFile, vendorChildFile].map(f => ({ event: 'ADD' as const, file_path: f, commit: 'c' })),
            1, undefined, { replaceAll: true }
        );

        const rels = (file: string, sym: string, type: string) => {
            const n = nodeRepo.getNodeByQualifiedName(`${toCanonical(file)}#${sym}`);
            if (!n?.id) return [];
            return edgeRepo.getOutgoingEdges(n.id, type as any).map(e => tail(nodeRepo.getNodeById(e.to_id)!.qualified_name)).sort();
        };
        expect(rels(userFile, 'user', 'inherits')).toEqual(['logtrait', 'model']);
        expect(rels(userFile, 'user', 'implements')).toEqual(['repo']);
        expect(rels(userFile, 'user.go', 'calls')).toEqual(['model.save']);
        // Vendor base of the same short name must produce neither inherits nor a false call to App\Model#save.
        expect(rels(vendorChildFile, 'vendorchild', 'inherits')).toEqual([]);
        expect(rels(vendorChildFile, 'vendorchild.go', 'calls')).toEqual([]);
        manager.dispose();
    });

    it('Rust & C++: strips generic/turbofish type arguments on calls', async () => {
        const rs = await parse('turbo.rs', [
            'fn helper<T>() {}',
            'struct S;',
            'impl S {',
            '    fn get<T>(&self) {}',
            '    fn run(&self) { helper::<i32>(); self.get::<i32>(); }',
            '}',
        ].join('\n'));
        expect(edges(rs, 'calls').sort()).toEqual(['s.run -> helper', 's.run -> s.get']);

        const cpp = await parse('tcall.cpp', [
            'template <typename T> void make(T x) {}',
            'struct Q { template <typename T> void get() {} };',
            'void run(Q& q) { make<int>(3); q.get<int>(); }',
        ].join('\n'));
        expect(edges(cpp, 'calls').sort()).toEqual(['run -> Q.get', 'run -> make']);
    });

    it('C#: captures constructors and generic calls while keeping receiver qualification on generic member calls', async () => {
        const g = await parse('Gen.cs', [
            'class Repo { public void Find<T>() {} }',
            'class Svc {',
            '    private Repo repo;',
            '    public Svc(Repo r) { this.repo = r; Init(); }',
            '    void Init() {}',
            '    void Find() {}',
            '    void Create<T>() {}',
            '    void Run() { repo.Find<string>(); Create<int>(); }',
            '}',
        ].join('\n'));
        expect(symbols(g)).toContain('svc.svc');
        const calls = edges(g, 'calls').sort();
        expect(calls).toContain('svc.svc -> svc.init');
        expect(calls).toContain('svc.run -> svc.create');
        expect(calls).toContain('svc.run -> Repo.Find');
        // Receiver-qualified `repo.Find<string>()` must NOT resolve to `svc.find`.
        expect(calls).not.toContain('svc.run -> svc.find');
    });

    it('Kotlin: captures object_declaration inheritance without adding inherits for anonymous object expressions', async () => {
        const g = await parse('obj.kt', [
            'interface Repo<T>',
            'object DefaultRepo : Repo<String>',
            'class Holder {',
            '    fun make() { val x = object : Repo<String> {} }',
            '}',
        ].join('\n'));
        expect(edges(g, 'inherits')).toEqual(['defaultrepo -> class:Repo<String>']);
    });
});
