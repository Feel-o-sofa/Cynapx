/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import * as fs from 'fs';
import * as path from 'path';

const PACKAGE = /^\s*package\s+([\w.]+)/m;

/** The names in a folder, read again when its modification time differs. */
const listings = new Map<string, { mtimeMs: number; names: Set<string> }>();

/**
 * The names in a folder; none when there is no such folder. Most imports name a library, and
 * trying to open a file that is not there, for each root and extension, took half of the
 * parse time of a Java project.
 */
function namesIn(dir: string): ReadonlySet<string> {
    let mtimeMs: number | undefined;
    try { mtimeMs = fs.statSync(dir, { throwIfNoEntry: false })?.mtimeMs; } catch { /* unreadable */ }
    if (mtimeMs === undefined) { listings.delete(dir); return new Set(); }
    let entry = listings.get(dir);
    if (entry?.mtimeMs !== mtimeMs) {
        let names: string[] = [];
        try { names = fs.readdirSync(dir); } catch { /* not a folder, or unreadable */ }
        listings.set(dir, entry = { mtimeMs, names: new Set(names) });
    }
    return entry!.names;
}

/** The package a Java or Kotlin source declares. */
function packageOf(source: string): string | undefined {
    return PACKAGE.exec(source)?.[1];
}

/** Source roots a file's imports may be found in: its own, and for tests the main ones next to them. */
function sourceRoots(absFilePath: string, source: string): string[] {
    const pkg = packageOf(source);
    const dir = path.dirname(absFilePath).replace(/\\/g, '/');
    const pkgDir = pkg?.replace(/\./g, '/');
    if (!pkgDir || !dir.endsWith(`/${pkgDir}`)) return [];
    const own = dir.slice(0, -(pkgDir.length + 1));
    const roots = new Set<string>([own]);
    // `src/main/java` and `src/main/kotlin` hold the same packages, and tests import from main.
    for (const base of [own, own.replace(/\/src\/test\/(java|kotlin)$/, '/src/main/$1')]) {
        const parent = base.replace(/\/(java|kotlin)$/, '');
        if (parent !== base) roots.add(`${parent}/java`).add(`${parent}/kotlin`);
    }
    return [...roots];
}

/**
 * The one source file of the project that declares the type an import names:
 * `import a.b.C` (or `a.b.C.member`, `a.b.C.*`) finds `a/b/C.java` or
 * `a/b/C.kt` under the importing file's source root, and only counts when
 * that file declares package `a.b` (and, for Kotlin, a type `C`). Several
 * candidates, a wildcard over a package, or no file at all give undefined.
 */
export function resolveJvmImport(importName: string, importerSource: string, absFilePath: string): string | undefined {
    const roots = sourceRoots(absFilePath, importerSource);
    if (roots.length === 0) return undefined;
    const segments = importName.split('.');
    for (let n = segments.length; n >= 2; n--) {
        const type = segments[n - 1];
        if (!/^[\w$]+$/.test(type)) continue; // `a.b.*`
        const pkg = segments.slice(0, n - 1);
        const found = new Set<string>();
        for (const root of roots) {
            const dir = path.join(root, ...pkg), names = namesIn(dir);
            for (const ext of ['java', 'kt']) {
                if (!names.has(`${type}.${ext}`)) continue;
                const file = path.join(dir, `${type}.${ext}`);
                let source: string;
                try { source = fs.readFileSync(file, 'utf8'); } catch { continue; }
                if (packageOf(source) !== pkg.join('.')) continue;
                if (ext === 'kt' && !new RegExp(`\\b(class|interface|object|typealias)\\s+${type}\\b`).test(source)) continue;
                if (path.resolve(file) !== path.resolve(absFilePath)) found.add(path.resolve(file));
            }
        }
        if (found.size > 0) return found.size === 1 ? [...found][0] : undefined;
    }
    return undefined;
}
