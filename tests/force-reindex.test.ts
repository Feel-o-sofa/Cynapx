/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 *
 * A full rebuild (`--force`, a version change, a lost watermark) replaces the
 * index in one transaction: the result equals a fresh index, and whatever
 * stops it half-way leaves the old index as it was. Runs the real parsers
 * against a real temporary git repository.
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
import { GitService } from '../src/indexer/git-service';
import { UpdatePipeline } from '../src/indexer/update-pipeline';
import { EngineContext, WorkspaceManager } from '../src/server/workspace-manager';
import { computeIndexFingerprint } from '../src/utils/index-fingerprint';
import { saveProfile } from '../src/utils/profile';

const FILES: Record<string, string> = {
    'util.py': 'def helper(x):\n    return x + 1\n',
    'main.py': 'from util import helper\n\ndef run():\n    return helper(1)\n',
    'gone.py': 'from util import helper\n\ndef old():\n    return helper(2)\n',
    'calc.ts': 'export function add(a: number, b: number) { return a + b; }\n',
    'calc.test.ts': "import { add } from './calc';\nit('adds', () => { expect(add(1, 2)).toBe(3); });\n",
};

// Every sync starts several git processes per file, which is slow on Windows.
vi.setConfig({ testTimeout: 120_000 });

let dir: string;
const managers: DatabaseManager[] = [];

function git(...args: string[]): string {
    return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'core.autocrlf=false', ...args],
        { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
}
function write(files: Record<string, string>): void {
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
}
function commit(message: string): void {
    git('add', '-A');
    git('commit', '-qm', message);
}

function open(opts: { parser?: any; workerPool?: any; manager?: DatabaseManager } = {}) {
    const manager = opts.manager ?? new DatabaseManager(':memory:');
    if (!opts.manager) managers.push(manager);
    const db = manager.getDb();
    const nodeRepo = new NodeRepository(db);
    const edgeRepo = new EdgeRepository(db);
    const metadata = new MetadataRepository(db);
    const pipeline = new UpdatePipeline(db, nodeRepo, edgeRepo, opts.parser ?? createDefaultParser(), metadata,
        new GitService(dir), opts.workerPool, dir);
    (pipeline as any).embeddingManager = { refreshAll: async () => {}, isAvailable: false };
    return { manager, db, nodeRepo, edgeRepo, metadata, pipeline };
}

/** Everything a rebuild must reproduce, without row ids and timestamps. */
function dump(db: any) {
    const all = (sql: string) => db.prepare(sql).all().map((r: object) => JSON.stringify(r)).sort();
    return {
        nodes: all('SELECT qualified_name, symbol_type, file_path, checksum, fan_in, fan_out, last_updated_commit, tags, history FROM nodes'),
        edges: all(`SELECT f.qualified_name f, t.qualified_name t, e.edge_type, e.call_site_line FROM edges e
                    JOIN nodes f ON f.id = e.from_id JOIN nodes t ON t.id = e.to_id`),
        specs: all('SELECT test_qname, title, target_qname FROM test_specs'),
        meta: all("SELECT key, value FROM index_metadata WHERE key IN ('last_indexed_commit', 'total_calls_count', 'total_dynamic_calls_count')"),
        fts: db.prepare("SELECT COUNT(*) c FROM fts_symbols WHERE fts_symbols MATCH 'helper'").get(),
    };
}
async function freshDump() {
    const fresh = open();
    await fresh.pipeline.syncWithGit(dir);
    return dump(fresh.db);
}
function damage(db: any): void {
    db.prepare('DELETE FROM edges').run();
    db.prepare("UPDATE nodes SET qualified_name = qualified_name || '_bad' WHERE qualified_name LIKE '%#helper'").run();
}
const files = (db: any): string[] =>
    (db.prepare('SELECT DISTINCT file_path f FROM nodes').all() as { f: string }[]).map(r => path.basename(r.f)).sort();
