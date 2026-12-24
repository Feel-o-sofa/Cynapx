/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 *
 * Start-up behaviour of the real server process: `--force`, `--no-index`,
 * `--no-watch`, a version change, and projects git cannot read. The option
 * bugs these guard (`--no-index` was parsed but never honoured) are invisible
 * to unit tests.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getDatabasePath } from '../src/utils/paths';
import { getVersion } from '../src/utils/version';
import { ServerProcess, killServers } from './setup/server-process';
import { removeFolder } from '../src/utils/remove-folder';

vi.setConfig({ testTimeout: 180_000 });

let root: string;
beforeEach(() => {
    // Inside HOME: initialize_project only accepts paths there.
    root = fs.mkdtempSync(path.join(os.homedir(), 'startup-'));
});
afterEach(async () => {
    await killServers();
    removeFolder(root);
});

function folder(name: string, files: Record<string, string> = {}): string {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, '.cynapx-config'), '{}');
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), text);
    return dir;
}
function gitProject(name: string): string {
    const dir = folder(name, {
        'util.py': 'def helper(x):\n    return x + 1\n',
        'main.py': 'from util import helper\n\ndef run():\n    return helper(1)\n',
    });
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: dir, stdio: 'ignore' });
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'one');
    return dir;
}

function withDb<T>(dir: string, fn: (db: Database.Database) => T): T {
    const db = new Database(getDatabasePath(dir));
    try { return fn(db); } finally { db.close(); }
}
const state = (dir: string) => withDb(dir, db => ({
    nodes: (db.prepare('SELECT COUNT(*) c FROM nodes').get() as { c: number }).c,
    edges: (db.prepare('SELECT COUNT(*) c FROM edges').get() as { c: number }).c,
    version: (db.prepare("SELECT value v FROM index_metadata WHERE key = 'cynapx_version'").get() as { v: string }).v,
}));
const setVersion = (dir: string, version: string) =>
    withDb(dir, db => db.prepare("UPDATE index_metadata SET value = ? WHERE key = 'cynapx_version'").run(version));
/** Loses every edge while HEAD and the watermark stay the same. */
const damage = (dir: string) => withDb(dir, db => db.prepare('DELETE FROM edges').run());

/** Starts a server, waits for its start-up sync, and closes it. */
async function run(args: string[], during?: (server: ServerProcess) => Promise<void>): Promise<ServerProcess> {
    const server = await new ServerProcess(args).initialize();
    await server.call('search_symbols', { query: 'helper' });
    await during?.(server);
    expect(await server.stop()).toBe(0);
    return server;
}
/** An indexed project that has lost its edges. */
async function damagedProject(name: string) {
    const dir = gitProject(name);
    await run(['--path', dir, '--no-watch']);
    const healthy = state(dir);
    expect(healthy.edges).toBeGreaterThan(0);
    damage(dir);
    return { dir, healthy, damaged: state(dir) };
}

describe('--force', () => {
    it('rebuilds every project given at start, though HEAD has not moved', async () => {
        const a = await damagedProject('a');
        const b = await damagedProject('b');
        await run(['--path', a.dir, '--path', b.dir, '--force', '--no-watch']);
        expect(state(a.dir)).toEqual(a.healthy);
        expect(state(b.dir)).toEqual(b.healthy);
    });

    it('does not apply to a project that initialize_project adds later', async () => {
        const a = gitProject('a');
        const b = await damagedProject('b');
        await run(['--path', a, '--force', '--no-watch'], async server => {
            const added = await server.call('initialize_project', { mode: 'custom', path: b.dir });
            expect(added).not.toContain('"isError":true');
        });
        expect(state(b.dir)).toEqual(b.damaged);
    });

    it('is ignored with a warning next to --no-index', async () => {
        const a = await damagedProject('a');
        const server = await run(['--path', a.dir, '--force', '--no-index', '--no-watch']);
        expect(server.stderr).toContain('--force is ignored');
        expect(state(a.dir)).toEqual(a.damaged);
    });

    it('is ignored with a warning when another server owns the project', async () => {
        const { dir, damaged } = await damagedProject('a');
        const other = gitProject('other');
        const host = await new ServerProcess(['--path', dir, '--no-watch']).initialize();
        await host.call('search_symbols', { query: 'helper' });

        // As the first project: this process becomes a Terminal of that Host.
        const terminal = await run(['--path', dir, '--force', '--no-watch']);
        expect(terminal.stderr).toContain('--force is ignored');
        expect(terminal.stderr).toContain('check_consistency');
        // As a further project: the lock covers only the first one.
        const second = await run(['--path', other, '--path', dir, '--force', '--no-watch']);
        expect(second.stderr).toContain('--force is ignored');

        expect(await host.stop()).toBe(0);
        expect(state(dir)).toEqual(damaged);
    });

    it('is not applied later, when a Terminal takes over from its Host', async () => {
        const { dir, damaged } = await damagedProject('a');
        const host = await new ServerProcess(['--path', dir, '--no-watch']).initialize();
        await host.call('search_symbols', { query: 'helper' });
        await run(['--path', dir, '--force', '--no-watch'], async terminal => {
            expect(await host.stop()).toBe(0);
            await terminal.waitForStderr('Initializing Host Engine');
            await terminal.call('search_symbols', { query: 'helper' });
        });
        expect(state(dir)).toEqual(damaged);
    });
});

