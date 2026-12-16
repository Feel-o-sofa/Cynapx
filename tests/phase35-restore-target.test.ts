/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 *
 * Phase 35 / TASK-020 S-4: `cynapx-admin restore` must only write to a project
 * index DB directly inside the central storage dir (~/.cynapx). The target comes
 * from backup-meta.json, so isValidRestoreTarget() is the boundary.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { getCentralStorageDir, getDatabasePath, isValidRestoreTarget } from '../src/utils/paths';

const HASH = '0123456789abcdef0123456789abcdef';

let fakeHome: string;

beforeEach(() => {
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-restore-home-'));
    vi.stubEnv('HOME', fakeHome);
    vi.stubEnv('USERPROFILE', fakeHome);
});

afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(fakeHome, { recursive: true, force: true });
});

describe('isValidRestoreTarget (S-4)', () => {
    it('accepts an index DB directly inside the central storage dir', () => {
        expect(isValidRestoreTarget(path.join(getCentralStorageDir(), `${HASH}_v2.db`))).toBe(true);
    });

    it('accepts what getDatabasePath() produces', () => {
        expect(isValidRestoreTarget(getDatabasePath(path.join(fakeHome, 'proj')))).toBe(true);
    });

    it('rejects a path outside the central storage dir', () => {
        expect(isValidRestoreTarget(path.join(fakeHome, `${HASH}_v2.db`))).toBe(false);
        expect(isValidRestoreTarget(path.join(os.tmpdir(), `${HASH}_v2.db`))).toBe(false);
    });

    it('rejects a `..` escape that ends outside storage', () => {
        const escaped = path.join(getCentralStorageDir(), '..', `${HASH}_v2.db`);
        expect(isValidRestoreTarget(escaped)).toBe(false);
        // A raw string with '..' segments is resolved before the check.
        expect(isValidRestoreTarget(getCentralStorageDir() + `/sub/../../${HASH}_v2.db`)).toBe(false);
    });

    it('rejects a file in a sub-directory of the storage dir', () => {
        expect(isValidRestoreTarget(path.join(getCentralStorageDir(), 'locks', `${HASH}_v2.db`))).toBe(false);
        expect(isValidRestoreTarget(path.join(getCentralStorageDir(), 'backups', 'x', `${HASH}_v2.db`))).toBe(false);
    });

    it('rejects a malformed file name', () => {
        const dir = getCentralStorageDir();
        for (const name of [
            'registry.json',
            `${HASH}.db`,
            `${HASH}_v3.db`,
            `${HASH}_v2.db-wal`,
            `${HASH.toUpperCase()}_v2.db`,
            `${HASH.slice(1)}_v2.db`,
            `x${HASH}_v2.db`,
        ]) {
            expect(isValidRestoreTarget(path.join(dir, name)), name).toBe(false);
        }
    });

    it('rejects empty and non-string input', () => {
        for (const v of ['', '   ', undefined, null, 42, {}, ['a']]) {
            expect(isValidRestoreTarget(v as any), String(v)).toBe(false);
        }
    });

    it.runIf(process.platform === 'win32')('compares the storage dir case-insensitively on win32', () => {
        const upper = path.join(getCentralStorageDir().toUpperCase(), `${HASH}_v2.db`);
        expect(isValidRestoreTarget(upper)).toBe(true);
    });
});
