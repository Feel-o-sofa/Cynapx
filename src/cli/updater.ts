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
import Database from 'better-sqlite3';
import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import { replaceFile } from '../utils/replace-file';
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
/** A commit whose installation, or CI, failed is looked at again after this time. */
const RETRY_FAILED_MS = 60 * 60_000;
const RETRY_CI_MS = 10 * 60_000;

export function readConfig(app: string): Config {
    const file = path.join(app, 'config.json');
    return { ...DEFAULTS, ...(fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}) };
}

function isAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err: any) {
        return err.code === 'EPERM';
    }
}

/**
 * Runs `work` unless another updater is at it. The lock is SQLite's, which the
 * system releases when its process ends in whatever way.
 */
async function exclusively(app: string, work: () => Promise<void>): Promise<void> {
    const db = new Database(path.join(app, 'update-lock.db'), { timeout: 0 });
    try {
        try {
            db.exec('BEGIN EXCLUSIVE');
        } catch (err: any) {
            if (String(err.code).startsWith('SQLITE_BUSY')) return;
            throw err;
        }
        await work();
    } finally {
        db.close();
    }
}

/** What git, npm, node-gyp and a server need, in lower case. */
const PUBLIC_ENV = new RegExp('^(' + [
    'path', 'pathext', 'comspec', 'shell', 'os', 'systemroot', 'systemdrive', 'windir', 'temp', 'tmp', 'tmpdir',
    'home', 'homedrive', 'homepath', 'userprofile', 'user', 'username', 'logname', 'appdata', 'localappdata',
    'programdata', 'programfiles.*', 'commonprogram.*', 'processor_.*', 'number_of_processors', 'lang', 'lc_.*',
    'https?_proxy', 'all_proxy', 'no_proxy', 'node_extra_ca_certs', 'ssl_cert_.*',
    'npm_config_(registry|cache|proxy|https_proxy|cafile|python|msvs_version)', 'vs[a-z0-9]*installdir', 'vcinstalldir',
].join('|') + ')$');

/**
 * The environment for code that has not been tried yet: install scripts of
 * packages and the new version itself. An MCP client's environment can hold
 * credentials, so only known names are passed on.
 */
function publicEnv(): NodeJS.ProcessEnv {
    return Object.fromEntries(Object.entries(process.env).filter(([name]) => PUBLIC_ENV.test(name.toLowerCase())));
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

function installLauncher(from: string, app: string): void {
    const target = path.join(app, 'launcher.js');
    fs.copyFileSync(path.join(from, 'dist', 'cli', 'launcher.js'), `${target}.tmp`);
    replaceFile(`${target}.tmp`, target);
}

function writeCurrent(app: string, commit: string, dir: string): void {
    const file = path.join(app, 'current.json');
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ commit, dir }, null, 2));
    replaceFile(`${file}.tmp`, file);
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
            env: { ...publicEnv(), HOME: home, USERPROFILE: home, CYNAPX_APP_DIR: app, CYNAPX_AUTO_UPDATE: '0', CYNAPX_EMBED_PROVIDER: 'null' },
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
        try {
            fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        } catch { /* left in the temp folder; says nothing about the version */ }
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
            for (const dir of JSON.parse(fs.readFileSync(file, 'utf8')).dirs) inUse.add(path.basename(dir));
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
            fs.rmSync(trash, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        } catch { /* next time */ }
    }
}

