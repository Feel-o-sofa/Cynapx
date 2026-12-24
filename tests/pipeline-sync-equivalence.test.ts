/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 *
 * An index kept up to date by git syncs and consistency repair equals a fresh
 * one (renames, case-only renames, moves of HEAD), and embeddings are
 * refreshed also when the index is already current. Uses real temporary git
 * repositories.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseManager } from '../src/db/database';
import { NodeRepository } from '../src/db/node-repository';
import { EdgeRepository } from '../src/db/edge-repository';
import { MetadataRepository } from '../src/db/metadata-repository';
import { createDefaultParser } from '../src/indexer/default-parser';
import { GitService, ListFilesFailedError } from '../src/indexer/git-service';
import { UpdatePipeline } from '../src/indexer/update-pipeline';
import { NullEmbeddingProvider } from '../src/indexer/embedding-manager';
import { ConsistencyChecker } from '../src/indexer/consistency-checker';
import { toCanonical } from '../src/utils/paths';
import { removeFolder } from '../src/utils/remove-folder';

vi.setConfig({ testTimeout: 120_000 });

let root: string;   // repository
let dir: string;    // project (root or a subfolder)
const managers: DatabaseManager[] = [];

function git(...args: string[]): string {
    return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'core.autocrlf=false', '-c', 'core.quotepath=true', ...args],
        { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
}
function write(files: Record<string, string>): void {
    for (const [name, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.writeFileSync(path.join(dir, name), text);
    }
}
function commit(message: string): void { git('add', '-A'); git('commit', '-qm', message); }

function open(opts: { realEmbeddings?: boolean } = {}) {
    const manager = new DatabaseManager(':memory:');
    managers.push(manager);
    const db = manager.getDb();
    const nodeRepo = new NodeRepository(db);
    const metadata = new MetadataRepository(db);
    const gitService = new GitService(dir);
    const pipeline = new UpdatePipeline(db, nodeRepo, new EdgeRepository(db), createDefaultParser(), metadata, gitService, undefined, dir,
        undefined, new NullEmbeddingProvider());
    if (!opts.realEmbeddings) (pipeline as any).embeddingManager = { refreshAll: async () => {}, isAvailable: false };
    return { db, nodeRepo, metadata, gitService, pipeline };
}

function graph(db: any) {
    const all = (sql: string) => db.prepare(sql).all().map((r: object) => JSON.stringify(r)).sort();
    return {
        nodes: all('SELECT qualified_name, symbol_type, file_path, fan_in, fan_out FROM nodes'),
        edges: all(`SELECT f.qualified_name f, t.qualified_name t, e.edge_type, e.call_site_line FROM edges e
                    JOIN nodes f ON f.id = e.from_id JOIN nodes t ON t.id = e.to_id`),
        unresolved: all('SELECT name, file_path FROM unresolved_refs'),
        counters: all("SELECT key, value FROM index_metadata WHERE key LIKE 'total_%'"),
    };
}
async function fresh() {
    const f = open();
    await f.pipeline.syncWithGit(dir);
    return graph(f.db);
}
/** Stored fan counters against the edges actually present. */
function fanDrift(db: any) {
    return db.prepare(`SELECT n.qualified_name q, n.fan_in, n.fan_out,
        (SELECT COUNT(*) FROM edges WHERE to_id = n.id AND edge_type = 'calls') ci,
        (SELECT COUNT(*) FROM edges WHERE from_id = n.id AND edge_type = 'calls') co FROM nodes n
        WHERE n.fan_in <> ci OR n.fan_out <> co`).all();
}

beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-pipe-sync-')));
    dir = root;
    git('init', '-q');
});
afterEach(() => {
    while (managers.length) managers.pop()!.dispose();
    removeFolder(root);
});

const BASE = {
    'util.py': 'def helper(x):\n    return x + 1\n',
    'main.py': 'from util import helper\n\ndef run():\n    return helper(1)\n',
};

