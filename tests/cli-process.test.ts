/**
 * The command line of the real process: several projects after one `--path`,
 * and a single tool run. Both were documented or coded, and both ended in an
 * error before doing anything.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ENTRY, REPO_ROOT, ServerProcess, killServers } from './setup/server-process';

vi.setConfig({ testTimeout: 180_000, hookTimeout: 60_000 });

let root: string;
let a: string;
let b: string;

function gitProject(name: string, symbol: string): string {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, '.cynapx-config'), '{}');
    fs.writeFileSync(path.join(dir, 'main.py'), `def ${symbol}():\n    return 1\n`);
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: dir, stdio: 'ignore' });
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'one');
    return dir;
}
const once = (...args: string[]) => spawnSync(process.execPath, [...ENTRY, ...args], {
    cwd: REPO_ROOT, encoding: 'utf8', env: { ...process.env, CYNAPX_EMBED_PROVIDER: 'null' },
});

beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.homedir(), 'cli-'));
    a = gitProject('a', 'alpha');
    b = gitProject('b', 'beta');
});
afterAll(async () => {
    await killServers();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('cynapx command line', () => {
    it('serves MCP for `--path A B`', async () => {
        const server = await new ServerProcess(['--path', a, b, '--no-watch']).initialize();
        await server.call('get_setup_context');
        await server.call('search_symbols', { query: 'alpha' });
        expect(server.stderr).toContain(path.basename(a));
        expect(server.stderr.match(/Synchronizing index/g)).toHaveLength(2);
        expect(await server.stop()).toBe(0);
    });

    it('runs one tool, prints only its result on stdout, and exits', () => {
        const run = once('--path', a, '--no-watch', 'search_symbols', '--query', 'alpha', '--limit', '1');
        expect(run.stderr).toContain('One-Shot CLI: search_symbols');
        expect(run.status).toBe(0);
        expect(JSON.stringify(JSON.parse(run.stdout))).toContain('#alpha');
    });

    it('exits with 1 and an explanation for a mistake', () => {
        const run = once('search_symbols', 'alpha');
        expect(run.status).toBe(1);
        expect(run.stderr).toContain('unexpected "alpha" after search_symbols');
        expect(run.stdout).toBe('');
    });
});
