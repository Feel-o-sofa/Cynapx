/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 */
import { it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FileFilter } from '../src/utils/file-filter';
import { removeFolder } from '../src/utils/remove-folder';

let root: string;
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-exclude-'))); });
afterEach(() => removeFolder(root));

it('leaves out what .git/info/exclude names, in the repository and in a worktree of it', () => {
    const main = path.join(root, 'main'), tree = path.join(root, 'tree');
    fs.mkdirSync(main);
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: main, stdio: 'ignore' });
    git('init', '-q');
    fs.writeFileSync(path.join(main, '.gitignore'), '!kept.py\n');
    fs.mkdirSync(path.join(main, '.git', 'info'), { recursive: true });
    fs.writeFileSync(path.join(main, '.git', 'info', 'exclude'), 'copies/\nkept.py\n');
    git('add', '-A');
    git('commit', '-qm', 'one');
    git('worktree', 'add', '-q', '-b', 'other', tree);
    for (const dir of [main, tree]) {
        const filter = new FileFilter(dir);
        expect(filter.isIgnored(path.join(dir, 'copies', 'a.py'))).toBe(true);
        expect(filter.isIgnored(path.join(dir, 'a.py'))).toBe(false);
        expect(filter.isIgnored(path.join(dir, 'kept.py'))).toBe(false);
    }
});

it('does without the list outside git', () => {
    expect(new FileFilter(root).isIgnored(path.join(root, 'a.py'))).toBe(false);
});
