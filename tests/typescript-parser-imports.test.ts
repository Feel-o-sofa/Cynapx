/**
 * With a worker pool, the worker that parses `main.ts` is often not the one
 * that parsed the `util.ts` it imports. It knows `util.ts` only as an import,
 * and has to notice by itself when that file changed on disk.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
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
});
