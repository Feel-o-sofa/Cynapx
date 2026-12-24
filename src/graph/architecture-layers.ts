/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */

/** Tells whether a file, given relative to the project with `/`, belongs to a layer. */
export type PathMatcher = (relativePath: string) => boolean;

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** `file_path` relative to the project, with `/`. A path outside the project stays absolute. */
export function projectRelative(filePath: string, projectPath: string | undefined): string {
    const file = filePath.replace(/\\/g, '/');
    if (!projectPath) return file;
    const root = projectPath.replace(/\\/g, '/').replace(/\/+$/, '') + '/';
    const inside = process.platform === 'win32'
        ? file.toLowerCase().startsWith(root.toLowerCase())
        : file.startsWith(root);
    return inside ? file.slice(root.length) : file;
}

/**
 * Whether a pattern that is also a valid regular expression is meant as a glob:
 * a `*` that starts a path segment, or `{a,b}`. As a regular expression the
 * first would repeat the slash and the second match the braces themselves.
 */
function looksLikeGlob(pattern: string): boolean {
    if (/[\^$()|\\+]/.test(pattern)) return false;
    return /(^|\/)\*/.test(pattern) || /\{(?!\d*,\d*\})[^{}]*,[^{}]*\}/.test(pattern);
}

/** A glob over the whole relative path. One whose last segment has no `*` names a folder or a file. */
function globToRegExp(glob: string): RegExp {
    const pattern = glob.replace(/^\.?\//, '').replace(/\/+$/, '');
    let source = '';
    let braces = 0;
    for (let i = 0; i < pattern.length; i++) {
        const c = pattern[i];
        if (c === '*' && pattern[i + 1] === '*') {
            while (pattern[i + 1] === '*') i++;
            if (pattern[i + 1] === '/') { source += '(?:.*/)?'; i++; } else source += '.*';
        } else if (c === '*') source += '[^/]*';
        else if (c === '?') source += '[^/]';
        else if (c === '{' && pattern.indexOf('}', i) > i) { source += '(?:'; braces++; }
        else if (c === '}' && braces > 0) { source += ')'; braces--; }
        else if (c === ',' && braces > 0) source += '|';
        else source += escapeRegExp(c);
    }
    const lastSegment = pattern.slice(pattern.lastIndexOf('/') + 1);
    return new RegExp(`^${source}${lastSegment.includes('*') ? '' : '(?:/.*)?'}$`);
}

/** The files a layer's `pathPattern` names: a regular expression (found anywhere in the path) or a glob. */
export function layerMatcher(pathPattern: string): PathMatcher {
    let re: RegExp;
    try {
        re = looksLikeGlob(pathPattern) ? globToRegExp(pathPattern) : new RegExp(pathPattern);
    } catch {
        // Not a regular expression: a glob such as `src/api/**/*.ts`, or plain text.
        if (!pathPattern.includes('*')) return p => p.includes(pathPattern);
        try {
            re = globToRegExp(pathPattern);
        } catch {
            return p => p.includes(pathPattern);
        }
    }
    return p => re.test(p);
}

/** The files below a folder of that name, for a rule that names no declared layer. */
export function folderMatcher(name: string): PathMatcher {
    return p => p.split('/').includes(name);
}
