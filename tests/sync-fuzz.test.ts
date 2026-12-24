/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 *
 * Random small projects of re-exporting files, random edits: after every batch
 * the index equals a fresh one, bookkeeping included (a stale row shows only on
 * a later edit). Seeds are fixed; CYNAPX_FUZZ="from-to" runs others.
 */
import { describe, it, expect, afterAll, beforeAll, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseManager } from '../src/db/database';
import { NodeRepository } from '../src/db/node-repository';
import { EdgeRepository } from '../src/db/edge-repository';
import { createDefaultParser } from '../src/indexer/default-parser';
import { UpdatePipeline } from '../src/indexer/update-pipeline';

vi.setConfig({ testTimeout: 180_000 });

type Files = Record<string, string>;
type Rng = { int(n: number): number; pick<T>(xs: readonly T[]): T; chance(p: number): boolean };

function rng(seed: number): Rng {
    let s = (seed * 2654435761) >>> 0;
    const next = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const int = (n: number) => Math.floor(next() * n);
    return { int, pick: xs => xs[int(xs.length)], chance: p => next() < p };
}

/** What a generator offers: the names of the files, and a random text for each. */
type Project = { names: string[]; text(name: string, r: Rng): string };

const LEAVES = ['a', 'c'], BARRELS = ['b1', 'b2', 'b3', 'b4'];
const typescript: Project = {
    // `b1/index.ts` is what './b1' means when there is no `b1.ts`.
    names: [...LEAVES, ...BARRELS, 'b1/index', 'u1', 'u2', 'u3'].map(n => `${n}.ts`),
    text(name, r) {
        const folder = name.includes('/') ? '../' : './';
        const own = name.slice(0, -3).split('/')[0];
        if (LEAVES.includes(own)) {
            // Exported, exported apart, not exported, or a value that is no symbol of the graph.
            return ['fn', 'gn'].map(f => r.pick([
                `export function ${f}() { return ${r.int(9)}; }\n`, `export function ${f}() { return ${r.int(9)}; }\n`, `export function ${f}() { return ${r.int(9)}; }\n`,
                `function ${f}() { return 1; }\nexport { ${f} };\n`, `function ${f}() { return 1; }\n`, `export const ${f} = 1;\n`, '',
            ])).join('') + (r.chance(0.6) ? 'export {};\n' : ''); // without any export it is no module
        }
        const from = (barrelsOnly = false) => `'${folder}${r.pick([...(barrelsOnly ? [] : LEAVES), ...BARRELS].filter(n => n !== own))}'`;
        if (BARRELS.includes(own)) {
            // Each exported name at most once: what a duplicate means is not defined.
            if (r.chance(0.08)) return `export = require(${from()});\n`;
            const used = new Set<string>();
            let out = '';
            for (let i = 0, n = 1 + r.int(3); i < n; i++) {
                const [key, text] = r.pick<[string, string]>([
                    ['*', `export * from ${from()};\n`], ['*', `export * from ${from()};\n`],
                    ['fn', `export { fn } from ${from()};\n`], ['fn', `export { gn as fn } from ${from()};\n`],
                    ['hn', `export { fn as hn } from ${from()};\n`], ['hn', `export { default as hn } from ${from()};\n`],
                    ['gn', `export { gn } from ${from()};\n`],
                    ['sub', `export * as sub from ${from()};\n`],
                    ['fn', `import { fn } from ${from()};\nexport { fn };\n`],
                    ['sub', `import * as sub from ${from()};\nexport { sub };\n`],
                    ['own', 'export function own() { return 0; }\n'],
                    ['fn', 'export function fn() { return 0; }\n'], ['fn', 'function fn() { return 0; }\n'],
                    ['sub', `import * as ns${i} from ${from()};\nexport const sub = ns${i};\n`],
                    ['sub', `import * as ns${i} from ${from()};\nconst sub = ns${i};\nexport { sub };\n`],
                    ['fn', `import { gn as g${i} } from ${from()};\nexport const fn = g${i};\n`],
                    ['default', `import * as ns${i} from ${from()};\nexport default { sub: ns${i} };\n`],
                    ['default', `import * as ns${i} from ${from()};\nexport default (ns${i});\n`],
                ]);
                if (key !== '*' && used.has(key)) continue;
                used.add(key);
                out += text;
            }
            return out;
        }
        const b = from(true);
        return r.pick([
            `import { fn } from ${b};\nexport function go() { return fn(); }\n`,
            `import * as b from ${b};\nexport function go() { return b.fn(); }\n`,
            `import * as b from ${b};\nexport function go() { return b.sub.fn(); }\n`,
            `import { sub } from ${b};\nexport function go() { return sub.gn(); }\n`,
            `import d from ${b};\nexport function go() { return d.sub.fn(); }\n`,
            `import d from ${b};\nexport function go() { return d.fn(); }\n`,
            `export async function go() { const { hn } = await import(${b}); return hn(); }\n`,
            `import * as b from ${b};\nexport function go() { const f = b.hn; return f(); }\n`,
            `import * as b from ${b};\nexport function go() { const f = b.fn; return f(); }\n`,
            `export async function go() { const m = await import(${b}); return m.fn(); }\n`,
            `export async function go() { const { fn } = await import(${b}); return fn(); }\n`,
        ]);
    },
};

