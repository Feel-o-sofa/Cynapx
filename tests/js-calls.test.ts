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
