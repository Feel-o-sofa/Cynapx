/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import * as fs from 'fs';
import { replaceFile } from './replace-file';

export const ANCHOR_FILE = '.cynapx-config';

/**
 * Known POSIX system directory prefixes that should never be registered as
 * projects. These are OS-managed directories (binaries, config, kernel
 * interfaces) that no user project should live inside. User-writable dirs like
 * /tmp and /var are intentionally excluded so that test fixtures and temp
 * workspaces work. Stored as lowercase for case-insensitive comparison.
 *
 * Only applied when NOT running on win32: on Windows `/etc` resolves to
 * `C:\etc`, which is an ordinary user-creatable directory.
 */
const POSIX_SYSTEM_PATH_PREFIXES: string[] = [
    '/usr', '/bin', '/sbin', '/etc', '/lib', '/lib64',
    '/proc', '/sys', '/dev',
    '/system', '/library',
];

/**
 * Windows OS-managed top-level directory names, blocked on EVERY drive
 * (`<drive>:\Windows`, `<drive>:\Program Files`, ...). Lowercase.
 */
const WINDOWS_SYSTEM_DIR_NAMES: string[] = [
    'windows',
    'program files',
    'program files (x86)',
    'programdata',
];

/**
 * Environment variables that may point at Windows system directories that are
 * not at a drive's top level (or are on an unusual drive).
 */
const WINDOWS_SYSTEM_DIR_ENV_VARS: string[] = [
    'SystemRoot', 'windir', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData',
];

/** Lowercase, forward-slash, no trailing separator (except a bare root). */
function normalizeForCompare(p: string): string {
    let n = p.toLowerCase().replace(/\\/g, '/');
    while (n.length > 1 && n.endsWith('/') && !/^[a-z]:\/$/.test(n)) n = n.slice(0, -1);
    return n;
}

/** Segment-boundary prefix match on normalized paths. */
function isSameOrUnder(normalized: string, prefix: string): boolean {
    return normalized === prefix || normalized.startsWith(prefix.endsWith('/') ? prefix : prefix + '/');
}

/**
 * Returns true if `p` resolves to a file-system root (`/`, `C:\`, `D:\`, a UNC
 * share root). Registering a whole drive as a project is never intended.
 */
export function isFilesystemRoot(p: string): boolean {
    const abs = path.resolve(p);
    return path.parse(abs).root === abs;
}

/**
 * H-7: Returns true if `child` is the same path as `parent` or a true
 * descendant of it. Both paths are resolved to absolute first. Containment is
 * decided via `path.relative(parent, child)` — the result must NOT start with
 * `..` and must NOT itself be an absolute path. This avoids the separator-less
 * prefix-match bug where a sibling directory like `/proj-secrets` would pass a
 * naive `startsWith('/proj')` check.
 *
 * Case sensitivity is platform-dependent: win32 file systems are
 * case-insensitive (lowercase both before comparison); POSIX is case-sensitive.
 */
