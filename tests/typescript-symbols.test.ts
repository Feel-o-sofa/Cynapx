/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 *
 * Which TypeScript and JavaScript functions are symbols, what they are called,
 * and which symbol a call belongs to.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createDefaultParser } from '../src/indexer/default-parser';
import { toCanonical } from '../src/utils/paths';

let dir: string;
const parser = createDefaultParser();
beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-ts-')); });
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Writes the files, parses the last one. Names are given without the folder. */
async function parse(files: Record<string, string>) {
    const root = fs.mkdtempSync(path.join(dir, 'case-'));
    let last = '';
    for (const [name, source] of Object.entries(files)) {
        last = path.join(root, name);
        fs.writeFileSync(last, source);
    }
    const graph = await parser.parse(last, 'c', 1);
    const own = toCanonical(last);
    const short = (q: string) => q.startsWith(own) ? q.slice(own.length) || 'file' : q.replace(toCanonical(root) + '/', '');
    return {
        symbols: graph.nodes.filter(n => n.symbol_type !== 'file').map(n => `${n.symbol_type} ${short(n.qualified_name)}`),
        calls: graph.edges.filter(e => e.edge_type === 'calls').map(e => `${short(e.from_qname)} -> ${short(e.to_qname)}`),
        asValues: graph.edges.filter(e => e.edge_type === 'dynamic_calls').map(e => `${short(e.from_qname)} -> ${short(e.to_qname)}`),
        node: (name: string) => graph.nodes.find(n => short(n.qualified_name) === name),
    };
}

describe('files', () => {
    it.each(['tsx', 'jsx', 'mts', 'cts', 'mjs', 'cjs'])('.%s is parsed', async ext => {
        const g = await parse({ [`a.${ext}`]: 'function x() {}\nfunction y() { x(); }\n' });
        expect(g.symbols).toEqual(['function #x', 'function #y']);
        expect(g.calls).toEqual(['#y -> #x']);
    });
});

describe('functions held by a variable or property', () => {
    it('are symbols and own the calls in their body', async () => {
        const g = await parse({ 'a.ts': `
            function x(): number { return 1; }
            /** Runs x. */
            export const arrow = async (n: number): Promise<number> => x();
            const expr = function () { x(); };
            const cast = (() => x()) as () => number;
            arrow(1);
        ` });
        expect(g.symbols).toEqual(['function #x', 'function #arrow', 'function #expr', 'function #cast']);
        expect(g.calls).toEqual(['#arrow -> #x', '#expr -> #x', '#cast -> #x', 'file -> #arrow']);
        expect(g.node('#arrow')).toMatchObject({ signature: '(n: number): Promise<number>', docstring: 'Runs x.' });
    });

    it('include class properties and members of a module-level object', async () => {
        const g = await parse({ 'a.ts': `
            function x() {}
            class Panel { private onClick = () => { x(); }; open() { this.onClick(); } }
            export const api = { get: () => x(), nested: { put() { x(); } } };
            api.get();
        ` });
        expect(g.symbols).toEqual(['function #x', 'class #panel', 'method #panel.onclick', 'method #panel.open', 'method #api.get', 'method #api.nested.put']);
        expect(g.calls).toEqual(['#panel.onclick -> #x', '#panel.open -> #panel.onclick', '#api.get -> #x', '#api.nested.put -> #x', 'file -> #api.get']);
        expect(g.node('#panel.onclick')?.visibility).toBe('private');
    });

    it('do not include callbacks, plain values or what a callback declares', async () => {
        const g = await parse({ 'a.ts': `
            function x() {}
            export const size = 3;
            export const list = [1].map(n => { x(); return n; });
            it('one', () => { const run = () => x(); run(); });
            it('two', () => { const run = () => x(); run(); });
        ` });
        expect(g.symbols).toEqual(['function #x']);
        expect(g.calls.filter(c => c.endsWith('#x'))).toEqual(['file -> #x', 'file -> #x', 'file -> #x']);
        expect(g.calls.filter(c => c.includes('#run'))).toEqual([]);
    });
});