describe('--no-index and --no-watch', () => {
    it('--no-index starts without indexing', async () => {
        const dir = gitProject('a');
        const server = await run(['--path', dir, '--no-index', '--no-watch']);
        expect(server.stderr).not.toContain('Synchronizing index');
        expect(state(dir).nodes).toBe(0);
    });

    it('--no-index still indexes a project that initialize_project asks for', async () => {
        const a = gitProject('a');
        const b = gitProject('b');
        await run(['--path', a, '--no-index', '--no-watch'], async server => {
            await server.call('initialize_project', { mode: 'custom', path: b });
        });
        expect(state(a).nodes).toBe(0);
        expect(state(b).nodes).toBeGreaterThan(0);
    });

    it('--no-watch leaves the file watcher off', async () => {
        const dir = gitProject('a');
        const active = 'File watcher is active';
        expect((await run(['--path', dir])).stderr).toContain(active);
        expect((await run(['--path', dir, '--no-watch'])).stderr).not.toContain(active);
    });
});

describe('an index built by another version', () => {
    async function oldIndex() {
        const project = await damagedProject('a');
        setVersion(project.dir, '3.0.0');
        return project;
    }

    it('is rebuilt', async () => {
        const { dir, healthy } = await oldIndex();
        await run(['--path', dir, '--no-watch']);
        expect(healthy.version).toBe(getVersion());
        expect(state(dir)).toEqual(healthy);
    });

    it('is kept, with a warning, under --no-index', async () => {
        const { dir, damaged } = await oldIndex();
        const server = await run(['--path', dir, '--no-index', '--no-watch']);
        expect(server.stderr).toContain('3.0.0');
        expect(state(dir)).toEqual({ ...damaged, version: '3.0.0' });
    });

    it('is still served when git cannot read the project', async () => {
        const { dir, damaged } = await oldIndex();
        fs.renameSync(path.join(dir, '.git'), path.join(dir, 'git-moved'));
        const server = await run(['--path', dir], async s => {
            expect(await s.call('search_symbols', { query: 'helper' })).toContain('util.py');
        });
        expect(server.stderr).toContain('Index not updated');
        expect(server.stderr).toContain('File watcher is active');
        expect(state(dir)).toEqual({ ...damaged, version: '3.0.0' });
    });
});

it('takes in what changed without a commit while no server ran', async () => {
    const dir = gitProject('a');
    const write = (file: string, name: string) => fs.writeFileSync(path.join(dir, file), `def ${name}():\n    return 1\n`);
    write('old_draft.py', 'old_draft');
    const names = () => withDb(dir, db => (db.prepare("SELECT symbol_name AS s FROM nodes WHERE symbol_type = 'function' ORDER BY s").all() as { s: string }[]).map(r => r.s));
    await run(['--path', dir, '--no-watch']);
    expect(names()).toEqual(['helper', 'run']);

    write('util.py', 'edited');
    fs.rmSync(path.join(dir, 'main.py'));
    write('draft.py', 'draft');
    write('ignored.py', 'ignored');
    fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored.py\n');
    await run(['--path', dir, '--no-index', '--no-watch']);
    expect(names()).toEqual(['helper', 'run']);
    await run(['--path', dir, '--no-watch']);
    expect(names()).toEqual(['draft', 'edited']);
});