export function isPathInside(child: string, parent: string): boolean {
    let absChild = path.resolve(child);
    let absParent = path.resolve(parent);

    if (process.platform === 'win32') {
        absChild = absChild.toLowerCase();
        absParent = absParent.toLowerCase();
    }

    const rel = path.relative(absParent, absChild);
    // Same path → rel is '' (inside). Descendant → rel has no leading '..' and
    // is not absolute. Sibling/escape → rel starts with '..' or is absolute.
    return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

/**
 * Returns true if the given path is a file-system root or a known system/OS
 * directory that should never be treated as a user project root.
 *
 * - every platform: file-system roots (`/`, `C:\`, `D:\`, ...)
 * - win32: `Windows`, `Program Files`, `Program Files (x86)`, `ProgramData`
 *   at the top of any drive, plus `%SystemRoot%` / `%ProgramFiles%` / ... when set
 * - other platforms: the POSIX prefixes in POSIX_SYSTEM_PATH_PREFIXES
 */
export function isSystemPath(p: string): boolean {
    if (isFilesystemRoot(p)) return true;
    const normalized = normalizeForCompare(path.resolve(p));

    if (process.platform === 'win32') {
        const drive = /^[a-z]:\/(.*)$/.exec(normalized);
        if (drive) {
            const rest = drive[1];
            if (WINDOWS_SYSTEM_DIR_NAMES.some(name => isSameOrUnder(rest, name))) return true;
        }
        for (const envName of WINDOWS_SYSTEM_DIR_ENV_VARS) {
            const value = process.env[envName];
            if (!value || !value.trim()) continue;
            const envNorm = normalizeForCompare(path.resolve(value.trim()));
            // Never let a misconfigured env var (e.g. `C:\`) block a whole drive.
            if (isFilesystemRoot(envNorm)) continue;
            if (isSameOrUnder(normalized, envNorm)) return true;
        }
        return false;
    }

    return POSIX_SYSTEM_PATH_PREFIXES.some(sp => isSameOrUnder(normalized, sp));
}

export function getCentralStorageDir(): string {
    const homeDir = os.homedir();
    const storageDir = path.join(homeDir, '.cynapx');
    if (!fs.existsSync(storageDir)) {
        fs.mkdirSync(storageDir, { recursive: true });
    }
    return storageDir;
}

export function getLocksDir(): string {
    const locksDir = path.join(getCentralStorageDir(), 'locks');
    if (!fs.existsSync(locksDir)) {
        fs.mkdirSync(locksDir, { recursive: true });
    }
    return locksDir;
}

export function getRegistryPath(): string {
    return path.join(getCentralStorageDir(), 'registry.json');
}

export interface ProjectEntry {
    name: string;
    path: string;
    db_path: string;
    /** ISO timestamp of last completed index run */
    last_indexed_at?: string;
    last_accessed_at: string;
    /** Number of code nodes in the index at last index completion */
    node_count?: number;
    /** Number of edges in the index at last index completion */
    edge_count?: number;
    /** Cynapx version that produced the current index */
    cynapx_version?: string;
    /**
     * Health status — populated by `cynapx-admin doctor`.
     * 'ok' | 'stale' (DB file missing or project path gone)
     */
    status?: 'ok' | 'stale';
}

export function getProjectName(projectPath: string): string {
    return path.basename(projectPath);
}

export function readRegistry(): ProjectEntry[] {
    const registryPath = getRegistryPath();
    if (!fs.existsSync(registryPath)) return [];
    try {
        return JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    } catch {
        return [];
    }
}

/**
 * A-8: read-modify-write the registry under a pid-based temp file with
 * retry-on-conflict. Multiple cynapx processes (e.g. several `initialize_project`
 * runs) can register concurrently; a FIXED temp filename (`registry.json.tmp`)
 * meant two writers clobbered each other's temp file, and a last-writer-wins
 * rename dropped the other's update (lost update).
 *
 * Each writer now (1) uses a unique `registry.json.<pid>.<rnd>.tmp` so temp
 * files never collide, and (2) re-reads the registry inside the loop and applies
 * `mutate` to the freshest copy, retrying if the on-disk registry changed
 * between the read and the rename. The rename itself is atomic on POSIX/NTFS.
 */
function updateRegistryAtomic(mutate: (registry: ProjectEntry[]) => ProjectEntry[] | null): void {
    const registryPath = getRegistryPath();
    const MAX_ATTEMPTS = 5;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const before = fs.existsSync(registryPath) ? fs.readFileSync(registryPath, 'utf8') : null;
        let registry: ProjectEntry[];
        try {
            registry = before ? JSON.parse(before) : [];
        } catch {
            registry = [];
        }

        const next = mutate(registry);
        if (next === null) return; // mutate signalled "no change needed"

        // Re-check that nobody else wrote between our read and now; if they did,
        // retry against the fresher copy (merge by re-running mutate).
        const current = fs.existsSync(registryPath) ? fs.readFileSync(registryPath, 'utf8') : null;
        if (current !== before) continue; // conflict — retry with the new state

        const tmpPath = `${registryPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2), 'utf8');
        try {
            replaceFile(tmpPath, registryPath);
        } catch (e) {
            try { fs.unlinkSync(tmpPath); } catch { /* best effort */ }
            throw e;
        }
        return;
    }
    // Best-effort final write if we kept losing the race — apply to the latest.
    const registry = readRegistry();
    const next = mutate(registry);
    if (next === null) return;
    const tmpPath = `${registryPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2), 'utf8');
    replaceFile(tmpPath, registryPath);
}

export function addToRegistry(projectPath: string): void {
    const absolutePath = path.resolve(projectPath);
    if (isSystemPath(absolutePath)) {
        throw new Error(`Refusing to register system path as a project: ${absolutePath}`);
    }
    const projectName = getProjectName(absolutePath);
    const dbPath = getDatabasePath(absolutePath);
    const now = new Date().toISOString();

    updateRegistryAtomic((registry) => {
        const index = registry.findIndex(p => p.path.toLowerCase() === absolutePath.toLowerCase());
        if (index !== -1) {
            const oldEntry = registry[index];
            registry[index] = {
                name: projectName,
                path: absolutePath,
                db_path: dbPath,
                last_indexed_at: oldEntry.last_indexed_at,
                last_accessed_at: now
            };
        } else {
            registry.push({
                name: projectName,
                path: absolutePath,
                db_path: dbPath,
                last_accessed_at: now
            });
        }
        return registry;
    });
}

export function removeFromRegistry(projectPath: string): void {
    const absolutePath = path.resolve(projectPath);
    updateRegistryAtomic((registry) => {
        const newRegistry = registry.filter(p => p.path.toLowerCase() !== absolutePath.toLowerCase());
        if (registry.length === newRegistry.length) return null; // nothing removed
        return newRegistry;
    });
}

/**
 * Updates the registry entry for a project with post-index statistics.
 * Called by WorkspaceManager after a successful indexing run.
 */
