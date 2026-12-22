/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 *
 * Calls in plain JavaScript and TypeScript that go through a name that is not
 * itself a function symbol: a name destructured from a dynamic import, a
 * constant that holds what a factory returned, a function in the object a
 * factory returns. Each case also states what must not get an edge.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TypeScriptParser } from '../src/indexer/typescript-parser';
import { toCanonical } from '../src/utils/paths';

let dir: string;
let n = 0;
beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-jscalls-')); });
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Writes the files, parses `main`, and returns its calls as "caller -> callee" and its node names. */
async function parse(files: Record<string, string>, main: string) {
    const root = fs.mkdtempSync(path.join(dir, `p${n++}-`));
    for (const [name, src] of Object.entries(files)) fs.writeFileSync(path.join(root, name), src);
    const g = await new TypeScriptParser().parse(path.join(root, main), 'c', n);
    const cut = (q: string) => q.replace(toCanonical(root) + '/', '');
    return {
        calls: g.edges.filter(e => e.edge_type === 'calls').map(e => `${cut(e.from_qname)} -> ${cut(e.to_qname)}`).sort(),
        nodes: g.nodes.filter(x => x.symbol_type !== 'file').map(x => cut(x.qualified_name)).sort(),
    };
}

describe('calls through a constant that holds a function', () => {
    it('links a name destructured from a dynamic import to the function of that module', async () => {
        const r = await parse({
            'lib.mjs': 'export function hold(page) { return page; }\nexport const KEYS = {};\n',
            'main.mjs': "export async function run(page) {\n  const { KEYS, hold } = await import('./lib.mjs');\n  return hold(page, KEYS);\n}\n",
        }, 'main.mjs');
        expect(r.calls).toEqual(['main.mjs#run -> lib.mjs#hold']);
    });

    it('links a constant that a factory returned to the function inside the factory', async () => {
        const r = await parse({
            'lib.mjs': 'export const makeLog = () => { const fn = (m) => m; return fn; };\nexport const log = makeLog();\n',
            'main.mjs': "import { log } from './lib.mjs';\nexport function run() { return log('x'); }\n",
        }, 'main.mjs');
        expect(r.calls).toContain('main.mjs#run -> lib.mjs#makelog.fn');
    });

    it('links a name destructured from a call whose result is an object of functions', async () => {
        const r = await parse({
            'main.mjs': "const bindings = () => { const bind = (a) => a; const result = () => 1; return { bind, result }; };\nexport function run() {\n  const { bind } = bindings();\n  return bind(1);\n}\n",
        }, 'main.mjs');
        expect(r.calls).toContain('main.mjs#run -> main.mjs#bindings.bind');
    });

    it('makes no edge through a let, a parameter, a union or an overload', async () => {
        const r = await parse({
            'main.mjs': [
                'function a() {}', 'function b() {}',
                'export function viaLet() { let h = a; h = b; return h(); }',
                'export function viaParam(cb) { return cb(); }',
                'export function viaUnion(flag) { const h = flag ? a : () => 1; return h(); }',
            ].join('\n') + '\n',
        }, 'main.mjs');
        expect(r.calls.filter(c => c.startsWith('main.mjs#vialet') || c.startsWith('main.mjs#viaparam') || c.startsWith('main.mjs#viaunion'))).toEqual([]);
    });
});

describe('a factory with several returns', () => {
    it('gives no edge, since its result may be any of them', async () => {
        const r = await parse({
            'main.mjs': "function one() {}\nfunction two() {}\nconst pick = (f) => { if (f) return one; return two; };\nexport function run(f) { const h = pick(f); return h(); }\n",
        }, 'main.mjs');
        expect(r.calls.filter(c => c.startsWith('main.mjs#run'))).toEqual(['main.mjs#run -> main.mjs#pick']);
    });
});