/** The default parser, failing for the files `fails` selects. */
function failingParser(fails: (name: string) => boolean) {
    const real = createDefaultParser();
    return {
        supports: (f: string) => real.supports(f),
        parse: (f: string, c: string, v: number) => fails(path.basename(f)) ? Promise.reject(new Error('boom')) : real.parse(f, c, v),
    };
}

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-force-'));
    git('init', '-q');
    write(FILES);
    commit('one');
});
afterEach(() => {
    vi.restoreAllMocks();
    while (managers.length) managers.pop()!.dispose();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('syncWithGit({ full: true }) rebuilds the index', () => {
    it('forgets what files deleted since were waiting for', async () => {
        const { db, pipeline } = open();
        write({ 'gone.py': 'def old():\n    return missing()\n' });
        commit('two');
        await pipeline.syncWithGit(dir);
        const waiting = () => (db.prepare("SELECT file_path f FROM unresolved_refs WHERE name = 'missing'").all() as { f: string }[]).map(r => path.basename(r.f));
        expect(waiting()).toEqual(['gone.py']);
        fs.rmSync(path.join(dir, 'gone.py'));
        await pipeline.syncWithGit(dir, { full: true });
        expect(waiting()).toEqual([]);
    });

    it('repairs a damaged index when HEAD has not moved', async () => {
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        damage(db);
        await pipeline.syncWithGit(dir);
        expect(dump(db).edges).toEqual([]); // without `full` there is nothing to do

        expect(await pipeline.syncWithGit(dir, { full: true })).toEqual({ status: 'complete', failedFiles: [] });
        const rebuilt = dump(db);
        expect(rebuilt.edges.length).toBeGreaterThan(0);
        expect(rebuilt).toEqual(await freshDump());
    });

    it('repairs files that did not change when HEAD has moved', async () => {
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        damage(db);
        write({ 'calc.ts': 'export function add(a: number, b: number) { return b + a; }\n' });
        commit('two');
        await pipeline.syncWithGit(dir, { full: true });
        expect(dump(db)).toEqual(await freshDump());
    });

    it('drops the rows and test specs of deleted files and keeps incoming calls', async () => {
        const { db, nodeRepo, pipeline } = open();
        await pipeline.syncWithGit(dir);
        expect(dump(db).specs).toHaveLength(1);
        // Committed while nothing was watching, and the watermark says it was seen.
        git('rm', '-q', 'gone.py', 'calc.test.ts');
        commit('two');
        db.prepare("UPDATE index_metadata SET value = ? WHERE key = 'last_indexed_commit'").run(git('rev-parse', 'HEAD'));

        await pipeline.syncWithGit(dir, { full: true });
        expect(files(db)).toEqual(['calc.ts', 'main.py', 'util.py']);
        expect(dump(db).specs).toEqual([]);
        expect(nodeRepo.findNodesBySymbolName('helper')[0].fan_in).toBe(1);
        expect(dump(db)).toEqual(await freshDump());
    });

    it('resets call counters that had drifted', async () => {
        const { db, metadata, pipeline } = open();
        await pipeline.syncWithGit(dir);
        const calls = metadata.getTotalCallsCount();
        db.prepare("UPDATE index_metadata SET value = '99' WHERE key IN ('total_calls_count', 'total_dynamic_calls_count')").run();
        await pipeline.syncWithGit(dir, { full: true });
        expect(metadata.getTotalCallsCount()).toBe(calls);
        expect(metadata.getTotalDynamicCallsCount()).toBe(0);
    });

    it('keeps annotations and drops clusters and old embeddings', async () => {
        const { db, nodeRepo, pipeline } = open();
        await pipeline.syncWithGit(dir);
        const helper = nodeRepo.findNodesBySymbolName('helper')[0];
        db.prepare("INSERT INTO annotations (node_qname, kind, body) VALUES (?, 'gotcha', 'note')").run(helper.qualified_name);
        db.prepare("INSERT INTO logical_clusters (name) VALUES ('old')").run();
        db.prepare('INSERT INTO node_embeddings(rowid, embedding) VALUES (?, ?)').run(BigInt(helper.id!), Buffer.from(new Float32Array(896).buffer));

        await pipeline.syncWithGit(dir, { full: true });
        const count = (table: string) => (db.prepare(`SELECT COUNT(*) c FROM ${table}`).get() as { c: number }).c;
        expect(db.prepare('SELECT node_qname q FROM annotations').all()).toEqual([{ q: helper.qualified_name }]);
        expect(nodeRepo.getNodeByQualifiedName(helper.qualified_name)).toBeDefined();
        expect([count('logical_clusters'), count('node_embeddings')]).toEqual([0, 0]);
    });
});

describe('a full scan for other reasons takes the same path', () => {
    it('drops stale rows when the watermark commit is gone', async () => {
        const { db, metadata, pipeline } = open();
        await pipeline.syncWithGit(dir);
        git('rm', '-q', 'gone.py');
        commit('two');
        metadata.setLastIndexedCommit('0'.repeat(40));
        await pipeline.syncWithGit(dir);
        expect(files(db)).not.toContain('gone.py');
        expect(dump(db)).toEqual(await freshDump());
    });

    it('replaces the index of another version only once the new one is ready', async () => {
        const wm = new WorkspaceManager();
        const hash = (await wm.mountProject(dir)).projectHash;
        let ctx = await wm.initializeEngine(hash);
        await open({ manager: ctx.dbManager }).pipeline.syncWithGit(dir);
        damage(ctx.dbManager!.getDb());
        const before = dump(ctx.dbManager!.getDb());
        ctx.metadataRepo!.setCynapxVersion('3.0.0');
        await wm.unmountProject(hash);

        ctx = await wm.initializeEngine(hash);
        expect(ctx.reindexTriggeredByVersion).toBe(true);
        expect(dump(ctx.dbManager!.getDb())).toEqual(before); // still served

        await open({ manager: ctx.dbManager }).pipeline.syncWithGit(dir, { full: ctx.reindexTriggeredByVersion });
        expect(dump(ctx.dbManager!.getDb())).toEqual(await freshDump());
        await wm.dispose();
    });
});

describe('an index built by another indexer', () => {
    async function reopened(change: (ctx: EngineContext) => void) {
        const wm = new WorkspaceManager();
        const hash = (await wm.mountProject(dir)).projectHash;
        const ctx = await wm.initializeEngine(hash);
        await wm.onIndexComplete(hash, 1, 1);
        change(ctx);
        await wm.unmountProject(hash);
        const again = (await wm.initializeEngine(hash)).reindexTriggeredByVersion;
        await wm.dispose();
        return again;
    }

    it('is rebuilt although the version is the same', async () => {
        expect(await reopened(() => {})).toBeUndefined();
        expect(await reopened(ctx => ctx.metadataRepo!.setIndexFingerprint('another'))).toBe(true);
        // Built before fingerprints were stored: unknown, so rebuilt once.
        expect(await reopened(ctx => ctx.metadataRepo!.setIndexFingerprint(undefined))).toBe(true);
    });

    it('is told apart by the indexer sources, not by line endings or embedding code', () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-fingerprint-'));
        const write = (name: string, text: string) => {
            fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
            fs.writeFileSync(path.join(root, name), text);
        };
        try {
            expect(computeIndexFingerprint(root)).toBeUndefined(); // no sources installed
            write('schema/schema.sql', 'CREATE TABLE t(a);\n');
            write('package-lock.json', '{"packages":{"node_modules/tree-sitter-go":{"version":"1.0.0"}}}');
            write('src/indexer/languages/a.ts', 'a\nb\n');
            const first = computeIndexFingerprint(root);
            write('src/indexer/languages/a.ts', 'a\r\nb\r\n');
            write('src/indexer/embedding-manager.ts', 'x');
            expect(computeIndexFingerprint(root)).toBe(first);
            write('package-lock.json', '{"packages":{"node_modules/tree-sitter-go":{"version":"1.0.1"}}}');
            const newParser = computeIndexFingerprint(root);
            expect(newParser).not.toBe(first);
            write('src/indexer/languages/a.ts', 'a\nc\n');
            expect(computeIndexFingerprint(root)).not.toBe(newParser);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});

describe('a rebuild that cannot finish leaves the index alone', () => {
    async function indexed(opts: Parameters<typeof open>[0] = {}) {
        const { manager, pipeline } = open();
        await pipeline.syncWithGit(dir);
        const again = open({ ...opts, manager });
        return { ...again, before: dump(again.db) };
    }

    it('rolls back when the transaction fails', async () => {
        const { db, edgeRepo, pipeline, before } = await indexed();
        vi.spyOn(edgeRepo, 'createEdge').mockImplementation(() => { throw new Error('disk full'); });
        await expect(pipeline.syncWithGit(dir, { full: true })).rejects.toThrow('disk full');
        expect(dump(db)).toEqual(before);
    });

    it('refuses when git cannot list the files', async () => {
        const { db, pipeline, before } = await indexed();
        fs.renameSync(path.join(dir, '.git'), path.join(dir, 'git-moved'));
        expect(await pipeline.syncWithGit(dir, { full: true })).toMatchObject({ status: 'refused', reason: 'git-list-failed' });
        expect(dump(db)).toEqual(before);
    });

    it('refuses when git lists nothing but the index has rows', async () => {
        const { db, pipeline, before } = await indexed();
        git('rm', '-rq', '--cached', '.');
        fs.writeFileSync(path.join(dir, '.git', 'info', 'exclude'), '*\n'); // untracked files would be kept
        expect(await pipeline.syncWithGit(dir, { full: true })).toMatchObject({ status: 'refused', reason: 'no-files' });
        expect(dump(db)).toEqual(before);
    });

    it('refuses when no file could be parsed', async () => {
        const { db, pipeline, before } = await indexed({ parser: failingParser(() => true) });
        expect(await pipeline.syncWithGit(dir, { full: true })).toMatchObject({ status: 'refused', reason: 'all-parses-failed' });
        expect(dump(db)).toEqual(before);
    });

    it('refuses when the worker pool closed while files were being parsed', async () => {
        const real = createDefaultParser();
        let left = 3;
        const workerPool = {
            maxQueueSize: 100,
            disposed: false,
            runTask(task: any) {
                if (left-- > 0) return real.parse(task.filePath, task.commit, task.version);
                this.disposed = true;
                return Promise.reject(new Error('WorkerPool disposed'));
            },
        };
        const { db, pipeline, before } = await indexed({ workerPool });
        expect(await pipeline.syncWithGit(dir, { full: true })).toMatchObject({ status: 'refused', reason: 'pool-closed' });
        expect(dump(db)).toEqual(before);
    });
});

it('keeps files that git stopped tracking but that are still there', async () => {
    const { db, pipeline } = open();
    await pipeline.syncWithGit(dir);
    git('rm', '-q', '--cached', 'gone.py');
    await pipeline.syncWithGit(dir, { full: true });
    expect(files(db)).toContain('gone.py');
});

describe('a rebuild with some failures', () => {
    it('leaves the failed file out, clears the watermark, and the next sync recovers', async () => {
        const { manager, pipeline } = open();
        await pipeline.syncWithGit(dir);
        const failing = open({ manager, parser: failingParser(name => name === 'util.py') });
        const outcome = await failing.pipeline.syncWithGit(dir, { full: true });
        expect(outcome).toEqual({ status: 'complete', failedFiles: [path.join(dir, 'util.py')] });
        expect(files(failing.db)).not.toContain('util.py');
        expect(failing.metadata.getLastIndexedCommit()).toBeUndefined();

        const { db, pipeline: working } = open({ manager });
        await working.syncWithGit(dir);
        expect(dump(db)).toEqual(await freshDump());
    });
});

describe('which files a full scan covers', () => {
    it('keeps untracked files that were indexed, unless now ignored or excluded', async () => {
        const { db, pipeline } = open();
        await pipeline.syncWithGit(dir);
        const extra = ['draft.py', 'ignored.py', 'excluded.py', 'huge.py'];
        write(Object.fromEntries(extra.map(f => [f, 'def wip():\n    return 1\n'])));
        write({ 'never-indexed.py': 'def other():\n    return 1\n' });
        await pipeline.processBatch(extra.map(f => ({ event: 'ADD' as const, file_path: path.join(dir, f), commit: 'watcher-change' })), 1);
        fs.writeFileSync(path.join(dir, '.git', 'info', 'exclude'), 'ignored.py\n');
        fs.appendFileSync(path.join(dir, 'huge.py'), '#'.repeat(2000));
        saveProfile(dir, { excludePatterns: ['excluded.py'], maxFileSize: 1000 });

        await pipeline.syncWithGit(dir, { full: true });
        expect(files(db)).toEqual([...Object.keys(FILES), 'draft.py'].sort());
        const draft = db.prepare('SELECT last_updated_commit c FROM nodes WHERE file_path LIKE ?').get('%draft.py');
        expect(draft).toEqual({ c: 'watcher-change' });
    });

    it('skips a tracked file that is missing on disk and still sets the watermark', async () => {
        fs.unlinkSync(path.join(dir, 'gone.py'));
        const { db, metadata, pipeline } = open();
        expect(await pipeline.syncWithGit(dir)).toEqual({ status: 'complete', failedFiles: [] });
        expect(files(db)).not.toContain('gone.py');
        expect(metadata.getLastIndexedCommit()).toBe(git('rev-parse', 'HEAD'));
    });

    it('completes on a new empty repository', async () => {
        fs.rmSync(path.join(dir, '.git'), { recursive: true, force: true, maxRetries: 5 });
        git('init', '-q');
        const { pipeline, metadata } = open();
        expect(await pipeline.syncWithGit(dir)).toEqual({ status: 'complete', failedFiles: [] });
        expect(metadata.getLastIndexedCommit()).toBeUndefined();
    });
});
