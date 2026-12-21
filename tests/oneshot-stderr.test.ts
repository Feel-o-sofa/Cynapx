/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 *
 * G5: One-shot CLI prints only the primary result to stdout and routes
 * trailing advisory blocks (and error details) to stderr so stdout stays
 * machine-readable (e.g. valid JSON for jq).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const WORKTREE_ROOT = path.resolve(__dirname, '..');
const TSX_CLI = require.resolve('tsx/cli');
const BOOTSTRAP = path.join(WORKTREE_ROOT, 'src', 'bootstrap.ts');

let projectDir: string;
let fakeHome: string;

function runOnce(...args: string[]) {
    return spawnSync(process.execPath, [TSX_CLI, BOOTSTRAP, ...args], {
        cwd: WORKTREE_ROOT,
        encoding: 'utf8',
        timeout: 60_000,
        env: {
            ...process.env,
            HOME: fakeHome,
            USERPROFILE: fakeHome,
            CYNAPX_EMBED_PROVIDER: 'null',
        },
    });
}

beforeAll(() => {
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-g5-home-'));
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-g5-proj-'));
    fs.writeFileSync(path.join(projectDir, '.cynapx-config'), '{}');
    fs.writeFileSync(path.join(projectDir, 'main.py'), 'def alpha():\n    return 1\n');
    const git = (...args: string[]) => execFileSync(
        'git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args],
        { cwd: projectDir, stdio: 'ignore' },
    );
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'init');
}, 60_000);

afterAll(() => {
    fs.rmSync(projectDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    fs.rmSync(fakeHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe('G5 — one-shot CLI stdout/stderr separation', () => {
    it('routes trailing advisory notice blocks to stderr so stdout remains valid JSON', () => {
        const res = runOnce('--path', projectDir, '--no-watch', 'search_symbols', '--query', 'alpha', '--semantic');
        expect(res.status).toBe(0);
        const parsed = JSON.parse(res.stdout);
        expect(JSON.stringify(parsed)).toContain('#alpha');
        expect(res.stderr).toContain('semantic search is unavailable');
    }, 60_000);

    it('prints tool errors to stderr and leaves stdout empty', () => {
        const res = runOnce('--path', projectDir, '--no-watch', 'get_callers', '--qualified-name', 'does_not_exist#fn');
        expect(res.status).toBe(1);
        expect(res.stdout).toBe('');
        expect(res.stderr).toContain('Symbol not found');
    }, 60_000);
});
