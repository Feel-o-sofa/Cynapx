/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { Database } from 'better-sqlite3';
import { isTestFilePath } from '../../indexer/languages/test-spec-helpers.js';
import { toCanonical } from '../../utils/paths.js';

export interface EntryPoint {
    /** Relative path, with `#name` where a function is the entry. */
    at: string;
    /** How one knows: `package.json bin cynapx`, `main function`. */
    why: string;
}

/** Python files read to look for a `__main__` guard. */
const MAX_GUARD_FILES = 500;
/** Folders below the root in which a manifest is looked for: `packages/app/package.json`. */
const MAX_MANIFEST_DEPTH = 2;

/** `app = FastAPI(...)`, also `app: Flask = flask.Flask(...)`. */
const WEB_APP = /^(\s*)(\w+)\s*(?::[^=]+)?=\s*(?:\w+\.)?(FastAPI|Flask|Starlette|Sanic|Quart)\(/;
const MAIN_GUARD = /^if\s+(?:__name__\s*==\s*(['"])__main__\1|(['"])__main__\2\s*==\s*__name__)\s*:/;

/**
 * How a Python file starts something: a web application at the left margin, which a server runs by the
 * name of the variable, a function that makes one (`create_app`), or a `__main__` guard. Read line by
 * line: one pattern for a function and its body did not end within a minute on real files.
 */
function pythonEntry(text: string): { name?: string; why: string; app?: boolean } | undefined {
    let inFunction: string | undefined, factory: { name: string; why: string; app: boolean } | undefined, guarded = false;
    for (const line of text.split(/\r?\n/)) {
        const def = /^(?:async )?def (\w+)/.exec(line);
        if (def) inFunction = def[1];
        else if (/^[^\s#)\]}]/.test(line)) inFunction = undefined;
        if (line.length > 500) continue;
        const web = WEB_APP.exec(line);
        if (web && web[1] === '') return { name: web[2], why: `${web[3]} application`, app: true };
        if (web && inFunction) factory ??= { name: inFunction, why: `${web[3]} application`, app: true };
        guarded ||= MAIN_GUARD.test(line);
    }
    return factory ?? (guarded ? { why: '__main__ guard' } : undefined);
}

/** The files Next.js starts from, below the folder of its package.json. */
const NEXT_ROOTS = /^(?:src\/)?(?:app\/layout|app\/page|pages\/_app|pages\/index|middleware)\.[jt]sx?$/;
/** File names an application starts from, before scripts that merely can be run. */
const APPLICATION = /^(main|app|__main__|cli|server|manage|bootstrap)\.\w+$/i;

/** A file that is a test, or lies in a folder of tests or of samples for them. */
export function isBesideTheProject(relativePath: string): boolean {
    return isTestFilePath(`/${relativePath}`) || /(^|\/)(tests?|__tests__|spec|fixtures|testdata|examples?|bench(es|marks?)?)\//i.test(relativePath);
}

/**
 * Where a project starts to run: what its manifests declare, the script of a web page, `main`
 * functions, and Python web applications and files with a `__main__` guard. Declared ones first,
 * then applications by their name or kind, then scripts; each nearest to the root first.
 */
export function entryPointsOf(db: Database, projectRoot: string): EntryPoint[] {
    const relative = (file: string) => path.relative(projectRoot, file).replace(/\\/g, '/');
    const files = new Map<string, string>(); // canonical relative path -> as spelled
    for (const { file_path } of db.prepare("SELECT file_path FROM nodes WHERE symbol_type = 'file'").all() as { file_path: string }[]) {
        const rel = relative(file_path);
        if (!rel.startsWith('..') && !path.isAbsolute(rel)) files.set(toCanonical(rel), rel);
    }
    const found = new Map<string, EntryPoint>();
    const add = (at: string, why: string) => { if (!found.has(at.toLowerCase())) found.set(at.toLowerCase(), { at, why }); };
    const read = (rel: string): string | undefined => {
        try { return fs.readFileSync(path.join(projectRoot, rel), 'utf8'); } catch { return undefined; }
    };
    const byDepth = (a: string, b: string) => a.split('/').length - b.split('/').length || a.localeCompare(b);

    // Not every manifest is in the index (no parser reads toml): looked for on the disk, beside and above the files that are.
    const folders = new Set(['.']);
    for (const file of files.values()) {
        const parts = file.split('/').slice(0, -1);
        for (let depth = 1; depth <= Math.min(parts.length, MAX_MANIFEST_DEPTH); depth++) folders.add(parts.slice(0, depth).join('/'));
    }
    const manifests = [...folders].filter(f => !isBesideTheProject(`${f}/x`)).sort(byDepth).sort((a, b) => Number(b === '.') - Number(a === '.'))
        .flatMap(f => ['package.json', 'pyproject.toml'].map(name => path.posix.join(f, name)));
    for (const manifest of manifests) {
        const folder = path.posix.dirname(manifest), name = path.posix.basename(manifest);
        if (name === 'package.json') {
            for (const { target, why } of declaredByNode(read(manifest))) {
                const at = sourceOf(path.posix.join(folder, target), files);
                if (at) add(at, `${manifest} ${why}`);
            }
            if (/"next"\s*:/.test(read(manifest) ?? '')) {
                const below = folder === '.' ? '' : `${folder}/`;
                for (const file of [...files.values()].filter(f => f.startsWith(below) && NEXT_ROOTS.test(f.slice(below.length))).sort(byDepth)) add(file, 'Next.js');
            }
            const page = path.posix.join(folder, 'index.html');
            for (const [tag] of (read(page) ?? '').matchAll(/<script\b[^>]*>/gi)) {
                const src = /\bsrc\s*=\s*["']\.?\/?([^"':]+)["']/i.exec(tag);
                const at = src && files.get(toCanonical(path.posix.join(folder, src[1])));
                if (at) add(at, `${page} script`);
            }
        }
        if (name === 'pyproject.toml') for (const { module, fn, script } of declaredByPython(read(manifest))) {
            const base = module.replace(/\./g, '/');
            const at = [base, `src/${base}`].flatMap(b => [`${b}.py`, `${b}/__init__.py`]).map(b => files.get(toCanonical(path.posix.join(folder, b)))).find(Boolean);
            if (at) add(`${at}#${fn}`, `${manifest} script ${script}`);
        }
    }

    const mains = db.prepare(`SELECT qualified_name, file_path, language FROM nodes WHERE symbol_type IN ('function', 'method')
        AND language IN ('go', 'rust', 'java', 'kotlin', 'csharp', 'c', 'cpp') AND (qualified_name LIKE '%#main' OR qualified_name LIKE '%.main')`)
        .all() as { qualified_name: string; file_path: string }[];
    const rest: (EntryPoint & { app?: boolean })[] = mains.map(m => ({ at: `${relative(m.file_path)}#${m.qualified_name.split('#').pop()}`, why: 'main function', app: true }));
    // A guard is on a line of its own, outside every symbol: the index does not have it.
    const python = [...files.values()].filter(f => /\.pyw?$/i.test(f) && !isBesideTheProject(f)).sort(byDepth).slice(0, MAX_GUARD_FILES);
    for (const file of python) {
        if (path.posix.basename(file) === '__main__.py') rest.push({ at: file, why: 'python -m' });
        else {
            const entry = pythonEntry(read(file) ?? '');
            if (entry) rest.push({ at: entry.name ? `${file}#${entry.name}` : file, why: entry.why, app: entry.app });
        }
    }
    // C# since version 9: the statements of Program.cs are the program, without a Main.
    for (const file of files.values()) {
        if (path.posix.basename(file).toLowerCase() === 'program.cs' && !rest.some(e => e.at.startsWith(`${file}#`))) rest.push({ at: file, why: 'top-level program', app: true });
    }
    const fileOf = (e: EntryPoint) => e.at.split('#')[0];
    // A Cargo build script runs, but starts nothing.
    const own = rest.filter(e => !isBesideTheProject(fileOf(e)) && path.posix.basename(fileOf(e)) !== 'build.rs');
    const rank = (e: EntryPoint & { app?: boolean }) => e.app || APPLICATION.test(path.posix.basename(fileOf(e))) ? 0 : 1;
    for (const e of own.sort((a, b) => rank(a) - rank(b) || byDepth(a.at, b.at))) add(e.at, e.why);
    return [...found.values()];
}

/** The files `main`, `bin` and the start scripts of a package.json name. */
function declaredByNode(text: string | undefined): { target: string; why: string }[] {
    let pkg: any;
    try { pkg = JSON.parse(text ?? ''); } catch { return []; }
    if (typeof pkg !== 'object' || pkg === null) return [];
    const out: { target: string; why: string }[] = [];
    const put = (target: unknown, why: string) => { if (typeof target === 'string') out.push({ target, why }); };
    if (typeof pkg.bin === 'string') put(pkg.bin, 'bin');
    else for (const [name, target] of Object.entries(pkg.bin ?? {})) put(target, `bin ${name}`);
    put(pkg.main, 'main');
    for (const script of ['start', 'dev', 'serve']) {
        for (const word of String(pkg.scripts?.[script] ?? '').split(/\s+/)) if (/\.[cm]?[jt]sx?$/.test(word)) put(word, `script ${script}`);
    }
    return out;
}

/** `[project.scripts]` and `[tool.poetry.scripts]`: `name = "package.module:function"`. */
function declaredByPython(text: string | undefined): { module: string; fn: string; script: string }[] {
    const out: { module: string; fn: string; script: string }[] = [];
    let inScripts = false;
    for (const line of (text ?? '').split(/\r?\n/)) {
        const table = /^\s*\[([^\]]+)\]/.exec(line);
        if (table) { inScripts = /^(project\.(gui-)?scripts|tool\.poetry\.scripts)$/.test(table[1].trim()); continue; }
        const m = inScripts && /^\s*["']?([\w.-]+)["']?\s*=\s*["']([\w.]+):(\w+)["']/.exec(line);
        if (m) out.push({ script: m[1], module: m[2], fn: m[3] });
    }
    return out;
}

/** The indexed file a manifest means: itself, or the source of a built one (`dist/cli/admin.js` is `src/cli/admin.ts`). */
function sourceOf(target: string, files: ReadonlyMap<string, string>): string | undefined {
    const spelled = path.posix.normalize(target);
    const stem = spelled.replace(/\.[cm]?[jt]sx?$/, '');
    const bases = [stem, stem.replace(/(^|\/)(dist|build|lib|out)\//, '$1src/'), stem.replace(/(^|\/)(dist|build|lib|out)\//, '$1')];
    return [spelled, ...bases.flatMap(b => ['.ts', '.tsx', '.mts', '.js', '.mjs', '.cjs', '.jsx'].map(e => b + e))].map(f => files.get(toCanonical(f))).find(Boolean);
}
