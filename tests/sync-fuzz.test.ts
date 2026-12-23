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
        if (name === 'r1.ts' || name === 'r2.ts') return `export interface Runner { run(): number; }\nexport function fn() { return ${r.int(3)}; }\nexport type Fn = () => number;\n`;
        if (name === 'bar.ts') return r.pick(["export * from './b';\n", "export { runner, act } from './b';\n", "import * as b from './b';\nexport const runner = b.runner;\nexport const act = b.act;\n"]);
        if (name !== 'b.ts') {
            const from = r.pick(['./b', './bar']);
            return r.pick([
                `import { runner } from '${from}';\nexport function go() { return runner.run(); }\n`, `import { act } from '${from}';\nexport function go() { return act(); }\n`,
                `import d from './b';\nexport function go() { return d.run(); }\n`, `import * as b from '${from}';\nexport function go() { b.runner.run(); return b.act(); }\n`,
                `import * as b from '${from}';\nexport function go() { const f = b.act; return f(); }\n`, `export async function go() { const { act } = await import('${from}'); return act(); }\n`,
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
            `import ${any()} as p\n\nclass M(p.M):\n    def go(self):\n        return self.run()\n`,
        ]);
    },
};

let root: string;
beforeAll(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-fuzz-'))); });
afterAll(() => { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

function open() {
    const manager = new DatabaseManager(':memory:');
    const db = manager.getDb();
    const pipeline = new UpdatePipeline(db, new NodeRepository(db), new EdgeRepository(db), createDefaultParser());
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
});
