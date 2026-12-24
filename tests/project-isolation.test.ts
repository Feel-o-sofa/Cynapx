/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 *
 * Sessions opened at the same time in different projects stay apart: each one
 * sees its own project, whether the project is registered or not and whichever
 * session's process hosts the index. Runs real server processes.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, execFileSync, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';

const REPO_ROOT = path.resolve(__dirname, '..');
const TSX_CLI = require.resolve('tsx/cli');

let root: string;
let sessions: Session[];

class Session {
    private child: ChildProcess;
    private nextId = 1;
    private waiting = new Map<number, (message: any) => void>();
    stderr = '';

    constructor(cwd: string) {
        this.child = spawn(process.execPath, [TSX_CLI, path.join(REPO_ROOT, 'src', 'bootstrap.ts'), '--no-watch'], {
            cwd,
            env: { ...process.env, HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'), CYNAPX_EMBED_PROVIDER: 'null', CYNAPX_READY_WAIT_MS: '170000' },
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        this.child.stderr!.on('data', d => { this.stderr += d; });
        readline.createInterface({ input: this.child.stdout! }).on('line', line => {
            const message = JSON.parse(line);
            this.waiting.get(message.id)?.(message);
            this.waiting.delete(message.id);
        });
        sessions.push(this);
    }

    private request(method: string, params: unknown): Promise<any> {
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`${method} got no answer; stderr: ${this.stderr.slice(-600)}`)), 45_000);
            this.waiting.set(id, message => { clearTimeout(timer); resolve(message); });
            this.child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        });
    }

    async connect(): Promise<this> {
        await this.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
        this.child.stdin!.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
        return this;
    }

    async tool(name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
        const message = await this.request('tools/call', { name, arguments: args });
        if (message.error) return { text: message.error.message, isError: true };
        return { text: message.result.content.map((c: any) => c.text).join('\n'), isError: message.result.isError === true };
    }

    /** Names of the fixture functions this session can find. */
    async finds(...names: string[]): Promise<string[]> {
        const found: string[] = [];
        for (const name of names) {
            const { text, isError } = await this.tool('search_symbols', { query: name });
            // A near name of the session's own project is an answer too (the typo search), so look at the names.
            if (isError) continue;
            const names = (JSON.parse(text) as { qname: string }[]).map(r => r.qname.toLowerCase());
            if (names.some(q => q.endsWith(`#${name.toLowerCase()}`))) found.push(name);
        }
        return found;
    }

    async setup(): Promise<any> { return JSON.parse((await this.tool('get_setup_context')).text); }

    async close(): Promise<void> {
        if (this.child.exitCode !== null) return;
        const exited = new Promise(resolve => this.child.on('exit', resolve));
        this.child.stdin!.end();
        const timer = setTimeout(() => this.child.kill('SIGKILL'), 15_000);
        await exited;
        clearTimeout(timer);
    }
}