describe('names', () => {
    it('are the path of the declarations around a symbol', async () => {
        const g = await parse({ 'a.ts': `
            function x() {}
            function y() {}
            function one() { function helper() { x(); } helper(); }
            function two() { const helper = () => { y(); }; helper(); }
            namespace A { export function init() { x(); } }
            namespace B { export function init() { y(); } }
            function init() {}
            const p = { start() { x(); } };
            const q = { start() { y(); } };
            type Port = { open(): void };
            type Door = { open(): void };
            A.init(); init();
        ` });
        expect(new Set(g.symbols).size).toBe(g.symbols.length);
        expect(g.calls).toEqual([
            '#one.helper -> #x', '#one -> #one.helper', '#two.helper -> #y', '#two -> #two.helper',
            '#a.init -> #x', '#b.init -> #y', '#p.start -> #x', '#q.start -> #y', 'file -> #a.init', 'file -> #init',
        ]);
    });

    it('keep the name of a default export, across files', async () => {
        const named = await parse({ 'lib.ts': 'export default class Client { run() {} }\nexport function run() {}\n' });
        expect(named.symbols).toEqual(['class #client', 'method #client.run', 'function #run']);
        const user = await parse({
            'lib.ts': 'export default class Client { run() {} }\n',
            'anon.ts': 'export default function () {}\n',
            'arrow.ts': 'export default () => {};\n',
            'user.ts': "import C from './lib'; import f from './anon'; import g from './arrow';\nfunction go() { new C().run(); f(); g(); }\n",
        });
        expect(user.calls.sort()).toEqual(['#go -> anon.ts#default', '#go -> arrow.ts#default', '#go -> lib.ts#client', '#go -> lib.ts#client.run']);
        expect((await parse({ 'anon.ts': 'export default function () {}\n' })).symbols).toEqual(['function #default']);
        expect((await parse({ 'arrow.ts': 'export default () => {};\n' })).symbols).toEqual(['function #default']);
    });
});

