/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 *
 * The launcher and the updater as real processes, against small stand-ins for
 * Cynapx: a "version" here is a server that answers with its own name.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { spawn, spawnSync, execFileSync, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import * as ts from 'typescript';
import Database from 'better-sqlite3';
import { ciState, removeOldVersions, formatUpdateError, appendUpdateLog } from '../src/cli/updater';
import { replaceFile } from '../src/utils/replace-file';

const REPO_ROOT = path.resolve(__dirname, '..');
/** Found by lookup: a git worktree uses the main checkout's. */
const NODE_MODULES = path.dirname(path.dirname(require.resolve('better-sqlite3/package.json')));
const compiled: Record<string, string> = {};

/** A server whose `name` tool tells its version, its folder and the projects it was given. */
const SERVER = (name: string) => `
const projects = [];
require('readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  const answer = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
  const text = t => answer({ content: [{ type: 'text', text: t }] });
  if (m.method === 'initialize') answer({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'cynapx', version: ${JSON.stringify(name)} } });
  if (m.method !== 'tools/call') return;
  const { name: tool, arguments: args = {} } = m.params;
  if (tool === 'initialize_project') { projects.push(args.path || process.cwd()); text('ok'); }
  else if (tool === 'slow') setTimeout(() => text(${JSON.stringify(name)}), args.ms);
  else if (tool === 'search_symbols') text('probe.ts');
  else text(JSON.stringify({ version: ${JSON.stringify(name)}, projects, argv: process.argv.slice(2) }));
});
process.stdin.on('end', () => process.exit(0));
`;

let root: string;
let app: string;
let clients: Client[];

beforeAll(() => {
    for (const name of ['cli/launcher', 'cli/updater', 'utils/replace-file', 'utils/remove-folder']) {
        compiled[path.basename(name)] = ts.transpileModule(fs.readFileSync(path.join(REPO_ROOT, 'src', `${name}.ts`), 'utf8'), {
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
        }).outputText;
    }
});

beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-auto-update-')));
    app = path.join(root, 'app');
    fs.mkdirSync(app);
    clients = [];
});

afterEach(async () => {
    await Promise.all(clients.map(c => c.close()));
    // An updater that a launcher started may still be ending.
    for (const end = Date.now() + 30_000; ;) {
        try {
            fs.rmSync(root, { recursive: true, force: true });
            break;
        } catch (err) {
            if (Date.now() > end) throw err;
            await new Promise(r => setTimeout(r, 250));
        }
    }
}, 40_000);

function installVersion(name: string, server = SERVER(name)): void {
    const dir = path.join(app, 'versions', name);
    fs.mkdirSync(path.join(dir, 'dist', 'cli'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'dist', 'bootstrap.js'), server);
}
function makeCurrent(name: string): void {
    fs.writeFileSync(path.join(app, 'current.json'), JSON.stringify({ commit: name, dir: `versions/${name}` }));
}

class Client {
    readonly child: ChildProcess;
    readonly notifications: string[] = [];
    stderr = '';
    private nextId = 1;
    private waiting = new Map<number, (message: any) => void>();

    constructor(args: string[] = [], env: Record<string, string> = {}) {
        fs.writeFileSync(path.join(app, 'launcher.js'), compiled.launcher);
        this.child = spawn(process.execPath, [path.join(app, 'launcher.js'), ...args], {
            cwd: root, stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, CYNAPX_APP_DIR: app, CYNAPX_AUTO_UPDATE: '0', CYNAPX_SWAP_CHECK_MS: '100', CYNAPX_SWAP_TIMEOUT_MS: '3000', CYNAPX_PROJECT_TIMEOUT_MS: '3000', ...env },
        });
        this.child.stderr!.on('data', d => { this.stderr += d; });
        readline.createInterface({ input: this.child.stdout! }).on('line', line => {
            const message = JSON.parse(line);
            if (message.id === undefined) this.notifications.push(message.method);
            else if (!this.waiting.has(message.id)) throw new Error(`answer nobody asked for: ${line}`);
            this.waiting.get(message.id)?.(message);
            this.waiting.delete(message.id);
        });
        clients.push(this);
    }

    send(message: object): void { this.child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'); }

    request(method: string, params: object): Promise<any> {
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`no answer to ${method}; stderr: ${this.stderr}`)), 15_000);
            this.waiting.set(id, message => { clearTimeout(timer); resolve(message.result); });
            this.send({ id, method, params });
        });
    }

    async connect(): Promise<any> {
        const result = await this.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
        this.send({ method: 'notifications/initialized' });
        return result;
    }

    async tool(name: string, args: object = {}): Promise<string> {
        return (await this.request('tools/call', { name, arguments: args })).content[0].text;
    }

    async state(): Promise<{ version: string; projects: string[]; argv: string[] }> { return JSON.parse(await this.tool('state')); }

    async becomes(version: string): Promise<void> {
        const end = Date.now() + 15_000;
        while ((await this.state()).version !== version) {
            if (Date.now() > end) throw new Error(`still not ${version}; stderr: ${this.stderr}`);
            await new Promise(r => setTimeout(r, 100));
        }
    }

    async close(): Promise<number | null> {
        if (this.child.exitCode === null) {
            const exited = new Promise(resolve => this.child.on('exit', resolve));
            this.child.stdin!.end();
            await exited;
        }
        return this.child.exitCode;
    }
}