describe('git sync equals a fresh index', () => {
    it('callee file renamed with git mv, caller unchanged', async () => {
        write(BASE); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        git('mv', 'util.py', 'util2.py'); commit('two');
        await pipeline.syncWithGit(dir);
        expect(graph(db)).toEqual(await fresh());
        expect(fanDrift(db)).toEqual([]);
    });

    it('case-only rename of a file keeps one `defines` edge per symbol and the right fan counters', async () => {
        write({ ...BASE, 'util.py': 'def inner():\n    return 1\n\ndef helper(x):\n    return inner() + x\n' }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        git('mv', 'util.py', 'Util_tmp.py'); git('mv', 'Util_tmp.py', 'Util.py'); commit('two');
        await pipeline.syncWithGit(dir);
        expect(db.prepare("SELECT COUNT(*) c FROM edges WHERE edge_type = 'defines'").get()).toEqual({ c: 3 });
        expect(fanDrift(db)).toEqual([]);
        expect(graph(db)).toEqual(await fresh());
    });

    // CI runs this on Linux: Windows cannot hold two names that differ only in case.
    it('case: two real files, reached through a link, keep their own rows', ctx => {
        write({ 'util.py': 'a = 1\n', 'Util.py': 'b = 1\n' });
        if (fs.readdirSync(dir).filter(f => f.toLowerCase() === 'util.py').length < 2) ctx.skip();
        const link = `${root}-link`;
        fs.symlinkSync(dir, link, 'dir');
        try {
            const { nodeRepo, pipeline } = open();
            const stored = path.join(link, 'util.py');
            vi.spyOn(nodeRepo, 'getNodeByQualifiedName').mockReturnValue({ file_path: stored } as any);
            const changed = path.join(link, 'Util.py');
            expect((pipeline as any).pathsOf(changed)).toEqual([changed]);
            fs.rmSync(stored);
            expect((pipeline as any).pathsOf(changed)).toEqual([changed, stored]);
        } finally {
            fs.unlinkSync(link);
        }
    });

    // The importer is unchanged when the file it imports appears, goes and comes back.
    it.each<[string, Record<string, string>, string, string]>([
        ['Python', { 'main.py': 'import late\n' }, 'late.py', 'x = 1\n'],
        ['TypeScript', { 'main.ts': "import './late';\n" }, 'late.ts', 'export const x = 1;\n'],
        ['TypeScript with a .js suffix', { 'main.ts': "import type { X } from './sub/late.js';\nexport type Y = X;\n" }, 'sub/late.ts', 'export type X = 1;\n'],
        ['TypeScript folder', { 'main.ts': "export * from './late';\n" }, 'late/index.ts', 'export const x = 1;\n'],
        ['TypeScript parent folder', { 'a/main.ts': "import '..';\n" }, 'index.ts', 'export const x = 1;\n'],
        ['TypeScript declarations', { 'main.ts': "import { x } from './late';\nexport const y = x;\n" }, 'late.d.ts', 'export declare const x: number;\n'],
        ['TypeScript over JavaScript', { 'main.ts': "import './late';\n", 'late.js': 'export const x = 1;\n' }, 'late.ts', 'export const x = 1;\n'],
        ['Rust', { 'Cargo.toml': '[package]\nname = "a"\n', 'src/lib.rs': 'mod late;\n', 'src/a.rs': 'use crate::late::X;\n' }, 'src/late.rs', 'pub struct X;\n'],
        ['Java', { 'src/a/Main.java': 'package a;\nimport b.Late;\nclass Main {}\n' }, 'src/b/Late.java', 'package b;\npublic class Late {}\n'],
        ['Kotlin', { 'src/a/Main.kt': 'package a\nimport b.Late\nclass Main\n' }, 'src/b/Late.kt', 'package b\nclass Late\n'],
        ['PHP use', { 'composer.json': '{"autoload":{"psr-4":{"App\\\\":"src/"}}}', 'src/Main.php': '<?php\nnamespace App;\nuse App\\Sub\\Late;\nclass Main {}\n' }, 'src/Sub/Late.php', '<?php\nnamespace App\\Sub;\nclass Late {}\n'],
        ['PHP require', { 'main.php': "<?php\nrequire __DIR__ . '/late.php';\n" }, 'late.php', '<?php\n$x = 1;\n'],
        ['Go', { 'go.mod': 'module m\n', 'main.go': 'package main\nimport "m/late"\nfunc main() {}\n' }, 'late/late.go', 'package late\n'],
        ['C', { 'main.c': '#include "late.h"\n' }, 'late.h', 'int x;\n'],
    ])('a file imported before it exists: %s', async (_name, files, late, text) => {
        write(files); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        write({ [late]: text }); commit('two');
        await pipeline.syncWithGit(dir);
        const complete = graph(db);
        expect(complete.edges.filter(e => e.includes('"depends_on"')).length).toBeGreaterThan(0);
        expect(complete).toEqual(await fresh());
        fs.rmSync(path.join(dir, late)); commit('three');
        await pipeline.syncWithGit(dir);
        expect(graph(db)).toEqual(await fresh());
        write({ [late]: text }); commit('four');
        await pipeline.syncWithGit(dir);
        expect(graph(db)).toEqual(complete);
    });

    it('rename of a file whose name has a space and a non-ASCII letter', async () => {
        write({ 'my util.py': 'def helper(x):\n    return x\n', 'main.py': 'def run():\n    return helper(1)\n' }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        git('mv', 'my util.py', 'ütil 2.py'); commit('two');
        await pipeline.syncWithGit(dir);
        expect(graph(db)).toEqual(await fresh());
    });

    it('checkout of an older commit (HEAD moves back)', async () => {
        write(BASE); commit('one');
        write({ 'extra.py': 'from util import helper\n\ndef more():\n    return helper(3)\n' }); commit('two');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        git('checkout', '-q', 'HEAD~1');
        await pipeline.syncWithGit(dir);
        expect(graph(db)).toEqual(await fresh());
        expect(fanDrift(db)).toEqual([]);
    });

    it('project in a subfolder: rename inside it', async () => {
        dir = path.join(root, 'proj');
        write({ 'util.py': BASE['util.py'], 'main.py': BASE['main.py'], '../outside.py': 'def o():\n    return 1\n' });
        commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        git('mv', 'proj/util.py', 'proj/util3.py'); commit('two');
        await pipeline.syncWithGit(dir);
        expect(graph(db)).toEqual(await fresh());
    });

    it('a file moved out of the project subfolder is dropped', async () => {
        dir = path.join(root, 'proj');
        write({ 'util.py': BASE['util.py'], 'main.py': BASE['main.py'] }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        git('mv', 'proj/util.py', 'util.py'); commit('two');
        await pipeline.syncWithGit(dir);
        expect(graph(db)).toEqual(await fresh());
    });

    it('file replaced by a directory of the same name', async () => {
        write({ ...BASE, 'pkg.py': 'def p():\n    return 1\n' }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        git('rm', '-q', 'pkg.py'); write({ 'pkg.py/inner.py': 'def q():\n    return 2\n' }); commit('two');
        await pipeline.syncWithGit(dir);
        expect(graph(db)).toEqual(await fresh());
    });

    it('a failed parse is retried on the next sync after the file is fixed', async () => {
        write(BASE); commit('one');
        const { db, pipeline, metadata } = open();
        await pipeline.syncWithGit(dir);
        write({ 'main.py': 'from util import helper\n\ndef run():\n    return helper(2)\n' }); commit('two');
        const real = (pipeline as any).parser.parse.bind((pipeline as any).parser);
        (pipeline as any).parser.parse = (f: string, c: string, v: number) =>
            path.basename(f) === 'main.py' ? Promise.reject(new Error('boom')) : real(f, c, v);
        const out = await pipeline.syncWithGit(dir);
        expect(out).toEqual({ status: 'complete', failedFiles: [path.join(dir, 'main.py')] });
        (pipeline as any).parser.parse = real;
        await pipeline.syncWithGit(dir);
        expect(metadata.getLastIndexedCommit()).toBe(git('rev-parse', 'HEAD'));
        expect(graph(db)).toEqual(await fresh());
    });
});

describe('ConsistencyChecker.repair equals a fresh index', () => {
    it('file deleted from disk, new file added, one edited', async () => {
        write({ ...BASE, 'gone.py': 'from util import helper\n\ndef old():\n    return helper(2)\n' }); commit('one');
        const { db, pipeline, nodeRepo, gitService } = open();
        await pipeline.syncWithGit(dir);
        fs.rmSync(path.join(dir, 'gone.py'));
        write({ 'new.py': 'from util import helper\n\ndef nw():\n    return helper(5)\n',
                'util.py': 'def helper(x):\n    return x + 2\n\ndef other():\n    return 1\n' });
        const checker = new ConsistencyChecker(nodeRepo, gitService, pipeline, dir);
        commit('two');
        const r = await checker.validate(true);
        expect(r.orphanedNodes.length).toBe(1);
        const f = await fresh();
        const g = graph(db);
        expect(g.edges).toEqual(f.edges);
        expect(g.nodes).toEqual(f.nodes);
        expect(fanDrift(db)).toEqual([]);
        // a second run finds nothing to repair
        const again = await checker.validate(false);
        expect(again.missingFiles).toEqual([]);
        expect(again.outdatedFiles).toEqual([]);
        expect(again.orphanedNodes).toEqual([]);
    });

    it('a clean repository reports nothing outdated', async () => {
        write({ ...BASE, 'README.md': '# t\n\nhello\n', 'cfg.json': '{"a": 1}\n' }); commit('one');
        const { pipeline, nodeRepo, gitService } = open();
        await pipeline.syncWithGit(dir);
        const r = await new ConsistencyChecker(nodeRepo, gitService, pipeline, dir).validate(false);
        expect(r.missingFiles).toEqual([]);
        expect(r.outdatedFiles).toEqual([]);
    });

    it('looks at what git has, documents too, and not at copies of the project in a dotted folder', async () => {
        write({ ...BASE, 'notes.md': '# Notes\n' }); commit('one');
        const { pipeline, nodeRepo, gitService } = open();
        await pipeline.syncWithGit(dir);
        write({ '.claude/worktrees/copy/a.py': 'def copied():\n    return 1\n', 'new.py': 'def fresh():\n    return 1\n', 'notes.md': '# Other notes\n' });
        const checker = new ConsistencyChecker(nodeRepo, gitService, pipeline, dir);
        const found = await checker.validate(true);
        expect(found.missingFiles.map(f => path.basename(f))).toEqual(['new.py']);
        expect(found.outdatedFiles.map(f => path.basename(f))).toEqual(['notes.md']);
        expect(nodeRepo.getAllFilePaths().filter(f => f.includes('.claude'))).toEqual([]);
        expect(await checker.validate(false)).toMatchObject({ missingFiles: [], outdatedFiles: [], orphanedNodes: [] });
    });

    it('adds nothing when git cannot list the files, unless forced', async () => {
        write(BASE); commit('one');
        const { pipeline, nodeRepo, gitService } = open();
        await pipeline.syncWithGit(dir);
        write({ 'new.py': 'def fresh():\n    return 1\n' });
        vi.spyOn(gitService, 'getAllTrackedFiles').mockRejectedValue(new ListFilesFailedError(new Error('dubious ownership')));
        const checker = new ConsistencyChecker(nodeRepo, gitService, pipeline, dir);
        const has = () => nodeRepo.getAllFilePaths().some(f => f.endsWith('new.py'));
        expect(await checker.validate(true)).toMatchObject({ missingFiles: [], outdatedFiles: [], orphanedNodes: [] });
        expect(has()).toBe(false);
        await checker.validate(true, true);
        expect(has()).toBe(true);
    });

    it('leaves the index alone when the project folder is out of reach', async () => {
        write(BASE); commit('one');
        const { pipeline, nodeRepo, gitService } = open();
        await pipeline.syncWithGit(dir);
        const before = nodeRepo.getAllFilePaths();
        const checker = new ConsistencyChecker(nodeRepo, gitService, pipeline, dir);
        fs.renameSync(dir, `${dir}-away`);
        try {
            for (const force of [false, true]) await expect(checker.validate(true, force)).rejects.toThrow('cannot be reached');
            for (const full of [false, true]) expect((await checker.indexFromDisk(full)).status).toBe('refused');
        } finally { fs.renameSync(`${dir}-away`, dir); }
        expect(before.length).toBeGreaterThan(0);
        expect(nodeRepo.getAllFilePaths()).toEqual(before);
    });

    it('asks git once, whatever the number of files, and sees a file whose commit alone is another', async () => {
        write({ ...BASE, ...Object.fromEntries([...Array(30).keys()].map(i => [`m${i}.py`, `def f${i}():\n    return ${i}\n`])) }); commit('one');
        const { db, pipeline, nodeRepo, gitService } = open();
        await pipeline.syncWithGit(dir);
        const log = vi.spyOn(gitService, 'getLatestCommitsForFiles');
        const checker = new ConsistencyChecker(nodeRepo, gitService, pipeline, dir);
        expect((await checker.validate(false)).outdatedFiles).toEqual([]);
        expect(log).toHaveBeenCalledTimes(1);

        db.prepare("UPDATE nodes SET last_updated_commit = 'older' WHERE symbol_type = 'file' AND file_path LIKE '%m7.py'").run();
        expect((await checker.validate(true)).outdatedFiles.map(f => path.basename(f))).toEqual(['m7.py']);
        expect((await checker.validate(false)).outdatedFiles).toEqual([]);
    });

    it('untracked and uncommitted-modified files are not reported on every check after repair', async () => {
        write(BASE); commit('one');
        const { pipeline, nodeRepo, gitService } = open();
        await pipeline.syncWithGit(dir);
        write({ 'untracked.py': 'def u():\n    return 1\n', 'util.py': 'def helper(x):\n    return x + 9\n' });
        const checker = new ConsistencyChecker(nodeRepo, gitService, pipeline, dir);
        await checker.validate(true);
        const again = await checker.validate(false);
        expect(again.missingFiles).toEqual([]);
        expect(again.outdatedFiles).toEqual([]);
    });
});

describe('embedding refresh', () => {
    const tick = () => new Promise(r => setTimeout(r, 10));

    it('starts when the index is already current, without waiting for it', async () => {
        write(BASE); commit('one');
        const { pipeline } = open();
        await pipeline.syncWithGit(dir);
        let release!: () => void;
        const refreshAll = vi.fn(() => new Promise<void>(r => { release = r; }));
        (pipeline as any).embeddingManager = { refreshAll, isAvailable: true };
        expect(await pipeline.syncWithGit(dir)).toEqual({ status: 'complete', failedFiles: [] }); // returns while refreshAll hangs
        expect(refreshAll).toHaveBeenCalledTimes(1);
        release();
    });

    it('a failing refresh is logged, not thrown', async () => {
        write(BASE); commit('one');
        const { pipeline } = open();
        await pipeline.syncWithGit(dir);
        (pipeline as any).embeddingManager = { refreshAll: async () => { throw new Error('sidecar down'); }, isAvailable: false };
        await expect(pipeline.syncWithGit(dir)).resolves.toMatchObject({ status: 'complete' });
        await tick();
    });

    it('the default (null) provider starts no sidecar and embeds nothing', async () => {
        write(BASE); commit('one');
        const { pipeline, db } = open({ realEmbeddings: true });
        const provider = (pipeline as any).embeddingManager.provider as NullEmbeddingProvider;
        const generate = vi.spyOn(provider, 'generate');
        const batch = vi.spyOn(provider, 'generateBatch');
        await pipeline.syncWithGit(dir);
        await pipeline.syncWithGit(dir); // up to date
        await tick();
        expect(generate).not.toHaveBeenCalled();
        expect(batch).not.toHaveBeenCalled();
        expect(db.prepare('SELECT COUNT(*) c FROM embedding_metadata').get()).toEqual({ c: 0 });
    });

    it('a request during a running refresh waits for it and runs once more, never in parallel', async () => {
        write(BASE); commit('one');
        const { pipeline } = open();
        await pipeline.syncWithGit(dir);
        let running = 0, maxRunning = 0;
        const finish: Array<() => void> = [];
        const refreshAll = vi.fn(() => new Promise<void>(r => {
            maxRunning = Math.max(maxRunning, ++running);
            finish.push(() => { running--; r(); });
        }));
        (pipeline as any).embeddingManager = { refreshAll, isAvailable: true };
        pipeline.refreshEmbeddingsInBackground();
        pipeline.refreshEmbeddingsInBackground();
        pipeline.refreshEmbeddingsInBackground();
        expect(refreshAll).toHaveBeenCalledTimes(1);
        finish[0](); await tick();
        expect(refreshAll).toHaveBeenCalledTimes(2); // the three requests share one more pass
        finish[1](); await tick();
        expect(refreshAll).toHaveBeenCalledTimes(2);
        expect(maxRunning).toBe(1);
    });
});

describe('a tsconfig change resolves the files under it again', () => {
    const LIB = 'export function helper() { return 1; }\n';
    const APP = "import { helper } from '@/lib/x';\nexport const x = helper();\n";
    const config = (paths: string, extra = '') => `{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": [${paths}] }${extra} } }\n`;
    const TREE = { 'src/lib/x.ts': LIB, 'gen/lib/x.ts': LIB, 'src/app.ts': APP, 'src/other.ts': 'export const o = 1;\n' };

    /** Files the parser reads during the sync that follows `change`. */
    async function parsedBy(pipeline: UpdatePipeline, change: () => void): Promise<string[]> {
        const parser = (pipeline as any).parser;
        const original = parser.parse.bind(parser);
        const seen: string[] = [];
        parser.parse = (file: string, ...rest: unknown[]) => { seen.push(path.basename(file)); return original(file, ...rest); };
        try {
            change();
            await pipeline.syncWithGit(dir);
        } finally {
            parser.parse = original;
        }
        return seen.sort();
    }

    it('an alias added: the unchanged importer gets its edges, as in a fresh index', async () => {
        write(TREE); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        write({ 'tsconfig.json': config('"src/*"') }); commit('two');
        await pipeline.syncWithGit(dir);
        const g = graph(db);
        expect(g).toEqual(await fresh());
        expect(g.edges.some(e => e.includes('"edge_type":"calls"') && e.includes('src/lib/x.ts#helper'))).toBe(true);
        expect(fanDrift(db)).toEqual([]);
    });

    it('an alias changed to another folder', async () => {
        write({ ...TREE, 'tsconfig.json': config('"src/*"') }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        write({ 'tsconfig.json': config('"gen/*"') }); commit('two');
        await pipeline.syncWithGit(dir);
        const g = graph(db);
        expect(g).toEqual(await fresh());
        const callsTo = (file: string) => g.edges.some(e => e.includes('"edge_type":"calls"') && e.includes(file));
        expect(callsTo('gen/lib/x.ts#helper')).toBe(true);
        expect(callsTo('src/lib/x.ts#helper')).toBe(false);
    });

    it('a deleted config: the alias no longer resolves', async () => {
        write({ ...TREE, 'tsconfig.json': config('"src/*"') }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        git('rm', '-q', 'tsconfig.json'); commit('two');
        await pipeline.syncWithGit(dir);
        const g = graph(db);
        expect(g).toEqual(await fresh());
        expect(g.edges.some(e => e.includes('"edge_type":"calls"') && e.includes('src/lib/x.ts#helper'))).toBe(false);
    });

    it('a config that extends the changed one is reached, and a folder with a config of its own is not', async () => {
        write({
            'tsconfig.base.json': config('"src/*"'),
            'tsconfig.json': '{ "extends": "./tsconfig.base.json" }\n',
            'packages/own/tsconfig.json': config('"lib/*"'), 'packages/own/lib/y.ts': LIB, 'packages/own/app.ts': "import { helper } from '@/y';\nexport const y = helper();\n",
            ...TREE,
        });
        commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        const parsed = await parsedBy(pipeline, () => { write({ 'tsconfig.base.json': config('"gen/*"') }); commit('two'); });
        expect(graph(db)).toEqual(await fresh());
        // The importer and the other files under the root config; nothing under packages/own, which has its own.
        expect(parsed).toContain('app.ts');
        expect(parsed).not.toContain('y.ts');
        expect(parsed.filter(f => f === 'app.ts')).toHaveLength(1);
    });

    it('a change that is not module resolution reads no file again', async () => {
        write({ ...TREE, 'tsconfig.json': config('"src/*"', ', "strict": false') }); commit('one');
        const { pipeline } = open();
        await pipeline.syncWithGit(dir);
        const parsed = await parsedBy(pipeline, () => { write({ 'tsconfig.json': config('"src/*"', ', "strict": true, "target": "es2020"') }); commit('two'); });
        expect(parsed).toEqual(['tsconfig.json']);
    });

    it('a config whose old settings are not known counts as changed', async () => {
        write({ ...TREE, 'tsconfig.json': config('"src/*"') }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        db.prepare("DELETE FROM index_metadata WHERE key LIKE 'tsconfig:%'").run();
        const parsed = await parsedBy(pipeline, () => { write({ 'tsconfig.json': config('"src/*"', ', "strict": true') }); commit('two'); });
        expect(parsed).toContain('app.ts');
    });
});

describe('a call through a factory result follows the factory', () => {
    const F = 'export function one() { return 1; }\nexport function two() { return 2; }\n';
    const factory = (returned: string) => `import { one, two } from './fns';\nexport function make() { return ${returned}; }\n`;
    const CALLER = "import { make } from './factory';\nexport function use() { const h = make(); return h(); }\n";

    it('the factory in another file returns another function: the unchanged caller moves its edge', async () => {
        write({ 'fns.ts': F, 'factory.ts': factory('one'), 'caller.ts': CALLER }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        const callsFromUse = (g: ReturnType<typeof graph>) => g.edges.filter(e => e.includes('caller.ts#use') && e.includes('"edge_type":"calls"')).map(e => JSON.parse(e).t);
        expect(callsFromUse(graph(db))).toContain(`${toCanonical(dir)}/fns.ts#one`);
        write({ 'factory.ts': factory('two') }); commit('two');
        await pipeline.syncWithGit(dir);
        const g = graph(db);
        expect(callsFromUse(g)).not.toContain(`${toCanonical(dir)}/fns.ts#one`);
        expect(g).toEqual(await fresh());
    });

    it('a factory in the same file as its results: the return changes, the caller does not', async () => {
        const text = (returned: string) => `export function one() { return 1; }\nexport function two() { return 2; }\nexport function make() { return ${returned}; }\n`;
        write({ 'factory.ts': text('one'), 'caller.ts': CALLER });
        commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        write({ 'factory.ts': text('two') }); commit('two');
        await pipeline.syncWithGit(dir);
        const g = graph(db);
        expect(g.edges.some(e => e.includes('caller.ts#use') && e.includes('factory.ts#two'))).toBe(true);
        expect(g).toEqual(await fresh());
    });

    it('a factory that is deleted: the caller loses the edge', async () => {
        write({ 'fns.ts': F, 'factory.ts': factory('one'), 'caller.ts': CALLER }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        git('rm', '-q', 'factory.ts'); commit('two');
        await pipeline.syncWithGit(dir);
        expect(graph(db)).toEqual(await fresh());
    });
});

describe('a barrel that many files pass through', () => {
    const X = 'export function a() { return 1; }\n';
    const Y = 'export function a() { return 2; }\n';
    const caller = (i: number) => `import { a } from './index';\nexport function use${i}() { return a(); }\n`;
    const callers = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`c${i}.ts`, caller(i)]));

    async function parsedBy(pipeline: UpdatePipeline, change: () => void): Promise<number> {
        const parser = (pipeline as any).parser;
        const original = parser.parse.bind(parser);
        let count = 0;
        parser.parse = (...args: unknown[]) => { count++; return original(...args); };
        try { change(); await pipeline.syncWithGit(dir); } finally { parser.parse = original; }
        return count;
    }

    it('more than 200 callers all follow a changed barrel, and a comment in the barrel wakes none', async () => {
        write({ 'x.ts': X, 'y.ts': Y, 'index.ts': "export { a } from './x';\n", ...callers(205) }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        const parsed = await parsedBy(pipeline, () => { write({ 'index.ts': "// two\n\nexport { a }   from './x';  // again\n" }); commit('two'); });
        expect(parsed).toBe(1);
        write({ 'index.ts': "export { a } from './y';\n" }); commit('three');
        await pipeline.syncWithGit(dir);
        const g = graph(db);
        expect(g.edges.filter(e => e.includes('"edge_type":"calls"') && e.includes('y.ts#a')).length).toBe(205);
        expect(g.edges.filter(e => e.includes('"edge_type":"calls"') && e.includes('x.ts#a')).length).toBe(0);
    });
});

describe('a config outside the events survives a rebuild', () => {
    it('a base config that git does not list is recorded again after a full rebuild', async () => {
        write({ '.gitignore': 'base.json\n', 'tsconfig.json': '{ "extends": "./base.json" }\n', 'a.ts': 'export const a = 1;\n', 'base.json': '{ "compilerOptions": { "baseUrl": "." } }\n' });
        commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        await pipeline.syncWithGit(dir, { full: true });
        const keys = db.prepare("SELECT key FROM index_metadata WHERE key LIKE 'tsconfig:%'").all().map((r: any) => r.key);
        expect(keys).toContain(`tsconfig:${toCanonical(dir)}/base.json`);
    });
});

describe('the code fingerprint of a file is written with its batch', () => {
    const X = 'export function a() { return 1; }\n';
    const Y = 'export function a() { return 2; }\n';
    const files = { 'x.ts': X, 'y.ts': Y, 'index.ts': "export { a } from './x';\n", 'caller.ts': "import { a } from './index';\nexport function use() { return a(); }\n" };
    const fingerprint = (db: any) => db.prepare("SELECT key, value FROM index_metadata WHERE key LIKE 'codefp:%' ORDER BY key").all();

    it('a full index records it, and a failed batch leaves the old one', async () => {
        write(files); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        const first = fingerprint(db);
        expect(first.length).toBe(4);

        write({ 'index.ts': "// note\nexport { a } from './x';\n" }); commit('two');
        await pipeline.syncWithGit(dir);
        const second = fingerprint(db);
        expect(second).not.toEqual(first);

        const original = (pipeline as any).recomputeFanMetrics.bind(pipeline);
        (pipeline as any).recomputeFanMetrics = () => { throw new Error('the batch fails after parsing'); };
        write({ 'index.ts': "export { a } from './y';\n" }); commit('three');
        await pipeline.syncWithGit(dir).catch(() => undefined);
        (pipeline as any).recomputeFanMetrics = original;
        expect(fingerprint(db)).toEqual(second);

        await pipeline.syncWithGit(dir);
        const g = graph(db);
        expect(g.edges.some(e => e.includes('caller.ts#use') && e.includes('y.ts#a'))).toBe(true);
        expect(g).toEqual(await fresh());
    });

    it('a deleted file loses its fingerprint', async () => {
        write(files); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        git('rm', '-q', 'y.ts'); commit('two');
        await pipeline.syncWithGit(dir);
        expect(fingerprint(db).map((r: any) => r.key).some((k: string) => k.endsWith('/y'))).toBe(false);
    });
});

describe('re-exports of mixed kinds, and a namespace import', () => {
    it('`export *` then `export { fn } from`: the middle file changes, the caller follows', async () => {
        write({ 'a.ts': 'export function fn() { return 1; }\n', 'c.ts': 'export function fn() { return 2; }\n', 'b2.ts': "export { fn } from './a';\n", 'b1.ts': "export * from './b2';\n",
            'caller.ts': "import { fn } from './b1';\nexport function use() { return fn(); }\n" });
        commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        write({ 'b2.ts': "export { fn } from './c';\n" }); commit('two');
        await pipeline.syncWithGit(dir);
        expect(graph(db)).toEqual(await fresh());
    });

    it('`import * as b; b.fn()`: the barrel changes, the caller follows', async () => {
        write({ 'a.ts': 'export function fn() { return 1; }\n', 'c.ts': 'export function fn() { return 2; }\n', 'b.ts': "export * from './a';\n",
            'caller.ts': "import * as b from './b';\nexport function use() { return b.fn(); }\n" });
        commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        write({ 'b.ts': "export * from './c';\n" }); commit('two');
        await pipeline.syncWithGit(dir);
        const g = graph(db);
        expect(g.edges.some(e => e.includes('caller.ts#use') && e.includes('c.ts#fn'))).toBe(true);
        expect(g).toEqual(await fresh());
    });
});

describe('a name that a module does not export yet', () => {
    it.each([
        ['b.fn()', "import * as b from './a';\nexport function go() { return b.fn(); }\n"],
        ['const f = b.fn', "import * as b from './a';\nexport function go() { const f = b.fn; return f(); }\n"],
        ['await import', "export async function go() { const m = await import('./a'); return m.fn(); }\n"],
        ['destructured', "export async function go() { const { fn } = await import('./a'); return fn(); }\n"],
    ])('%s: the caller, written first, gets its edge when the function is added or exported', async (_, caller) => {
        write({ 'a.ts': 'export {};\n', 'caller.ts': caller }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        const callsFn = () => graph(db).edges.some(e => e.includes('"edge_type":"calls"') && e.includes('a.ts#fn'));
        write({ 'a.ts': 'export {};\nfunction fn() { return 1; }\n' }); commit('two');
        await pipeline.syncWithGit(dir);
        expect(callsFn()).toBe(false);
        write({ 'a.ts': 'export function fn() { return 1; }\n' }); commit('three');
        await pipeline.syncWithGit(dir);
        expect(callsFn()).toBe(true);
        expect(graph(db)).toEqual(await fresh());
        write({ 'a.ts': 'export {};\nfunction fn() { return 1; }\n' }); commit('four');
        await pipeline.syncWithGit(dir);
        expect(callsFn()).toBe(false);
        expect(graph(db)).toEqual(await fresh());
    });
});

describe('an export that appears where the caller cannot ask for it by name', () => {
    const viaImport = (name: string, from: string) => `export async function go() { const { ${name} } = await import('${from}'); return ${name}(); }\n`;
    const viaValue = (name: string, from: string) => `import * as b from '${from}';\nexport function go() { const f = b.${name}; return f(); }\n`;
    it.each([
        ['a renamed re-export', 'export {};\n', 'export function fn() { return 1; }\n', "export { fn as run } from './a';\n", 'run', './b'],
        ['a renamed default', 'export {};\n', 'export default function fn() { return 1; }\n', "export { default as run } from './a';\n", 'run', './b'],
        ['a renamed re-export of a file that exports something', 'export const other = 1;\n', 'export const other = 1;\nexport function fn() { return 1; }\n', "export { fn as run } from './a';\n", 'run', './b'],
        ['a member of a namespace', 'export const other = 1;\n', 'export const other = 1;\nexport function fn() { return 1; }\n', "import * as a from './a';\nexport const run = (a.fn);\n", 'run', './b'],
        ['a script that becomes a module', 'const x = 1;\n', 'export function fn() { return 1; }\n', 'export {};\n', 'fn', './a'],
    ])('%s', async (_, before, after, b, name, from) => {
        write({ 'a.ts': before, 'b.ts': b, 'c1.ts': viaImport(name, from), 'c2.ts': viaValue(name, from) }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        write({ 'a.ts': after }); commit('two');
        await pipeline.syncWithGit(dir);
        const g = graph(db);
        expect(g.edges.filter(e => e.includes('"edge_type":"calls"')).length).toBe(2);
        expect(g).toEqual(await fresh());
    });

    it.each([
        ['annotation', (t: string) => `export const runner: ${t} = { run() { return 1; } };\n`],
        ['assertion', (t: string) => `function make(): any { return {}; }\nexport const runner = make() as ${t};\n`],
        ['annotation of an unexported constant', (t: string) => `function make(): any { return {}; }\nconst r: ${t} = make();\nexport { r as runner };\n`],
        ['a variable without a value', (t: string) => `export let runner: ${t};\n`],
        ['a constant behind another', (t: string) => `function make(): any { return {}; }\nconst r = make() as ${t};\nexport const runner = r;\n`],
        ['a type alias', (t: string) => `function make(): any { return {}; }\ntype R = ${t};\nexport const runner: R = make();\n`],
    ])('the type of an exported constant changes: %s', async (_, body) => {
        const file = (t: string) => `import { Runner1 } from './r1';\nimport { Runner2 } from './r2';\n${body(t)}`;
        write({ 'r1.ts': 'export interface Runner1 { run(): number; }\n', 'r2.ts': 'export interface Runner2 { run(): number; }\n', 'b.ts': file('Runner1'),
            'caller.ts': "import { runner } from './b';\nexport function go() { return runner.run(); }\n" }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        write({ 'b.ts': file('Runner2') }); commit('two');
        await pipeline.syncWithGit(dir);
        const g = graph(db);
        expect(g.edges.some(e => e.includes('caller.ts#go') && e.includes('r2.ts#runner2.run'))).toBe(true);
        expect(g).toEqual(await fresh());
    });

    it('another of two typed constants is exported under the name', async () => {
        const file = (which: string) => `type Fn = () => number;\nconst f1: Fn = () => 1;\nconst f2: Fn = () => 2;\nexport { ${which} as run };\n`;
        write({ 'b.ts': file('f1'), 'caller.ts': "import { run } from './b';\nexport function go() { return run(); }\n" }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        write({ 'b.ts': file('f2') }); commit('two');
        await pipeline.syncWithGit(dir);
        const g = graph(db);
        expect(g.edges.some(e => e.includes('caller.ts#go') && e.includes('b.ts#f2'))).toBe(true);
        expect(g).toEqual(await fresh());
    });

    it('CommonJS: another of the file\'s own objects is exported', async () => {
        const file = (which: string) => `const v1 = { fn() { return 1; } };\nconst v2 = { fn() { return 2; } };\nmodule.exports = ${which};\n`;
        write({ 'c.js': file('v1'), 'caller.js': "const c = require('./c');\nfunction go() { return c.fn(); }\n" }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        write({ 'c.js': file('v2') }); commit('two');
        await pipeline.syncWithGit(dir);
        expect(graph(db)).toEqual(await fresh());
    });
});

describe('an edit that passes nothing on', () => {
    it('the body of a component with an imported type wakes no importer', async () => {
        const view = (n: number) => `import type { Props } from './types';\nexport const View: (p: Props) => number = p => { return ${n}; };\n`;
        write({ 'types.ts': 'export interface Props { a: number }\n', 'view.ts': view(1), 'app.ts': "import { View } from './view';\nexport function go() { return View({ a: 1 }); }\n" }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        const parser = (pipeline as any).parser, original = parser.parse.bind(parser), parsed: string[] = [];
        parser.parse = (file: string, ...rest: unknown[]) => { parsed.push(path.basename(file)); return original(file, ...rest); };
        write({ 'view.ts': view(2) }); commit('two');
        await pipeline.syncWithGit(dir);
        expect(parsed).toEqual(['view.ts']);
        expect(graph(db)).toEqual(await fresh());
    });
});

describe('a chain of two `export *`', () => {
    it('the middle barrel changes: the unchanged caller follows', async () => {
        write({
            'a.ts': 'export function fn() { return 1; }\n', 'c.ts': 'export function fn() { return 2; }\n',
            'b2.ts': "export * from './a';\n", 'b1.ts': "export * from './b2';\n",
            'caller.ts': "import { fn } from './b1';\nexport function use() { return fn(); }\n",
        });
        commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        write({ 'b2.ts': "export * from './c';\n" }); commit('two');
        await pipeline.syncWithGit(dir);
        const g = graph(db);
        expect(g.edges.some(e => e.includes('caller.ts#use') && e.includes('c.ts#fn'))).toBe(true);
        expect(g).toEqual(await fresh());
    });
});

describe('a call through a re-export follows the re-export', () => {
    const X = 'export function a() { return 1; }\nexport function b() { return 2; }\nexport default function d() { return 3; }\n';
    const Y = 'export function a() { return 10; }\nexport function b() { return 20; }\nexport default function d() { return 30; }\n';
    const caller = (names: string, call: string) => `${names}\nexport function use() { return ${call}(); }\n`;
    const cases: Array<[string, string, string, string, string]> = [
        ['a named re-export', "export { a } from './x';\n", "export { a } from './y';\n", "import { a } from './index';", 'a'],
        ['export * from', "export * from './x';\n", "export * from './y';\n", "import { a } from './index';", 'a'],
        ['a renamed re-export', "export { b as a } from './x';\n", "export { a } from './x';\n", "import { a } from './index';", 'a'],
        ['a default re-export', "export { default } from './x';\n", "export { default } from './y';\n", "import a from './index';", 'a'],
    ];
    for (const [name, before, after, importLine, call] of cases) {
        it(`${name}: the unchanged caller follows the changed index`, async () => {
            write({ 'x.ts': X, 'y.ts': Y, 'index.ts': before, 'caller.ts': caller(importLine, call) }); commit('one');
            const { db, pipeline } = open();
            await pipeline.syncWithGit(dir);
            expect(graph(db).edges.some(e => e.includes('caller.ts#use') && e.includes('x.ts#'))).toBe(true);
            write({ 'index.ts': after }); commit('two');
            await pipeline.syncWithGit(dir);
            expect(graph(db)).toEqual(await fresh());
        });
    }
});

describe('Python imports found by path or through a package', () => {
    const importer = { 'tests/test_llm.py': 'from app.services import llm\n\ndef test_make():\n    return llm.make()\n' };
    const llm = 'server/app/services/llm.py';
    const llmText = 'def make():\n    return 1\n';
    const callEdges = (db: any) => db.prepare(`SELECT f.qualified_name f, t.qualified_name t FROM edges e
        JOIN nodes f ON f.id = e.from_id JOIN nodes t ON t.id = e.to_id WHERE e.edge_type = 'calls'`).all().length;

    it('a file created right after the first sync is found', async () => {
        write({ ...importer, 'server/app/services/other.py': 'x = 1\n' }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        write({ [llm]: llmText }); commit('two');
        await pipeline.syncWithGit(dir);
        expect(callEdges(db)).toBe(1);
        expect(graph(db)).toEqual(await fresh());
    });

    it('a second file with the same path takes the edge away; deleting it brings the edge back', async () => {
        write({ ...importer, [llm]: llmText }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        expect(callEdges(db)).toBe(1);
        write({ 'other/app/services/llm.py': llmText }); commit('two');
        await pipeline.syncWithGit(dir);
        expect(callEdges(db)).toBe(0);
        expect(graph(db)).toEqual(await fresh());
        fs.rmSync(path.join(dir, 'other/app/services/llm.py')); commit('three');
        await pipeline.syncWithGit(dir);
        expect(callEdges(db)).toBe(1);
        expect(graph(db)).toEqual(await fresh());
    });

    it('with two files, deleting one makes the other the answer', async () => {
        write({ ...importer, [llm]: llmText, 'other/app/services/llm.py': llmText }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        expect(callEdges(db)).toBe(0);
        fs.rmSync(path.join(dir, llm)); commit('two');
        await pipeline.syncWithGit(dir);
        expect(callEdges(db)).toBe(1);
        expect(graph(db)).toEqual(await fresh());
    });

    it('a file moved to another folder is followed', async () => {
        write({ ...importer, [llm]: llmText }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        fs.mkdirSync(path.join(dir, 'srv/app/services'), { recursive: true });
        git('mv', llm, 'srv/app/services/llm.py'); commit('two');
        await pipeline.syncWithGit(dir);
        expect(callEdges(db)).toBe(1);
        expect(graph(db)).toEqual(await fresh());
    });

    const pkgFiles = {
        'pkg/__init__.py': '',
        'pkg/mod.py': 'def helper():\n    return 1\n',
        'use.py': 'from pkg import helper\n\ndef run():\n    return helper()\n',
    };
    it('a package that starts to export a name gives its importers the edge, and loses it again', async () => {
        write(pkgFiles); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        expect(callEdges(db)).toBe(0);
        write({ 'pkg/__init__.py': 'from .mod import helper\n' }); commit('two');
        await pipeline.syncWithGit(dir);
        expect(callEdges(db)).toBe(1);
        expect(graph(db)).toEqual(await fresh());
        write({ 'pkg/__init__.py': '' }); commit('three');
        await pipeline.syncWithGit(dir);
        expect(callEdges(db)).toBe(0);
        expect(graph(db)).toEqual(await fresh());
    });

    it('the same through two levels of packages', async () => {
        write({
            'pkg/__init__.py': 'from .sub import helper\n',
            'pkg/sub/__init__.py': '',
            'pkg/sub/impl.py': 'def helper():\n    return 1\n',
            'use.py': 'from pkg import helper\n\ndef run():\n    return helper()\n',
        }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        write({ 'pkg/sub/__init__.py': 'from .impl import helper\n' }); commit('two');
        await pipeline.syncWithGit(dir);
        expect(callEdges(db)).toBe(1);
        expect(graph(db)).toEqual(await fresh());
        write({ 'pkg/sub/__init__.py': '' }); commit('three');
        await pipeline.syncWithGit(dir);
        expect(callEdges(db)).toBe(0);
        expect(graph(db)).toEqual(await fresh());
    });
});

describe('config bookkeeping equals a fresh index', () => {
    const APP = "import { helper } from '@/lib/x';\nexport const x = helper();\n";
    const LIB = 'export function helper() { return 1; }\n';
    const config = (target: string, extra = '') => `{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["${target}"] } }${extra} }\n`;
    const TREE = { 'src/lib/x.ts': LIB, 'gen/lib/x.ts': LIB, 'src/app.ts': APP };
    const callsInto = (g: ReturnType<typeof graph>, file: string) => g.edges.some(e => e.includes('"edge_type":"calls"') && e.includes(file));

    it('a config next to the sources that is not a nearest one (tsconfig.build.json) does not hide the folder', async () => {
        write({ ...TREE, 'tsconfig.json': config('src/*'), 'src/tsconfig.build.json': '{}\n' }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        write({ 'tsconfig.json': config('gen/*') }); commit('two');
        await pipeline.syncWithGit(dir);
        const g = graph(db);
        expect(callsInto(g, 'gen/lib/x.ts#helper')).toBe(true);
        expect(g).toEqual(await fresh());
    });

    it('a config two links away from tsconfig.json, in files not named tsconfig*', async () => {
        write({ ...TREE, 'tsconfig.json': '{ "extends": "./base.json" }\n', 'base.json': '{ "extends": "./grandbase.json" }\n', 'grandbase.json': config('src/*') });
        commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        write({ 'grandbase.json': config('gen/*') }); commit('two');
        await pipeline.syncWithGit(dir);
        const g = graph(db);
        expect(callsInto(g, 'gen/lib/x.ts#helper')).toBe(true);
        expect(g).toEqual(await fresh());
    });

    it('a config deleted before a full rebuild leaves no record that hides its folder later', async () => {
        write({ ...TREE, 'tsconfig.json': config('src/*'), 'packages/sub/tsconfig.json': '{}\n', 'packages/sub/app.ts': APP }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        git('rm', '-q', 'packages/sub/tsconfig.json'); commit('two');
        await pipeline.syncWithGit(dir, { full: true });
        expect(db.prepare("SELECT key FROM index_metadata WHERE key LIKE 'tsconfig:%'").all().map((r: any) => r.key)).toEqual([`tsconfig:${toCanonical(dir)}/tsconfig.json`]);
        write({ 'tsconfig.json': config('gen/*') }); commit('three');
        await pipeline.syncWithGit(dir);
        expect(graph(db)).toEqual(await fresh());
    });
});

describe('Python packages: what the importers\' subclasses see', () => {
    const files = {
        'ui/__init__.py': '',
        'ui/mixins/__init__.py': '',
        'ui/mixins/processing_mixin.py': 'class ProcessingMixin:\n    def on_change(self):\n        return 1\n',
        'ui/base.py': 'from ui.mixins import ProcessingMixin\n\nclass Base(ProcessingMixin):\n    pass\n',
        'ui/app.py': 'from ui.base import Base\n\nclass App(Base):\n    def click(self):\n        return self.on_change()\n',
    };
    const calls = (db: any) => db.prepare("SELECT COUNT(*) c FROM edges WHERE edge_type = 'calls'").get().c;

    it('a class that inherits through a re-exported base follows an __init__ change down the chain', async () => {
        write(files); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        expect(calls(db)).toBe(0);
        write({ 'ui/mixins/__init__.py': 'from .processing_mixin import ProcessingMixin\n' }); commit('two');
        await pipeline.syncWithGit(dir);
        expect(calls(db)).toBe(1);
        expect(graph(db)).toEqual(await fresh());
        write({ 'ui/mixins/__init__.py': '' }); commit('three');
        await pipeline.syncWithGit(dir);
        expect(calls(db)).toBe(0);
        expect(graph(db)).toEqual(await fresh());
    });

    it('a comment in an __init__ with relative imports reads no importer again', async () => {
        write({ ...files, 'ui/mixins/__init__.py': 'from .processing_mixin import ProcessingMixin\n' }); commit('one');
        const { pipeline } = open();
        await pipeline.syncWithGit(dir);
        const seen: string[] = [];
        const parse = (pipeline as any).parser.parse.bind((pipeline as any).parser);
        (pipeline as any).parser.parse = (file: string, ...rest: unknown[]) => { seen.push(path.relative(dir, file).replace(/\\/g, '/')); return parse(file, ...rest); };
        write({ 'ui/mixins/__init__.py': '# only a comment changed\nfrom .processing_mixin import ProcessingMixin\n' }); commit('two');
        await pipeline.syncWithGit(dir);
        expect(seen).toEqual(['ui/mixins/__init__.py']);
    });
});

describe('calls through a class whose base changes', () => {
    const base = (name: string) => `from ab import A, B\n\nclass Base(${name}):\n    pass\n`;
    const files = {
        'ab.py': 'class A:\n    def run(self):\n        return 1\n\nclass B:\n    def run(self):\n        return 2\n',
        'base.py': base('A'), 'caller.py': 'from base import Base\n\ndef go(b: Base):\n    return b.run()\n',
    };
    const target = (db: any) => graph(db).edges.filter(e => e.includes('caller.py#go') && e.includes('"calls"')).map(e => /ab\.py#(\w)/.exec(e)?.[1]);

    it('the unchanged caller follows', async () => {
        write(files); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        expect(target(db)).toEqual(['a']);
        write({ 'base.py': base('B') }); commit('two');
        await pipeline.syncWithGit(dir);
        expect(target(db)).toEqual(['b']);
        expect(graph(db)).toEqual(await fresh());
    });

    it('also when the process ended before the follow-up: the next start does it, though HEAD has not moved', async () => {
        write(files); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        write({ 'base.py': base('B') }); commit('two');
        const followUp = (pipeline as any).resolveTypeUsers;
        (pipeline as any).resolveTypeUsers = async () => {};
        await pipeline.syncWithGit(dir);
        expect(target(db)).toEqual(['a']);
        (pipeline as any).resolveTypeUsers = followUp;
        await pipeline.syncWithGit(dir);
        expect(target(db)).toEqual(['b']);
        expect(graph(db)).toEqual(await fresh());
    });

    it('also when the caller cannot be parsed at first', async () => {
        write(files); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        write({ 'base.py': base('B') }); commit('two');
        const parser = (pipeline as any).parser, original = parser.parse.bind(parser);
        parser.parse = (file: string, ...rest: unknown[]) => file.endsWith('caller.py') ? Promise.reject(new Error('busy')) : original(file, ...rest);
        await pipeline.syncWithGit(dir);
        expect(target(db)).toEqual(['a']);
        parser.parse = original;
        await pipeline.syncWithGit(dir);
        expect(target(db)).toEqual(['b']);
        expect(graph(db)).toEqual(await fresh());
    });

    it('the first of two bases stays the first when its file is stored again', async () => {
        const one = (n: string, v: number) => `class ${n}:\n    def run(self):\n        return ${v}\n`;
        const caller = (v: number) => `from both import Both\n\ndef go(b: Both):\n    return b.run() + ${v}\n`;
        write({ 'a.py': one('A', 1), 'b.py': one('B', 1), 'both.py': 'from a import A\nfrom b import B\n\nclass Both(A, B):\n    pass\n', 'caller.py': caller(1) }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        write({ 'a.py': one('A', 2) }); commit('two');
        await pipeline.syncWithGit(dir);
        write({ 'caller.py': caller(2) }); commit('three');
        await pipeline.syncWithGit(dir);
        expect(graph(db).edges.some(e => e.includes('caller.py#go') && e.includes('a.py#a.run'))).toBe(true);
        expect(graph(db)).toEqual(await fresh());
    });
});

describe('Python packages: deletions in the same batch as a change', () => {
    const calls = (db: any) => db.prepare("SELECT COUNT(*) c FROM edges WHERE edge_type = 'calls'").get().c;

    it('an __init__ deleted together with a changed importer exports nothing', async () => {
        write({
            'pkg/sub.py': 'def helper():\n    return 1\n',
            'pkg/__init__.py': 'from .sub import helper\n',
            'app.py': 'from pkg import helper\n\ndef run():\n    return helper()\n',
        }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        expect(calls(db)).toBe(1);
        fs.rmSync(path.join(dir, 'pkg/__init__.py'));
        write({ 'app.py': '# touched\nfrom pkg import helper\n\ndef run():\n    return helper()\n' }); commit('two');
        await pipeline.syncWithGit(dir);
        expect(calls(db)).toBe(0);
        expect(graph(db)).toEqual(await fresh());
    });

    it('a submodule deleted next to an unchanged __init__ leaves no export behind', async () => {
        write({
            'pkg/sub.py': 'def helper():\n    return 1\n',
            'pkg/__init__.py': 'from .sub import helper\n',
            'app.py': 'from pkg import helper\n\ndef run():\n    return helper()\n',
        }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        fs.rmSync(path.join(dir, 'pkg/sub.py'));
        write({ 'app.py': '# touched\nfrom pkg import helper\n\ndef run():\n    return helper()\n' }); commit('two');
        await pipeline.syncWithGit(dir);
        expect(calls(db)).toBe(0);
        expect(graph(db)).toEqual(await fresh());
    });

    it('a file that uses a base only as a type follows a re-export change', async () => {
        const base = {
            'ui/mixins/m.py': 'class M:\n    def run(self):\n        return 1\n',
            'ui/base.py': 'from ui.mixins import M\n\nclass Base(M):\n    pass\n',
            'ui/app.py': 'from ui.base import Base\n\ndef go(b: Base):\n    return b.run()\n',
        };
        write({ ...base, 'ui/mixins/__init__.py': 'from .m import M\n' }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        expect(calls(db)).toBe(1);
        write({ 'ui/mixins/__init__.py': '' }); commit('two');
        await pipeline.syncWithGit(dir);
        expect(calls(db)).toBe(0);
        expect(graph(db)).toEqual(await fresh());
    });

    it('a type-only user behind a re-exporting package follows the change', async () => {
        write({
            'ui/mixins/m.py': 'class M:\n    def run(self):\n        return 1\n', 'ui/mixins/__init__.py': 'from .m import M\n',
            'ui/widgets/base.py': 'from ui.mixins import M\n\nclass Base(M):\n    pass\n', 'ui/widgets/__init__.py': 'from .base import Base\n',
            'ui/app.py': 'from ui.widgets import Base\n\ndef go(b: Base):\n    return b.run()\n',
        }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        expect(calls(db)).toBe(1);
        write({ 'ui/mixins/__init__.py': '' }); commit('two');
        await pipeline.syncWithGit(dir);
        expect(calls(db)).toBe(0);
        expect(graph(db)).toEqual(await fresh());
    });

    it('a deleted __init__ and a changed importer with a relative import', async () => {
        write({
            'pkg/sub.py': 'def helper():\n    return 1\n', 'pkg/__init__.py': 'from .sub import helper\n',
            'a/__init__.py': '', 'a/app.py': 'from ..pkg import helper\n\ndef run():\n    return helper()\n',
        }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        fs.rmSync(path.join(dir, 'pkg/__init__.py'));
        write({ 'a/app.py': '# touched\nfrom ..pkg import helper\n\ndef run():\n    return helper()\n' }); commit('two');
        await pipeline.syncWithGit(dir);
        expect(calls(db)).toBe(0);
        expect(graph(db)).toEqual(await fresh());
    });

    it('a deleted submodule leaves no export behind, so it does not come back from a stale fact', async () => {
        write({
            'pkg/sub.py': 'def helper():\n    return 1\n', 'pkg/__init__.py': 'from .sub import helper\n',
            'app.py': 'from pkg import helper\n\ndef run():\n    return helper()\n',
        }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        fs.rmSync(path.join(dir, 'pkg/sub.py')); commit('two');
        await pipeline.syncWithGit(dir);
        const row = db.prepare("SELECT value FROM index_metadata WHERE key LIKE 'pyexp:%pkg/__init__.py'").get() as { value: string } | undefined;
        expect(row).toBeUndefined();
        write({ 'pkg/sub.py': 'def other():\n    return 2\n', 'pkg/__init__.py': 'from .sub import helper\n# touched\n' }); commit('three');
        await pipeline.syncWithGit(dir);
        expect(graph(db)).toEqual(await fresh());
    });
});

describe('Python module variables, with the importer unchanged', () => {
    const classes = 'class Alpha:\n    def run(self):\n        return 1\n\nclass Beta:\n    def run(self):\n        return 2\n';
    const importer = { 'use.py': 'from a import svc\n\ndef go():\n    return svc.run()\n' };
    const edges = (db: any) => db.prepare(`SELECT t.qualified_name t FROM edges e JOIN nodes f ON f.id = e.from_id JOIN nodes t ON t.id = e.to_id
        WHERE e.edge_type = 'calls' AND f.qualified_name LIKE '%use.py#go'`).all().map((r: any) => r.t.slice(r.t.indexOf('#') + 1));
    const stored = (db: any) => db.prepare("SELECT key, value FROM index_metadata WHERE key LIKE 'pyvars:%' ORDER BY key").all().map((r: any) => `${r.key.slice(r.key.lastIndexOf('/') + 1)}=${r.value}`);
    const sameAsFresh = async (db: any) => {
        const f = open();
        await f.pipeline.syncWithGit(dir);
        expect(graph(db)).toEqual(graph(f.db));
        expect(stored(db)).toEqual(stored(f.db));
    };

    it('the variable changes type', async () => {
        write({ ...importer, 'a.py': `${classes}\nsvc = Alpha()\n` }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        expect(edges(db)).toEqual(['alpha.run']);
        write({ 'a.py': `${classes}\nsvc = Beta()\n` }); commit('two');
        await pipeline.syncWithGit(dir);
        expect(edges(db)).toEqual(['beta.run']);
        await sameAsFresh(db);
    });

    it('the variable is removed, rebound to something else, and comes back', async () => {
        write({ ...importer, 'a.py': `${classes}\nsvc = Alpha()\n` }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        write({ 'a.py': `${classes}\nsvc = Alpha()\nsvc = Beta()\n` }); commit('two');
        await pipeline.syncWithGit(dir);
        expect(edges(db)).toEqual([]);
        await sameAsFresh(db);
        write({ 'a.py': `${classes}\n` }); commit('three');
        await pipeline.syncWithGit(dir);
        expect(edges(db)).toEqual([]);
        write({ 'a.py': `${classes}\nsvc = Alpha()\n` }); commit('four');
        await pipeline.syncWithGit(dir);
        expect(edges(db)).toEqual(['alpha.run']);
        await sameAsFresh(db);
    });

    it('the class is renamed and renamed back', async () => {
        write({ ...importer, 'a.py': `${classes}\nsvc = Alpha()\n` }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        write({ 'a.py': `${classes.replace('class Alpha', 'class Alpha2')}\nsvc = Alpha()\n` }); commit('two');
        await pipeline.syncWithGit(dir);
        expect(edges(db)).toEqual([]);
        await sameAsFresh(db);
        write({ 'a.py': `${classes}\nsvc = Alpha()\n` }); commit('three');
        await pipeline.syncWithGit(dir);
        expect(edges(db)).toEqual(['alpha.run']);
        await sameAsFresh(db);
    });

    it('the variable moves to another file behind a package re-export', async () => {
        write({
            'pkg/__init__.py': 'from .a import svc\n',
            'pkg/a.py': `${classes}\nsvc = Alpha()\n`,
            'pkg/b.py': `${classes}\n`,
            'use.py': 'from pkg import svc\n\ndef go():\n    return svc.run()\n',
        }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        expect(edges(db)).toEqual(['alpha.run']);
        write({ 'pkg/__init__.py': 'from .b import svc\n', 'pkg/a.py': `${classes}\n`, 'pkg/b.py': `${classes}\nsvc = Beta()\n` }); commit('two');
        await pipeline.syncWithGit(dir);
        expect(edges(db)).toEqual(['beta.run']);
        await sameAsFresh(db);
    });

    it('the importing file is deleted and the variable file with it', async () => {
        write({ ...importer, 'a.py': `${classes}\nsvc = Alpha()\n` }); commit('one');
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        fs.rmSync(path.join(dir, 'a.py')); commit('two');
        await pipeline.syncWithGit(dir);
        expect(stored(db)).toEqual([]);
        await sameAsFresh(db);
    });
});
