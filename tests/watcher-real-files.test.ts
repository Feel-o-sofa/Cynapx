/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 *
 * FileWatcher on real folders: what chokidar reports there is not visible to
 * the tests that call handleChange themselves.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FileWatcher } from '../src/watcher/file-watcher';
import type { UpdatePipeline } from '../src/indexer/update-pipeline';

let root: string;
let watcher: FileWatcher | undefined;
let seen: string[];

beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-watch-'))); seen = []; });
afterEach(async () => {
    await watcher?.dispose();
    watcher = undefined;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function project(...parts: string[]): string {
    const dir = path.join(root, ...parts);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'old.py'), 'x = 1\n');
    return dir;
}
function watch(dir: string, since?: number): void {
    const processBatch = vi.fn(async (events: { file_path: string }[]) => {
        seen.push(...events.map(e => path.basename(e.file_path)));
        return { status: 'complete', failedFiles: [] };
    });
    watcher = new FileWatcher({ processBatch, syncWithGit: vi.fn(), findUnindexed: () => [] } as unknown as UpdatePipeline, dir);
    watcher.start(dir, since);
}
const later = () => new Promise(resolve => setTimeout(resolve, 100));
const ready = () => new Promise<void>(resolve => (watcher as any).watcher.on('ready', () => resolve()));
const sees = (file: string) => vi.waitFor(() => expect(seen).toContain(file), { timeout: 15_000, interval: 50 });

describe('FileWatcher on real folders', { timeout: 30_000 }, () => {
    it('watches a project that lies below a dotted folder, but no dotted folder of the project', async () => {
        const dir = project('.claude', 'worktrees', 'p');
        fs.mkdirSync(path.join(dir, '.hidden'));
        await later(); // else old.py is as new as the watch
        watch(dir);
        await ready();
        fs.writeFileSync(path.join(dir, '.hidden', 'no.py'), 'x = 1\n');
        fs.writeFileSync(path.join(dir, 'new.py'), 'x = 1\n');
        await sees('new.py');
        expect(seen).toEqual(['new.py']);
    });

    it('goes on watching when a link leads back to the project', async () => {
        const dir = project('p');
        fs.symlinkSync(dir, path.join(dir, 'loop'), 'junction');
        watch(dir);
        await ready();
        fs.writeFileSync(path.join(dir, 'new.py'), 'x = 1\n');
        await sees('new.py');
    });

    it('takes a file written while indexing ran as changed, and an older one not', async () => {
        const dir = project('p');
        await later();
        const since = Date.now();
        await later();
        fs.writeFileSync(path.join(dir, 'during.py'), 'x = 1\n');
        watch(dir, since);
        await sees('during.py');
        expect(seen).toEqual(['during.py']);
    });
});
