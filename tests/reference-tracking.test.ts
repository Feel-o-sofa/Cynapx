/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 *
 * What an edit makes the index look at again, and what a package reference may
 * lead to. That the result equals a fresh index is the subject of sync-fuzz.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseManager } from '../src/db/database';
import { NodeRepository } from '../src/db/node-repository';
import { EdgeRepository } from '../src/db/edge-repository';
import { createDefaultParser } from '../src/indexer/default-parser';
import { UpdatePipeline } from '../src/indexer/update-pipeline';
import { toCanonical } from '../src/utils/paths';

const parser = createDefaultParser();
let root: string, manager: DatabaseManager, pipeline: UpdatePipeline, parsed: string[], version: number;

beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-refs-')));
    manager = new DatabaseManager(':memory:');
    const db = manager.getDb();
    parsed = [];
    version = 0;
    pipeline = new UpdatePipeline(db, new NodeRepository(db), new EdgeRepository(db), {
        supports: file => parser.supports(file),
        parse: (file, commit, v) => { parsed.push(path.basename(file)); return parser.parse(file, commit, v); },
    });
    (pipeline as any).embeddingManager = { refreshAll: async () => {}, isAvailable: false };
});
afterEach(() => { manager.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

/** Writes files (null deletes one), indexes them as one batch and gives the names of the files parsed for it. */
async function put(files: Record<string, string | null>): Promise<string[]> {
    parsed = [];
    const events = Object.entries(files).map(([name, text]) => {
        const file_path = path.join(root, name), existed = fs.existsSync(file_path);
        fs.mkdirSync(path.dirname(file_path), { recursive: true });
        if (text === null) fs.rmSync(file_path); else fs.writeFileSync(file_path, text);
        return { event: text === null ? 'DELETE' as const : existed ? 'MODIFY' as const : 'ADD' as const, file_path, commit: 'c' };
    });
    await pipeline.processBatch(events, ++version);
    return [...parsed].sort();
}
function edges(type: string): string[] {
    const short = (q: string) => q.replace(`${toCanonical(root)}/`, '');
    return (manager.getDb().prepare('SELECT f.qualified_name f, t.qualified_name t FROM edges e JOIN nodes f ON f.id = e.from_id JOIN nodes t ON t.id = e.to_id WHERE e.edge_type = ?').all(type) as { f: string; t: string }[])
        .map(e => `${short(e.f)} -> ${short(e.t)}`).sort();
}

describe('a resolved call follows a better, a lost and an ambiguous candidate', () => {
    const base = 'package p;\npublic class Base { public int run() { return 1; } }\n';
    const use = 'package p;\nclass Use { int go(Client c) { return c.run(); } }\n';

    it('moves from the inherited method to the override added later, and back', async () => {
        await put({ 'p/Base.java': base, 'p/Client.java': 'package p;\npublic class Client extends Base { }\n', 'p/Use.java': use });
        expect(edges('calls')).toEqual(['p/use.java#use.go -> p/base.java#base.run']);
        await put({ 'p/Client.java': 'package p;\npublic class Client extends Base { public int run() { return 2; } }\n' });
        expect(edges('calls')).toEqual(['p/use.java#use.go -> p/client.java#client.run']);
        await put({ 'p/Client.java': 'package p;\npublic class Client extends Base { }\n' });
        expect(edges('calls')).toEqual(['p/use.java#use.go -> p/base.java#base.run']);
    });

    it('drops the edge when a second candidate makes the name ambiguous, and restores it when that one goes', async () => {
        await put({ 'a/one.go': 'package a\n\nfunc Help() int { return 1 }\n', 'c/use.go': 'package c\n\nfunc Use() int { return Help() }\n' });
        expect(edges('calls')).toEqual(['c/use.go#use -> a/one.go#help']);
        await put({ 'b/two.go': 'package b\n\nfunc Help() int { return 2 }\n' });
        expect(edges('calls')).toEqual([]);
        await put({ 'b/two.go': null });
        expect(edges('calls')).toEqual(['c/use.go#use -> a/one.go#help']);
    });
});

describe('an edit parses no more files than it concerns', () => {
    const list = (extra = '') => `package p;\npublic class Bag { void add(int a) { } void add(String s) { } void add(Object o, int n) { } ${extra}}\n`;
    const others = {
        'p/Uses.java': 'package p;\nclass Uses { void go(Bag b) { b.add(1); } }\n',
        'p/Lib.java': 'package p;\nclass Lib { Object go(java.util.List<String> xs) { return xs.get(0); } }\n',
    };

    it('takes the overloads of an unchanged class for what they are, not for new symbols', async () => {
        await put({ 'p/Bag.java': list(), ...others });
        expect(await put({ 'p/Bag.java': `${list()}// a comment\n` })).toEqual(['Bag.java']);
    });

    it('leaves a call on a library type alone when a class gets a method of that name', async () => {
        await put({ 'p/Bag.java': list(), ...others });
        expect(await put({ 'p/Bag.java': list('Object get(int i) { return null; } ') })).not.toContain('Lib.java');
    });
});

describe('go.mod decides which imports are files of the project', () => {
    const files = { 'util/a.go': 'package util\n\nfunc Format() int { return 1 }\n', 'main.go': 'package main\n\nimport "example.com/app/util"\n\nfunc Go() int { return util.Format() }\n' };
    it('links and unlinks the imports of unchanged files, but not for a new requirement', async () => {
        await put({ 'go.mod': 'module example.com/app\n', ...files });
        expect(edges('depends_on')).toEqual(['main.go -> util/a.go']);
        expect(await put({ 'go.mod': 'module example.com/app\n\nrequire example.com/x v1.0.0\n' })).toEqual([]);
        await put({ 'go.mod': 'module example.com/other\n' });
        expect(edges('depends_on')).toEqual([]);
        await put({ 'go.mod': 'module example.com/app\n' });
        expect(edges('depends_on')).toEqual(['main.go -> util/a.go']);
        await put({ 'go.mod': null });
        expect(edges('depends_on')).toEqual([]);
    });
});

describe('a file written twice within one tick of the clock', () => {
    it('is read again, though its modification time is the same', async () => {
        const mod = (name: string) => `module example.com/${name}\n`;
        const files = { 'util/a.go': 'package util\n\nfunc Format() int { return 1 }\n', 'main.go': 'package main\n\nimport "example.com/app/util"\n\nfunc Go() int { return util.Format() }\n' };
        const tick = new Date(), at = () => fs.utimesSync(path.join(root, 'go.mod'), tick, tick);
        await put({ 'go.mod': mod('app'), ...files });
        const step = async (name: string) => {
            fs.writeFileSync(path.join(root, 'go.mod'), mod(name));
            at();
            await pipeline.processBatch([{ event: 'MODIFY', file_path: path.join(root, 'go.mod'), commit: 'c' }], ++version);
            return edges('depends_on');
        };
        expect(await step('oth')).toEqual([]);
        expect(await step('app')).toEqual(['main.go -> util/a.go']);
        expect(await step('oth')).toEqual([]);
    });
});

describe('a package is not the symbol that has its name', () => {
    it('gives package.json, Go, Rust and Python imports no edge to a function, class or config key', async () => {
        await put({
            'package.json': '{ "name": "x", "dependencies": { "typescript": "^5.0.0" } }\n',
            'data.json': '{ "typescript": { "precision": 1 } }\n',
            'log.go': 'package main\n\nimport "log"\n\nfunc Go() { log.Println("x") }\n',
            'src/lib.rs': 'use serde::Serialize;\nfn go() {}\n',
            'app.py': 'import requests\n\ndef go():\n    return requests.get("x")\n',
            'names.go': 'package names\n\nfunc log() {}\nfunc requests() {}\ntype Serialize struct{}\n',
        });
        expect(edges('depends_on')).toEqual([]);
    });
});

describe('a function imported by name is the one of that package', () => {
    const kt = (pkg: string, body: string) => `package ${pkg}\n${body}\n`;

    it('Kotlin: not one of the caller\'s own folder, with and without an alias', async () => {
        await put({
            'p/Help.kt': kt('p', 'fun help() {}\nclass Tool'), 'q/Help.kt': kt('q', 'fun help() {}\nclass Tool'),
            'q/A.kt': kt('q', 'import p.help\nfun a() { help() }'), 'q/B.kt': kt('q', 'fun b() { help() }'),
            'q/C.kt': kt('q', 'import p.help as h\nfun c() { h() }\nfun d() { help() }'), 'q/D.kt': kt('q', 'import p.Tool as T\nfun e() { T() }'),
            'q/E.kt': kt('q', 'import p.help\nclass E { fun help() {}\nfun go() { help() } }\nclass F { fun go() { help() } }'),
        });
        expect(edges('calls')).toEqual([
            'q/a.kt#a -> p/help.kt#help', 'q/b.kt#b -> q/help.kt#help', 'q/c.kt#c -> p/help.kt#help', 'q/c.kt#d -> q/help.kt#help',
            'q/d.kt#e -> p/help.kt#tool', 'q/e.kt#e.go -> q/e.kt#e.help', 'q/e.kt#f.go -> p/help.kt#help',
        ]);
    });

    it('Kotlin: the package the file declares counts, not its folder, and a library is not the project', async () => {
        await put({
            'a/util/U.kt': kt('org.x.a.util', 'fun help() {}\nfun retry() {}'), 'b/util/U.kt': kt('org.x.b.util', 'fun help() {}'), 'game/math/Max.kt': kt('game.math', 'fun max() {}'),
            'flat/One.kt': kt('one', 'fun near() {}'), 'flat/Two.kt': kt('two', 'import one.near\nfun f() { near() }'),
            'q/A.kt': kt('q', 'import org.x.b.util.help\nfun a() { help() }'), 'q/B.kt': kt('q', 'import org.lib.util.retry\nfun b() { retry() }'),
            'q/C.kt': kt('q', 'import kotlin.math.max\nfun c() { max() }'),
        });
        expect(edges('calls')).toEqual(['flat/two.kt#f -> flat/one.kt#near', 'q/a.kt#a -> b/util/u.kt#help']);
    });

    it('PHP: a vendor namespace with the last part of one of the project is not that one; case does not count', async () => {
        await put({
            'src/Util/r.php': '<?php\nnamespace App\\Util;\nfunction retry() {}\n',
            'src/a.php': '<?php\nnamespace App;\nuse function Vendor\\Util\\retry;\nfunction a() { retry(); }\n',
            'src/b.php': '<?php\nnamespace App;\nuse function app\\util\\retry;\nfunction b() { retry(); }\n',
        });
        expect(edges('calls')).toEqual(['src/b.php#b -> src/util/r.php#retry']);
    });

    it('whichever file of a batch comes first', async () => {
        await put({ 'a/A.kt': kt('a', 'import p.help\nfun a() { help() }'), 'z/Help.kt': kt('p', 'fun help() {}') });
        expect(edges('calls')).toEqual(['a/a.kt#a -> z/help.kt#help']);
    });

    it('follows a file into another package', async () => {
        await put({ 'x/Help.kt': kt('p', 'fun help() {}'), 'y/Help.kt': kt('r', 'fun help() {}'), 'q/A.kt': kt('q', 'import p.help\nfun a() { help() }') });
        expect(edges('calls')).toEqual(['q/a.kt#a -> x/help.kt#help']);
        await put({ 'x/Help.kt': kt('r', 'fun help() {}') });
        expect(edges('calls')).toEqual([]);
        await put({ 'y/Help.kt': kt('p', 'fun help() {}') });
        expect(edges('calls')).toEqual(['q/a.kt#a -> y/help.kt#help']);
    });

    it('PHP: `use function`, in a group and with an alias', async () => {
        const php = (ns: string, body: string) => `<?php\nnamespace ${ns};\n${body}\n`;
        await put({
            'src/help.php': php('P', 'function help() {}\nfunction other() {}'), 'app/help.php': php('Q', 'function help() {}\nfunction other() {}'),
            'app/a.php': php('Q', 'use function P\\help;\nfunction a() { Help(); }'), 'app/b.php': php('Q', 'use function P\\{help as h, other};\nfunction b() { h(); other(); }'),
            'app/c.php': php('Q', 'use P\\{function other, Cls};\nfunction c() { other(); help(); }'),
        });
        expect(edges('calls')).toEqual([
            'app/a.php#a -> src/help.php#help', 'app/b.php#b -> src/help.php#help', 'app/b.php#b -> src/help.php#other',
            'app/c.php#c -> app/help.php#help', 'app/c.php#c -> src/help.php#other',
        ]);
    });

    it('waits for the function when it is not there yet', async () => {
        await put({ 'q/Help.kt': kt('q', 'fun help() {}'), 'q/A.kt': kt('q', 'import p.help as h\nfun a() { h() }') });
        expect(edges('calls')).toEqual([]);
        await put({ 'p/Help.kt': kt('p', 'fun help() {}') });
        expect(edges('calls')).toEqual(['q/a.kt#a -> p/help.kt#help']);
    });
});
