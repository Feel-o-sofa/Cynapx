/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import * as ts from 'typescript';
import * as fs from 'fs';
import * as path from 'path';

/** The module resolution a file's tsconfig.json or jsconfig.json asks for. */
export interface ResolutionConfig {
    /** The parser's fixed options plus the config's `paths` and `baseUrl`; the very same object for every file of one config. */
    options: ts.CompilerOptions;
    /** The config file the options came from; empty when the fixed options apply. */
    key: string;
    /** The absolute paths (no extension fixed) a `paths` pattern or `baseUrl` may turn a specifier into; none for a plain package. */
    candidates(specifier: string): string[];
}

/** The options of a config that decide where an import resolves to; everything else in a config is ignored. */
const RESOLUTION_KEYS = ['baseUrl', 'paths', 'pathsBasePath', 'rootDirs', 'moduleSuffixes'] as const;

interface LoadedConfig {
    resolution: ResolutionConfig;
    /** The config's own folder (absolute, '/' separators, in the form `matchable` gives). */
    dir: string;
    /** What the config's `include` patterns match; an empty list means everything under its folder. */
    includes: RegExp[];
    excludes: RegExp[];
    files: string[] | undefined;
    references: string[];
}

const parseHost: ts.ParseConfigFileHost = {
    useCaseSensitiveFileNames: process.platform !== 'win32',
    // The file lists are not needed, and expanding them is slow.
    readDirectory: () => [],
    fileExists: ts.sys.fileExists,
    readFile: ts.sys.readFile,
    getCurrentDirectory: () => process.cwd(),
    onUnRecoverableConfigFileDiagnostic: () => {},
};

const slash = (p: string) => p.replace(/\\/g, '/');

/** Modification time and size, like the parser's own check of a script: a rewrite within one clock tick still shows. */
function stampOf(files: string[]): string {
    return files.map(f => {
        const stat = fs.statSync(f, { throwIfNoEntry: false });
        return stat ? `${stat.mtimeMs}/${stat.size}` : 'missing';
    }).join(':');
}

/** A path as compared with others: where the file system ignores case, so does the comparison. */
const matchable = (p: string) => (process.platform === 'win32' ? slash(p).toLowerCase() : slash(p));

/**
 * What an `include` or `exclude` entry of a config matches, as TypeScript reads
 * it: `*` is any run of characters within a folder name, `?` one character,
 * `**\/` any number of folders, and an entry that names a folder (or a file)
 * matches what is under it, as `dist/**` does.
 */
function specMatcher(configDir: string, pattern: string): RegExp {
    const full = slash(path.resolve(configDir, pattern));
    const body = full.replace(/(\/\*\*)?\/?$/, '').split('/').map(part => {
        if (part === '**') return '(?:[^/]+/)*';
        return part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]') + '/';
    }).join('').replace(/\/$/, '');
    return new RegExp(`^${body}(?:/.*)?$`, process.platform === 'win32' ? 'i' : '');
}

/**
 * Every path a specifier may stand for under `paths` (each matching pattern's
 * targets, relative to `baseUrl` or else the config's folder) and under
 * `baseUrl` itself. Relative specifiers are not aliases.
 */
function aliasCandidates(specifier: string, baseUrl: string | undefined, pathsBase: string, paths: Record<string, string[]> | undefined): string[] {
    if (/^\.{0,2}(\/|$)/.test(specifier)) return [];
    const out: string[] = [];
    for (const [pattern, targets] of Object.entries(paths ?? {})) {
        const star = pattern.indexOf('*');
        const prefix = star < 0 ? pattern : pattern.slice(0, star);
        const suffix = star < 0 ? '' : pattern.slice(star + 1);
        const matches = star < 0 ? specifier === pattern : specifier.length >= pattern.length - 1 && specifier.startsWith(prefix) && specifier.endsWith(suffix);
        if (!matches) continue;
        const captured = star < 0 ? '' : specifier.slice(prefix.length, specifier.length - suffix.length);
        for (const target of targets) out.push(path.resolve(baseUrl ?? pathsBase, target.replace('*', () => captured)));
    }
    if (baseUrl !== undefined) out.push(path.resolve(baseUrl, specifier));
    return out;
}

const inside = (dir: string, file: string) => file === dir || file.startsWith(dir.endsWith('/') ? dir : `${dir}/`);

interface Entry {
    /** Modification times of the config and the files it extends, when it was read. */
    stamp: string;
    extended: string[];
    config: LoadedConfig | null;
}

/**
 * Finds, per file, the nearest tsconfig.json or jsconfig.json and reads its
 * module resolution settings only. A parsed config is kept while its file and
 * the files it extends stay as they were; folder lookups and that check are
 * redone once per batch.
 */
export class TypeScriptConfigs {
    private configByDir = new Map<string, string | null>();
    private entries = new Map<string, Entry>();
    private checkedThisBatch = new Set<string>();
    readonly fixed: ResolutionConfig;

    constructor(private readonly base: ts.CompilerOptions) {
        this.fixed = { options: base, key: '', candidates: () => [] };
    }

    /** A new indexing batch: files may have appeared or changed since, so lookups start over. */
    newBatch(): void {
        this.configByDir.clear();
        this.checkedThisBatch.clear();
    }

    /** The settings for a file, or the fixed options when no config near it asks for anything. */
    forFile(filePath: string): ResolutionConfig {
        const file = matchable(path.resolve(filePath));
        const nearest = this.nearestConfig(path.dirname(path.resolve(filePath)));
        const loaded = nearest ? this.load(nearest) : null;
        if (!nearest || !loaded) return this.fixed;
        // A solution-style config (Vite's tsconfig.json with `files: []`) leaves the work to its references.
        for (const candidate of [loaded, ...loaded.references.map(r => this.load(r))]) {
            if (candidate && this.covers(candidate, file)) return candidate.resolution;
        }
        return loaded.resolution;
    }

