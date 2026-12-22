/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import { simpleGit, SimpleGit } from 'simple-git';
import * as fs from 'fs';
import * as path from 'path';
import { Logger } from '../utils/logger';


const log = new Logger('GitService');
/**
 * H-3: Thrown when a `git diff` command itself fails (e.g. the from-commit no
 * longer exists after a rebase/force-push/shallow fetch). This is distinct from
 * a successful diff that simply reports no changes — callers must be able to
 * tell "nothing changed" apart from "the diff range is invalid" so they can
 * fall back to a full scan and recover the watermark instead of stalling.
 */
export class DiffFailedError extends Error {
    constructor(public readonly from: string, public readonly to: string, cause?: unknown) {
        super(`git diff ${from}..${to} failed: ${cause instanceof Error ? cause.message : String(cause)}`);
        this.name = 'DiffFailedError';
    }
}

/** Thrown when git cannot list files, so that a failure is not read as "no files". */
export class ListFilesFailedError extends Error {
    constructor(cause: unknown) {
        super(`git ls-files failed: ${cause instanceof Error ? cause.message : String(cause)}`);
        this.name = 'ListFilesFailedError';
    }
}

/**
 * GitService provides information about git commits for files.
 */
export class GitService {
    private git: SimpleGit;

    constructor(private readonly basePath: string) {
        this.git = simpleGit(basePath);
    }

    /**
     * The commit HEAD points at, read from the repository's files: no process
     * is started, so it costs microseconds where `git rev-parse` costs a
     * process. Undefined when it cannot be told this way (no repository above
     * the project, a reference format other than loose files and packed-refs):
     * callers then do without whatever they would have cached by it.
     */
    public readHeadSync(): string | undefined {
        try {
            let dir = path.resolve(this.basePath);
            let gitDir: string | undefined;
            for (;;) {
                const dotGit = path.join(dir, '.git');
                const stat = fs.statSync(dotGit, { throwIfNoEntry: false });
                if (stat) {
                    // A worktree or submodule has a `.git` file that names the directory.
                    gitDir = stat.isDirectory() ? dotGit
                        : /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'))?.[1];
                    if (gitDir) gitDir = path.resolve(dir, gitDir);
                    break;
                }
                const parent = path.dirname(dir);
                if (parent === dir) return undefined;
                dir = parent;
            }
            if (!gitDir) return undefined;
            const commonFile = path.join(gitDir, 'commondir');
            const common = fs.existsSync(commonFile) ? path.resolve(gitDir, fs.readFileSync(commonFile, 'utf8').trim()) : gitDir;
            const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
            const isHash = (text: string) => /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(text);
            if (isHash(head)) return head;
            const ref = /^ref:\s*(\S+)$/.exec(head)?.[1];
            if (!ref) return undefined;
            for (const base of new Set([gitDir, common])) {
                const loose = path.join(base, ref);
                if (fs.existsSync(loose)) {
                    const value = fs.readFileSync(loose, 'utf8').trim();
                    return isHash(value) ? value : undefined;
                }
            }
            const packed = path.join(common, 'packed-refs');
            if (!fs.existsSync(packed)) return undefined;
            for (const line of fs.readFileSync(packed, 'utf8').split(/\r?\n/)) {
                const [hash, name] = line.split(' ');
                if (name === ref && isHash(hash)) return hash;
            }
            return undefined;
        } catch {
            return undefined;
        }
    }

    /**
     * Returns the latest commit SHA for a given file.
     */
    public async getLatestCommit(filePath: string): Promise<string> {
        try {
            const log = await this.git.log({ file: filePath, maxCount: 1 });
            return log.latest?.hash || 'unknown';
        } catch (error) {
            log.warn(`Could not get git log for ${filePath}:`, { detail: error });
            return 'not-in-git';
        }
    }

    /**
     * Returns the author timestamp of a commit.
     */
    public async getCommitDate(hash: string): Promise<number> {
        if (hash === 'unknown' || hash === 'not-in-git' || hash === 'deleted') return 0;
        try {
            const dateStr = await this.git.show(['-s', '--format=%at', hash]);
            return parseInt(dateStr.trim()) * 1000; // Convert to ms
        } catch {
            return 0;
        }
    }

    /**
     * O-2: Builds a map of repo-relative file path → latest commit hash for the
     * whole repository in a *single* `git log --name-only` pass, instead of one
     * `git log` subprocess per file. Walking commits newest-first, the first
     * commit that touches a file is its latest commit; later (older) commits for
     * the same file are ignored. Paths are relative to the project folder, as
     * `ls-files` prints them; without --relative git prints them from the top of
     * the repository, which differs when the project is a subfolder of it.
     */
    public async getLatestCommitsForFiles(): Promise<Map<string, string>> {
        const latest = new Map<string, string>();
        try {
            // -z keeps git from quoting non-ASCII names ("\355\225..."), which
            // would match no file. Fields end in NUL, except that the first file
            // of a commit follows its hash after a newline:
            //   \x01<hash>\n<file>\0<file>\0\0\x01<hash>\n<file>\0...
            const raw = await this.git.raw([
                'log',
                '-z',
                '--name-only',
                '--no-renames',
                '--relative',
                '--pretty=format:%x01%H',
            ]);
            let currentHash = '';
            for (const field of raw.split('\0')) {
                let file = field;
                if (field.startsWith('\x01')) {
                    const eol = field.indexOf('\n');
                    currentHash = (eol < 0 ? field.slice(1) : field.slice(1, eol)).trim();
                    file = eol < 0 ? '' : field.slice(eol + 1);
                }
                if (!file || !currentHash) continue;
                // Newest-first: keep the first hash seen for each file.
                if (!latest.has(file)) latest.set(file, currentHash);
            }
        } catch (error) {
            log.warn('Could not build latest-commit map via git log --name-only:', { detail: error });
        }
        return latest;
    }

