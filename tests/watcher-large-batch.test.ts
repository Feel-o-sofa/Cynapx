/**
 * 50 or more changes at once go through a git sync, which only knows committed
 * ones. Edits that were not committed (a find-and-replace, a formatter run)
 * used to be dropped: HEAD had not moved, so the sync had nothing to do.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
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
import { FileWatcher } from '../src/watcher/file-watcher';

const COUNT = 55;
let dir: string;
let manager: DatabaseManager;
let pipeline: UpdatePipeline;
let batches: number[];

const file = (i: number) => path.join(dir, `f${i}.py`);
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: dir, stdio: 'ignore' });
const symbols = () => (manager.getDb().prepare("SELECT symbol_name AS n FROM nodes WHERE symbol_type = 'function' ORDER BY n").all() as { n: string }[]).map(r => r.n);
const names = (prefix: string, indices: number[]) => indices.map(i => `${prefix}${i}`).sort();
const all = Array.from({ length: COUNT }, (_, i) => i);

async function change(events: [string, number][]) {
    const watcher = new FileWatcher(pipeline, dir);
    (watcher as any).queue = events.map(([event, i]) => ({ event, path: file(i) }));
    batches = [];
    await (watcher as any).flush();
}

beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-watch-'));
    for (const i of all) fs.writeFileSync(file(i), `def old${i}():\n    return 1\n`);
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'init');
    manager = new DatabaseManager(':memory:');
    const db = manager.getDb();
    pipeline = new UpdatePipeline(db, new NodeRepository(db), new EdgeRepository(db), createDefaultParser(), new MetadataRepository(db), new GitService(dir), undefined, dir);
    (pipeline as any).embeddingManager = { refreshAll: async () => {}, isAvailable: false };
    // One `git log` process per file, of no interest here.
    (pipeline as any).prefetchHistories = async () => new Map();
    await pipeline.syncWithGit(dir);
    const processBatch = pipeline.processBatch.bind(pipeline);
    pipeline.processBatch = (events, ...rest) => { batches.push(events.length); return processBatch(events, ...rest); };
}, 60_000);
afterEach(() => {
    manager.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
});

describe('a large batch of watcher events', () => {
    it('stores edits and deletions that were not committed', async () => {
        for (const i of all) fs.writeFileSync(file(i), `def new${i}():\n    return 1\n`);
        fs.rmSync(file(0));
        await change([['DELETE', 0], ...all.slice(1).map(i => ['MODIFY', i] as [string, number])]);
        expect(symbols()).toEqual(names('new', all.slice(1)));
    });

    it('stores committed changes once, and the uncommitted one on top', async () => {
        for (const i of all) fs.writeFileSync(file(i), `def new${i}():\n    return 1\n`);
        git('commit', '-qam', 'edit');
        fs.writeFileSync(file(3), 'def latest3():\n    return 1\n');
        await change(all.map(i => ['MODIFY', i]));
        expect(symbols()).toEqual([...names('new', all.filter(i => i !== 3)), 'latest3'].sort());
        // The sync reads the file from disk, so even that one is not parsed twice.
        expect(batches).toEqual([COUNT]);
    });
});