    private nearestConfig(dir: string): string | undefined {
        const visited: string[] = [];
        let found: string | undefined;
        for (let current = dir; ; current = path.dirname(current)) {
            const known = this.configByDir.get(current);
            if (known !== undefined) { found = known ?? undefined; break; }
            visited.push(current);
            const hit = ['tsconfig.json', 'jsconfig.json'].map(n => path.join(current, n)).find(f => fs.existsSync(f));
            if (hit) { found = hit; break; }
            if (path.dirname(current) === current) break;
        }
        for (const d of visited) this.configByDir.set(d, found ?? null);
        return found;
    }

    private covers(config: LoadedConfig, file: string): boolean {
        if (config.files?.includes(file)) return true;
        if (config.files && config.includes.length === 0) return false;
        if (config.excludes.some(e => e.test(file))) return false;
        return config.includes.length === 0 ? inside(config.dir, file) : config.includes.some(i => i.test(file));
    }

    private load(configFile: string): LoadedConfig | null {
        const file = path.resolve(configFile);
        const previous = this.entries.get(file);
        if (previous && this.checkedThisBatch.has(file)) return previous.config;
        const stamp = stampOf([file, ...(previous?.extended ?? [])]);
        this.checkedThisBatch.add(file);
        if (previous && previous.stamp === stamp) return previous.config;

        const parsed = ts.getParsedCommandLineOfConfigFile(file, undefined, parseHost);
        if (!parsed) {
            this.entries.set(file, { stamp, extended: [], config: null });
            return null;
        }
        const dir = slash(path.dirname(file));
        const options = parsed.options as unknown as Record<string, unknown>;
        const picked: Record<string, unknown> = {};
        for (const key of RESOLUTION_KEYS) if (options[key] !== undefined) picked[key] = options[key];
        const hasResolution = picked.baseUrl !== undefined || picked.paths !== undefined || picked.rootDirs !== undefined || picked.moduleSuffixes !== undefined;
        const raw = (parsed.raw ?? {}) as { include?: string[]; exclude?: string[]; files?: string[]; references?: Array<{ path: string }> };
        const extended = ((parsed.options.configFile as ts.TsConfigSourceFile | undefined)?.extendedSourceFiles ?? []).map((f: string) => path.resolve(f));
        const config: LoadedConfig = {
            resolution: hasResolution
                ? {
                    options: { ...this.base, ...picked } as ts.CompilerOptions,
                    key: slash(file),
                    candidates: (specifier: string) => aliasCandidates(specifier, picked.baseUrl as string | undefined,
                        (picked.pathsBasePath as string | undefined) ?? dir, picked.paths as Record<string, string[]> | undefined),
                }
                : this.fixed,
            dir: matchable(dir),
            includes: (raw.include ?? []).map(p => specMatcher(dir, p)),
            excludes: (raw.exclude ?? ['node_modules']).map(p => specMatcher(dir, p)),
            files: raw.files?.map(f => matchable(path.resolve(dir, f))),
            references: (raw.references ?? []).map(r => {
                const target = path.resolve(dir, r.path);
                return fs.statSync(target, { throwIfNoEntry: false })?.isDirectory() ? path.join(target, 'tsconfig.json') : target;
            }),
        };
        // The same object while the config stays as it is, so the compiler sees no change in options.
        this.entries.set(file, { stamp: stampOf([file, ...extended]), extended, config });
        return config;
    }
}

/** What of a config decides module resolution: a fingerprint of those settings, and the configs it extends or references. */
export interface ConfigResolution {
    fingerprint: string;
    /** Absolute paths of the config files named by `extends` and `references` (not packages). */
    links: string[];
}

/**
 * Reads a config's module resolution part without resolving anything:
 * `paths`, `baseUrl`, `rootDirs`, `moduleSuffixes`, `extends`, `references`,
 * `files`, `include` and `exclude`. Other options (`strict`, `target`, ...) do
 * not change the fingerprint, so they do not make files resolve again.
 */
export function readConfigResolution(file: string): ConfigResolution {
    const read = ts.readConfigFile(file, ts.sys.readFile);
    const config = read.config as Record<string, any> | undefined;
    if (read.error || !config || typeof config !== 'object') return { fingerprint: 'unreadable', links: [] };
    const options = (config.compilerOptions ?? {}) as Record<string, unknown>;
    const dir = path.dirname(file);
    const asFile = (p: string) => {
        const full = path.resolve(dir, p);
        if (full.endsWith('.json')) return full;
        return fs.existsSync(`${full}.json`) ? `${full}.json` : path.join(full, 'tsconfig.json');
    };
    const extended = ([] as unknown[]).concat(config.extends ?? []).filter((e): e is string => typeof e === 'string' && /^\.{0,2}[\\/]|^\.{1,2}$/.test(e));
    const references = ((config.references ?? []) as Array<{ path?: string }>).map(r => r?.path).filter((p): p is string => typeof p === 'string');
    return {
        fingerprint: JSON.stringify({
            baseUrl: options.baseUrl, paths: options.paths, rootDirs: options.rootDirs, moduleSuffixes: options.moduleSuffixes,
            extends: config.extends, references, files: config.files, include: config.include, exclude: config.exclude,
        }),
        links: [...extended, ...references].map(asFile),
    };
}
