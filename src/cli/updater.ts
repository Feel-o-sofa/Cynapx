#!/usr/bin/env node
/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 *
 * Installs Cynapx for the whole computer and keeps it up to date:
 *
 *   node dist/cli/updater.js     installs the newest commit if it is not yet
 *
 * App folder (`~/.cynapx/app`, or CYNAPX_APP_DIR):
 *   launcher.js        what MCP clients register (launcher.ts)
 *   current.json       the version the launcher runs
 *   versions/<commit>  one folder per installed version
 *   sessions/<pid>     the version each running launcher uses
 *   config.json        optional: { "repo", "branch", "requireCi" }
 *   update.log
 *
 * A commit is installed only after its CI passed, into a folder of its own,
 * and becomes current only after it has answered a search through the new
 * launcher. Until then, and whenever a step fails, the old version stays.
 */
import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import { appDir, readCurrent } from './launcher';

interface Config {
    repo: string;
    branch: string;
    /** Wait for the commit's CI on GitHub. */
    requireCi: boolean;
}

const DEFAULTS: Config = { repo: 'https://github.com/Feel-o-sofa/Cynapx', branch: 'master', requireCi: true };
const CI_WORKFLOW = 'CI';
const SMOKE_TIMEOUT_MS = 120_000;
/** A commit whose installation failed is tried again after this time. */
const RETRY_FAILED_MS = 60 * 60_000;

export function readConfig(app: string): Config {
    const file = path.join(app, 'config.json');
    return { ...DEFAULTS, ...(fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}) };
}

function isAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (err: any) {
        return err.code === 'EPERM';
    }
}

/** Runs `work` unless another updater is at it. */
async function exclusively(app: string, work: () => Promise<void>): Promise<void> {
    const lock = path.join(app, 'update.lock');
    for (let attempt = 0; ; attempt++) {
        try {
            fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
            break;
        } catch (err: any) {
            if (err.code !== 'EEXIST') throw err;
            const owner = Number(fs.readFileSync(lock, 'utf8'));
            if (attempt > 0 || !owner || isAlive(owner)) return;
            fs.unlinkSync(lock);
        }
    }
    try {
        await work();
    } finally {
        fs.unlinkSync(lock);
    }
}

/** The environment without credentials: npm runs install scripts of packages. */
function publicEnv(): NodeJS.ProcessEnv {
    return Object.fromEntries(Object.entries(process.env).filter(([name]) => !/TOKEN|SECRET|PASSW|CREDENTIAL|_KEY$|APIKEY/i.test(name)));
}

function run(command: string, args: string[], cwd: string): string {
    // npm is a .cmd file on Windows, which only a shell can start. Every
    // argument given to it here is a constant.
    const shell = process.platform === 'win32' && command === 'npm';
    return execFileSync(command, args, {
        cwd, shell, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...publicEnv(), GIT_TERMINAL_PROMPT: '0' },
    });
}

export type CiState = 'passed' | 'failed' | 'running';

/** State of the CI workflow for a commit, from GitHub's API for workflow runs. */
export function ciState(runs: { name?: string; status?: string; conclusion?: string | null }[]): CiState {
    const ci = runs.filter(r => r.name === CI_WORKFLOW);
    if (ci.some(r => r.conclusion === 'success')) return 'passed';
    return ci.length === 0 || ci.some(r => r.status !== 'completed') ? 'running' : 'failed';
}

