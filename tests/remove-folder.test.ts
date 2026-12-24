/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 */
import { describe, it, expect } from 'vitest';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removeFolder } from '../src/utils/remove-folder';

const folder = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-remove-')); fs.writeFileSync(path.join(dir, 'a'), '1'); return dir; };

describe('removeFolder', () => {
    it('waits for a process that holds the folder', async () => {
        const dir = folder();
        const holder = spawn(process.execPath, ['-e', 'console.log(1); setTimeout(() => {}, 1500)'], { cwd: dir });
        await new Promise(resolve => holder.stdout.once('data', resolve));
        removeFolder(dir);
        expect(fs.existsSync(dir)).toBe(false);
    });

    it.runIf(process.platform === 'win32')('gives up after the time it was given', async () => {
        const dir = folder();
        const holder = spawn(process.execPath, ['-e', 'console.log(1); setTimeout(() => {}, 60000)'], { cwd: dir });
        await new Promise(resolve => holder.stdout.once('data', resolve));
        const start = Date.now();
        expect(() => removeFolder(dir, 400)).toThrow(/EBUSY|EPERM/);
        expect(Date.now() - start).toBeGreaterThanOrEqual(400);
        const ended = new Promise(resolve => holder.once('exit', resolve));
        holder.kill();
        await ended;
        removeFolder(dir);
    });

    it('is content with a folder that does not exist', () => {
        expect(() => removeFolder(path.join(os.tmpdir(), 'cynapx-never-there'))).not.toThrow();
    });
});
