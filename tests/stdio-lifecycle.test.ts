/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 *
 * End-to-end gate for the stdio MCP process lifecycle, run through the same
 * source runner `.mcp.json` and `npm start` use (tsx).
 *
 * It guards three defects that unit tests could not see:
 *   1. The source-run path was broken: src/ imports use `.js` suffixes that
 *      ts-node (CJS) could not map to `.ts`, so `npm start`, `npm run dev` and
 *      the `.mcp.json` server all crashed at startup while vitest (vite
 *      resolution) and dist (tsc output) kept passing.
 *   2. The server ignored stdin EOF. MCP clients disconnect by closing stdin;
 *      a server that lingers gets SIGTERM'd, and when that signal only reaches
 *      the npx/tsx wrapper the real server is orphaned holding the singleton
 *      lock and IPC host.
 *   3. `initialize` waited for the initial index sync, so a first index (or a
 *      start after many commits) outlasted the client's connect timeout.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const REPO_ROOT = path.resolve(__dirname, '..');
// Run tsx's CLI through the current node binary instead of the
// `node_modules/.bin/tsx` shim: on Windows that shim is a `.cmd` file, which
// `spawn` cannot start without a shell (ENOENT). Going through node directly
// also means signals and stdin EOF reach the server process itself.
const TSX_CLI = require.resolve('tsx/cli');

function spawnTsx(args: string[], env: NodeJS.ProcessEnv) {
    return spawn(process.execPath, [TSX_CLI, ...args], {
        cwd: REPO_ROOT,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
    });
}

let projectDir: string;
// The spawned server registers projects in ~/.cynapx/registry.json; give it a
// throwaway home (HOME for POSIX, USERPROFILE for os.homedir() on Windows) so
// the suite never writes to the developer's real registry.
let sandboxHome: string;

function serverEnv(): NodeJS.ProcessEnv {
    return {
        ...process.env,
        HOME: sandboxHome,
        USERPROFILE: sandboxHome,
        CYNAPX_EMBED_PROVIDER: 'null',
        CYNAPX_LOG_LEVEL: 'silent',
    };
}

beforeAll(() => {
    sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-stdio-home-'));
    // No .cynapx-config anchor: the server starts in PENDING mode, which keeps
    // the test fast and leaves no index behind.
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-stdio-'));
});

afterAll(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(sandboxHome, { recursive: true, force: true });
});

function startServer() {
    return spawnTsx(['src/bootstrap.ts', '--path', projectDir, '--no-index', '--no-watch'], serverEnv());
}

describe('stdio MCP lifecycle (source runner)', () => {
    it('answers initialize from source and exits cleanly when the client closes stdin', async () => {
        const child = startServer();
        let stdout = '';
        child.stdout.on('data', d => { stdout += d.toString(); });

        const initialized = new Promise<any>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`no initialize response; stdout so far: ${stdout.slice(0, 200)}`)), 45_000);
            child.stdout.on('data', () => {
                const line = stdout.split('\n').find(l => l.includes('"id":1'));
                if (line) { clearTimeout(timer); resolve(JSON.parse(line)); }
            });
        });
        const exited = new Promise<number | null>(resolve => child.on('exit', code => resolve(code)));

        child.stdin.write(JSON.stringify({
            jsonrpc: '2.0', id: 1, method: 'initialize',
            params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'lifecycle-test', version: '1.0' } },
        }) + '\n');

        const response = await initialized;
        expect(response.result.serverInfo.name).toBe('cynapx');

        // Every stdout line must be JSON-RPC: stdout is the protocol channel.
        for (const line of stdout.split('\n').filter(l => l.trim())) {
            expect(() => JSON.parse(line)).not.toThrow();
        }

        // Client disconnect per the MCP stdio lifecycle: close stdin, wait.
        child.stdin.end();
        const code = await Promise.race([
            exited,
            new Promise<'lingered'>(resolve => setTimeout(() => resolve('lingered'), 20_000)),
        ]);
        if (code === 'lingered') child.kill('SIGKILL');
        expect(code).toBe(0);
    }, 90_000);
});

describe('stdio MCP startup order', () => {
    let indexedProject: string;

    beforeAll(() => {
        // An anchored git project, so the server performs a real index sync.
        indexedProject = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-stdio-index-'));
        fs.writeFileSync(path.join(indexedProject, '.cynapx-config'), '{}');
        fs.writeFileSync(path.join(indexedProject, 'a.ts'), 'export const a = (): number => 1;\n');
        const git = (...a: string[]) => execFileSync('git', a, { cwd: indexedProject, stdio: 'ignore' });
        git('init', '-q');
        git('add', '-A');
        git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
    });

    afterAll(() => {
        // The server ends in the middle of its sync; a git process it had started may hold the folder a moment longer.
        fs.rmSync(indexedProject, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 });
    }, 120_000);

    it('connects the stdio transport before the initial index sync starts', async () => {
        // A first index can outlast a client's connect timeout (30 s in Claude
        // Code), so `initialize` must not wait for it. Tools gate on readiness.
        const child = spawnTsx(['src/bootstrap.ts', '--path', indexedProject, '--no-watch'], serverEnv());
        let stderr = '';
        child.stderr.on('data', d => { stderr += d.toString(); });
        const exited = new Promise<number | null>(resolve => child.on('exit', code => resolve(code)));

        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`sync never started; stderr: ${stderr.slice(-300)}`)), 60_000);
            child.stderr.on('data', () => {
                if (stderr.includes('Synchronizing index')) { clearTimeout(timer); resolve(); }
            });
        });

        const ready = stderr.indexOf('MCP Server ready on stdio');
        const sync = stderr.indexOf('Synchronizing index');
        expect(ready).toBeGreaterThanOrEqual(0);
        expect(ready).toBeLessThan(sync);

        child.stdin.end();
        expect(await exited).toBe(0);
    }, 90_000);
});
