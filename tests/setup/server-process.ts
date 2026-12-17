/**
 * Runs the real server as a child process over MCP stdio, from source through
 * tsx like `npm start`. Set CYNAPX_TEST_SERVER to a built entry file, e.g.
 * dist/bootstrap.js, to test that instead.
 */
import { spawn, ChildProcess } from 'child_process';
import * as path from 'path';

export const REPO_ROOT = path.resolve(__dirname, '..', '..');
// tsx's CLI through the current node binary: on Windows the node_modules/.bin
// shim is a .cmd file, which spawn cannot start without a shell.
/** Arguments for node that start the server. */
export const ENTRY = process.env.CYNAPX_TEST_SERVER
    ? [path.resolve(REPO_ROOT, process.env.CYNAPX_TEST_SERVER)]
    : [path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'src/bootstrap.ts'];

const running = new Set<ServerProcess>();

/** Kills what a failed test left behind. */
export async function killServers(): Promise<void> {
    await Promise.all([...running].map(s => { s.child.kill('SIGKILL'); return s.exited; }));
}

export class ServerProcess {
    readonly child: ChildProcess;
    readonly exited: Promise<number | null>;
    stderr = '';
    private stdout = '';
    private nextId = 1;
    private readonly waiting = new Map<number, (message: any) => void>();

    constructor(args: string[], env: NodeJS.ProcessEnv = {}) {
        // HOME is the test file's own (tests/setup/isolate-home.ts).
        this.child = spawn(process.execPath, [...ENTRY, ...args], {
            cwd: REPO_ROOT,
            env: { ...process.env, CYNAPX_EMBED_PROVIDER: 'null', CYNAPX_LOG_LEVEL: 'info', ...env },
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        running.add(this);
        this.exited = new Promise(resolve => this.child.on('exit', code => { running.delete(this); resolve(code); }));
        this.child.stdin!.on('error', () => { /* the server is gone; `exited` tells */ });
        this.child.stderr!.on('data', d => { this.stderr += d.toString(); });
        this.child.stdout!.on('data', d => {
            this.stdout += d.toString();
            const lines = this.stdout.split('\n');
            this.stdout = lines.pop()!;
            for (const line of lines.filter(l => l.trim())) {
                const message = JSON.parse(line);
                this.waiting.get(message.id)?.(message);
            }
        });
    }

    private request(method: string, params: object): Promise<any> {
        const id = this.nextId++;
        const answer = new Promise<any>(resolve => this.waiting.set(id, resolve));
        this.child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        const gone = this.exited.then(code => {
            throw new Error(`server exited with ${code} before answering ${method}; stderr: ${this.stderr.slice(-800)}`);
        });
        return Promise.race([answer, gone]);
    }

    async initialize(): Promise<this> {
        await this.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
        this.child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
        return this;
    }

    /** Tools wait until the start-up sync is over, so an answer also means that. */
    async call(name: string, args: object = {}): Promise<string> {
        const response = await this.request('tools/call', { name, arguments: args });
        return JSON.stringify(response.result ?? response.error);
    }

    async waitForStderr(text: string, timeoutMs = 60_000): Promise<void> {
        const end = Date.now() + timeoutMs;
        while (!this.stderr.includes(text)) {
            if (Date.now() > end) throw new Error(`"${text}" never appeared; stderr: ${this.stderr.slice(-800)}`);
            await new Promise(r => setTimeout(r, 50));
        }
    }

    /** Disconnects the way an MCP client does, and returns the exit code. */
    stop(): Promise<number | null> {
        this.child.stdin!.end();
        return this.exited;
    }
}
