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

    /** Whether the project lies in a git repository at all, by its files: no process is started. */
    public isRepository(): boolean {
        for (let dir = path.resolve(this.basePath); ; dir = path.dirname(dir)) {
            if (fs.existsSync(path.join(dir, '.git'))) return true;
            if (path.dirname(dir) === dir) return false;
        }
    }

    /**
     * Returns the latest commit SHA for a given file.
     */
    public async getLatestCommit(filePath: string): Promise<string> {
        if (!this.isRepository()) return 'not-in-git';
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
     * The latest commits of each file, newest first. A file that a commit renamed
     * goes on under its old name (`-M`: the old file is gone in the same commit).
     * `git log --follow` also goes on from a file that was merely copied, or only
     * resembles the new one, and gave a file the history of another.
     *
     * Many files are read in one pass over the log, a few one by one; the rules are
     * the same. A file without a commit gets an empty list.
     */
    public async getHistories(filePaths: string[], limit: number = HISTORY_LIMIT): Promise<Map<string, FileCommit[]>> {
        if (filePaths.length > ONE_PASS_FROM) {
            try {
                return await this.historiesInOnePass(filePaths, limit);
            } catch (error) {
                log.warn('Could not read the history in one pass; reading it file by file:', { detail: error });
            }
        }
        const result = new Map<string, FileCommit[]>();
        for (let i = 0; i < filePaths.length; i += ONE_PASS_FROM) {
            const chunk = filePaths.slice(i, i + ONE_PASS_FROM);
            const histories = await Promise.all(chunk.map(file => this.getHistoryForFile(file, limit)));
            chunk.forEach((file, k) => result.set(file, histories[k]));
        }
        return result;
    }

    private async historiesInOnePass(filePaths: string[], limit: number): Promise<Map<string, FileCommit[]>> {
        const prefix = (await this.git.revparse(['--show-prefix'])).trim();
        const result = new Map<string, FileCommit[]>();
        /** Histories still being collected, by the name the file has at this point of the log. */
        const wanted = new Map<string, Followed[]>();
        const follow = (name: string, file: Followed) => {
            const same = wanted.get(name);
            if (same) same.push(file); else wanted.set(name, [file]);
        };
        /**
         * Commits before a rename, by the hash of the renaming commit: only there is the file
         * found under its old name, not on a branch beside it. Grown along the parents, which
         * the log lists after their children.
         */
        const before = new Map<string, Set<string>>();
        for (const file of filePaths) {
            const history: FileCommit[] = [];
            result.set(file, history);
            follow(path.posix.join(prefix, path.relative(this.basePath, file).replace(/\\/g, '/')), { history });
        }
        for (const { commit, parents, changes } of parseLog(await this.git.raw([...LOG, '-M']))) {
            for (const commits of before.values()) if (commits.has(commit.hash)) for (const parent of parents) commits.add(parent);
            const moved: [string, Followed[]][] = [];
            const touch = (name: string): Followed[] => {
                const here = (wanted.get(name) ?? []).filter(file => file.history.length < limit && (!file.within || file.within.has(commit.hash)));
                for (const file of here) file.history.push(commit);
                return here;
            };
            for (const { name, from } of changes) {
                const files = touch(name);
                if (from === undefined) continue;
                touch(from); // for the older file of that name, the commit is its end
                if (files.length === 0) continue;
                wanted.set(name, wanted.get(name)!.filter(file => !files.includes(file)));
                moved.push([from, files]);
            }
            // Only now: two files may have changed names with each other.
            if (moved.length === 0) continue;
            const within = new Set(parents);
            before.set(commit.hash, within);
            for (const [from, files] of moved) for (const { history } of files) follow(from, { history, within });
        }
        return result;
    }

    /** The commit history of one file (see getHistories). */
    public async getHistoryForFile(filePath: string, limit: number = HISTORY_LIMIT): Promise<FileCommit[]> {
        try {
            const history: FileCommit[] = [];
            let pathspec = `:(literal)${path.relative(this.basePath, filePath).replace(/\\/g, '/')}`;
            let start = 'HEAD';
            for (;;) {
                const raw = await this.git.raw([...LOG, '--full-history', '--no-merges', '--no-renames', `-n${limit - history.length}`, start, '--', pathspec]);
                let next: { from: string; start: string } | undefined;
                for (const { commit, changes } of parseLog(raw)) {
                    history.push(commit);
                    // Limited to one path, git shows a rename as an added file.
                    if (history.length >= limit || changes[0]?.status !== 'A') continue;
                    const [whole] = parseLog(await this.git.raw([...LOG, '-M', '-n1', commit.hash]));
                    const from = whole?.changes.find(change => change.name === changes[0].name)?.from;
                    if (from !== undefined) { next = { from, start: `${commit.hash}^` }; break; }
                }
                if (!next) return history;
                pathspec = `:(top,literal)${next.from}`;
                start = next.start;
            }
        } catch (error) {
            log.error(`Failed to get history for ${filePath}:`, { detail: error });
            return [];
        }
    }

    /** The latest commits that changed something in the project, newest first, each with the files it changed (absolute paths). */
    public async getRecentCommits(limit: number, since?: Date): Promise<{ commit: FileCommit; files: string[] }[]> {
        const prefix = (await this.git.revparse(['--show-prefix'])).trim();
        const raw = await this.git.raw([...LOG, '--no-merges', '--no-renames', `-n${limit}`, ...(since ? [`--since=${since.toISOString()}`] : []), '--', '.']);
        return parseLog(raw).map(({ commit, changes }) => ({
            commit,
            files: changes.filter(c => c.name.startsWith(prefix)).map(c => path.join(this.basePath, c.name.slice(prefix.length)))
        }));
    }

    /**
     * The commit that last wrote each line of a file as it is on disk (index 0 is line 1; an
     * uncommitted line has the hash 000...). Undefined when git cannot tell: not tracked, gone.
     */
    public async getLineCommits(filePath: string): Promise<string[] | undefined> {
        try {
            const raw = await this.git.raw(['-c', 'core.quotePath=false', 'blame', '--porcelain', '--', path.relative(this.basePath, filePath).replace(/\\/g, '/')]);
            const lines: string[] = [];
            for (const [, hash, line] of raw.matchAll(/^([0-9a-f]{40,64}) \d+ (\d+)(?: \d+)?$/gm)) lines[Number(line) - 1] = hash;
            return lines;
        } catch {
            return undefined;
        }
    }

    /**
     * The latest commits that changed lines `start` to `end` of a file as it is on disk, newest
     * first (`git log -L`, which follows the lines through edits and renames). Empty when the
     * lines are not committed yet; undefined when git cannot tell.
     */
    public async getLineHistory(filePath: string, start: number, end: number, limit: number): Promise<FileCommit[] | undefined> {
        const file = path.relative(this.basePath, filePath).replace(/\\/g, '/');
        try {
            // -L counts the lines of HEAD.
            const hunks = await this.git.raw(['-c', 'diff.noprefix=false', 'diff', '--no-color', '--no-ext-diff', '-U0', 'HEAD', '--', `:(literal)${file}`]);
            const [first, last] = committedLines(hunks, start, end);
            if (last < first) return [];
            const raw = await this.git.raw(['log', '--no-show-signature', '--no-color', '-s', `-n${limit}`, '--format=%x01%H%x02%P%x02%aI%x02%aN%x02%s%x00', `-L${first},${last}:${file}`]);
            return parseLog(raw).map(({ commit }) => commit);
        } catch (error) {
            log.debug(`No line history for ${filePath}:`, { detail: String(error) });
            return undefined;
        }
    }
}

