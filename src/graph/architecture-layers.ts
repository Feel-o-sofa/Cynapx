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
 * `{a,b}`, or a `*` that does not follow `.`, `)` or `]`. As a regular
 * expression the first would match the braces themselves, and the second would
 * repeat the letter or slash before it.
 */
function looksLikeGlob(pattern: string): boolean {
    if (/[\^$()|\\+]/.test(pattern)) return false;
    return /(^|[^.\]])\*/.test(pattern) || /\{(?!\d*,\d*\})[^{}]*,[^{}]*\}/.test(pattern);
}

/** `src/{a,b/*}` as `src/a` and `src/b/*`. */
function expandBraces(glob: string): string[] {
    const group = /\{([^{}]*)\}/.exec(glob); // an innermost one
    if (!group) return [glob];
    const [before, after] = [glob.slice(0, group.index), glob.slice(group.index + group[0].length)];
    return group[1].split(',').flatMap(part => expandBraces(before + part + after));
}

/** A glob without braces over the whole relative path. One whose last segment has no `*` names a folder or a file. */
function globSource(glob: string): string {
    const pattern = glob.replace(/^\//, '').replace(/\/+$/, '');
    let source = '';
    for (let i = 0; i < pattern.length; i++) {
        const c = pattern[i];
        const end = c === '[' ? pattern.indexOf(']', i + 2) : -1;
        if (c === '*' && pattern[i + 1] === '*') {
            while (pattern[i + 1] === '*') i++;
            if (pattern[i + 1] === '/') { source += '(?:.*/)?'; i++; } else source += '.*';
        } else if (c === '*') source += '[^/]*';
        else if (c === '?') source += '[^/]';
        else if (end > 0 && !pattern.slice(i, end).includes('/')) {
            // One of the characters, or a folder that is really named `[id]`.
            const text = pattern.slice(i + 1, end);
            const set = text.replace(/^!/, '^').replace(/[\\[]/g, '\\$&');
            source += `(?:(?!/)[${set}]|${escapeRegExp(`[${text}]`)})`;
            i = end;
        } else source += escapeRegExp(c);
    }
    return source + (pattern.slice(pattern.lastIndexOf('/') + 1).includes('*') ? '' : '(?:/.*)?');
}

function globToRegExp(glob: string): RegExp {
    return new RegExp(`^(?:${expandBraces(glob).map(globSource).join('|')})$`);
}

/** The files a layer's `pathPattern` names: a regular expression (found anywhere in the path) or a glob. */
export function layerMatcher(pathPattern: string): PathMatcher {
    const pattern = pathPattern.replace(/^\.\//, '');
    let re: RegExp;
    try {
        re = looksLikeGlob(pattern) ? globToRegExp(pattern) : new RegExp(pattern);
    } catch {
        // Not a regular expression: a glob such as `src/(app)/**`, or plain text.
        if (!pattern.includes('*')) return p => p.includes(pattern);
        try {
            re = globToRegExp(pattern);
        } catch {
            return p => p.includes(pattern);
        }
    }
    return p => re.test(p);
}

/** The files below a folder of that name, for a rule that names no declared layer. */
export function folderMatcher(name: string): PathMatcher {
    return p => p.split('/').includes(name);
}