async function fetchCiState(repo: string, commit: string): Promise<CiState> {
    const name = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(repo)?.[1];
    if (!name) throw new Error(`cannot read the CI of ${repo}; only https://github.com repositories have one`);
    const url = `https://api.github.com/repos/${name}/actions/runs?head_sha=${commit}&event=push`;
    const response = await fetch(url, { headers: { 'User-Agent': 'cynapx-updater' }, signal: AbortSignal.timeout(20_000) });
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for the CI state`);
    return ciState(((await response.json()) as any).workflow_runs ?? []);
}

/** Copies the new launcher; a rename, so that no session reads half a file. */
function installLauncher(from: string, app: string): void {
    const target = path.join(app, 'launcher.js');
    fs.copyFileSync(path.join(from, 'dist', 'cli', 'launcher.js'), `${target}.tmp`);
    fs.renameSync(`${target}.tmp`, target);
}

function writeCurrent(app: string, commit: string, dir: string): void {
    const file = path.join(app, 'current.json');
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ commit, dir }, null, 2));
    fs.renameSync(`${file}.tmp`, file);
}

/**
 * Starts the new version through its own launcher in a throwaway home folder,
 * indexes a small project and searches it.
 */
async function smokeTest(version: string, commit: string): Promise<void> {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-smoke-')));
    const home = path.join(dir, 'home');
    const app = path.join(home, '.cynapx', 'app');
    const project = path.join(dir, 'project');
    fs.mkdirSync(app, { recursive: true });
    fs.mkdirSync(project);
    try {
        installLauncher(version, app);
        writeCurrent(app, commit, version);
        fs.writeFileSync(path.join(project, 'probe.ts'), 'export function smokeProbe(): number { return 1; }\n');
        run('git', ['init', '-q'], project);
        run('git', ['add', '-A'], project);
        run('git', ['-c', 'user.name=cynapx', '-c', 'user.email=cynapx@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'probe'], project);

        const child = spawn(process.execPath, [path.join(app, 'launcher.js'), '--no-watch'], {
            cwd: project, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, HOME: home, USERPROFILE: home, CYNAPX_APP_DIR: app, CYNAPX_AUTO_UPDATE: '0', CYNAPX_EMBED_PROVIDER: 'null' },
        });
        let stderr = '';
        child.stderr.on('data', d => { stderr += d; });
        child.stdin.on('error', () => { /* reported by its exit */ });
        const closed = new Promise<void>(resolve => child.on('close', () => resolve()));
        const answers = new Map<number, any>();
        const timer = setTimeout(() => child.kill('SIGKILL'), SMOKE_TIMEOUT_MS);
        try {
            const messages = [
                { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cynapx-updater', version: '1' } } },
                { id: 2, method: 'tools/call', params: { name: 'initialize_project', arguments: { mode: 'current' } } },
                { id: 3, method: 'tools/call', params: { name: 'search_symbols', arguments: { query: 'smokeProbe' } } },
            ];
            const lines = readline.createInterface({ input: child.stdout });
            const answered = new Promise<void>(resolve => {
                const send = () => {
                    const next = messages[answers.size];
                    if (next) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...next }) + '\n');
                    else resolve();
                };
                lines.on('line', line => {
                    const message = JSON.parse(line);
                    if (message.id === undefined) return;
                    answers.set(message.id, message);
                    if (message.id === 1) child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
                    send();
                });
                send();
            });
            await Promise.race([answered, closed]);
            if (!String(answers.get(3)?.result?.content?.[0]?.text).includes('probe.ts')) {
                throw new Error(`the new version does not work: ${JSON.stringify([...answers.values()].pop() ?? null)} ${stderr.slice(-1500)}`);
            }
        } finally {
            child.stdin.end();
            await closed;
            clearTimeout(timer);
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
}

/** Deletes versions that are neither current, the one before it, nor in use. */
export function removeOldVersions(app: string, keep: string[]): void {
    const inUse = new Set(keep.map(dir => path.basename(dir)));
    const sessions = path.join(app, 'sessions');
    for (const name of fs.existsSync(sessions) ? fs.readdirSync(sessions) : []) {
        const file = path.join(sessions, name);
        if (!isAlive(parseInt(name, 10))) {
            fs.rmSync(file, { force: true });
            continue;
        }
        try {
            inUse.add(path.basename(JSON.parse(fs.readFileSync(file, 'utf8')).dir));
        } catch {
            return; // being written: which version it uses is not known
        }
    }
    const versions = path.join(app, 'versions');
    for (const name of fs.readdirSync(versions)) {
        if (inUse.has(name)) continue;
        const trash = path.join(versions, name.endsWith('.old') ? name : `${name}.old`);
        try {
            // Fails as a whole while Windows still has one of the files open.
            if (!name.endsWith('.old')) fs.renameSync(path.join(versions, name), trash);
            fs.rmSync(trash, { recursive: true, force: true });
        } catch { /* next time */ }
    }
}

export async function update(app: string, log: (text: string) => void): Promise<void> {
    fs.mkdirSync(path.join(app, 'versions'), { recursive: true });
    const { repo, branch, requireCi } = readConfig(app);
    const commit = run('git', ['ls-remote', repo, `refs/heads/${branch}`], app).split(/\s/)[0];
    if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`${repo} has no branch ${branch}`);
    const previous = readCurrent(app);
    if (previous?.commit === commit) return;

    const failedFile = path.join(app, 'failed.json');
    try {
        const failed = JSON.parse(fs.readFileSync(failedFile, 'utf8'));
        if (failed.commit === commit && Date.now() - failed.at < RETRY_FAILED_MS) return;
    } catch { /* nothing failed */ }

    // Not recorded as failed: a run can be started again on GitHub.
    if (requireCi && await fetchCiState(repo, commit) !== 'passed') return;

    const dir = path.join('versions', commit.slice(0, 12));
    const final = path.join(app, dir);
    const work = `${final}.new`;
    log(`installing ${commit}`);
    try {
        // Present when the branch went back to a commit installed before.
        if (!fs.existsSync(final)) {
            fs.rmSync(work, { recursive: true, force: true });
            run('git', ['clone', '-q', '--depth', '1', '--branch', branch, '-c', 'core.autocrlf=false', repo, work], app);
            const got = run('git', ['rev-parse', 'HEAD'], work).trim();
            if (got !== commit) {
                log(`${branch} moved on to ${got}; left for the next check`);
                fs.rmSync(work, { recursive: true, force: true });
                return;
            }
            run('npm', ['ci', '--no-audit', '--no-fund'], work);
            run('npm', ['run', 'build'], work);
            run('npm', ['prune', '--omit=dev', '--no-audit', '--no-fund'], work);
            fs.renameSync(work, final);
        }
        await smokeTest(final, commit);
    } catch (err) {
        fs.writeFileSync(failedFile, JSON.stringify({ commit, at: Date.now() }));
        removeOldVersions(app, previous ? [previous.dir] : []);
        throw err;
    }
    installLauncher(final, app);
    writeCurrent(app, commit, dir);
    log(`${commit} is current`);
    removeOldVersions(app, previous ? [dir, previous.dir] : [dir]);
}

async function main(): Promise<void> {
    const app = appDir();
    fs.mkdirSync(app, { recursive: true });
    const logFile = path.join(app, 'update.log');
    const log = (text: string) => {
        // Without a network every check fails the same way; once is enough.
        if (fs.existsSync(logFile) && fs.readFileSync(logFile, 'utf8').trimEnd().endsWith(text.trimEnd())) return;
        const line = `${new Date().toISOString()} ${text}`;
        fs.appendFileSync(logFile, `${line}\n`);
        console.error(line);
    };
    try {
        await exclusively(app, () => update(app, log));
    } catch (err: any) {
        log(`update failed: ${err?.message ?? err}${err?.stderr ? `\n${String(err.stderr).slice(-2000)}` : ''}`);
        process.exitCode = 1;
    }
}

if (require.main === module) void main();
