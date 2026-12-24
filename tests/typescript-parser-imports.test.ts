/**
 * With a worker pool, the worker that parses `main.ts` is often not the one
 * that parsed the `util.ts` it imports. It knows `util.ts` only as an import,
 * and has to notice by itself when that file changed on disk.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { calculateFileChecksum } from '../src/utils/checksum';
import { TypeScriptParser } from '../src/indexer/typescript-parser';

let dir: string;
let main: string;
let util: string;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-tsimports-'));
    main = path.join(dir, 'main.ts');
    util = path.join(dir, 'util.ts');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const callsOf = async (parser: TypeScriptParser, version: number) =>
    (await parser.parse(main, 'c', version)).edges.filter(e => e.edge_type === 'calls')
        .map(e => e.to_qname.slice(e.to_qname.lastIndexOf('/') + 1)).sort();

describe('TypeScriptParser: imports that change on disk', () => {
    it('resolves a function added to an imported file', async () => {
        const parser = new TypeScriptParser();
        fs.writeFileSync(util, 'export function helper() { return 1; }\n');
        fs.writeFileSync(main, "import { helper } from './util';\nexport function run() { return helper(); }\n");
        expect(await callsOf(parser, 1)).toEqual(['util.ts#helper']);

        fs.writeFileSync(util, 'export function helper() { return 1; }\nexport function added() { return 2; }\n');
        fs.writeFileSync(main, "import { added, helper } from './util';\nexport function run() { return added() + helper(); }\n");
        expect(await callsOf(parser, 2)).toEqual(['util.ts#added', 'util.ts#helper']);
    });

    it('resolves an unchanged file again after its import changed', async () => {
        const parser = new TypeScriptParser();
        fs.writeFileSync(util, 'export function other() { return 1; }\n');
        fs.writeFileSync(main, "import { helper } from './util';\nexport function run() { return helper(); }\n");
        expect(await callsOf(parser, 1)).not.toContain('util.ts#helper');

        fs.writeFileSync(util, 'export function helper() { return 1; }\n');
        expect(await callsOf(parser, 2)).toEqual(['util.ts#helper']);
    });

    it('resolves an unchanged file again after its import was created or deleted', async () => {
        const parser = new TypeScriptParser();
        fs.writeFileSync(main, "import { helper } from './util';\nexport function run() { return helper(); }\n");
        expect(await callsOf(parser, 1)).not.toContain('util.ts#helper');

        fs.writeFileSync(util, 'export function helper() { return 1; }\n');
        expect(await callsOf(parser, 2)).toEqual(['util.ts#helper']);

        fs.rmSync(util);
        expect(await callsOf(parser, 3)).not.toContain('util.ts#helper');
    });

    it('sees a package declaration that appears or changes between batches', async () => {
        const parser = new TypeScriptParser();
        fs.writeFileSync(main, "import { lib } from 'fakepkg';\nexport function run() { return lib(); }\n");
        expect(await callsOf(parser, 1)).toEqual(['main.ts#lib']); // not found: the call stays on the import

        const pkg = path.join(dir, 'node_modules', 'fakepkg');
        fs.mkdirSync(pkg, { recursive: true });
        fs.writeFileSync(path.join(pkg, 'package.json'), '{"name":"fakepkg","types":"index.d.ts"}');
        fs.writeFileSync(path.join(pkg, 'index.d.ts'), 'export declare function lib(): number;\n');
        expect(await callsOf(parser, 2)).toEqual(['index.d.ts#lib']);

        fs.writeFileSync(path.join(pkg, 'index.d.ts'), 'export declare function other(): number;\n');
        expect(await callsOf(parser, 3)).toEqual(['main.ts#lib']);
    });

    it('a second file of the same batch resolves as it does alone', async () => {
        fs.writeFileSync(util, 'export function helper() { return 1; }\n');
        fs.writeFileSync(main, "import { helper } from './util';\nexport function run() { return helper(); }\n");
        const second = path.join(dir, 'second.ts');
        fs.writeFileSync(second, "import { helper } from './util';\nexport function again() { return helper(); }\n");
        const batch = new TypeScriptParser();
        await batch.parse(main, 'c', 1);
        const inBatch = await batch.parse(second, 'c', 1);
        const alone = await new TypeScriptParser().parse(second, 'c', 1);
        expect(inBatch).toEqual(alone);
        expect(alone.edges.some(e => e.edge_type === 'calls' && e.to_qname.endsWith('util.ts#helper'))).toBe(true);
    });
});

describe('import() with a query, which loads a module anew', () => {
    const lib = 'export function helper() { return 1; }\nexport function other() { return 2; }\n';
    const parse = async (text: string) => {
        fs.writeFileSync(path.join(dir, 'lib.mjs'), lib);
        fs.writeFileSync(main, text);
        const g = await new TypeScriptParser().parse(main, 'c', 1);
        const tails = (type: string) => g.edges.filter(e => e.edge_type === type).map(e => e.to_qname.slice(e.to_qname.lastIndexOf('/') + 1));
        return { g, imports: tails('depends_on'), calls: tails('calls').filter(c => /^(lib\.mjs|main\.ts)#/.test(c)) };
    };

    it.each([
        ["'./lib.mjs?t=' + Date.now()"], ['"./lib.mjs?x=1"'], ['`./lib.mjs?t=${Date.now()}`'], ['`./lib.mjs?t=1`'], ["'./lib.mjs?' + Date.now()"], ["'./lib.mjs?t=' + Date.now() + Math.random()"],
    ])('import(%s) is an import of the file', async specifier => {
        const { g, imports, calls } = await parse(`export async function go() {\n  const { helper } = await import(${specifier}); helper();\n  (await import(${specifier})).other();\n}\n`);
        expect(imports).toEqual(['lib.mjs']);
        expect(calls).toEqual(['lib.mjs#helper', 'lib.mjs#other']);
        expect(g.edges.filter(e => e.edge_type === 'calls' && /helper|other/.test(e.to_qname)).map(e => e.call_site_line)).toEqual([2, 3]);
        // The file is compared by its text on disk.
        expect(g.nodes[0].checksum).toBe(calculateFileChecksum(main));
    });

    it('keeps the calls in the query', async () => {
        const { calls } = await parse("function stamp() { return 1; }\nexport const m = import('./lib.mjs?t=' + stamp());\n");
        expect(calls).toEqual(['main.ts#stamp']);
    });

    it.each([["'./lib.mjs?raw'"], ["'./lib.mjs?url'"], ["'./li' + name + '?t=1'"], ["'./lib.mjs' + '?t=1'"], ['`./${name}.mjs?t=1`'], ["other('./lib.mjs?t=' + 1)"]])('import(%s) names no file for certain', async specifier => {
        expect((await parse(`declare const name: string, other: any;\nexport const m = import(${specifier});\n`)).imports).toEqual([]);
    });
});
