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

describe('GitService.getHistories', () => {
    const write = (name: string, text: string) => { fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), text); };
    const body = (seed: string) => Array.from({ length: 12 }, (_, i) => `${seed} line ${i}\n`).join('');
    /** Messages by file, read in one pass (many files) and file by file; both must agree. */
    async function histories(files: string[], project = root): Promise<Record<string, string[]>> {
        const service = new GitService(project);
        const paths = files.map(f => path.join(root, f));
        const many = await service.getHistories([...paths, ...Array.from({ length: 25 }, (_, i) => path.join(project, `none${i}.py`))]);
        const raw = vi.spyOn((service as any).git, 'raw');
        const few = await service.getHistories(paths);
        expect(raw.mock.calls.length).toBeGreaterThanOrEqual(paths.length);
        for (const file of paths) expect(few.get(file)).toEqual(many.get(file));
        return Object.fromEntries(files.map(f => [f, many.get(path.join(root, f))!.map(c => c.message)]));
    }

    it('reads many files with one log', async () => {
        const service = new GitService(root);
        const raw = vi.spyOn((service as any).git, 'raw');
        const files = [path.join(root, 'a.py'), ...Array.from({ length: 30 }, (_, i) => path.join(root, `none${i}.py`))];
        const result = await service.getHistories(files);
        expect(raw).toHaveBeenCalledTimes(1);
        expect(result.get(files[0])).toEqual([{ hash: git(root, 'rev-parse', 'HEAD'), message: 'one', author: 't', date: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) }]);
        expect(result.get(files[1])).toEqual([]);
    });

    it('goes on under the old name after a rename, with a change in the same commit, and after two', async () => {
        write('b.py', body('b')); commitAll('add b');
        git(root, 'mv', 'b.py', 'c.py'); write('c.py', `${body('b')}more\n`); commitAll('b to c');
        fs.mkdirSync(path.join(root, 'sub')); git(root, 'mv', 'c.py', 'sub/d.py'); commitAll('c to d');
        expect(await histories(['sub/d.py'])).toEqual({ 'sub/d.py': ['c to d', 'b to c', 'add b'] });
        // The project is a subfolder: the old name is outside it.
        expect(await histories(['sub/d.py'], path.join(root, 'sub'))).toEqual({ 'sub/d.py': ['c to d', 'b to c', 'add b'] });
    });

    it('does not give a copy the history of its original', async () => {
        write('b.py', body('b')); commitAll('add b');
        write('copy.py', body('b')); commitAll('copy b');
        expect(await histories(['copy.py', 'b.py'])).toEqual({ 'copy.py': ['copy b'], 'b.py': ['add b'] });
    });

    it('keeps a new file of an old name apart from the renamed one', async () => {
        write('b.py', body('b')); commitAll('add b');
        git(root, 'mv', 'b.py', 'c.py'); commitAll('b to c');
        write('b.py', body('other')); commitAll('new b');
        expect(await histories(['b.py', 'c.py'])).toEqual({ 'b.py': ['new b', 'b to c', 'add b'], 'c.py': ['b to c', 'add b'] });
    });

    it('stops at five commits and reads names and messages git would quote', async () => {
        for (let i = 0; i < 7; i++) { write('폴더/한 글.py', `x = ${i}\n`); commitAll(`"변경" ${i}`); }
        expect(await histories(['폴더/한 글.py'])).toEqual({ '폴더/한 글.py': [6, 5, 4, 3, 2].map(i => `"변경" ${i}`) });
    });

    it('does not depend on the user\'s git settings', async () => {
        write('b.py', body('b')); commitAll('add b');
        write('copy.py', body('b')); commitAll('copy b');
        git(root, 'mv', 'b.py', 'c.py'); commitAll('b to c');
        for (const [key, value] of [['log.follow', 'true'], ['log.showRoot', 'false'], ['log.showSignature', 'true'], ['diff.renames', 'copies'], ['diff.relative', 'true'], ['core.quotePath', 'true']]) git(root, 'config', key, value);
        expect(await histories(['copy.py', 'c.py', 'a.py'])).toEqual({ 'copy.py': ['copy b'], 'c.py': ['b to c', 'add b'], 'a.py': ['one'] });
    });

    // Seeds: CYNAPX_HISTORY_FUZZ=1-200 runs others; about 20 at a time stay within the time limit.
    const [from, to] = (process.env.CYNAPX_HISTORY_FUZZ ?? '1-6').split('-').map(Number);
    it(`one pass and file by file agree on branches, merges and renames at random (${from}-${to})`, async () => {
        for (let seed = from; seed <= to; seed++) {
            const dir = path.join(root, `r${seed}`);
            const files = randomRepository(dir, seed);
            const service = new GitService(dir);
            const paths = files.map(f => path.join(dir, f));
            const many = await service.getHistories([...paths, ...Array.from({ length: 25 }, (_, i) => path.join(dir, `none${i}`))]);
            const few = await service.getHistories(paths);
            for (const file of paths) expect(few.get(file)!.map(c => c.message), `seed ${seed} ${path.basename(file)}`).toEqual(many.get(file)!.map(c => c.message));
        }
    });

    /** A repository of about 30 commits on three branches, written with fast-import. Returns the files of HEAD. */
    function randomRepository(dir: string, seed: number): string[] {
        let state = seed * 7919;
        const int = (n: number) => { state = (state * 1103515245 + 12345) % 2147483648; return Math.floor(state / 2147483648 * n); };
        type Branch = { files: Map<string, string>; tip: number };
        let mark = 0, serial = 0, out = '';
        const commit = (branch: string, b: Branch | undefined, files: Map<string, string>, message: string, merged?: number): Branch => {
            mark++;
            out += `commit refs/heads/${branch}\nmark :${mark}\ncommitter t <t@t> ${1700000000 + mark * 60} +0000\ndata ${message.length}\n${message}\n`;
            if (b) out += `from :${b.tip}\n`;
            if (merged) out += `merge :${merged}\n`;
            out += 'deleteall\n' + [...files].map(([name, text]) => `M 100644 inline ${name}\ndata ${text.length}\n${text}\n`).join('');
            return { files, tip: mark };
        };
        const fresh = () => { const id = ++serial; return Array.from({ length: 10 }, (_, i) => `file ${id} line ${i} ${id * 31 + i}\n`).join(''); };
        const branches: Record<string, Branch> = {};
        branches.main = commit('main', undefined, new Map([['a', fresh()], ['b', fresh()]]), 'root');
        for (let step = 0; step < 30; step++) {
            const names = Object.keys(branches), on = names[int(names.length)], b = branches[on];
            const files = new Map(b.files), have = [...files.keys()], file = have[int(have.length)], other = 'abcdef'[int(6)];
            const kind = int(10);
            if (kind === 0 && names.length < 3) { branches[`side${step}`] = commit(`side${step}`, b, files.set(other, fresh()), `${step} branch`); continue; }
            if (kind <= 2 && names.length > 1) {
                const with_ = names.filter(n => n !== on)[int(names.length - 1)];
                for (const [name, text] of branches[with_].files) if (!files.has(name) || int(2)) files.set(name, text);
                branches[on] = commit(on, b, files, `${step} merge ${with_}`, branches[with_].tip); continue;
            }
            if (!file || kind === 3) files.set(other, fresh());
            else if (kind <= 6) { const text = files.get(file)!; files.delete(file); files.set(other, int(2) ? text : `${text}moved ${step}\n`); }
            else if (kind === 7 && have.length > 1) files.delete(file);
            else if (kind === 8) files.set(other, files.get(file)!);
            else files.set(file, `${files.get(file)}edit ${step}\n`);
            branches[on] = commit(on, b, files, `${step} on ${on}`);
        }
        fs.mkdirSync(dir);
        git(dir, 'init', '-q');
        execFileSync('git', ['fast-import', '--quiet'], { cwd: dir, input: out });
        git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/main');
        return [...branches.main.files.keys()];
    }

    it('after a rename on one branch, has nothing of the other branch', async () => {
        const at = (minute: number, ...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'core.autocrlf=false', ...args],
            { cwd: root, stdio: 'ignore', env: { ...process.env, GIT_COMMITTER_DATE: `2030-01-01T00:0${minute}:00Z` } });
        write('x.py', body('x')); git(root, 'add', '-A'); at(1, 'commit', '-qm', 'add x');
        git(root, 'checkout', '-qb', 'side'); git(root, 'mv', 'x.py', 'z.py'); at(3, 'commit', '-qm', 'x to z on side');
        git(root, 'checkout', '-q', '-'); git(root, 'mv', 'x.py', 'y.py'); at(2, 'commit', '-qm', 'x to y on main');
        at(4, 'merge', '-q', '--no-commit', '-s', 'ours', 'side'); git(root, 'checkout', 'side', '--', 'z.py'); at(4, 'commit', '-qm', 'merge');
        expect(await histories(['y.py', 'z.py'])).toEqual({ 'y.py': ['x to y on main', 'add x'], 'z.py': ['x to z on side', 'add x'] });
    });

    it('has the commits of a merged branch, not the merge', async () => {
        git(root, 'checkout', '-qb', 'side'); write('s.py', 'x = 1\n'); commitAll('on side');
        git(root, 'checkout', '-q', '-'); write('m.py', 'y = 1\n'); commitAll('on main');
        git(root, 'merge', '-q', '--no-ff', '-m', 'merge', 'side');
        expect(await histories(['s.py', 'm.py'])).toEqual({ 's.py': ['on side'], 'm.py': ['on main'] });
    });
});