    /**
     * H-3: Returns true if the given commit-ish exists in the repository.
     * Used to detect a from-commit that was rewritten away (rebase/force-push)
     * before attempting a diff that would otherwise fail opaquely.
     */
    public async commitExists(ref: string): Promise<boolean> {
        if (!ref) return false;
        try {
            await this.git.raw(['cat-file', '-e', `${ref}^{commit}`]);
            return true;
        } catch {
            return false;
        }
    }

    /**
     * Returns the current HEAD commit hash.
     */
    public async getCurrentHead(): Promise<string> {
        try {
            const rev = await this.git.revparse(['HEAD']);
            return rev.trim();
        } catch (error) {
            log.error('Failed to get current Git HEAD:', { detail: error });
            return 'unknown';
        }
    }

    /**
     * Returns the list of changed files between two commits.
     *
     * H-3: Uses `--name-status -z` (NUL-delimited) so file paths containing
     * spaces, tabs, or other whitespace are parsed correctly — the old
     * `line.split(/\s+/)` parsing corrupted such paths. A genuinely empty diff
     * returns `[]`; a *failed* diff (e.g. the from-commit was rewritten away)
     * throws {@link DiffFailedError} so callers can fall back to a full scan
     * instead of mistaking failure for "no changes" and stalling forever.
     */
    public async getDiffFiles(from: string, to: string): Promise<{ file: string, status: string }[]> {
        let raw: string;
        try {
            raw = await this.git.raw(['diff', '--name-status', '-z', '--relative', `${from}..${to}`]);
        } catch (error) {
            log.error(`Failed to get diff between ${from} and ${to}:`, { detail: error });
            throw new DiffFailedError(from, to, error);
        }

        // -z output is NUL-separated. For A/M/D each record is two fields:
        //   <status>\0<path>\0
        // For renames/copies (R###/C###) it is three fields:
        //   <status>\0<oldPath>\0<newPath>\0
        const tokens = raw.split('\0').filter(t => t.length > 0);
        const results: { file: string, status: string }[] = [];
        let i = 0;
        while (i < tokens.length) {
            const statusField = tokens[i++];
            const statusChar = statusField[0]; // A, M, D, R, C, T, ...
            if (statusChar === 'R' || statusChar === 'C') {
                // Rename/Copy: consume old + new path.
                const oldPath = tokens[i++];
                const newPath = tokens[i++];
                if (statusChar === 'R') {
                    results.push({ file: oldPath, status: 'DELETE' });
                }
                results.push({ file: newPath, status: 'ADD' });
                continue;
            }

            const file = tokens[i++];
            if (file === undefined) break;
            let event: string = 'MODIFY';
            if (statusChar === 'A') event = 'ADD';
            else if (statusChar === 'D') event = 'DELETE';
            results.push({ file, status: event });
        }
        return results;
    }

    /**
     * Paths from `git ls-files -z`, under their real names: without -z git
     * quotes a non-ASCII name (`"\355\225\234.py"`), so the file was taken for
     * one no parser handles. A file with a merge conflict is listed once per
     * stage. Throws {@link ListFilesFailedError} when git fails.
     */
    private async listFiles(...args: string[]): Promise<string[]> {
        try {
            const raw = await this.git.raw(['ls-files', '-z', ...args]);
            return [...new Set(raw.split('\0').filter(f => f.length > 0))];
        } catch (error) {
            throw new ListFilesFailedError(error);
        }
    }

    /**
     * Returns all files currently tracked by git (git ls-files).
     * Used for a full scan, e.g. when no previous indexed commit exists.
     */
    public async getAllTrackedFiles(): Promise<string[]> {
        return this.listFiles();
    }

    /** Returns the files git neither tracks nor ignores. */
    public async getUntrackedFiles(): Promise<string[]> {
        return this.listFiles('--others', '--exclude-standard');
    }

    /**
     * Returns the commit history for a specific file.
     */
    public async getHistoryForFile(filePath: string, limit: number = 5): Promise<any[]> {
        try {
            const log = await this.git.log({ file: filePath, maxCount: limit });
            return log.all.map(commit => ({
                hash: commit.hash,
                message: commit.message,
                author: commit.author_name,
                date: commit.date
            }));
        } catch (error) {
            log.error(`Failed to get history for ${filePath}:`, { detail: error });
            return [];
        }
    }
}
