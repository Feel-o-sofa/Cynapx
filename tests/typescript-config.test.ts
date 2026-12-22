/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 *
 * Which tsconfig a file is resolved by: include and exclude patterns, solution
 * style configs that only reference others, case on Windows, the config cache,
 * and the `paths` substitution. Each case also states what must not match.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as ts from 'typescript';
import { TypeScriptConfigs } from '../src/indexer/typescript-config';

let dir: string;
beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-tsconfig-'))); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function write(files: Record<string, unknown>): void {
    for (const [name, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.writeFileSync(path.join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
    }
}
const configs = () => new TypeScriptConfigs({} as ts.CompilerOptions);
/** Which config file applies to a file, relative to the test folder; '' for the fixed options. */
const rel = (key: string) => (key === '' ? '' : path.relative(dir, key).replace(/\\/g, '/'));
const used = (c: TypeScriptConfigs, file: string) => rel(c.forFile(path.join(dir, file)).key);
const paths = (target: string) => ({ compilerOptions: { baseUrl: '.', paths: { '@/*': [target] } } });

describe('which config of a solution-style tsconfig covers a file', () => {
    it('an exclude of test files does not exclude the folder they are in', () => {
        write({
            'tsconfig.json': { files: [], references: [{ path: './tsconfig.app.json' }] },
            'tsconfig.app.json': { include: ['src'], exclude: ['src/**/*.test.ts'], ...paths('src/*') },
        });
        const c = configs();
        expect(used(c, 'src/app.ts')).toBe('tsconfig.app.json');
        expect(used(c, 'src/deep/app.ts')).toBe('tsconfig.app.json');
        expect(used(c, 'src/app.test.ts')).toBe('');
        expect(used(c, 'src/deep/app.test.ts')).toBe('');
    });

    it('an exclude that ends in `**` covers what is in the folder', () => {
        write({
            'tsconfig.json': { files: [], references: [{ path: './tsconfig.app.json' }] },
            'tsconfig.app.json': { exclude: ['gen/**', '**/old/**'], ...paths('src/*') },
        });
        const c = configs();
        expect(used(c, 'src/app.ts')).toBe('tsconfig.app.json');
        expect(used(c, 'gen/app.ts')).toBe('');
        expect(used(c, 'src/old/deep/app.ts')).toBe('');
    });

    it('a root-level `**/*.spec.ts` exclude leaves the other files in', () => {
        write({
            'tsconfig.json': { files: [], references: [{ path: './tsconfig.app.json' }] },
            'tsconfig.app.json': { include: ['src'], exclude: ['**/*.spec.ts'], ...paths('src/*') },
        });
        const c = configs();
        expect(used(c, 'src/app.ts')).toBe('tsconfig.app.json');
        expect(used(c, 'src/app.spec.ts')).toBe('');
    });

    it('an include of `*.config.ts` covers those files only, not the folder', () => {
        write({
            'tsconfig.json': { files: [], references: [{ path: './tsconfig.node.json' }, { path: './tsconfig.app.json' }] },
            'tsconfig.node.json': { include: ['*.config.ts'], ...paths('node-src/*') },
            'tsconfig.app.json': { include: ['src'], ...paths('src/*') },
        });
        const c = configs();
        expect(used(c, 'src/app.ts')).toBe('tsconfig.app.json');
        expect(used(c, 'vite.config.ts')).toBe('tsconfig.node.json');
        expect(used(c, 'src/vite.config.ts')).toBe('tsconfig.app.json');
    });

    it('a referenced config without include covers its own folder, not the folder of the referring one', () => {
        write({
            'tsconfig.json': { files: [], references: [{ path: './pkg-a/tsconfig.app.json' }, { path: './pkg-b/tsconfig.app.json' }] },
            'pkg-a/tsconfig.app.json': paths('src/*'),
            'pkg-b/tsconfig.app.json': paths('src/*'),
        });
        const c = configs();
        expect(used(c, 'pkg-a/src/app.ts')).toBe('pkg-a/tsconfig.app.json');
        expect(used(c, 'pkg-b/src/app.ts')).toBe('pkg-b/tsconfig.app.json');
        expect(used(c, 'elsewhere/app.ts')).toBe('');
    });

    it.runIf(process.platform === 'win32')('differences of case in a pattern or a drive letter do not matter on Windows', () => {
        write({
            'tsconfig.json': { files: [], references: [{ path: './tsconfig.app.json' }] },
            'tsconfig.app.json': { include: ['SRC'], ...paths('src/*') },
        });
        const c = configs();
        expect(used(c, 'src/app.ts')).toBe('tsconfig.app.json');
        const swapped = dir[0] === dir[0].toLowerCase() ? dir[0].toUpperCase() + dir.slice(1) : dir[0].toLowerCase() + dir.slice(1);
        expect(rel(c.forFile(path.join(swapped, 'src/app.ts')).key)).toBe('tsconfig.app.json');
    });
});

describe('the config cache and the settings it reads', () => {
    it('a config rewritten with the same modification time but another size is read again', () => {
        write({ 'tsconfig.json': paths('src/*'), 'src/a.ts': '' });
        const file = path.join(dir, 'tsconfig.json');
        const time = new Date('2026-01-01T00:00:00Z');
        fs.utimesSync(file, time, time);
        const c = configs();
        const before = c.forFile(path.join(dir, 'src/a.ts')).candidates('@/x');
        fs.writeFileSync(file, JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['generated/*'] } } }));
        fs.utimesSync(file, time, time);
        c.newBatch();
        const after = c.forFile(path.join(dir, 'src/a.ts')).candidates('@/x');
        expect(before[0].replace(/\\/g, '/').endsWith('/src/x')).toBe(true);
        expect(after[0].replace(/\\/g, '/').endsWith('/generated/x')).toBe(true);
    });

    it('a config extended file that did not exist at first and appears later is read', () => {
        write({ 'tsconfig.json': { extends: './base.json' }, 'src/a.ts': '' });
        const c = configs();
        expect(used(c, 'src/a.ts')).toBe('');
        write({ 'base.json': paths('src/*') });
        c.newBatch();
        expect(used(c, 'src/a.ts')).toBe('tsconfig.json');
    });

    it('moduleSuffixes alone is module resolution', () => {
        write({ 'tsconfig.json': { compilerOptions: { moduleSuffixes: ['.ios', ''] } } });
        expect(used(configs(), 'a.ts')).toBe('tsconfig.json');
    });

    it('a `$` in the captured part of an alias stays as written', () => {
        write({ 'tsconfig.json': paths('src/*') });
        const out = configs().forFile(path.join(dir, 'a.ts')).candidates('@/a$&b$$');
        expect(out[0].replace(/\\/g, '/').endsWith('/src/a$&b$$')).toBe(true);
    });
});