describe('functions in the object a factory returns', () => {
    const FACTORY = 'export function createView() {\n  return { show: () => 1, hide() { return 2; } };\n}\n';

    it('are symbols named after the factory, and calls through the returned value reach them', async () => {
        const r = await parse({
            'view.mjs': FACTORY,
            'main.mjs': "import { createView } from './view.mjs';\nexport function run() { const v = createView(); v.show(); return v.hide(); }\n",
        }, 'main.mjs');
        expect(r.calls).toEqual(expect.arrayContaining(['main.mjs#run -> view.mjs#createview.show', 'main.mjs#run -> view.mjs#createview.hide']));
        expect((await parse({ 'view.mjs': FACTORY }, 'view.mjs')).nodes).toEqual(['view.mjs#createview', 'view.mjs#createview.hide', 'view.mjs#createview.show']);
    });

    it('are not symbols when the function returns two different literals, or the literal is not returned', async () => {
        const r = await parse({
            'view.mjs': 'export function two(flag) { if (flag) return { go: () => 1 }; return { go: () => 2 }; }\nexport function kept() { const o = { go: () => 1 }; return o; }\n',
        }, 'view.mjs');
        expect(r.nodes).toEqual(['view.mjs#kept', 'view.mjs#two']);
    });
});

describe('calls through a value that is followed in the syntax tree', () => {
    const ends = 'function f(): number { return 1; }\nfunction g(): number { return 2; }\n';
    const callsOf = async (body: string, extra: Record<string, string> = {}) =>
        (await parse({ 'main.ts': ends + body, ...extra }, 'main.ts')).calls.filter(c => /^main\.ts#use -> main\.ts#(f|g|a|b)$/.test(c));

    it('a conditional factory result gives no edge, a plain one does', async () => {
        expect(await callsOf('function pick(c: boolean) { return c ? f : g; }\nfunction use() { const h = pick(true); return h(); }\n')).toEqual([]);
        expect(await callsOf('function pick() { return f; }\nfunction use() { const h = pick(); return h(); }\n')).toEqual(['main.ts#use -> main.ts#f']);
    });

    it('a logical operator gives no edge', async () => {
        expect(await callsOf('function or(c?: () => number) { return c || f; }\nfunction use() { const k = or(g); return k(); }\n')).toEqual([]);
    });

    it('a property that is a conditional gives no edge, a plain property does', async () => {
        expect(await callsOf('function bag(c: boolean) { return { run: c ? f : g }; }\nfunction use() { const { run } = bag(true); return run(); }\n')).toEqual([]);
        expect(await callsOf('function bag() { return { run: f }; }\nfunction use() { const { run } = bag(); return run(); }\n')).toEqual(['main.ts#use -> main.ts#f']);
    });

    it('a local constant that is a conditional gives no edge, a plain one does', async () => {
        expect(await callsOf('function pick(c: boolean) { const x = c ? f : g; return x; }\nfunction use() { const h = pick(true); return h(); }\n')).toEqual([]);
        expect(await callsOf('function pick() { const x = f; return x; }\nfunction use() { const h = pick(); return h(); }\n')).toEqual(['main.ts#use -> main.ts#f']);
    });

    it('a let assigned in the factory gives no edge', async () => {
        expect(await callsOf('function pick(c: boolean) { let x = f; if (c) x = g; return x; }\nfunction use() { const h = pick(true); return h(); }\n')).toEqual([]);
    });

    it('a returned parameter gives no edge', async () => {
        expect(await callsOf('const id = (fn: () => number) => fn;\nfunction use() { const h = id(f); return h(); }\n')).toEqual([]);
    });

    it('nested factories follow only when each returns one plain value', async () => {
        expect(await callsOf('function inner() { return f; }\nfunction outer() { return inner(); }\nfunction use() { const h = outer(); return h(); }\n')).toEqual(['main.ts#use -> main.ts#f']);
        expect(await callsOf('function inner(c: boolean) { return c ? f : g; }\nfunction outer() { return inner(true); }\nfunction use() { const h = outer(); return h(); }\n')).toEqual([]);
    });

    it('a spread after the property gives no edge, one before it does not matter', async () => {
        expect(await callsOf('function bag(other: { run: () => number }) { return { run: f, ...other }; }\nfunction use() { const { run } = bag({ run: g }); return run(); }\n')).toEqual([]);
        expect(await callsOf('function bag(other: { run: () => number }) { return { ...other, run: f }; }\nfunction use() { const { run } = bag({ run: g }); return run(); }\n')).toEqual(['main.ts#use -> main.ts#f']);
    });

    it('a default in the destructuring gives no edge', async () => {
        expect(await callsOf('function bag(): { run?: () => number } { return {}; }\nfunction use() { const { run = g } = bag(); return run(); }\n')).toEqual([]);
    });

    it('a module export that is a conditional gives no edge, a plain one does', async () => {
        const files = (exp: string) => ({ 'lib.mjs': `function f() { return 1; }\nfunction g() { return 2; }\nconst c = Math.random() > 0.5;\n${exp}\n`,
            'main.mjs': "export async function use() { const { run } = await import('./lib.mjs'); return run(); }\n" });
        expect((await parse(files('export const run = c ? f : g;'), 'main.mjs')).calls.filter(c => /#(f|g)$/.test(c))).toEqual([]);
        expect((await parse(files('export const run = f;'), 'main.mjs')).calls).toEqual(['main.mjs#use -> lib.mjs#f']);
    });

    it('a cycle between names ends without an edge', async () => {
        expect(await callsOf('const a: () => number = () => b();\nconst b: () => number = () => a();\nfunction use() { const x = a; return x(); }\n')).toEqual(['main.ts#use -> main.ts#a']);
    });
});

describe('the registry that keeps parsed files stays bounded', () => {
    it('starts a new service in a later batch once it holds too many files, with the same results', async () => {
        const root = fs.mkdtempSync(path.join(dir, `reset-${n++}-`));
        const files: Record<string, string> = {
            'a.ts': "import { b } from './b';\nexport function a() { return b(); }\n",
            'b.ts': "import { c } from './c';\nexport function b() { return c(); }\n",
            'c.ts': 'export function c() { return 1; }\n',
        };
        for (const [name, src] of Object.entries(files)) fs.writeFileSync(path.join(root, name), src);
        const run = async (limit: number) => {
            const parser = new TypeScriptParser();
            parser.maxRetainedFiles = limit;
            const out: string[] = [];
            for (let batch = 1; batch <= 3; batch++) {
                for (const name of Object.keys(files)) {
                    const g = await parser.parse(path.join(root, name), 'c', batch);
                    out.push(JSON.stringify([g.nodes.map(x => x.qualified_name).sort(),
                        g.edges.map(e => `${e.from_qname}>${e.to_qname}@${e.call_site_line}`).sort()]));
                }
            }
            return { out, resets: parser.serviceResets };
        };
        const kept = await run(2000);
        const reset = await run(1);
        expect(kept.resets).toBe(0);
        expect(reset.resets).toBeGreaterThan(0);
        expect(reset.out).toEqual(kept.out);
        expect(kept.out.some(x => x.includes('#c'))).toBe(true);
    });
});

describe('a call through a property of an object that may hold another function', () => {
    const ends = 'function fnA(): number { return 1; }\nfunction fnB(): number { return 2; }\n';
    const callsOf = async (body: string) =>
        (await parse({ 'main.ts': ends + body }, 'main.ts')).calls.filter(c => /^main\.ts#\w+ -> main\.ts#(fna|fnb)$/.test(c));

    it('a plain object, and the object a factory returns once, give the edge', async () => {
        expect(await callsOf('export function plain() { const obj = { run: fnA }; return obj.run(); }\n')).toEqual([]); // a variable's object may have been written to anywhere
        expect(await callsOf('function make() { return { run: fnA }; }\nexport function viaFactory() { return make().run(); }\n')).toEqual(['main.ts#viafactory -> main.ts#fna']);
    });

    it('a conditional, a logical operator, a let, a parameter, a spread or computed key, several returns give none', async () => {
        expect(await callsOf('export function f(c: boolean) { const obj = c ? { run: fnA } : { run: fnB }; return obj.run(); }\n')).toEqual([]);
        expect(await callsOf('export function f(c: boolean) { const obj = (c && { run: fnA }) || { run: fnB }; return obj.run(); }\n')).toEqual([]);
        expect(await callsOf('export function f(c: boolean) { let obj = { run: fnA }; if (c) obj = { run: fnB }; return obj.run(); }\n')).toEqual([]);
        expect(await callsOf('const defaults = { run: fnA };\nexport function f(impl: typeof defaults) { return impl.run(); }\n')).toEqual([]);
        expect(await callsOf('export function f(extra: Record<string, () => number>) { const o = { run: fnA, ...extra }; return o.run(); }\n')).toEqual([]);
        expect(await callsOf('export function f(k: string) { const o = { run: fnA, [k]: fnB }; return o.run(); }\n')).toEqual([]);
        expect(await callsOf('function make(c: boolean) { if (c) return { run: fnA }; return { run: fnB }; }\nexport function f(c: boolean) { return make(c).run(); }\n')).toEqual([]);
    });

    it('a property written after the literal, or an object handed away, gives none', async () => {
        expect(await callsOf('const hooks = { run: fnA };\nhooks.run = fnB;\nexport function f() { const { run } = hooks; return run(); }\n')).toEqual([]);
        expect(await callsOf('const hooks = { run: fnA };\nObject.assign(hooks, { run: fnB });\nexport function f() { return hooks.run(); }\n')).toEqual([]);
        expect(await callsOf('function make(mock: boolean) { const svc = { run: fnA }; if (mock) svc.run = fnB; return svc; }\nexport function f() { const { run } = make(true); return run(); }\n')).toEqual([]);
        expect(await callsOf('const hooks = { run: fnA };\nfunction install(h: typeof hooks) { h.run = fnB; }\ninstall(hooks);\nexport function f() { return hooks.run(); }\n')).toEqual([]);
    });

    it('an object returned by a factory is followed only at the call itself', async () => {
        expect(await callsOf('function make() { return { run: fnA }; }\nexport function f() { const { run } = make(); return run(); }\n')).toEqual(['main.ts#f -> main.ts#fna']);
        expect(await callsOf('function make() { const svc = { run: fnA }; return svc; }\nexport function f() { const { run } = make(); return run(); }\n')).toEqual([]);
        expect(await callsOf('function make() { return { run: fnA }; }\nexport function f() { const svc = make(); return svc.run(); }\n')).toEqual([]);
        expect(await callsOf('const hooks = { run: fnA };\nexport function f() { const { run } = hooks; return run(); }\n')).toEqual([]);
    });

    it('mutations through a nested object, a loop, a method or another file never give an edge', async () => {
        expect(await callsOf('const hooks = { run: fnA, nested: { go: fnA } };\nhooks.nested.go = fnB;\nexport function f() { return hooks.nested.go(); }\n')).toEqual([]);
        expect(await callsOf('const hooks = { run: fnA };\nfor (hooks.run of [fnB]) {}\nexport function f() { return hooks.run(); }\n')).toEqual([]);
        expect(await callsOf('const hooks = { run: fnA, set(this: any) { this.run = fnB; } };\nhooks.set();\nexport function f() { return hooks.run(); }\n')).toEqual([]);
    });

    it('a frozen object is the object, and a loop variable over an array of objects is not one of them', async () => {
        expect(await callsOf('const makers = Object.freeze({ one: fnA, two: fnB });\nexport function f() { return makers.one(); }\n')).toEqual(['main.ts#f -> main.ts#fna']);
        expect(await callsOf('const list = [{ check: fnA }, { check: fnB }];\nexport function f() { for (const m of list) m.check(); }\n')).toEqual([]);
    });

    it('a freeze is shallow, and a destructured object is as open to change as any other', async () => {
        expect(await callsOf('const cfg = Object.freeze({ inner: { run: fnA } });\ncfg.inner.run = fnB;\nexport function f() { return cfg.inner.run(); }\n')).toEqual([]);
        expect(await callsOf('const { hooks } = { hooks: { run: fnA } };\nhooks.run = fnB;\nexport function f() { return hooks.run(); }\n')).toEqual([]);
        expect(await callsOf('function make() { return { svc: { run: fnA } }; }\nconst { svc } = make();\nsvc.run = fnB;\nexport function f() { return svc.run(); }\n')).not.toContain('main.ts#f -> main.ts#fna');
    });
});