export function updateRegistryStats(
    projectPath: string,
    stats: { node_count: number; edge_count: number; cynapx_version: string }
): void {
    const absolutePath = path.resolve(projectPath);
    const now = new Date().toISOString();
    updateRegistryAtomic((registry) => {
        const index = registry.findIndex(p => p.path.toLowerCase() === absolutePath.toLowerCase());
        if (index === -1) return null; // Not registered yet — addToRegistry will populate on next access
        registry[index] = {
            ...registry[index],
            last_indexed_at: now,
            node_count: stats.node_count,
            edge_count: stats.edge_count,
            cynapx_version: stats.cynapx_version,
            status: 'ok'
        };
        return registry;
    });
}

export function findProjectAnchor(startPath: string): string | null {
    let current = path.resolve(startPath);
    if (isSystemPath(current)) return null;

    const registry = readRegistry();
    // The innermost one: a registered project may contain another.
    const registeredProject = registry
        .filter(p => isPathInside(current, p.path))
        .sort((a, b) => b.path.length - a.path.length)[0];
    if (registeredProject) return registeredProject.path;

    while (true) {
        if (isSystemPath(current)) break;
        const anchorPath = path.join(current, ANCHOR_FILE);
        if (fs.existsSync(anchorPath)) return current;
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
    }
    return null;
}

/**
 * A-8: case-sensitivity of the project-hash input is platform-dependent — the
 * same rule the H-7 isPathInside() boundary check uses. On case-insensitive
 * filesystems (win32, darwin) `/Proj` and `/proj` are the SAME directory, so we
 * lowercase before hashing to map them to one DB/lock. On case-sensitive POSIX
 * filesystems (Linux) they are DISTINCT projects, so hashing the path verbatim
 * keeps their DB/lock/profile separate. Previously the unconditional lowercase
 * collapsed genuinely distinct Linux projects onto a shared DB and lock.
 */
function isCaseInsensitiveFs(): boolean {
    return process.platform === 'win32' || process.platform === 'darwin';
}

export function getProjectHash(projectPath: string): string {
    const resolved = path.resolve(projectPath);
    const normalizedPath = isCaseInsensitiveFs() ? resolved.toLowerCase() : resolved;
    return crypto.createHash('md5').update(normalizedPath).digest('hex');
}

export function getDatabasePath(projectPath: string): string {
    const storageDir = getCentralStorageDir();
    const hash = getProjectHash(projectPath);
    return path.join(storageDir, `${hash}_v2.db`);
}

/** File name of a project index DB, as produced by getDatabasePath(). */
const INDEX_DB_BASENAME = /^[0-9a-f]{32}_v2\.db$/;

/**
 * S-4: true only if `dbPath` is a plausible project index DB location: a file
 * named `<md5-hex>_v2.db` DIRECTLY inside the central storage dir (no
 * sub-directories, no `..` escapes). Used by `cynapx-admin restore` to refuse a
 * backup whose metadata points the restore at an arbitrary file.
 */
export function isValidRestoreTarget(dbPath: unknown): boolean {
    if (typeof dbPath !== 'string' || dbPath.trim() === '') return false;
    const resolved = path.resolve(dbPath);
    if (!INDEX_DB_BASENAME.test(path.basename(resolved))) return false;
    let parent = path.dirname(resolved);
    let storage = path.resolve(getCentralStorageDir());
    if (isCaseInsensitiveFs()) {
        parent = parent.toLowerCase();
        storage = storage.toLowerCase();
    }
    return parent === storage;
}

export function toCanonical(s: string): string {
    if (!s) return '';
    let res = s.replace(/\\/g, '/');
    if (/^[a-zA-Z]:/.test(res)) {
        // Absolute
    } else if (res.startsWith('/') && !res.startsWith('//')) {
        const drive = path.parse(process.cwd()).root.replace(/\\/g, '/');
        res = path.join(drive, res).replace(/\\/g, '/');
    }
    return res.toLowerCase().replace(/\/+/g, '/').replace(/\/$/, '');
}

/** A script file's canonical path without its extension: what `./late`, `./late.js` and `late.d.ts` have in common. */
export function importPathKey(file: string): string {
    return toCanonical(file).replace(/(\.d)?\.[cm]?[jt]sx?$/, '');
}

/** Default disk usage threshold in megabytes (1 GB). */
export const DISK_THRESHOLD_MB = 1024;

/**
 * Recursively compute total size of a directory tree in megabytes.
 * Returns 0 if the directory does not exist.
 */
export function getDirSizeMB(dir: string, without: readonly string[] = []): number {
    if (!fs.existsSync(dir)) return 0;
    let totalBytes = 0;
    function walk(d: string): void {
        for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
            const full = path.join(d, entry.name);
            if (d === dir && without.includes(entry.name)) continue;
            if (entry.isDirectory()) {
                walk(full);
            } else {
                try {
                    totalBytes += fs.statSync(full).size;
                } catch { /* ignore */ }
            }
        }
    }
    walk(dir);
    return totalBytes / (1024 * 1024);
}