describe('calls', () => {
    it('through a parameter or local variable do not reach a function of that name', async () => {
        const g = await parse({ 'a.ts': `
            function run() {}
            function each(run: () => void) { run(); }
            function pick(o: { run: () => void }) { const { run } = o; run(); }
            [run].forEach(run => run());
        ` });
        expect(g.calls.filter(c => c.endsWith('-> #run'))).toEqual([]);
    });

    it('are found through !, as, parentheses, call, apply, bind, a tagged template and a decorator', async () => {
        const g = await parse({ 'a.ts': `
            function run(...a: unknown[]) {}
            function mark(target: unknown, ...rest: unknown[]): void {}
            class Box {
                done?: () => void;
                stop() {}
                @mark go() {
                    run!(); (run as () => void)(); (run)(); run.call(this, 1); run.apply(this, []); run.bind(this)(); run\`x\`;
                    this.stop!(); this.stop.call(this); new (Box)();
                }
            }
            class Phone { call() {} ring(p: Phone) { p.call(); } }
        ` });
        expect(g.calls.filter(c => c.endsWith('-> #run'))).toEqual(Array(7).fill('#box.go -> #run'));
        expect(g.calls.filter(c => c.endsWith('-> #box.stop'))).toHaveLength(2);
        expect(g.calls).toEqual(expect.arrayContaining(['#box.go -> #box', '#box.go -> #mark', '#phone.ring -> #phone.call']));
    });

    it('include new, JSX elements and a function property handed over', async () => {
        const g = await parse({ 'a.tsx': `
            import * as React from 'react';
            class Store {}
            export const Card = React.memo(() => <div onClick={() => {}} />);
            class Page {
                private pick = () => {};
                private label = 'x';
                render() { new Store(); return <Card onPick={this.pick} title={this.label}><span /></Card>; }
            }
        ` });
        expect(g.symbols).toContain('function #card');
        expect(g.calls.filter(c => c.startsWith('#page'))).toEqual(['#page.render -> #store', '#page.render -> #card']);
        expect(g.asValues).toEqual(['#page.render -> #page.pick']);
        expect(g.calls.some(c => /#(div|span)$/.test(c))).toBe(false);
    });
});

describe('a member of an interface with a function type', () => {
    it('is a method, however it is written, and has its callers', async () => {
        const g = await parse({ 'deps.ts': `
            export interface Deps { ready(): void; load: (id: string) => number; done?: () => void; fail: ((e: Error) => void) | undefined | null; }
            export type Hooks = { start: () => void; port: number };
        `, 'a.ts': `
            import { Deps, Hooks } from './deps';
            function go(d: Deps, h: Hooks) { d.ready(); d.load('x'); d.done?.(); d.fail!(new Error()); h.start(); setTimeout(d.load); }
        ` });
        expect(g.calls.filter(c => c.includes('deps.ts'))).toEqual(['#go -> deps.ts#deps.ready', '#go -> deps.ts#deps.load', '#go -> deps.ts#deps.done', '#go -> deps.ts#deps.fail', '#go -> deps.ts#hooks.start']);
        expect(g.asValues).toEqual(['#go -> deps.ts#deps.load']);
        const deps = await parse({ 'deps.ts': `
            export interface Deps { ready(): void; load: (id: string) => number; done?: () => void; name: string; either: string | (() => void); make: Maker; }
            export type Hooks = { start: () => void; port: number };
            type Maker = () => void;
            function inline(o: { cb: () => void }) { o.cb(); }
        ` });
        expect(deps.symbols.sort()).toEqual([
            'function #inline', 'interface #deps', 'method #deps.done', 'method #deps.load', 'method #deps.ready', 'method #hooks.start',
        ]);
    });
});

describe('a member taken out of an object by its name', () => {
    const props = 'export interface Props { onChange: (v: string) => void; onSave(): void; label: string; }\nexport interface Other { onChange: (v: string) => void; }\n';
    const of = async (code: string) => {
        const g = await parse({ 'props.ts': props, 'a.ts': `import { Props, Other } from './props';\n${code}` });
        return { calls: g.calls.filter(c => c.includes('props.ts')), asValues: g.asValues.filter(c => c.includes('props.ts')) };
    };

    it.each([
        ['a parameter', 'export function Editor({ onChange, onSave: save }: Props) { onChange("x"); save(); }'],
        ['a const', 'export function Editor(props: Props) { const { onChange, onSave: save } = props; onChange("x"); save(); }'],
        ['a function inside', 'export function Editor({ onChange, onSave: save }: Props) { [1].forEach(() => { onChange("x"); save(); }); }'],
    ])('leads to the member, from %s', async (_, code) => {
        expect(await of(code)).toEqual({ calls: ['#editor -> props.ts#props.onchange', '#editor -> props.ts#props.onsave'], asValues: [] });
    });

    it('is handed over as the member', async () => {
        expect(await of('export function Editor({ onChange }: Props) { setTimeout(onChange); return { onChange }; }'))
            .toEqual({ calls: [], asValues: ['#editor -> props.ts#props.onchange', '#editor -> props.ts#props.onchange'] });
    });

    it.each([
        ['a default value may run instead', 'export function Editor({ onChange = () => {} }: Partial<Props>) { onChange("x"); }'],
        ['one of two interfaces is meant', 'export function Editor({ onChange }: Props | Other) { onChange("x"); }'],
        ['the value is one of two', 'export function Editor(a: Props, b: Props, c: boolean) { const { onChange } = c ? a : b; onChange("x"); }'],
        ['a parameter only has the name', 'export function Editor(onChange: () => void) { onChange(); }'],
        ['the rest holds it', 'export function Editor({ label, ...onChange }: any) { onChange("x"); }'],
    ])('leads nowhere when %s', async (_, code) => {
        expect(await of(code)).toEqual({ calls: [], asValues: [] });
    });
});

describe('functions made by a wrapper', () => {
    it('are symbols with their callers and calls: useCallback, debounce, nested wrappers', async () => {
        const g = await parse({ 'a.tsx': `
            import * as React from 'react';
            import { useCallback, useEffect, useMemo, memo, forwardRef } from 'react';
            import _, { debounce } from 'lodash';
            function send(q: string) {}
            const search = debounce((q: string) => send(q), 300);
            const init = _.once(function () { send('i'); });
            const Row = memo(forwardRef((p, ref) => { send('r'); return null; }));
            function Page() {
                const search = useCallback(() => { send('p'); }, []);
                const drop = React.useCallback(async (e: Event) => { search(); }, [search]);
                const total = useMemo(() => { send('m'); return 1; }, [search]);
                useEffect(() => { drop(); }, [drop, search]);
                return <div onDrop={drop} />;
            }
            search('outer');
        ` });
        expect(g.symbols.filter(s => !/#send$/.test(s)).sort()).toEqual([
            'function #init', 'function #page', 'function #page.drop', 'function #page.search', 'function #row', 'function #search',
        ]);
        expect(g.calls.filter(c => /#(send|search|page[.]\w+)$/.test(c)).sort()).toEqual([
            '#init -> #send', '#page -> #page.drop', '#page -> #send', '#page.drop -> #page.search', '#page.search -> #send',
            '#row -> #send', '#search -> #send', 'file -> #search',
        ]);
        expect(g.asValues).toEqual(['#page -> #page.drop']);
    });

    it('are not what an event handler or a value is assigned to', async () => {
        const g = await parse({ 'a.ts': `
            function go() {}
            const off = emitter.once('ready', () => go());
            const same = memo(Base, (a, b) => { go(); return a === b; });
            const rows = items.map(() => go());
        ` });
        expect(g.symbols).toEqual(['function #go']);
        expect(g.calls).toEqual(Array(3).fill('file -> #go'));
    });
});

describe('functions used as values', () => {
    it('are linked to where they are handed over, and not counted as calls', async () => {
        const g = await parse({ 'lib.ts': 'export function away() {}\nexport class Repo { save() {} }\n', 'a.tsx': `
            import * as React from 'react';
            import { away, Repo } from './lib';
            function run() {}
            const tick = () => {};
            class Box { go() {} list() { return [this.go, tick]; } }
            function args(r: Repo) { setTimeout(run); setTimeout(away, 1); on(r.save); }
            function values(c: boolean) { const table = { run, t: tick }; const pick = c ? run : (tick as any); return pick || away; }
            function view() { return <div onClick={run} />; }
            function preset(f = run) { let g; g = f ?? tick; }
        ` });
        expect(g.asValues).toEqual([
            '#box.list -> #box.go', '#box.list -> #tick',
            '#args -> #run', '#args -> lib.ts#away', '#args -> lib.ts#repo.save',
            '#values -> #run', '#values -> #tick', '#values -> #run', '#values -> #tick', '#values -> lib.ts#away',
            '#view -> #run', '#preset -> #run', '#preset -> #tick',
        ]);
        expect(g.calls.filter(c => / -> .*(run|tick|away|save|go)$/.test(c))).toEqual([]);
    });

    it('are not a call, a test, a type, a class, an import or an export', async () => {
        const g = await parse({ 'a.ts': `
            import { readFileSync } from 'fs';
            function run() { return 1; }
            class Client {}
            type Run = typeof run;
            function use(run2: () => number) { on(run2, Client, readFileSync); if (run) run(); run && run(); return typeof run === 'function' && run === use; }
            function own() { const run = 1; on(run); return { run }; }
            export { run };
            export default run;
        ` });
        expect(g.asValues).toEqual([]);
    });
});

describe('constructors', () => {
    it('are symbols, run by their class, and own the calls in their body', async () => {
        const g = await parse({ 'a.ts': `
            function x() {}
            class Base { constructor(n?: number); constructor(s: string); constructor(v?: unknown) { x(); } }
            class Child extends Base { field = x(); constructor(private readonly n: number) { super(); const later = () => x(); } }
            class Plain {}
            function make() { new Child(1); new Plain(); }
        ` });
        expect(g.symbols).toEqual(['function #x', 'class #base', 'method #base.constructor', 'class #child',
            'method #child.constructor', 'function #child.constructor.later', 'class #plain', 'function #make']);
        expect(g.calls).toEqual([
            '#base -> #base.constructor', '#base.constructor -> #x',
            '#child -> #x', '#child -> #child.constructor', '#child.constructor -> #base', '#child.constructor.later -> #x',
            '#make -> #child', '#make -> #plain',
        ]);
        expect(g.node('#child.constructor')).toMatchObject({ signature: '(n: number): Child' });
    });

    it('of a class expression belong to what is around it', async () => {
        const g = await parse({ 'a.ts': `
            function x() {}
            function make() { return new (class { constructor() { x(); } })(); }
        ` });
        expect(g.symbols).toEqual(['function #x', 'function #make']);
        expect(g.calls).toEqual(['#make -> #x']);
    });

    it('in JavaScript leave the members they assign under their own name', async () => {
        const g = await parse({ 'a.js': `
            function x() {}
            class Client { constructor() { this.run = () => { const inner = () => x(); inner(); }; const helper = () => x(); } }
        ` });
        expect(g.symbols).toEqual(['function #x', 'class #client', 'method #client.constructor', 'function #client.run',
            'function #client.run.inner', 'function #client.constructor.helper']);
    });
});

describe('getters and setters', () => {
    const BOX = `
        export function load() { return 1; }
        export function save(n: number) {}
        export class Box {
            plain = 0;
            get size(): number { return load(); }
            other() {}
            set size(n: number) { save(n); }
            get maker(): () => number { return load; }
            static get size(): number { return 2; }
        }
    `;
    it('of one property are one symbol, which owns the calls of both', async () => {
        const g = await parse({ 'a.ts': `
            function load() { return 1; }
            function save(n: number) {}
            class Box {
                /** How big it is. */
                private get size(): number { return n > 1 ? load() : 0; }
                private set size(n: number) { if (n) save(n); }
                set only(n: number) { save(n); }
            }
        ` });
        expect(g.symbols).toEqual(['function #load', 'function #save', 'class #box', 'method #box.size', 'method #box.only']);
        expect(g.calls).toEqual(['#box.size -> #load', '#box.size -> #save', '#box.only -> #save']);
        expect(g.node('#box.size')).toMatchObject({ signature: 'get/set size: number', return_type: 'number', visibility: 'private', start_line: 6, end_line: 7, cyclomatic: 3, docstring: 'How big it is.' });
    });

    it('are called by whoever reads or writes the property', async () => {
        const g = await parse({ 'box.ts': BOX, 'user.ts': `
            import { Box } from './box';
            function read(b: Box) { return b.size; }
            function write(b: Box) { b.size = 1; }
            function both(b: Box) { b.size += 1; }
            function text(b: Box) { return b['size']; }
            function unpack(b: Box) { const { size, plain } = b; return size; }
            function param({ size: s }: Box) { return s; }
            function maybe(b?: Box) { return b?.size; }
            function assign(b: Box) { let size; ({ size } = b); return size; }
            function nested(b: Box) { let s; ({ b: { size: s } } = { b }); return { size: s }; }
            function run(b: Box) { return b.maker(); }
            function field(b: Box) { return b.plain; }
            type Size = Box['size'];
        ` });
        expect(g.calls).toEqual(['read', 'write', 'both', 'text', 'unpack', 'param', 'maybe', 'assign', 'nested'].map(f => `#${f} -> box.ts#box.size`)
            .concat('#run -> box.ts#box.maker'));
    });

    it('are shown together when nothing stands between them', async () => {
        const g = await parse({ 'box.ts': BOX.replace('Box {', 'Box {\n            get near() { return 1; }\n\n            set near(n) {}') });
        expect(g.node('#box.near')).toMatchObject({ start_line: 5, end_line: 7 });
        const size = g.node('#box.size')!;
        expect(size.end_line).toBe(size.start_line);
    });

    it('of something without a name belong to what is around it', async () => {
        const g = await parse({ 'a.ts': `
            function x() { return 1; }
            function each(f: () => void) { f(); }
            each(() => { const o = { get val() { return x(); } }; });
            each(() => { const o = { get val() { return x(); } }; });
            function pair() { return [{ get at() { return x(); } }, { get at() { return x(); } }]; }
            function make() { return class { get at() { return x(); } }; }
            type Typed = { get at(): number };
            const store = { get at() { return x(); } };
            function view() { return { get at() { return x(); } }; }
            class Both { static get n() { return x(); } get n() { return x(); } }
            class Semi { get n() { return 1; };
                set n(v) {} }
            store.at;
        ` });
        expect(g.symbols).toEqual(['function #x', 'function #each', 'function #pair', 'function #make', 'method #store.at',
            'function #view', 'method #view.at', 'class #both', 'method #both.n', 'class #semi', 'method #semi.n']);
        expect(g.calls.filter(c => c.endsWith('#x'))).toEqual(['file -> #x', 'file -> #x', '#pair -> #x', '#pair -> #x', '#make -> #x',
            '#store.at -> #x', '#view.at -> #x', '#both.n -> #x', '#both.n -> #x']);
        expect(g.calls).toContain('file -> #store.at');
        const semi = g.node('#semi.n')!;
        expect(semi.end_line - semi.start_line).toBe(1);
    });

    it('of a library are not symbols of the project', async () => {
        const g = await parse({ 'a.ts': 'function n(m: Map<string, string>) { return m.size; }\n' });
        expect(g.calls).toEqual([]);
    });
});

describe('plain JavaScript', () => {
    it('members assigned to exports, a prototype or this are symbols', async () => {
        const g = await parse({
            'lib.js': `
                function x() {}
                exports.run = function () { x(); };
                function Client() { this.close = function () { x(); }; }
                Client.prototype.send = function () { x(); };
            ` });
        expect(g.symbols).toEqual(['function #x', 'function #run', 'function #client', 'function #client.close', 'function #client.send']);
        expect(g.calls).toEqual(['#run -> #x', '#client.close -> #x', '#client.send -> #x']);
        const user = await parse({
            'lib.js': 'module.exports = { run() {}, stop: () => {} };\n',
            'user.js': "const lib = require('./lib');\nfunction go() { lib.run(); lib.stop(); }\n",
        });
        expect(user.calls).toEqual(expect.arrayContaining(['#go -> lib.js#run', '#go -> lib.js#stop']));
        expect((await parse({ 'lib.js': 'module.exports = { run() {}, stop: () => {} };\n' })).symbols).toEqual(['method #run', 'method #stop']);
    });

    it('an assignment in TypeScript defines nothing', async () => {
        const g = await parse({ 'a.ts': 'const o: any = {};\no.handler = () => {};\n' });
        expect(g.symbols).toEqual([]);
    });
});

it('every parsed extension is also watched', async () => {
    const { LanguageRegistry } = await import('../src/indexer/language-registry');
    const { TS_EXTENSIONS } = await import('../src/indexer/typescript-names');
    const watched = LanguageRegistry.getInstance().getAllExtensions();
    expect(TS_EXTENSIONS.filter(ext => !watched.includes(ext.slice(1)))).toEqual([]);
});