/**
 * One module that exports a value and a function in some way, and its callers. The way is fixed by
 * the seed, and an edit changes only the type or the function: a larger edit wakes everybody anyway.
 */
const constants = (seed: number): Project => ({
    names: ['r1.ts', 'r2.ts', 'b.ts', 'b.ts', 'b.ts', 'b.ts', 'b.ts', 'b.ts', 'bar.ts', 'u1.ts', 'u2.ts', 'u3.ts'],
    text(name, r) {
        const form = rng(seed * 31 + 7);
        if (name === 'r1.ts' || name === 'r2.ts') return `export interface Runner { run(): number; }\n${r.pick([`export function fn() { return ${r.int(3)}; }`, `export const fn = debounce(() => ${r.int(3)}, 5);`, `export const fn = useMemo(() => ${r.int(3)}, []);`])}\nexport type Fn = () => number;\n`;
        if (name === 'bar.ts') return r.pick(["export * from './b';\n", "export { runner, act } from './b';\n", "import * as b from './b';\nexport const runner = b.runner;\nexport const act = b.act;\n"]);
        if (name !== 'b.ts') {
            const from = r.pick(['./b', './bar']);
            return r.pick([
                `import { runner } from '${from}';\nexport function go() { return runner.run(); }\n`, `import { act } from '${from}';\nexport function go() { return act(); }\n`,
                `import d from './b';\nexport function go() { return d.run(); }\n`, `import { act } from '${from}';\nexport function Page() { const go = useCallback(() => act(), [act]); return go; }\n`, `import * as b from '${from}';\nexport function go() { b.runner.run(); return b.act(); }\n`,
                `import * as b from '${from}';\nexport function go() { const f = b.act; return f(); }\n`, `export async function go() { const { act } = await import('${from}'); return act(); }\n`, `export async function go() { const { act } = await import('${from}.ts?t=' + Date.now()); return act(); }\n`,
            ]);
        }
        const T = r.pick(['R1', 'R2', 'Own']), f = r.pick(['f1', 'f2', 'g1', 'g2', 'h1', 'h2']);
        const which = r.pick(['o', 'p']);
        const value = form.pick([
            `const v: ${T} = make();\n`, `const v = make() as ${T};\n`, `const v = <${T}>make();\n`, `const v = { run() { return 1; } } satisfies ${T};\n`, `const v: ${T} = { run() { return 1; } };\n`,
            `let v: ${T};\n`, `declare const v: ${T};\n`, `const w: ${T} = make();\nconst v = w;\n`, `const w = make() as ${T};\nconst v = (w);\n`,
            `type A = ${T};\nconst v: A = make();\n`, `const o = { run() { return 1; } }, p = { run() { return 2; } };\nconst v = ${which};\n`, `const { v } = make() as { v: ${T} };\n`,
        ]);
        const text = `import { Runner as R1, fn as g1 } from './r1';\nimport { Runner as R2, fn as g2 } from './r2';\n`
            + `interface Own { run(): number; }\nfunction make(): any { return {}; }\nfunction f1() { return 1; }\nfunction f2() { return 2; }\n`
            + `const h1: () => number = () => 1;\nconst h2: () => number = () => 2;\n${value}`;
        return text + form.pick(['export { v as runner };\n', 'export const runner = v;\n', 'export { v as runner };\nexport default v;\n', 'export default (v);\nexport const runner = v;\n'])
            + form.pick([`export { ${f} as act };\n`, `export const act = ${f};\n`, `const act = ${f};\nexport { act };\n`, `export const act = Object.freeze({ x: ${f} }).x;\n`]);
    },
});