/**
 * Where lines `start` to `end` of a file on disk are in HEAD, from `git diff -U0 HEAD`:
 * lines added since are left out, so the range may be empty (its end before its start).
 */
function committedLines(diff: string, start: number, end: number): [number, number] {
    const hunks = [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map(m => ({ old: +m[1], olds: +(m[2] ?? 1), now: +m[3], nows: +(m[4] ?? 1) }));
    /** The line in HEAD; within a changed hunk its first or last old line, whichever keeps the hunk in the range. */
    const map = (line: number, atEnd: boolean): number => {
        let shift = 0;
        for (const h of hunks) {
            // A pure deletion or addition stands after the line it names.
            const nowStart = h.nows === 0 ? h.now + 1 : h.now, oldStart = h.olds === 0 ? h.old + 1 : h.old;
            if (line < nowStart) break;
            if (line < nowStart + h.nows) return atEnd ? oldStart + h.olds - 1 : oldStart;
            shift = oldStart + h.olds - (nowStart + h.nows);
        }
        return line + shift;
    };
    return [map(start, false), map(end, true)];
}

/** A commit in a file's history, as stored in `nodes.history`. */
export interface FileCommit {
    hash: string;
    message: string;
    author: string;
    date: string;
}

const HISTORY_LIMIT = 5;
/** From more files than this, one pass over the whole log is cheaper than a process or two per file. */
const ONE_PASS_FROM = 20;
/** With -z git does not quote names. The settings named here are the user's that would change the output. */
const LOG = ['-c', 'log.follow=false', '-c', 'log.showRoot=true', '-c', 'diff.relative=false', 'log', '--date-order', '-z', '--name-status',
    '--no-show-signature', '--no-color', '--format=%x01%H%x02%P%x02%aI%x02%aN%x02%s'];

/** A file on its way back through the log; `within`: the commits it can be in under its present name (all, before a rename). */
interface Followed {
    history: FileCommit[];
    within?: Set<string>;
}

/** Reads `<commit>\0\n<status>\0<name>\0...`; a rename (`R086`) has the old name before the new one. */
function parseLog(raw: string): { commit: FileCommit; parents: string[]; changes: { status: string; name: string; from?: string }[] }[] {
    const commits: ReturnType<typeof parseLog> = [];
    const fields = raw.split('\0');
    for (let i = 0; i < fields.length; i++) {
        const field = fields[i].replace(/^\n+/, '');
        if (field.startsWith('\x01')) {
            const [hash, parents, date, author, ...message] = field.slice(1).split('\x02');
            commits.push({ commit: { hash, message: message.join('\x02'), author, date }, parents: parents.split(' ').filter(Boolean), changes: [] });
        } else if (field && commits.length > 0) {
            const renamed = /^[RC]\d/.test(field);
            const from = renamed ? fields[++i] : undefined;
            const name = fields[++i];
            if (name === undefined) break;
            commits[commits.length - 1].changes.push({ status: field[0], name, ...(field[0] === 'R' ? { from } : {}) });
        }
    }
    return commits;
}
