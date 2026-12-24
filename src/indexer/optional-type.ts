/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */

/** Splits at a separator that is not inside brackets or quotes: `dict[str, A] | None` at `|`. */
export function splitTopLevel(text: string, separator: string): string[] {
    const parts: string[] = [];
    let depth = 0, start = 0, quote = '';
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (quote) { if (c === quote) quote = ''; continue; }
        if (c === '"' || c === "'") quote = c;
        else if ('[(<{'.includes(c)) depth++;
        else if (')]}'.includes(c) || (c === '>' && text[i - 1] !== '-')) depth--;
        else if (c === separator && depth === 0) { parts.push(text.slice(start, i).trim()); start = i + 1; }
    }
    parts.push(text.slice(start).trim());
    return parts;
}

const NOTHING = /^(?:None|null|NoneType)$/;

/**
 * The type of a value that is there: `Repo | None`, `Optional["Repo"]`, `Union[Repo, None]`,
 * `Annotated[Repo, ...]`, `ClassVar[Repo]`, PHP `Repo|null` → `Repo`. A choice of several types
 * is returned as it is written.
 */
export function withoutNone(text: string): string {
    let t = text.trim();
    for (;;) {
        const before = t;
        const quoted = /^(["'])([^"']*)\1$/s.exec(t);
        if (quoted) t = quoted[2].trim();
        const choices = splitTopLevel(t, '|');
        if (choices.length > 1) {
            const left = choices.filter(c => !NOTHING.test(c));
            if (left.length !== 1) return t;
            t = left[0];
        }
        const wrapped = /^(?:\w+\.)?(Optional|Union|Annotated|ClassVar|Final|Required|NotRequired)\[(.+)\]$/s.exec(t);
        if (wrapped) {
            const args = splitTopLevel(wrapped[2], ',').filter(Boolean);
            const left = wrapped[1] === 'Union' ? args.filter(a => !NOTHING.test(a)) : wrapped[1] === 'Annotated' ? args.slice(0, 1) : args;
            if (left.length !== 1) return t;
            t = left[0];
        }
        if (t === before) return t;
    }
}
