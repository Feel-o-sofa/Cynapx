/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 *
 * What get_project_overview says of real files: where a project starts, and what it is written in.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseManager } from '../src/db/database';
import { NodeRepository } from '../src/db/node-repository';
import { EdgeRepository } from '../src/db/edge-repository';
import { UpdatePipeline } from '../src/indexer/update-pipeline';
import { createDefaultParser } from '../src/indexer/default-parser';
import { executeTool, ToolDeps } from '../src/server/tool-dispatcher';
import { entryPointsOf } from '../src/server/tools/_entry-points';
import { getDirSizeMB } from '../src/utils/paths';

let dir: string;
beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-entry-'))); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function write(files: Record<string, string>): string[] {
    return Object.entries(files).map(([name, text]) => {
        const file = path.join(dir, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
        return file;
    });
}
async function overview(files: Record<string, string>): Promise<{ entries: string[]; stack: string[] }> {
    const paths = write(files), parser = createDefaultParser(), manager = new DatabaseManager(':memory:');
    try {
        const db = manager.getDb(), nodeRepo = new NodeRepository(db);
        const pipeline = new UpdatePipeline(db, nodeRepo, new EdgeRepository(db), parser);
        (pipeline as any).embeddingManager = { refreshAll: async () => {}, isAvailable: false };
        await pipeline.processBatch(paths.filter(f => parser.supports(f)).map(f => ({ event: 'ADD' as const, file_path: f, commit: 'c' })), 1, undefined, { replaceAll: true });
        const deps = { waitUntilReady: async () => {}, isTerminal: () => false, getContext: () => ({ projectPath: dir, graphEngine: { nodeRepo } }) } as unknown as ToolDeps;
        const sections = (await executeTool('get_project_overview', {}, deps)).content[0].text.split('\n## ');
        const of = (title: string) => (sections.find(s => s.startsWith(title)) ?? '').trim().split('\n').slice(1).map(l => l.replace(/^- /, ''));
        return { entries: of('Entry Points'), stack: of('Tech Stack') };
    } finally { manager.dispose(); }
}
const run = 'export function run() { return 1; }\n';

