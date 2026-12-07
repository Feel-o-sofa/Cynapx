/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import Parser from 'tree-sitter';
import * as fs from 'fs';
import * as path from 'path';
import { RawCodeEdge } from '../types';
import { toCanonical } from '../../utils/paths';

/**
 * `#include "client.h"` depends on the header file next to the including
 * file (or under it, `"net/socket.h"`), when it exists. A system include
 * `<vector>`, or a quoted one found only through the compiler's include
 * path, stays a `header:` name.
 */
export function pushIncludeEdge(node: Parser.SyntaxNode, fromQName: string, edges: RawCodeEdge[], absFilePath?: string): void {
    const pathNode = node.descendantsOfType('string_content')[0] || node;
    const headerPath = pathNode.text.replace(/[<">]/g, '').trim();
    if (!headerPath) return;
    let target = `header:${headerPath}`;
    const quoted = node.type === 'string_literal' || pathNode.type === 'string_content';
    if (quoted && absFilePath) {
        const candidate = path.resolve(path.dirname(absFilePath), headerPath);
        try {
            if (fs.statSync(candidate).isFile()) target = toCanonical(candidate);
        } catch { /* not next to the includer */ }
    }
    edges.push({ from_qname: fromQName, to_qname: target, edge_type: 'depends_on', dynamic: false });
}