describe('projects without commits', () => {
    it('starts in a new empty repository', async () => {
        const dir = folder('a');
        fs.unlinkSync(path.join(dir, '.cynapx-config'));
        execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
        fs.writeFileSync(path.join(dir, '.cynapx-config'), '{}');
        const server = await run(['--path', dir, '--no-watch']);
        expect(server.stderr).not.toContain('Index not updated');
        expect(state(dir).version).toBe(getVersion());
    });

    it('indexes a folder without git from disk, and sees what changed while it was off', async () => {
        const dir = folder('a', { 'util.py': 'def helper():\n    return 1\n', '.gitignore': 'out\n' });
        fs.writeFileSync(path.join(dir, 'notes.md'), '# Notes\n');
        for (const ignored of ['out', 'node_modules', '.venv']) {
            fs.mkdirSync(path.join(dir, ignored));
            fs.writeFileSync(path.join(dir, ignored, 'skip.py'), 'def skipped():\n    return 1\n');
        }
        // Links git would not go into either: one back to its own parent, one whose target is gone.
        fs.symlinkSync(dir, path.join(dir, 'loop'), 'junction');
        fs.symlinkSync(path.join(dir, 'gone'), path.join(dir, 'dangling'), 'junction');
        fs.symlinkSync(path.join(dir, 'gone'), path.join(dir, 'dangling.py'), 'junction');
        const names = () => withDb(dir, db => (db.prepare("SELECT symbol_name AS s FROM nodes WHERE symbol_type = 'function' ORDER BY s").all() as { s: string }[]).map(r => r.s));
        const server = await run(['--path', dir, '--no-watch']);
        expect(server.stderr).toContain('not in a git repository');
        expect(server.stderr).not.toContain('Index not updated');
        expect(names()).toEqual(['helper']);
        fs.writeFileSync(path.join(dir, 'main.py'), 'def run():\n    return 2\n');
        await run(['--path', dir, '--no-watch'], async s => {
            expect(await s.call('initialize_project', { mode: 'current', path: dir })).toMatch(/Indexed: 3 files, 3 symbols/);
        });
        expect(names()).toEqual(['helper', 'run']);
    });

    it('rebuilds the index of a folder without git after a version change', async () => {
        const dir = folder('a', { 'util.py': 'def helper():\n    return 1\n\ndef run():\n    return helper()\n' });
        await run(['--path', dir, '--no-watch']);
        const healthy = state(dir);
        damage(dir);
        setVersion(dir, '3.0.0');
        await run(['--path', dir, '--no-watch']);
        expect(healthy.edges).toBeGreaterThan(0);
        expect(state(dir)).toEqual(healthy);
    });

    it('says so when there is nothing to index', async () => {
        await run(['--path', gitProject('a'), '--no-watch'], async s => {
            expect(await s.call('initialize_project', { mode: 'current', path: folder('empty') })).toContain('The index is empty');
        });
    });
});

it('an unexpected database error ends the process and keeps the index', async () => {
    const { dir, healthy } = await damagedProject('a');
    await run(['--path', dir, '--force', '--no-watch']);
    withDb(dir, db => db.exec("CREATE TRIGGER fail_edges BEFORE INSERT ON edges BEGIN SELECT RAISE(ABORT, 'disk full'); END"));
    const server = new ServerProcess(['--path', dir, '--force', '--no-watch']);
    expect(await server.exited).toBe(1);
    expect(server.stderr).toContain('disk full');
    expect(state(dir)).toEqual(healthy);
});

describe('embedding provider', () => {
    /** A PATH with git but without Python, so that no real sidecar can start. */
    function pathWithoutPython(): NodeJS.ProcessEnv {
        const locate = process.platform === 'win32' ? 'where' : 'which';
        const git = execFileSync(locate, ['git']).toString().split(/\r?\n/)[0];
        let bin = path.dirname(git);
        if (process.platform !== 'win32') {
            bin = path.join(root, 'bin');
            fs.mkdirSync(bin);
            fs.symlinkSync(git, path.join(bin, 'git'));
        }
        // Windows spells it `Path`; two spellings at once would be ambiguous.
        const unset = Object.fromEntries(Object.keys(process.env).filter(k => /^path$/i.test(k)).map(k => [k, undefined]));
        return { ...unset, PATH: bin };
    }

    it('is one for the whole process, however many projects there are', async () => {
        const [a, b] = [gitProject('a'), gitProject('b')];
        const server = await new ServerProcess(['--path', a, '--path', b, '--no-watch'],
            { ...pathWithoutPython(), CYNAPX_EMBED_PROVIDER: 'jina-sidecar' }).initialize();
        // Both projects were indexed and a search asked for vectors. Every
        // provider that finds no Python says so once.
        await server.call('search_symbols', { query: 'helper', semantic: true });
        await server.waitForStderr('No python3/python interpreter found');
        expect(await server.stop()).toBe(0);
        expect(state(a).nodes * state(b).nodes).toBeGreaterThan(0);
        expect(server.stderr.split('No python3/python interpreter found')).toHaveLength(2);
    });
});