const PACKAGES = ['pkg', 'pkg/sub', 'pkg/mid'], MODULES = ['pkg/m', 'pkg/sub/n', 'pkg/base'];
const python: Project = {
    names: [...PACKAGES.map(p => `${p}/__init__.py`), ...MODULES.map(m => `${m}.py`), 'app1.py', 'app2.py', 'pkg/app3.py'],
    text(name, r) {
        const dotted = (p: string) => p.replace(/\//g, '.');
        const any = () => dotted(r.pick([...PACKAGES, ...MODULES]));
        const pkg = () => dotted(r.pick(PACKAGES));
        if (name.endsWith('__init__.py')) {
            let out = '';
            for (let i = 0, n = r.int(3); i < n; i++) {
                out += r.pick([`from ${any()} import helper\n`, `from ${any()} import M\n`, `from ${any()} import Base\n`, `from ${any()} import *\n`,
                    'from . import sub\n', 'from .sub import helper\n', 'from pkg import sub\n', 'from .m import M\n', 'from .base import Base\n', 'from .base import svc\n', `from ${any()} import svc\n`]);
            }
            return out;
        }
        if (name === 'pkg/base.py') return `from ${any()} import M\n\nclass Base(M):\n    def other(self):\n        return self.run()\n` + r.pick(['', '\nsvc = M()\n', '\nsvc = None\n', '\nsvc: M = None\n', '\nsvc: Base = None\n', '\nsvc = Base()\n',
            '\ndef make() -> M:\n    return M()\n\nsvc = make()\n']);
        if (MODULES.includes(name.slice(0, -3))) {
            return (r.chance(0.8) ? 'def helper():\n    return 1\n\n' : '') + (r.chance(0.7) ? 'class M:\n    def run(self):\n        return 1\n' : 'x = 1\n') + (r.chance(0.3) ? '\nsvc = M()\n' : '');
        }
        return r.pick([
            `from ${any()} import helper\n\ndef go():\n    return helper()\n`,
            `from ${pkg()} import *\n\ndef go():\n    return helper()\n`,
            `from ${pkg()} import *\n\ndef go():\n    return sub.helper()\n`,
            `from ${pkg()} import sub\n\ndef go():\n    return sub.helper()\n`,
            `from ${any()} import Base\n\ndef go(b: Base):\n    return b.run()\n`,
            `from ${any()} import M\n\nclass Mine(M):\n    def go(self):\n        return self.run()\n`,
            `import ${any()} as p\n\ndef go():\n    return p.helper()\n`,
            `from ${any()} import svc\n\ndef go():\n    return svc.run()\n`,
            `from ${any()} import svc as s\n\ndef go():\n    return s.run()\n`,
            `import ${any()} as p\n\ndef go():\n    return p.svc.run()\n`,
            `import ${any()} as p\n\ndef go():\n    c = p.M()\n    return c.run()\n`,
            (m => `import ${m}\n\ndef go(c: ${m}.M):\n    def inner():\n        return c.run()\n    return inner\n`)(any()),
            `from ${pkg()} import base\n\ndef go():\n    c = base.Base()\n    return c.run()\n`,
            `from ${any()} import M\n\ndef go(c: M | None):\n    return c.run()\n`,
            `from ${any()} import M\n\ndef make() -> 'M | None':\n    return M()\n\ndef go():\n    if (c := make()):\n        return c.run()\n`,
            `from ${any()} import Base\n\nclass _Mine(Base):\n    def go(self):\n        return super().run()\n\ndef use(m: _Mine):\n    return m.go()\n`,
            `from ${any()} import M\n\nclass Has:\n    all: list[M]\n    def go(self):\n        return [m.run() for m in self.all]\n`,
            `import ${any()} as p\n\nclass M(p.M):\n    def go(self):\n        return self.run()\n`,
        ]);
    },
};

/** A project whose files each take one of a few texts. */
const variants = (texts: Record<string, string[]>): Project => ({ names: Object.keys(texts), text: (name, r) => r.pick(texts[name]) });

const others: Record<string, Project> = {
    // Functions used as values, properties and constructors (dynamic_calls, constructs).
    'python values': variants({
        'm.py': ['def helper():\n    return 1\n', 'class helper:\n    pass\n', 'helper = 1\n', 'from n import helper\n', 'def other():\n    return 1\n\nclass M:\n    def __init__(self):\n        other()\n    def run(self):\n        return 1\n'],
        'n.py': ['def helper():\n    return 2\n', 'class M:\n    @property\n    def run(self):\n        return 2\n', 'class M:\n    run = 1\n', 'from m import M\n\nsvc = M()\n'],
        'app1.py': ['from m import helper\n\ndef go():\n    use(helper)\n    return {"h": helper}\n', 'import m\n\ndef go(helper):\n    use(m.helper, helper)\n', 'from m import M\n\nclass App(M):\n    def go(self):\n        use(cb=self.run)\n        return M()\n'],
        'app2.py': ['from n import helper\n\ndef go(cb=helper):\n    return cb\n', 'from n import M\n\nclass App(M):\n    def go(self):\n        return [self.run, self.go]\n', 'from n import svc\n\ndef go():\n    use(svc.run)\n', 'from n import M\n\ndef go(m: M):\n    m.run = 1\n    return m.run.x\n'],
    }),
    'python factories': variants({
        'svc.py': ['class A:\n    def run(self):\n        return 1\n\ndef make(x):\n    if x:\n        from other import B\n        return B()\n    return A()\n\nsvc = make(1)\n', 'from other import B\n\ndef make():\n    return B()\n\nsvc = make()\n', 'from other import B\n\nclass A(B):\n    pass\n\ndef make(x):\n    return A() if x else B()\n\nsvc = make(1)\n', 'from other import A, B\n\ndef make(x):\n    if x:\n        return A()\n    return B()\n\nsvc = make(1)\n'],
        'other.py': ['class B:\n    def run(self):\n        return 2\n', 'from base import Base\n\nclass B(Base):\n    pass\n\nclass A:\n    def run(self):\n        return 3\n', 'class A:\n    pass\n'],
        'base.py': ['class Base:\n    def run(self):\n        return 4\n', 'class Base:\n    pass\n'],
        'use1.py': ['from svc import svc\n\ndef go():\n    return svc.run()\n', 'import svc\n\ndef go():\n    return svc.svc.run()\n', 'from pkg import svc\n\ndef go():\n    svc.run()\n    svc.stop()\n'],
        'pkg/__init__.py': ['from svc import svc\n', 'svc = 1\n'],
    }),
    'python mixins': variants({
        'mix.py': ['class Mix:\n    def go(self):\n        self.capture()\n        return self.show()\n', 'class Mix:\n    def go(self):\n        return self.capture()\n    def capture(self):\n        return 1\n', 'from core import Core\n\nclass Mix(Core):\n    def go(self):\n        return self.capture()\n', 'import tk\n\nclass Mix(tk.Frame):\n    def go(self):\n        return self.capture()\n', 'class Mix:\n    def go(self):\n        return self.tool.capture()\n', 'class Mix:\n    tool = None\n    capture = None\n    def go(self):\n        self.capture()\n        return self.tool.capture()\n', 'class Mix:\n    def __init__(self, cb):\n        self.capture = cb\n    def go(self):\n        self.tool.capture()\n        return self.capture()\n', 'class Other:\n    pass\n'],
        'core.py': ['class Core:\n    def capture(self):\n        return 2\n', 'class Core:\n    def show(self):\n        return 2\n', 'from mix import Mix\n\nclass Core(Mix):\n    capture = 1\n', 'class Core:\n    pass\n'],
        'app.py': ['from core import Core\nfrom mix import Mix\n\nclass App(Mix, Core):\n    pass\n', 'from mix import Mix\n\nclass App(Mix):\n    def capture(self):\n        return 3\n    def show(self):\n        return self.capture()\n', 'import tool as t\nfrom mix import Mix\n\nclass App(Mix):\n    def __init__(self):\n        self.tool = t.Tool()\n', 'from tool import Tool\nfrom mix import Mix\n\nclass App(Mix):\n    tool: Tool\n    def show(self):\n        self.tool = Tool()\n', 'from mix import Mix\n\nclass App:\n    def capture(self):\n        return 3\n'],
        'tool.py': ['class Tool:\n    def capture(self):\n        return 5\n', 'from core import Core\n\nclass Tool(Core):\n    pass\n', 'class Tool:\n    pass\n'],
        'kid.py': ['from app import App\n\nclass Kid(App):\n    def show(self):\n        return 4\n', 'from app import App\n\nclass Kid(App):\n    pass\n', 'from app import App\n\nclass Kid(App):\n    def stop(self):\n        return self.tool.capture()\n', 'from app import App\nfrom core import Core\n\nclass Kid(App):\n    def stop(self):\n        self.tool = Core()\n', 'from mix import Mix\n\nclass Kid(Mix):\n    @property\n    def capture(self):\n        return 4\n'],
    }),
    'typescript members': variants({
        'box.ts': ['size = 1;', 'get size() { return helper(); }', 'get size() { return 1; }\n  set size(n) { helper(); }', 'size() { return 1; }', 'constructor(public size = helper()) {}', '']
            .flatMap(member => ['', ' extends Base'].map(ext => `import { Base, helper } from './base';\nexport { helper };\nexport class Box${ext} {\n  ${member}\n  run() {}\n}\n`)),
        'base.ts': ['export class Base { get size() { return 2; } run() {} }\nexport function helper() { return 1; }\n', 'export class Base { size = 2; }\nexport const helper = () => 1;\n', 'export class Base { constructor() { helper(); } }\nexport class helper {}\n', 'export class Base {}\nexport const helper = 1;\n'],
        'u1.ts': ["import { Box } from './box';\nexport function go(b: Box) { b.size = b.size; use(b.run); }\n", "import { Box, helper } from './box';\nexport const go = () => { new Box(); return { helper }; };\n", "import * as b from './box';\nexport function go({ size }: b.Box) { use(b.helper, size); }\n"],
        'u2.ts': ["import { Box } from './box';\nexport class Kid extends Box { constructor() { super(); use(this.run); } }\n", "import { Box } from './box';\nexport class Kid extends Box { get size() { return super.size; } }\n", "import { Base } from './base';\nexport function go(b: Base) { return b.size; }\n"],
    }),
    'typescript props': variants({
        'props.ts': ["import { Base } from './base';\nexport interface Props extends Base { save: () => void; }\n", "export type Props = { change: (v: string) => void; save(): void };\n", "export interface Props { change: string; save?: () => void; }\n", "export class Props { change() {} save = () => 1; }\n", "export { Base as Props } from './base';\n"],
        'base.ts': ['export interface Base { change(v: string): void; }\n', 'export interface Base { change: number; save: (() => void) | undefined; }\n', 'export type Base = { save: () => void };\n', 'export const other = 1;\n'],
        'u1.ts': ["import { Props } from './props';\nexport function go({ change, save: s }: Props) { change('x'); s(); }\n", "import { Props } from './props';\nexport function go(p: Props) { const { change, save } = p; change('x'); use(save); }\n", "import { Props } from './props';\nexport const go = ({ change, save }: Props) => { [1].map(() => save()); return { change }; };\n"],
        'u2.ts': ["import { Base } from './base';\nexport function go({ change, save }: Base) { change('x'); save(); }\n", "import type { Props } from './props';\nimport type { Base } from './base';\nexport function go({ change, save = () => {} }: Props | Base) { change('x'); save(); }\n"],
    }),
    go: variants({
        'go.mod': ['module example.com/app\n'],
        'util/a.go': ['package util\n\ntype Client struct{}\n\nfunc (c *Client) Run() int { return 1 }\n', 'package util\n\ntype Client struct{ Base }\n', 'package util\n\nfunc Format() int { return 1 }\n'],
        'util/b.go': ['package util\n\ntype Base struct{}\n\nfunc (b *Base) Run() int { return 2 }\n', 'package util\n\nfunc Format() int { return 2 }\n', 'package util\n\nfunc New() *Client { return &Client{} }\n', 'package util\n\ntype Runner interface{ Run() int }\n'],
        'other/c.go': ['package other\n\nfunc Format() int { return 3 }\n', 'package other\n\ntype Client struct{}\n\nfunc (c *Client) Run() int { return 3 }\n'],
        'main.go': ['package main\n\nimport "example.com/app/util"\n\nfunc Go() int { return util.Format() }\n', 'package main\n\nimport "example.com/app/util"\n\nfunc Go() int { c := util.New(); return c.Run() }\n', 'package main\n\nimport "example.com/app/util"\n\nfunc Go(c *util.Client) int { return c.Run() }\n', 'package main\n\nimport "example.com/app/other"\n\nfunc Go() int { return other.Format() }\n'],
        'util/d.go': ['package util\n\nfunc Use() int { return Format() }\n', 'package util\n\nfunc Use(c *Client) int { return c.Run() }\n', 'package util\n\nfunc Use(r Runner) int { return r.Run() }\n'],
    }),
    java: variants({
        'p/Base.java': ['package p;\npublic class Base { public int run() { return 1; } }\n', 'package p;\npublic class Base { }\n', 'package p;\npublic interface Base { int run(); }\n'],
        'p/Client.java': ['package p;\npublic class Client extends Base { }\n', 'package p;\npublic class Client extends Base { public int run() { return 2; } }\n', 'package p;\npublic class Client { public static Client make() { return new Client(); } public int run() { return 3; } }\n', 'package p;\nimport q.Base;\npublic class Client extends Base { }\n'],
        'q/Base.java': ['package q;\npublic class Base { public int run() { return 4; } }\n', 'package q;\npublic class Base { public static int help() { return 1; } }\n'],
        'q/App.java': ['package q;\nimport p.Client;\nclass App { int go(Client c) { return c.run(); } }\n', 'package q;\nimport p.*;\nclass App { int go() { Client c = new Client(); return c.run(); } }\n', 'package q;\nclass App { int go() { return Base.help(); } }\n', 'package q;\nimport p.Client;\nclass App { int go() { return Client.make().run(); } }\n'],
        'p/Use.java': ['package p;\nclass Use extends Client { int go() { return run(); } }\n', 'package p;\nclass Use { Client c; int go() { return c.run(); } }\n', 'package p;\nclass Use { Base b; int go() { return b.run(); } }\n'],
    }),
    kotlin: variants({
        'p/Base.kt': ['package p\nopen class Base { fun run(): Int = 1 }\n', 'package p\nopen class Base\n', 'package p\ninterface Base { fun run(): Int }\nfun help(): Int = 1\n'],
        'p/Client.kt': ['package p\nclass Client : Base()\n', 'package p\nclass Client { fun run(): Int = 2 }\nfun make(): Client = Client()\n', 'package p\nfun help(): Int = 2\n', 'package x.p\nfun help(): Int = 4\n'],
        'q/App.kt': ['package q\nimport p.Client\nfun go(c: Client): Int = c.run()\n', 'package q\nimport p.make\nfun go(): Int = make().run()\n', 'package q\nimport p.help\nfun go(): Int = help()\n', 'package q\nimport p.help as h\nfun go(): Int = h()\n', 'package q\nimport x.p.help\nfun go(): Int = help()\n', 'package q\nimport p.*\nfun go(): Int { val c = Client(); return c.run() }\n'],
        'q/Base.kt': ['package q\nopen class Base { fun run(): Int = 3 }\n', 'package q\nfun help(): Int = 3\n'],
        'p/Use.kt': ['package p\nclass Use : Base() { fun go(): Int = run() }\n', 'package p\nclass Use(val c: Client) { fun go(): Int = c.run() }\n', 'package p\nfun use(): Int = help()\n'],
    }),
    csharp: variants({
        'P/Base.cs': ['namespace P;\npublic class Base { public int Run() { return 1; } }\n', 'namespace P;\npublic class Base { }\n', 'namespace P;\npublic interface Base { int Run(); }\n'],
        'P/Client.cs': ['namespace P;\npublic class Client : Base { }\n', 'namespace P;\npublic class Client { public int Run() { return 2; } public static Client Make() { return new Client(); } }\n', 'namespace P;\npublic partial class Client { public int Other() { return Run(); } }\n'],
        'P/Client2.cs': ['namespace P;\npublic partial class Client { public int Run() { return 5; } }\n', 'namespace P;\npublic class Client2 : Client { }\n'],
        'Q/App.cs': ['using P;\nnamespace Q;\nclass App { int Go(Client c) { return c.Run(); } }\n', 'using P;\nnamespace Q;\nclass App { int Go() { var c = new Client(); return c.Run(); } }\n', 'using P;\nnamespace Q;\nclass App { int Go() { return Client.Make().Run(); } }\n', 'using P;\nnamespace Q;\nclass App : Base { int Go() { return Run(); } }\n'],
        'Q/Base.cs': ['namespace Q;\npublic class Base { public int Run() { return 3; } }\n', 'namespace Q;\npublic class Other { public int Run() { return 3; } }\n'],
    }),
    php: variants({
        'src/Base.php': ['<?php\nnamespace P;\nclass Base { public function run() { return 1; } }\n', '<?php\nnamespace P;\nclass Base { }\n', '<?php\nnamespace P;\ntrait Base { public function run() { return 1; } }\n'],
        'src/Client.php': ['<?php\nnamespace P;\nclass Client extends Base { }\n', '<?php\nnamespace P;\nclass Client { public function run() { return 2; } public static function make(): Client { return new Client(); } }\n', '<?php\nnamespace P;\nclass Client { use Base; }\nfunction help() { return 1; }\n'],
        'app/App.php': ['<?php\nnamespace Q;\nuse P\\Client;\nclass App { function go(Client $c) { return $c->run(); } }\n', '<?php\nnamespace Q;\nuse P\\Client;\nclass App { function go() { $c = new Client(); return $c->run(); } }\n', '<?php\nnamespace Q;\nuse P\\Client;\nclass App { function go() { return Client::make()->run(); } }\n', '<?php\nnamespace Q;\nuse function P\\help;\nfunction go() { return help(); }\n', '<?php\nnamespace Q;\nuse function P\\help as h;\nfunction go() { return h(); }\n'],
        'app/Base.php': ['<?php\nnamespace Q;\nclass Base { public function run() { return 3; } }\n', '<?php\nnamespace Q;\nfunction help() { return 3; }\n'],
        'src/Use.php': ['<?php\nnamespace P;\nclass UseIt extends Client { function go() { return $this->run(); } }\n', '<?php\nnamespace P;\nfunction go2() { return help(); }\n'],
    }),
    phpnames: variants({
        'composer.json': ['{ "autoload": { "psr-4": { "P\\\\": "src/" } } }\n', '{ "autoload": { "psr-4": { "P\\\\": "src/" } } }\n', '{ "autoload": { "psr-4": { "Other\\\\": "src/" } } }\n'],
        'src/Base.php': ['<?php\nnamespace P;\nclass Base { public function run() { return 1; } }\n', '<?php\nnamespace P;\nclass Base { }\n'],
        'src/Sub/Base.php': ['<?php\nnamespace P\\Sub;\nclass Base { public function run() { return 2; } }\n'],
        'app/Base.php': ['<?php\nnamespace Q;\nclass Base { public function run() { return 3; } }\n'],
        'src/Client.php': ['<?php\nnamespace P;\nclass Client extends \\P\\Base { function go() { return $this->run(); } }\n', '<?php\nnamespace P;\nclass Client extends Sub\\Base { function go() { return $this->run(); } }\n', '<?php\nnamespace P;\nclass Client extends \\Vendor\\Base { function go() { return $this->run(); } }\n'],
        'app/App.php': ['<?php\nnamespace Q;\nuse P\\Client;\nclass App { function go(Client $c) { return $c->run(); } }\n', '<?php\nnamespace Q;\nuse P\\Base;\nclass App extends Base { function go() { return $this->run(); } }\n'],
    }),
    rust: variants({
        'src/main.rs': ['mod util;\nmod base;\nuse util::Client;\nfn go(c: Client) -> i32 { c.run() }\n', 'mod util;\nmod base;\nfn go() -> i32 { util::help() }\n', 'mod util;\nmod base;\nuse crate::util::make;\nfn go() -> i32 { make().run() }\n', 'mod base;\nuse base::help;\nfn go() -> i32 { help() }\n'],
        'src/util.rs': ['pub struct Client;\nimpl Client { pub fn run(&self) -> i32 { 1 } }\npub fn help() -> i32 { 1 }\n', 'pub struct Client;\npub fn make() -> Client { Client }\n', 'use crate::base::Run;\npub struct Client;\nimpl Run for Client { fn run(&self) -> i32 { 2 } }\npub fn make() -> Client { Client }\n', 'pub use crate::base::help;\n'],
        'src/base.rs': ['pub trait Run { fn run(&self) -> i32; }\n', 'pub fn help() -> i32 { 3 }\n', 'use crate::util::Client;\nimpl Client { pub fn run(&self) -> i32 { 4 } }\npub fn help() -> i32 { 3 }\n'],
    }),
    cpp: variants({
        'client.h': ['class Client {\npublic:\n  int run();\n};\n', '#include "base.h"\nclass Client : public Base {\n};\n', 'class Client {\npublic:\n  int run() { return 1; }\n};\nint help();\n'],
        'client.cpp': ['#include "client.h"\nint Client::run() { return 1; }\n', '#include "client.h"\nint help() { return 1; }\n', '#include "client.h"\nint Client::run() { return help(); }\nint help() { return 2; }\n'],
        'base.h': ['class Base {\npublic:\n  int run() { return 2; }\n};\n', 'class Base {\npublic:\n  virtual int run();\n};\nint help();\n'],
        'base.cpp': ['#include "base.h"\nint Base::run() { return 3; }\n', '#include "base.h"\nint help() { return 3; }\n'],
        'main.cpp': ['#include "client.h"\nint go(Client& c) { return c.run(); }\n', '#include "client.h"\nint go() { return help(); }\n', '#include "client.h"\nint go() { Client c; return c.run(); }\n', '#include "base.h"\nint go(Base* b) { return b->run(); }\n'],
    }),
};

let root: string;
beforeAll(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-fuzz-'))); });
afterAll(() => { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

const parser = createDefaultParser();
function open() {
    const manager = new DatabaseManager(':memory:');
    const db = manager.getDb();
    const pipeline = new UpdatePipeline(db, new NodeRepository(db), new EdgeRepository(db), parser);
    (pipeline as any).embeddingManager = { refreshAll: async () => {}, isAvailable: false };
    return { manager, db, pipeline };
}
function snapshot(db: any) {
    const all = (sql: string) => db.prepare(sql).all().map((r: object) => JSON.stringify(r)).sort();
    return {
        nodes: all('SELECT qualified_name, symbol_type, fan_in, fan_out FROM nodes'),
        edges: all('SELECT f.qualified_name f, t.qualified_name t, e.edge_type, e.call_site_line l FROM edges e JOIN nodes f ON f.id = e.from_id JOIN nodes t ON t.id = e.to_id'),
        waiting: all('SELECT name, file_path FROM unresolved_refs'),
        facts: all("SELECT key, value FROM index_metadata WHERE key LIKE 'pyexp:%' OR key LIKE 'pyimp:%' OR key LIKE 'tsexp:%' OR key LIKE 'pyvars:%'"),
    };
}

async function run(kind: string, project: Project, seed: number, steps = 5): Promise<void> {
    const r = rng(seed);
    const dir = path.join(root, `${kind}${seed}`);
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    const at = (name: string) => path.join(dir, name);
    const now: Files = {};
    const put = (name: string) => {
        now[name] = project.text(name, r);
        fs.mkdirSync(path.dirname(at(name)), { recursive: true });
        fs.writeFileSync(at(name), now[name]);
    };
    for (const name of project.names) if (r.chance(0.9)) put(name);
    const everything = () => Object.keys(now).sort().map(name => ({ event: 'ADD' as const, file_path: at(name), commit: 'c' }));
    const kept = open();
    const log: string[] = [];
    try {
        await kept.pipeline.processBatch(everything(), 1, undefined, { replaceAll: true });
        for (let step = 1; step <= steps; step++) {
            const before = { ...now };
            const events = new Map<string, 'ADD' | 'MODIFY' | 'DELETE'>();
            for (let i = 0, n = 1 + r.int(2); i < n; i++) {
                const name = r.pick(project.names);
                if (events.has(name)) continue;
                if (now[name] !== undefined && r.chance(0.3)) { delete now[name]; fs.rmSync(at(name)); events.set(name, 'DELETE'); }
                else { events.set(name, now[name] === undefined ? 'ADD' : 'MODIFY'); put(name); }
            }
            log.push([...events].map(([name, e]) => `${step}: ${e} ${name} ${JSON.stringify(now[name] ?? '')}`).join('\n'));
            await kept.pipeline.processBatch([...events].map(([name, event]) => ({ event, file_path: at(name), commit: 'c' })), step + 1);
            const fresh = open();
            try {
                await fresh.pipeline.processBatch(everything(), 1, undefined, { replaceAll: true });
                expect(snapshot(kept.db), `${kind} seed ${seed} step ${step}\nbefore: ${JSON.stringify(before, null, 1)}\n${log.join('\n')}`).toEqual(snapshot(fresh.db));
            } finally { fresh.manager.dispose(); }
        }
    } finally { kept.manager.dispose(); }
}

const [first, last] = (process.env.CYNAPX_FUZZ ?? '1-12').split('-').map(Number);
const seeds = Array.from({ length: last - first + 1 }, (_, i) => first + i);
describe('random edits leave the index equal to a fresh one', () => {
    it.each(seeds)('TypeScript re-exports, seed %i', seed => run('ts', typescript, seed));
    it.each(seeds)('TypeScript constants, seed %i', seed => run('const', constants(seed), seed));
    it.each(seeds)('Python packages, seed %i', seed => run('py', python, seed));
    for (const [kind, project] of Object.entries(others)) it.each(seeds)(`${kind}, seed %i`, seed => run(kind, project, seed));
});