function project(name: string, fn: string): string {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${fn}.ts`), `export function ${fn}(): number { return 1; }\n`);
    const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
    git('init', '-q');
    git('add', '-A');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
    return dir;
}

async function eventually(check: () => Promise<boolean>, what: string): Promise<void> {
    const end = Date.now() + 30_000;
    while (!(await check().catch(() => false))) {
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await new Promise(r => setTimeout(r, 500));
    }
}

beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-isolation-')));
    fs.mkdirSync(path.join(root, 'home'));
    sessions = [];
});

afterEach(async () => {
    await Promise.all(sessions.map(s => s.close()));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe('sessions in different projects', () => {
    it('keeps two unregistered projects apart', async () => {
        const x = await new Session(project('x', 'onlyInX')).connect();
        const yDir = project('y', 'onlyInY');
        const y = await new Session(yDir).connect();

        expect((await x.tool('initialize_project', { mode: 'current' })).text).toContain('Successfully');
        expect(await y.setup()).toMatchObject({ status: 'INITIALIZATION_REQUIRED', current_path: yDir });
        expect((await y.tool('initialize_project', { mode: 'current' })).text).toContain(yDir);

        expect(await x.finds('onlyInX', 'onlyInY')).toEqual(['onlyInX']);
        expect(await y.finds('onlyInX', 'onlyInY')).toEqual(['onlyInY']);
    }, 120_000);

    it('shares one index between two sessions of a project and survives the end of its Host', async () => {
        const dir = project('x', 'onlyInX');
        const first = await new Session(dir).connect();
        const second = await new Session(dir).connect();
        await first.tool('initialize_project', { mode: 'current' });
        expect((await second.tool('initialize_project', { mode: 'current' })).isError).toBe(false);
        expect(second.stderr).toContain('Starting Terminal mode');
        expect(await second.finds('onlyInX')).toEqual(['onlyInX']);

        await first.close();
        await eventually(async () => (await second.finds('onlyInX')).length === 1, 'the second session to take over');
        expect(second.stderr).toContain('Host mode active');
    }, 120_000);

    it('answers a session about its own project when the Host serves another one too', async () => {
        const p = await new Session(project('p', 'onlyInP')).connect();
        const qDir = project('q', 'onlyInQ');
        await p.tool('initialize_project', { mode: 'current' });
        await p.tool('initialize_project', { mode: 'custom', path: qDir });

        const q = await new Session(qDir).connect();
        expect(await q.finds('onlyInP', 'onlyInQ')).toEqual(['onlyInQ']);
        expect(q.stderr).toContain('Starting Terminal mode');
        expect((await q.setup()).current_path).toBe(qDir);
        const overview = await q.tool('get_project_overview');
        expect(overview.isError).toBe(false);
        expect(overview.text).not.toContain('onlyInP');

        // A project this Terminal adds is visible to it afterwards.
        const rDir = project('r', 'onlyInR');
        await q.tool('initialize_project', { mode: 'custom', path: rDir });
        expect(await q.finds('onlyInP', 'onlyInQ', 'onlyInR')).toEqual(['onlyInQ', 'onlyInR']);
    }, 120_000);

    it('says so when a project to add is open in another session', async () => {
        const p = await new Session(project('p', 'onlyInP')).connect();
        const qDir = project('q', 'onlyInQ');
        const q = await new Session(qDir).connect();
        await p.tool('initialize_project', { mode: 'current' });
        await q.tool('initialize_project', { mode: 'current' });

        const refused = await p.tool('initialize_project', { mode: 'custom', path: qDir });
        expect(refused.isError).toBe(true);
        expect(refused.text).toContain('already open in another Cynapx session');
        expect(await p.finds('onlyInP')).toEqual(['onlyInP']);
    }, 120_000);

    it('can initialize a project again that this Host already serves', async () => {
        const p = await new Session(project('p', 'onlyInP')).connect();
        const qDir = project('q', 'onlyInQ');
        await p.tool('initialize_project', { mode: 'current' });
        await p.tool('initialize_project', { mode: 'custom', path: qDir });
        const q = await new Session(qDir).connect();
        expect(await q.finds('onlyInQ')).toEqual(['onlyInQ']);

        for (const again of [await p.tool('initialize_project', { mode: 'custom', path: qDir }), await q.tool('initialize_project', { mode: 'current' })]) {
            expect(again.isError, again.text).toBe(false);
        }
        expect(await p.finds('onlyInP', 'onlyInQ')).toEqual(['onlyInP', 'onlyInQ']);
        expect(await q.finds('onlyInQ')).toEqual(['onlyInQ']);
    }, 120_000);

    it('makes tool calls wait for a first index, in both sessions that start it', async () => {
        const dir = project('x', 'onlyInX');
        for (let i = 0; i < 150; i++) fs.writeFileSync(path.join(dir, `more${i}.ts`), `export function more${i}(): number { return ${i}; }\n`);
        execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
        execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'more'], { cwd: dir, stdio: 'ignore' });
        const both = [await new Session(dir).connect(), await new Session(dir).connect()];

        const found = await Promise.all(both.map(async s => {
            // Sent together, the way an agent makes parallel calls.
            const initialized = s.tool('initialize_project', { mode: 'current' });
            const early = await s.finds('more149');
            expect((await initialized).isError).toBe(false);
            return [...early, ...await s.finds('onlyInX')];
        }));
        expect(found).toEqual([['more149', 'onlyInX'], ['more149', 'onlyInX']]);
    }, 120_000);

    it('takes the locks of its other projects when it takes over from a Host', async () => {
        const p = await new Session(project('p', 'onlyInP')).connect();
        const qDir = project('q', 'onlyInQ');
        const rDir = project('r', 'onlyInR');
        await p.tool('initialize_project', { mode: 'current' });
        await p.tool('initialize_project', { mode: 'custom', path: qDir });
        const q = await new Session(qDir).connect();
        await q.tool('initialize_project', { mode: 'custom', path: rDir });

        await p.close();
        await eventually(async () => (await q.finds('onlyInQ', 'onlyInR')).length === 2, 'q to take over');
        const r = await new Session(rDir).connect();
        expect(await r.finds('onlyInQ', 'onlyInR')).toEqual(['onlyInR']);
        expect(r.stderr).toContain('Starting Terminal mode'); // not a second Host on r's index
    }, 120_000);

    it('starts and initializes many sessions at the same time', async () => {
        const dirs = Array.from({ length: 4 }, (_, i) => project(`p${i}`, `onlyIn${i}`));
        for (const round of ['unregistered', 'registered']) {
            const open = await Promise.all([...dirs, ...dirs].map(dir => new Session(dir).connect()));
            const results = await Promise.all(open.map(s => s.tool('initialize_project', { mode: 'current' })));
            expect(results.filter(r => r.isError).map(r => r.text), round).toEqual([]);
            const found = await Promise.all(open.map((s, i) => s.finds(`onlyIn${i % 4}`)));
            expect(found.map(f => f.length), round).toEqual(open.map(() => 1));
            await Promise.all(open.map(s => s.close()));
        }
    }, 180_000);

    it('loses no call when the Host of several sessions ends', async () => {
        const dir = project('x', 'onlyInX');
        const open = [await new Session(dir).connect(), await new Session(dir).connect(), await new Session(dir).connect(), await new Session(dir).connect()];
        for (const s of open) await s.tool('initialize_project', { mode: 'current' });

        let searching = true;
        const failures: string[] = [];
        const survivor = open[3];
        const searches = Array.from({ length: 4 }, async () => {
            while (searching) {
                const { text, isError } = await survivor.tool('search_symbols', { query: 'onlyInX' });
                if (isError || !text.includes('onlyInX.ts')) failures.push(text);
            }
        });
        for (const s of open.slice(0, 3)) {
            await new Promise(r => setTimeout(r, 1000));
            await s.close(); // the first is the Host, later ones may be
        }
        await new Promise(r => setTimeout(r, 1000));
        searching = false;
        await Promise.all(searches);
        expect(failures).toEqual([]);
        expect(await survivor.finds('onlyInX')).toEqual(['onlyInX']);
        expect(survivor.stderr).toContain('Host mode active');
    }, 120_000);

    it('opens the innermost registered project', async () => {
        const outer = project('outer', 'onlyInOuter');
        const inner = project(path.join('outer', 'inner'), 'onlyInInner');
        for (const dir of [outer, inner]) {
            const s = await new Session(outer).connect();
            await s.tool('initialize_project', { mode: 'custom', path: dir });
            await s.close();
        }
        const s = await new Session(inner).connect();
        expect(await s.finds('onlyInInner')).toEqual(['onlyInInner']);
        expect(s.stderr).toContain(`Mounting Workspace: ${inner}`);
    }, 120_000);
});
