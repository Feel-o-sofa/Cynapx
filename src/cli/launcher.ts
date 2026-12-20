#!/usr/bin/env node
/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 *
 * Starts the installed Cynapx (`~/.cynapx/app`, see updater.ts) for an MCP
 * client, and swaps the server for a new version while the client stays
 * connected. MCP clients register this file:
 *
 *   node ~/.cynapx/app/launcher.js [server options]
 *
 * The updater copies this one file out of the installation, so it may import
 * nothing but Node's own modules.
 */
import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';

/** `current.json`: the version to run. */
export interface CurrentVersion {
    commit: string;
    /** Folder of the installation, from the app folder. */
    dir: string;
}

export function appDir(): string {
    return process.env.CYNAPX_APP_DIR || path.join(os.homedir(), '.cynapx', 'app');
}

export function readCurrent(app: string): CurrentVersion | undefined {
    try {
        const current = JSON.parse(fs.readFileSync(path.join(app, 'current.json'), 'utf8'));
        return typeof current.commit === 'string' && typeof current.dir === 'string' ? current : undefined;
    } catch {
        return undefined;
    }
}

function setting(name: string, fallback: number): number {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** How often to look for a newly installed version, and to ask for one. */
const SWAP_CHECK_MS = setting('CYNAPX_SWAP_CHECK_MS', 5_000);
const UPDATE_CHECK_MS = setting('CYNAPX_UPDATE_CHECK_MS', 120_000);
/** A new server that has not answered `initialize` by then is given up. */
const SWAP_TIMEOUT_MS = setting('CYNAPX_SWAP_TIMEOUT_MS', 60_000);
const EXIT_TIMEOUT_MS = 10_000;
/** Opening a project again can include building its index. */
const PROJECT_TIMEOUT_MS = setting('CYNAPX_PROJECT_TIMEOUT_MS', 10 * 60_000);
/** A version that did not start is tried again after this time. */
const RETRY_FAILED_MS = 10 * 60_000;

const log = (text: string) => console.error(`[Launcher] ${text}`);

type Message = { id?: string | number; method?: string; params?: any; result?: any; error?: any };

function parse(line: string): Message | undefined {
    try {
        const message = JSON.parse(line);
        return message && typeof message === 'object' ? message : undefined;
    } catch {
        return undefined;
    }
}

export class Launcher {
    private child?: ChildProcess;
    private running?: CurrentVersion;
    /** Versions that did not start here, and when that was. */
    private readonly failed = new Map<string, number>();
    /** What a new server must be told: the client's handshake and its projects. */
    private initialize?: Message;
    private initialized?: string;
    private readonly projects = new Map<string, Message>();
    /** Requests the server has not answered yet. */
    private readonly open = new Map<string | number, Message>();
    /** Client lines held back while the server is being swapped. */
    private held?: string[];
    /** Answers to this launcher's own requests, which the client must not see. */
    private readonly own = new Map<string, (message: Message) => void>();
    private nextOwnId = 1;
    private closing = false;
    private readonly sessionFile: string;

    constructor(private readonly app: string, private readonly args: string[]) {
        this.sessionFile = path.join(app, 'sessions', `${process.pid}.json`);
    }

    run(): void {
        const current = readCurrent(this.app);
        if (!current) {
            log(`no installed version in ${this.app}`);
            process.exit(1);
        }
        this.start(current);

        readline.createInterface({ input: process.stdin }).on('line', line => this.fromClient(line));
        process.stdin.once('end', () => this.close());
        process.stdin.once('close', () => this.close());
        process.on('SIGINT', () => this.close());
        process.on('SIGTERM', () => this.close());

        setInterval(() => this.swapIfNew().catch(err => log(`swap failed: ${err}`)), SWAP_CHECK_MS);
        if (process.env.CYNAPX_AUTO_UPDATE !== '0') {
            this.askForUpdate();
            setInterval(() => this.askForUpdate(), UPDATE_CHECK_MS);
        }
    }

    private start(version: CurrentVersion): void {
        // Recorded first, so that the updater keeps these versions' files. The
        // one before counts too: it comes back if this one does not start.
        fs.mkdirSync(path.dirname(this.sessionFile), { recursive: true });
        fs.writeFileSync(this.sessionFile, JSON.stringify({ dirs: [version.dir, ...(this.running ? [this.running.dir] : [])] }));
        this.running = version;
        const child = spawn(process.execPath, [path.resolve(this.app, version.dir, 'dist', 'bootstrap.js'), ...this.args], {
            stdio: ['pipe', 'pipe', 'inherit'],
            windowsHide: true,
        });
        this.child = child;
        child.stdin!.on('error', () => { /* reported by its exit */ });
        readline.createInterface({ input: child.stdout! }).on('line', line => {
            if (child === this.child) this.fromServer(line);
        });
        child.on('error', err => log(`cannot start the server: ${err.message}`));
        // 'close', not 'exit': the last answers have been read by then.
        child.on('close', code => {
            if (child !== this.child) return; // swapped out
            if (this.held && !this.closing) return; // a new version that failed; replaceWith reports it
            this.exit(code ?? 1);
        });
    }

    private fromClient(line: string): void {
        if (this.held) {
            this.held.push(line);
            return;
        }
        const message = parse(line);
        if (message?.method === 'initialize') this.initialize = message;
        else if (message?.method === 'notifications/initialized') this.initialized = line;
        else if (message?.method === 'notifications/cancelled') this.open.delete(message.params?.requestId); // gets no answer
        if (message?.method && message.id !== undefined) this.open.set(message.id, message);
        this.child!.stdin!.write(line + '\n');
    }

    private fromServer(line: string): void {
        const message = parse(line);
        if (message && message.method === undefined && message.id !== undefined) {
            const own = this.own.get(String(message.id));
            if (own) {
                this.own.delete(String(message.id));
                own(message);
                return;
            }
            const request = this.open.get(message.id);
            this.open.delete(message.id);
            if (request?.method === 'initialize' && message.result?.capabilities?.tools) {
                // A swap can change the tools; this allows saying so.
                message.result.capabilities.tools.listChanged = true;
                line = JSON.stringify(message);
            }
            if (request?.method === 'tools/call' && request.params?.name === 'initialize_project'
                && message.result && !message.result.isError) {
                const args = request.params.arguments ?? {};
                this.projects.set(JSON.stringify(args), { method: 'tools/call', params: { name: 'initialize_project', arguments: args } });
            }
            if (request?.method === 'tools/call' && request.params?.name === 'purge_index'
                && request.params.arguments?.unregister && message.result && !message.result.isError) {
                this.projects.clear(); // a swap must not register it again
            }
        }
        process.stdout.write(line + '\n');
    }

    /** Sends a request of the launcher itself to the current server. */
    private request(message: Message, timeoutMs: number): Promise<Message> {
        const child = this.child!;
        const id = `cynapx-launcher-${this.nextOwnId++}`;
        return new Promise((resolve, reject) => {
            const end = () => {
                clearTimeout(timer);
                child.off('close', gone);
                this.own.delete(id);
            };
            const gone = () => { end(); reject(new Error('the server exited')); };
            const timer = setTimeout(() => {
                end();
                reject(new Error(`no answer to ${message.params?.name ?? message.method}`));
            }, timeoutMs);
            child.once('close', gone);
            this.own.set(id, answer => { end(); resolve(answer); });
            child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', ...message, id }) + '\n');
        });
    }

    /** Between two requests, replaces the server when another version is installed. */
    private async swapIfNew(): Promise<void> {
        if (this.held || this.closing || this.open.size > 0) return;
        const next = readCurrent(this.app);
        const previous = this.running!;
        if (!next || next.commit === previous.commit ) return;
        if (Date.now() - (this.failed.get(next.commit) ?? -Infinity) < RETRY_FAILED_MS) return;

        this.held = [];
        log(`swapping ${previous.commit.slice(0, 7)} for ${next.commit.slice(0, 7)}`);
        try {
            await this.replaceWith(next);
        } catch (err) {
            if (this.closing) return this.exit(0);
            log(`${next.commit.slice(0, 7)} did not start (${err instanceof Error ? err.message : err}); back to ${previous.commit.slice(0, 7)}`);
            this.failed.set(next.commit, Date.now());
            try {
                await this.replaceWith(previous);
            } catch (again) {
                log(`${previous.commit.slice(0, 7)} did not start either (${again instanceof Error ? again.message : again})`);
                this.exit(1);
            }
        }
        if (this.closing && !this.child) this.exit(0); // the client left in between
        const held = this.held;
        this.held = undefined;
        for (const line of held) this.fromClient(line);
    }

    private async replaceWith(version: CurrentVersion): Promise<void> {
        await this.stopChild();
        if (this.closing) return;
        this.start(version);
        if (!this.initialize) return; // the client has not spoken yet

        const answer = await this.request({ method: 'initialize', params: this.initialize.params }, SWAP_TIMEOUT_MS);
        if (answer.error) throw new Error(answer.error.message);
        if (this.initialized) {
            this.child!.stdin!.write(this.initialized + '\n');
            process.stdout.write('{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n');
        }
        // Projects added in this session; the server knows its own folder's.
        for (const project of this.projects.values()) {
            const added = await this.request(project, PROJECT_TIMEOUT_MS);
            if (added.error || added.result?.isError) log(`a project of this session could not be opened again: ${JSON.stringify(added.error ?? added.result.content)}`);
        }
    }

    /** Ends the server the way a client does, so that it releases its locks. */
    private async stopChild(): Promise<void> {
        const child = this.child;
        if (!child) return; // the last one could not even be started
        this.child = undefined;
        if (child.exitCode !== null || child.signalCode !== null) return;
        const closed = new Promise(resolve => child.once('close', resolve));
        child.stdin!.end();
        const timer = setTimeout(() => child.kill('SIGKILL'), EXIT_TIMEOUT_MS);
        await closed;
        clearTimeout(timer);
    }

    /** One session at a time runs the updater, however many are open. */
    private askForUpdate(): void {
        const stamp = path.join(this.app, 'last-check');
        try {
            if (Date.now() - fs.statSync(stamp).mtimeMs < UPDATE_CHECK_MS * 0.9) return;
        } catch { /* never checked */ }
        try {
            fs.writeFileSync(stamp, '');
        } catch (err) {
            log(`cannot check for updates: ${err}`);
            return;
        }
        // From the installed version, so that the updater is updated as well.
        // Not tied to this session: an update goes on when the client leaves.
        const updater = spawn(process.execPath, [path.resolve(this.app, this.running!.dir, 'dist', 'cli', 'updater.js')], {
            stdio: 'ignore', windowsHide: true, detached: true, cwd: this.app,
            env: { ...process.env, CYNAPX_APP_DIR: this.app },
        });
        updater.on('error', err => log(`cannot check for updates: ${err.message}`));
        updater.unref();
    }

    private close(): void {
        if (this.closing) return;
        this.closing = true;
        if (!this.child) return; // between two servers; replaceWith stops there
        const child = this.child;
        child.stdin!.end();
        setTimeout(() => child.kill('SIGKILL'), EXIT_TIMEOUT_MS);
    }

    private exit(code: number): void {
        try { fs.unlinkSync(this.sessionFile); } catch { /* already gone */ }
        process.exit(code);
    }
}

if (require.main === module) new Launcher(appDir(), process.argv.slice(2)).run();
