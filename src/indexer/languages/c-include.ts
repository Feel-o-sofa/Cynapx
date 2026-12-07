/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import Parser from 'tree-sitter';
import * as fs from 'fs';
import * as path from 'path';
import { RawCodeEdge } from '../types';
import { Visibility } from '../../types';
import { toCanonical } from '../../utils/paths';

/** How many directories above the including file a quoted include is looked for in. */
const INCLUDE_SEARCH_DEPTH = 6;

/**
 * The file a quoted `#include "x.h"` names: next to the including file, or
 * under one of its ancestor directories or their `include/` directory, as a
 * project's include path usually is (`"db/db_impl.h"` from `db/db_impl.cc`,
 * `"leveldb/env.h"` under `include/`). The nearest match wins.
 */
export function resolveQuotedInclude(absFilePath: string, headerPath: string): string | undefined {
    if (path.isAbsolute(headerPath)) return undefined;
    let dir = path.dirname(absFilePath);
    for (let depth = 0; depth <= INCLUDE_SEARCH_DEPTH; depth++) {
        for (const candidate of [path.resolve(dir, headerPath), path.resolve(dir, 'include', headerPath)]) {
            try {
                if (fs.statSync(candidate).isFile()) return candidate;
            } catch { /* keep looking */ }
        }
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return undefined;
}

/** The text of an include's path: `client.h` for `"client.h"` and `<client.h>`. */
export function includePathText(node: Parser.SyntaxNode): { text: string; quoted: boolean } {
    const pathNode = node.descendantsOfType('string_content')[0] || node;
    return {
        text: pathNode.text.replace(/[<">]/g, '').trim(),
        quoted: node.type === 'string_literal' || pathNode.type === 'string_content'
    };
}

/**
 * `#include "client.h"` depends on the header file it names (see
 * resolveQuotedInclude). A system include `<vector>`, or a quoted one not
 * found in the project, stays a `header:` name.
 */
export function pushIncludeEdge(node: Parser.SyntaxNode, fromQName: string, edges: RawCodeEdge[], absFilePath?: string): void {
    const { text: headerPath, quoted } = includePathText(node);
    if (!headerPath) return;
    const file = quoted && absFilePath ? resolveQuotedInclude(absFilePath, headerPath) : undefined;
    edges.push({ from_qname: fromQName, to_qname: file ? toCanonical(file) : `header:${headerPath}`, edge_type: 'depends_on', dynamic: false });
}

/**
 * `class LEVELDB_EXPORT Iterator {`, `struct API_EXPORT Options :`: an
 * all-caps macro between the keyword and the name makes the grammar read a
 * function named `Iterator`. The macro is replaced by spaces, so offsets
 * and line numbers are unchanged.
 */
export function blankExportMacros(source: string): string {
    return source.replace(/\b(class|struct|union)(\s+)([A-Z][A-Z0-9_]*[A-Z0-9])(\s+)(?=[A-Za-z_]\w*\s*(?:final\s*)?[:{])/g,
        (_m, keyword: string, gap: string, macro: string, after: string) => `${keyword}${gap}${' '.repeat(macro.length)}${after}`);
}

/**
 * C/C++ visibility a definition declares by its place: a `static` function
 * outside a class, or anything in an anonymous namespace, is private to its
 * file; a member defined in a class body has the access of the last
 * `public:` / `protected:` / `private:` before it (a class starts private,
 * a struct public). An out-of-line definition shows none of this: undefined.
 */
export function cVisibilityOf(defNode: Parser.SyntaxNode): Visibility | undefined {
    for (let p = defNode.parent; p; p = p.parent) {
        if (p.type === 'namespace_definition' && !p.childForFieldName('name')) return 'private';
        if (p.type === 'field_declaration_list') break;
    }
    const body = defNode.parent;
    if (body?.type === 'field_declaration_list') {
        let access: string | undefined;
        for (const sibling of body.namedChildren) {
            if (sibling.startIndex >= defNode.startIndex) break;
            if (sibling.type === 'access_specifier') access = sibling.text.replace(/:$/, '').trim();
        }
        access ??= body.parent?.type === 'class_specifier' ? 'private' : 'public';
        return access === 'private' || access === 'protected' ? access : 'public';
    }
    const isStatic = defNode.namedChildren.some(c => c.type === 'storage_class_specifier' && c.text === 'static');
    return isStatic ? 'private' : undefined;
}