describe('entry points of the overview', () => {
    it('are what package.json declares, built files by their source', async () => {
        const { entries } = await overview({
            'package.json': JSON.stringify({ name: 'x', main: './dist/lib.js', bin: { x: 'dist/cli/x.js' }, scripts: { start: 'node server.mjs --port 1' } }),
            'src/cli/x.ts': run, 'src/lib.ts': run, 'server.mjs': run, 'src/index.ts': "export * from './lib';\n",
        });
        expect(entries).toEqual(['`src/cli/x.ts` (package.json bin x)', '`src/lib.ts` (package.json main)', '`server.mjs` (package.json script start)']);
    });

    it('are the script of a web page, web applications and main functions before scripts', async () => {
        const { entries } = await overview({
            'gui/package.json': '{ "name": "gui" }', 'gui/index.html': '<html><script type="module" src="/src/main.tsx"></script><script src="https://x.org/a.js"></script></html>',
            'gui/src/main.tsx': run, 'gui/src-tauri/src/main.rs': 'fn main() { }\n', 'gui/src-tauri/build.rs': 'fn main() { }\n',
            'server/app/main.py': 'from fastapi import FastAPI\n\napp = FastAPI(\n    title="x",\n)\n',
            'tool.py': 'def go():\n    pass\n\nif __name__ == "__main__":\n    go()\n', 'plain.py': 'def go():\n    pass\n',
            'tests/run.py': 'if __name__ == "__main__":\n    pass\n',
        });
        expect(entries).toEqual(['`gui/src/main.tsx` (gui/index.html script)', '`server/app/main.py#app` (FastAPI application)',
            '`gui/src-tauri/src/main.rs#main` (main function)', '`tool.py` (__main__ guard)']);
    });

    it('are the roots of a Next.js application', async () => {
        const page = 'export default function Page() { return null; }\n';
        const { entries } = await overview({
            'web/package.json': '{ "dependencies": { "next": "15" }, "scripts": { "dev": "next dev" } }',
            'web/src/app/layout.tsx': page, 'web/src/app/page.tsx': page, 'web/src/app/admin/page.tsx': page, 'web/src/middleware.ts': run,
        });
        expect(entries).toEqual(['`web/src/middleware.ts` (Next.js)', '`web/src/app/layout.tsx` (Next.js)', '`web/src/app/page.tsx` (Next.js)']);
    });

    it('are a function that makes the web application, and a C# program without a Main', async () => {
        expect((await overview({
            'shop/__init__.py': 'from flask import Flask\n\ndef helper():\n    return 1\n\ndef create_app(config=None):\n    # Makes it.\n\n    app = Flask(__name__)\n    return app\n',
            'shop/models.py': 'def load():\n    flask = 1\n',
        })).entries).toEqual(['`shop/__init__.py#create_app` (Flask application)']);
        fs.rmSync(path.join(dir, 'shop'), { recursive: true });
        expect((await overview({ 'Api/Program.cs': 'var app = WebApplication.CreateBuilder(args).Build();\napp.Run();\n' })).entries).toEqual(['`Api/Program.cs` (top-level program)']);
        expect((await overview({ 'Api/Program.cs': 'class Program { static void Main() { } }\n' })).entries).toEqual(['`Api/Program.cs#program.main` (main function)']);
    });

    it('are found at once in long files', async () => {
        const body = 'def long(a):\n' + '    x = 1\n   \n\n    y = call(x)  # app = none\n'.repeat(4000);
        const files = write({ 'long.py': body + body.replace('long', 'other') + '\nif __name__ == "__main__":\n    long(1)\n' });
        const db = { prepare: (sql: string) => ({ all: () => sql.includes("symbol_type = 'file'") ? files.map(file_path => ({ file_path })) : [] }) };
        const start = performance.now();
        expect(entryPointsOf(db as any, dir)).toEqual([{ at: 'long.py', why: '__main__ guard' }]);
        expect(performance.now() - start).toBeLessThan(5000);
    });

    it('are the scripts of a pyproject.toml', async () => {
        const { entries } = await overview({
            'pyproject.toml': '[project]\nname = "x"\n\n[project.scripts]\nx = "pkg.cli:run"\ngone = "pkg.gone:run"\n\n[tool.other]\ny = "pkg.other:run"\n',
            'src/pkg/cli.py': 'def run():\n    pass\n', 'src/pkg/other.py': 'def run():\n    pass\n',
        });
        expect(entries).toEqual(['`src/pkg/cli.py#run` (pyproject.toml script x)']);
    });

    it('survive a manifest that is no JSON object, and paths out of the project', async () => {
        expect((await overview({ 'package.json': '[1]', 'a.ts': run })).entries).toEqual([]);
        expect((await overview({ 'package.json': '{ "main": "../../x.js", "bin": 3, "scripts": 1 }', 'a.ts': run })).entries).toEqual([]);
        expect((await overview({ 'package.json': '{ "main": ', 'a.ts': run })).entries).toEqual([]);
    });

    it('are ten at most, and the number of the others', async () => {
        const { entries } = await overview(Object.fromEntries([...Array(13).keys()].map(i => [`t${i}.py`, 'if __name__ == "__main__":\n    pass\n'])));
        expect(entries).toHaveLength(11);
        expect(entries[10]).toBe('and 3 more');
    });
});

it('the stack of the overview leaves out what tests use as samples, unless there is nothing else', async () => {
    const sample = { 'tests/fixtures/a.go': 'package a\n\nfunc F() int { return 1 }\n' };
    expect((await overview({ ...sample, 'src/a.ts': run, 'src/b.mjs': run })).stack.map(l => l.split('**')[1])).not.toContain('go');
    fs.rmSync(path.join(dir, 'src'), { recursive: true });
    expect((await overview(sample)).stack).toEqual(['**go**: 1 files, 1 symbols']);
});

it('the disk use can leave out a folder at the top, and only there', () => {
    const text = 'x'.repeat(1024 * 1024);
    write({ 'app/v1/a': text, 'backups/app/b': text, 'c.db': text });
    expect(getDirSizeMB(dir)).toBeCloseTo(3);
    expect(getDirSizeMB(dir, ['app'])).toBeCloseTo(2);
});