describe('launcher', () => {
    it('passes the session through, options included, and ends with it', async () => {
        installVersion('one');
        makeCurrent('one');
        const client = new Client(['--no-watch']);
        const { capabilities } = await client.connect();
        expect(capabilities.tools.listChanged).toBe(true);
        expect(await client.state()).toEqual({ version: 'one', projects: [], argv: ['--no-watch'] });
        expect(fs.readdirSync(path.join(app, 'sessions'))).toEqual([`${client.child.pid}.json`]);
        expect(await client.close()).toBe(0);
        expect(fs.readdirSync(path.join(app, 'sessions'))).toEqual([]);
    }, 30_000);

    it('swaps the server in an open session and keeps its projects', async () => {
        installVersion('one');
        makeCurrent('one');
        const client = new Client();
        await client.connect();
        await client.tool('initialize_project', { mode: 'custom', path: '/work/other' });

        installVersion('two');
        makeCurrent('two');
        await client.becomes('two');
        expect((await client.state()).projects).toEqual(['/work/other']);
        expect(client.notifications).toEqual(['notifications/tools/list_changed']);
    }, 30_000);

    it('lets a running request finish before it swaps, and loses none sent meanwhile', async () => {
        installVersion('one');
        makeCurrent('one');
        const client = new Client();
        await client.connect();
        const slow = client.tool('slow', { ms: 1500 });
        installVersion('two');
        makeCurrent('two');
        expect(await slow).toBe('one');
        const answers = await Promise.all(Array.from({ length: 40 }, async (_, i) => {
            await new Promise(r => setTimeout(r, i * 20));
            return (await client.state()).version;
        }));
        expect(answers).toHaveLength(40);
        await client.becomes('two');
    }, 30_000);

    it('swaps although a cancelled request never gets its answer', async () => {
        installVersion('one');
        makeCurrent('one');
        const client = new Client();
        await client.connect();
        client.send({ id: 999, method: 'tools/call', params: { name: 'slow', arguments: { ms: 3_600_000 } } });
        client.send({ method: 'notifications/cancelled', params: { requestId: 999 } });
        installVersion('two');
        makeCurrent('two');
        await client.becomes('two');
    }, 30_000);

    it.each([
        ['crashes', 'process.exit(3)'],
        ['does not answer', "process.stdin.resume(); process.stdin.on('end', () => process.exit(0));"],
        ['hangs opening a project', SERVER('broken').replace("if (tool === 'initialize_project')", "if (tool === 'initialize_project') return; else if (false)")],
    ])('goes back to the old version when the new one %s', async (_, server) => {
        installVersion('one');
        makeCurrent('one');
        const client = new Client();
        await client.connect();
        await client.tool('initialize_project', { mode: 'current' });
        installVersion('broken', server);
        makeCurrent('broken');
        const end = Date.now() + 15_000;
        while (!client.stderr.includes('back to one') && Date.now() < end) await new Promise(r => setTimeout(r, 100));
        expect(await client.state()).toMatchObject({ version: 'one', projects: [root] });
        // Not tried again and again, and a later version is taken.
        await new Promise(r => setTimeout(r, 500));
        expect(client.stderr.match(/swapping/g)).toHaveLength(1);
        installVersion('two');
        makeCurrent('two');
        await client.becomes('two');
    }, 40_000);

    it('ends when the server does', async () => {
        installVersion('one', 'process.exit(3)');
        makeCurrent('one');
        const client = new Client();
        await new Promise(resolve => client.child.on('exit', resolve));
        expect(client.child.exitCode).toBe(3);
    }, 30_000);
});

