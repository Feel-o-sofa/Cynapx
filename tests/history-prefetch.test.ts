/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 *
 * A file's git history is fetched once per HEAD, and HEAD is read from the
 * repository's files without starting git. Uses real temporary git repositories.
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
import { NullEmbeddingProvider } from '../src/indexer/embedding-manager';

vi.setConfig({ testTimeout: 120_000 });

let root: string;
const managers: DatabaseManager[] = [];

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'core.autocrlf=false', ...args],
        { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
}
const commitAll = (message: string) => { git(root, 'add', '-A'); git(root, 'commit', '-qm', message); };

beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-hist-')));
    git(root, 'init', '-q');
    fs.writeFileSync(path.join(root, 'a.py'), 'def a():\n    return 1\n');
    commitAll('one');
});
afterEach(() => {
    while (managers.length) managers.pop()!.dispose();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function open() {
    const manager = new DatabaseManager(':memory:');
    managers.push(manager);
    const db = manager.getDb();
    const gitService = new GitService(root);
    const history = vi.spyOn(gitService, 'getHistoryForFile');
    const pipeline = new UpdatePipeline(db, new NodeRepository(db), new EdgeRepository(db), createDefaultParser(), new MetadataRepository(db),
        gitService, undefined, root, undefined, new NullEmbeddingProvider());
    (pipeline as any).embeddingManager = { refreshAll: async () => {}, isAvailable: false };
    const touch = (file: string, version: number) =>
        pipeline.processBatch([{ event: 'MODIFY', file_path: path.join(root, file), commit: 'watcher-change' }], version);
    const stored = (file: string) => JSON.parse((db.prepare('SELECT history FROM nodes WHERE file_path = ? LIMIT 1')
        .get(path.join(root, file)) as { history: string | null }).history ?? '[]') as { message: string }[];
    return { pipeline, gitService, history, touch, stored };
}

describe('GitService.readHeadSync', () => {
    it('equals git rev-parse for a branch, packed refs, a detached HEAD and a subfolder project', () => {
        fs.mkdirSync(path.join(root, 'sub'));
        const read = (dir = root) => new GitService(dir).readHeadSync();
        expect(read()).toBe(git(root, 'rev-parse', 'HEAD'));
        expect(read(path.join(root, 'sub'))).toBe(git(root, 'rev-parse', 'HEAD'));

        fs.writeFileSync(path.join(root, 'b.py'), 'x = 1\n'); commitAll('two');
        git(root, 'pack-refs', '--all');
        expect(read()).toBe(git(root, 'rev-parse', 'HEAD'));

        git(root, 'checkout', '-q', '--detach', 'HEAD~1');
        expect(read()).toBe(git(root, 'rev-parse', 'HEAD'));
    });

    it('equals git rev-parse inside a linked worktree, and is undefined outside a repository', () => {
        const linked = path.join(root, '..', path.basename(root) + '-linked');
        git(root, 'worktree', 'add', '-q', '-b', 'side', linked);
        try {
            fs.writeFileSync(path.join(linked, 'c.py'), 'y = 2\n');
            git(linked, 'add', '-A'); git(linked, 'commit', '-qm', 'side');
            expect(new GitService(linked).readHeadSync()).toBe(git(linked, 'rev-parse', 'HEAD'));
            expect(new GitService(root).readHeadSync()).toBe(git(root, 'rev-parse', 'HEAD'));
        } finally {
            git(root, 'worktree', 'remove', '--force', linked);
        }
        const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-nogit-'));
        try {
            expect(new GitService(outside).readHeadSync()).toBeUndefined();
        } finally {
            fs.rmSync(outside, { recursive: true, force: true });
        }
    });
});

describe('history of the files of a batch', () => {
    it('is fetched once per file while HEAD stays, and again after it moved', async () => {
        const { touch, history, stored } = open();
        await touch('a.py', 1);
        await touch('a.py', 2);
        await touch('a.py', 3);
        expect(history).toHaveBeenCalledTimes(1);
        expect(stored('a.py').map(h => h.message)).toEqual(['one']);

        fs.appendFileSync(path.join(root, 'a.py'), '# more\n'); commitAll('two');
        await touch('a.py', 4);
        expect(history).toHaveBeenCalledTimes(2);
        expect(stored('a.py').map(h => h.message)).toEqual(['two', 'one']);
    });

    it('does not keep an empty history, which may be a failed git log', async () => {
        fs.writeFileSync(path.join(root, 'new.py'), 'def n():\n    return 1\n'); // untracked
        const { touch, history, stored } = open();
        await touch('new.py', 1);
        await touch('new.py', 2);
        expect(history).toHaveBeenCalledTimes(2);
        expect(stored('new.py')).toEqual([]);
    });
});
