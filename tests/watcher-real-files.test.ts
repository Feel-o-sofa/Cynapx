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
import { execFileSync } from 'child_process';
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
}, 60_000);

function project(...parts: string[]): string {
    const dir = path.join(root, ...parts);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'old.py'), 'x = 1\n');
    return dir;
}
function watch(dir: string, since?: number, indexed: string[] = []): void {
    const processBatch = vi.fn(async (events: { event: string; file_path: string }[]) => {
        seen.push(...events.map(e => (e.event === 'DELETE' ? '-' : '') + path.basename(e.file_path)));
        return { status: 'complete', failedFiles: [] };
    });
    watcher = new FileWatcher({ processBatch, syncWithGit: vi.fn(), findUnindexed: (events: unknown[]) => events, indexedFiles: () => indexed } as unknown as UpdatePipeline, dir);
    watcher.start(dir, since);
}
const later = () => new Promise(resolve => setTimeout(resolve, 100));
/** On Windows the watch is in place at once. */
const ready = () => new Promise<void>(resolve => process.platform === 'win32' ? resolve() : (watcher as any).watcher.on('ready', () => resolve()));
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

    it('sees edits, atomic saves, deletions and names that are not ASCII', async () => {
        const dir = project('p');
        await later();
        watch(dir);
        await ready();
        fs.writeFileSync(path.join(dir, '한글.py'), 'x = 1\n');
        fs.writeFileSync(path.join(dir, 'save.tmp'), 'x = 2\n');
        fs.renameSync(path.join(dir, 'save.tmp'), path.join(dir, 'saved.py'));
        await sees('한글.py');
        await sees('saved.py');
        fs.writeFileSync(path.join(dir, 'old.py'), 'x = 2\n');
        await sees('old.py');
        fs.rmSync(path.join(dir, 'old.py'));
        await sees('-old.py');
    });

    it('sees the files of a folder that is renamed, moved in and moved out', async () => {
        const dir = project('p');
        const inside = path.join(dir, 'sub', 'deep.py');
        fs.mkdirSync(path.dirname(inside));
        fs.writeFileSync(inside, 'x = 1\n');
        fs.mkdirSync(path.join(root, 'elsewhere'));
        fs.writeFileSync(path.join(root, 'elsewhere', 'moved.py'), 'x = 1\n');
        await later();
        watch(dir, undefined, [path.join(dir, 'old.py'), inside]);
        await ready();
        fs.renameSync(path.join(root, 'elsewhere'), path.join(dir, 'here'));
        await sees('moved.py');
        fs.renameSync(path.join(dir, 'sub'), path.join(root, 'out'));
        await sees('-deep.py');
        expect(seen).not.toContain('-old.py');
    });

    it('misses nothing when thousands of files change at once', async () => {
        const dir = project('p');
        watch(dir);
        await ready();
        const names = Array.from({ length: 2000 }, (_, i) => `a_file_with_quite_a_long_name_${i}.py`);
        for (const name of names) fs.writeFileSync(path.join(dir, name), 'x = 1\n');
        await vi.waitFor(() => expect(names.filter(name => !seen.includes(name))).toEqual([]), { timeout: 20_000, interval: 100 });
    });

    it.runIf(process.platform === 'win32')('allows for file times that lag behind the clock', () => {
        const dir = project('p');
        const written = fs.statSync(path.join(dir, 'old.py')).ctimeMs;
        watch(dir, written + 5000);
        expect((watcher as any).queue).toEqual([]);
        (watcher as any).queueNewerThan(dir, written + 16);
        expect((watcher as any).queue.map((e: any) => path.basename(e.path))).toEqual(['old.py']);
    });

    it.runIf(process.platform === 'win32')('takes nothing for deleted when the whole project is out of reach', () => {
        const away = path.join(root, 'away');
        watch(away, undefined, [path.join(away, 'a.py')]);
        (watcher as any).queueNewerThan(away, 0);
        expect((watcher as any).queue).toEqual([]);
    });

    it.runIf(process.platform === 'win32')('takes a file deleted while indexing ran for gone, and does not hold on to folders', async () => {
        const dir = project('p');
        watch(dir, undefined, [path.join(dir, 'deleted.py')]);
        await sees('-deleted.py');
        fs.mkdirSync(path.join(dir, 'sub'));
        fs.writeFileSync(path.join(dir, 'sub', 'a.py'), 'x = 1\n');
        await sees('a.py');
        execFileSync('cmd', ['/c', 'rmdir', '/s', '/q', path.join(dir, 'sub')]);
        expect(fs.existsSync(path.join(dir, 'sub'))).toBe(false);
    });
});