describe('updater', () => {
    let origin: string;
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: origin, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();

    /** Commits a stand-in repository whose build puts the server into dist/. */
    function release(name: string, server = SERVER(name)): string {
        const write = (file: string, text: string) => {
            fs.mkdirSync(path.dirname(path.join(origin, file)), { recursive: true });
            fs.writeFileSync(path.join(origin, file), text);
        };
        write('package.json', JSON.stringify({ name: 'stand-in', version: '1.0.0', scripts: { build: 'node build.js' } }));
        write('package-lock.json', JSON.stringify({ name: 'stand-in', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'stand-in', version: '1.0.0' } } }));
        write('build.js', "if (process.env.SOME_TOKEN || process.env.SSH_AUTH_SOCK) throw new Error('credentials reached npm');\nrequire('fs').cpSync('built', 'dist', { recursive: true });\n");
        write('built/bootstrap.js', server);
        write('built/cli/launcher.js', compiled.launcher);
        write('built/cli/updater.js', compiled.updater);
        write('built/utils/replace-file.js', compiled['replace-file']);
        write('built/utils/remove-folder.js', compiled['remove-folder']);
        git('add', '-A');
        git('commit', '-qm', name);
        return git('rev-parse', 'HEAD');
    }

    function runUpdater(): string {
        const script = path.join(root, 'updater', 'cli');
        fs.mkdirSync(script, { recursive: true });
        fs.mkdirSync(path.join(root, 'updater', 'utils'), { recursive: true });
        fs.writeFileSync(path.join(root, 'updater', 'utils', 'replace-file.js'), compiled['replace-file']);
        fs.writeFileSync(path.join(root, 'updater', 'utils', 'remove-folder.js'), compiled['remove-folder']);
        fs.writeFileSync(path.join(script, 'launcher.js'), compiled.launcher);
        fs.writeFileSync(path.join(script, 'updater.js'), compiled.updater);
        const result = spawnSync(process.execPath, [path.join(script, 'updater.js')], {
            encoding: 'utf8', env: { ...process.env, NODE_PATH: NODE_MODULES, CYNAPX_APP_DIR: app, SOME_TOKEN: 'x', SSH_AUTH_SOCK: 'x' },
        });
        return result.stderr;
    }
    const current = () => JSON.parse(fs.readFileSync(path.join(app, 'current.json'), 'utf8')).commit;
    /** Installed versions; one that is being deleted ends in `.old`. */
    const versions = () => fs.readdirSync(path.join(app, 'versions')).filter(name => !name.endsWith('.old')).sort();

    beforeEach(() => {
        origin = path.join(root, 'origin');
        fs.mkdirSync(origin);
        git('init', '-q', '-b', 'master');
        fs.writeFileSync(path.join(app, 'config.json'), JSON.stringify({ repo: origin, requireCi: false }));
    });

    it('installs, updates an open session, and keeps the version before', async () => {
        const one = release('one');
        expect(runUpdater()).toContain('is current');
        expect(current()).toBe(one);
        expect(runUpdater()).toBe(''); // nothing new

        // From here on the launcher finds and installs the updates itself.
        const client = new Client([], { CYNAPX_AUTO_UPDATE: '1', CYNAPX_UPDATE_CHECK_MS: '500', NODE_PATH: NODE_MODULES });
        await client.connect();
        const two = release('two');
        // An installation takes 5 s, and a minute when the whole suite and other work run beside it.
        const until = (commit: string) => { const end = Date.now() + 180_000; return () => current() !== commit && Date.now() < end; };
        for (const waiting = until(two); waiting();) await new Promise(r => setTimeout(r, 250));
        await client.becomes('two');
        await client.close();

        const three = release('three');
        runUpdater();
        for (const waiting = until(three); waiting();) await new Promise(r => setTimeout(r, 250));
        expect(current()).toBe(three);
        // The oldest version goes after the newest became current.
        await vi.waitFor(() => expect(versions()).toEqual([two, three].map(c => c.slice(0, 12)).sort()), { timeout: 30_000 });
    }, 500_000);

    it.each([
        ['does not build', () => { fs.writeFileSync(path.join(origin, 'build.js'), 'process.exit(1)'); }],
        ['does not work', () => { fs.writeFileSync(path.join(origin, 'built', 'bootstrap.js'), 'process.exit(1)'); }],
    ])('keeps the old version when the new one %s', (_, spoil) => {
        const one = release('one');
        runUpdater();
        spoil();
        git('commit', '-qam', 'broken');
        expect(runUpdater()).toContain('update failed');
        expect(current()).toBe(one);
        expect(versions()).toEqual([one.slice(0, 12)]);
        expect(runUpdater()).toBe(''); // not tried again at once

        const two = release('two');
        runUpdater();
        expect(current()).toBe(two);
    }, 400_000);

    it('keeps versions that a running session uses', () => {
        for (const name of ['old', 'used', 'now']) installVersion(name);
        fs.mkdirSync(path.join(app, 'sessions'));
        fs.writeFileSync(path.join(app, 'sessions', `${process.pid}.json`), JSON.stringify({ dirs: ['versions/used'] }));
        fs.writeFileSync(path.join(app, 'sessions', '999999999.json'), JSON.stringify({ dirs: ['versions/old'] }));
        removeOldVersions(app, ['versions/now']);
        expect(versions()).toEqual(['now', 'used']);
        expect(fs.readdirSync(path.join(app, 'sessions'))).toEqual([`${process.pid}.json`]);
    });

    it('runs once at a time, and again after one was killed', () => {
        release('one');
        fs.writeFileSync(path.join(app, 'update-lock.db'), ''); // as a crash could leave it
        const other = new Database(path.join(app, 'update-lock.db'));
        other.exec('BEGIN EXCLUSIVE');
        expect(runUpdater()).toBe('');
        expect(fs.existsSync(path.join(app, 'current.json'))).toBe(false);
        other.close();
        expect(runUpdater()).toContain('is current');
    }, 60_000);

    it('replaces a file that sessions keep reading', async () => {
        const file = path.join(app, 'current.json');
        fs.writeFileSync(file, '{"n":-1}');
        const reader = spawn(process.execPath, ['-e', `const fs=require('fs');setInterval(()=>JSON.parse(fs.readFileSync(${JSON.stringify(file)},'utf8')),10)`], { stdio: 'ignore' });
        const closed = new Promise(resolve => reader.on('close', resolve));
        try {
            await new Promise(r => setTimeout(r, 300));
            for (let n = 0; n < 50; n++) {
                fs.writeFileSync(`${file}.tmp`, JSON.stringify({ n }));
                replaceFile(`${file}.tmp`, file);
            }
            expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ n: 49 });
            await new Promise(r => setTimeout(r, 100));
            expect(reader.exitCode).toBeNull(); // never saw half a file
        } finally {
            reader.kill('SIGKILL');
            await closed;
        }
    }, 60_000);

    it('waits for CI', () => {
        const ci = (status: string, conclusion: string | null) => ({ name: 'CI', status, conclusion });
        expect(ciState([])).toBe('running');
        expect(ciState([{ name: 'Release', status: 'completed', conclusion: 'success' }])).toBe('running');
        expect(ciState([ci('in_progress', null)])).toBe('running');
        expect(ciState([ci('completed', 'failure')])).toBe('failed');
        expect(ciState([ci('completed', 'success')])).toBe('passed');
    });

    it('formats updater errors without duplicating stderr already in err.message', () => {
        const stderr = "fatal: unable to access 'https://github.com/x/y/': Could not resolve host: github.com\n";
        const execErr = Object.assign(new Error(`Command failed: git ls-remote\n${stderr}`), { stderr });
        const formatted = formatUpdateError(execErr);
        expect(formatted.match(/Could not resolve host/g)).toHaveLength(1);

        const separate = Object.assign(new Error('Command failed: npm ci'), { stderr: 'EACCES: permission denied\n' });
        expect(formatUpdateError(separate)).toBe('Command failed: npm ci\nEACCES: permission denied');
    });

    it('deduplicates consecutive update.log entries and trims the log past its size cap', () => {
        const logFile = path.join(app, 'update.log');
        expect(appendUpdateLog(logFile, 'network down', 512)).toBe(true);
        expect(appendUpdateLog(logFile, 'network down', 512)).toBe(false);
        expect(fs.readFileSync(logFile, 'utf8').trim().split('\n')).toHaveLength(1);

        for (let i = 0; i < 30; i++) {
            appendUpdateLog(logFile, `entry-${i}-${'x'.repeat(30)}`, 512);
        }
        const content = fs.readFileSync(logFile, 'utf8');
        expect(Buffer.byteLength(content, 'utf8')).toBeLessThanOrEqual(512 + 128);
        expect(content).toContain('entry-29-');
        expect(content).not.toContain('entry-0-');
    });
});