export async function update(app: string, log: (text: string) => void): Promise<void> {
    fs.mkdirSync(path.join(app, 'versions'), { recursive: true });
    const { repo, branch, requireCi } = readConfig(app);
    const commit = run('git', ['ls-remote', '--', repo, `refs/heads/${branch}`], app).split(/\s/)[0];
    if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`${repo} has no branch ${branch}`);
    const previous = readCurrent(app);
    if (previous?.commit === commit) return;

    const failedFile = path.join(app, 'failed.json');
    try {
        const failed = JSON.parse(fs.readFileSync(failedFile, 'utf8'));
        if (failed.commit === commit && Date.now() < failed.retryAt) return;
    } catch { /* nothing failed */ }

    const recordFailure = (retryMs: number) => fs.writeFileSync(failedFile, JSON.stringify({ commit, retryAt: Date.now() + retryMs }));

    if (requireCi) {
        const ci = await fetchCiState(repo, commit);
        if (ci === 'failed') {
            log(`the CI of ${commit} failed; not installed`);
            recordFailure(RETRY_CI_MS); // it can be run again
        }
        if (ci !== 'passed') return;
    }

    const dir = path.join('versions', commit.slice(0, 12));
    const final = path.join(app, dir);
    const work = `${final}.new`;
    log(`installing ${commit}`);
    try {
        // Present when the branch went back to a commit installed before.
        if (!fs.existsSync(final)) {
            fs.rmSync(work, { recursive: true, force: true });
            run('git', ['clone', '-q', '--depth', '1', '--branch', branch, '-c', 'core.autocrlf=false', '--', repo, work], app);
            const got = run('git', ['rev-parse', 'HEAD'], work).trim();
            if (got !== commit) {
                log(`${branch} moved on to ${got}; left for the next check`);
                fs.rmSync(work, { recursive: true, force: true });
                return;
            }
            run('npm', ['ci', '--no-audit', '--no-fund'], work);
            run('npm', ['run', 'build'], work);
            run('npm', ['prune', '--omit=dev', '--no-audit', '--no-fund'], work);
            replaceFile(work, final);
        }
        await smokeTest(final, commit);
    } catch (err) {
        recordFailure(RETRY_FAILED_MS);
        removeOldVersions(app, previous ? [previous.dir] : []);
        throw err;
    }
    installLauncher(final, app);
    writeCurrent(app, commit, dir);
    log(`${commit} is current`);
    removeOldVersions(app, previous ? [dir, previous.dir] : [dir]);
}

const MAX_LOG_BYTES = 256 * 1024;

/** Formats an updater failure without duplicating stderr already in err.message. */
export function formatUpdateError(err: unknown): string {
    const msg = String((err as any)?.message ?? err).trimEnd();
    const stderr = (err as any)?.stderr ? String((err as any).stderr).trim() : '';
    if (!stderr || msg.includes(stderr)) return msg;
    return `${msg}\n${stderr.slice(-2000)}`;
}

/** Appends a timestamped entry to update.log, deduplicating consecutive identical messages and capping file size. */
export function appendUpdateLog(logFile: string, text: string, maxBytes = MAX_LOG_BYTES): boolean {
    const trimmed = text.trimEnd();
    if (fs.existsSync(logFile)) {
        const existing = fs.readFileSync(logFile, 'utf8');
        if (existing.trimEnd().endsWith(trimmed)) return false;
        if (Buffer.byteLength(existing, 'utf8') > maxBytes) {
            const keep = Math.floor(maxBytes / 2);
            const tail = existing.slice(-keep);
            const nl = tail.indexOf('\n');
            fs.writeFileSync(logFile, nl >= 0 ? tail.slice(nl + 1) : tail, 'utf8');
        }
    }
    fs.appendFileSync(logFile, `${new Date().toISOString()} ${trimmed}\n`, 'utf8');
    return true;
}

async function main(): Promise<void> {
    const app = appDir();
    fs.mkdirSync(app, { recursive: true });
    const logFile = path.join(app, 'update.log');
    const log = (text: string) => {
        // Without a network every check fails the same way; once is enough.
        if (!appendUpdateLog(logFile, text)) return;
        console.error(`${new Date().toISOString()} ${text.trimEnd()}`);
    };
    try {
        await exclusively(app, () => update(app, log));
    } catch (err: any) {
        log(`update failed: ${formatUpdateError(err)}`);
        process.exitCode = 1;
    }
}

if (require.main === module) void main();
