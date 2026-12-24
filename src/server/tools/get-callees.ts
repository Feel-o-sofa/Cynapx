/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import { ToolDeps } from '../tool-dispatcher.js';
import { ToolHandler, ToolResult } from './_types.js';
import { symbolNotFoundResult } from './_utils.js';

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

export const getCalleesHandler: ToolHandler = {
    async execute(args: any, deps: ToolDeps): Promise<ToolResult> {
        // M-4: validate args.qualified_name is a string
        if (typeof args.qualified_name !== 'string' || args.qualified_name.trim() === '') {
            return { isError: true, content: [{ type: 'text', text: 'Invalid argument: qualified_name must be a non-empty string.' }] };
        }
        if (args.limit !== undefined && !(Number.isInteger(args.limit) && args.limit >= 1)) {
            return { isError: true, content: [{ type: 'text', text: 'Invalid argument: limit must be a positive integer.' }] };
        }
        const limit = Math.min(args.limit ?? DEFAULT_LIMIT, MAX_LIMIT);
        // C-1: null guard for context
        const ctx = deps.getContext();
        if (!ctx || !ctx.graphEngine) {
            return { isError: true, content: [{ type: 'text', text: 'No active project. Call initialize_project first.' }] };
        }
        const node = ctx.graphEngine.getNodeByQualifiedName(args.qualified_name);
        if (!node) return symbolNotFoundResult(args.qualified_name, ctx.graphEngine);
        // M-3: use JOIN query to avoid N+1 getNodeById calls
        const callees = ctx.graphEngine.getOutgoingEdgesWithCalleeNames(node.id!)
            .map(r => ({ qname: r.qualified_name, line: r.call_site_line, ...(r.edge_type === 'dynamic_calls' ? { as_value: true } : {}) }))
            .sort((a, b) => (a.line ?? 0) - (b.line ?? 0) || (a.qname ?? '').localeCompare(b.qname ?? ''));
        const total = callees.length;
        const shown = callees.slice(0, limit);
        const content: ToolResult['content'] = [{ type: "text", text: JSON.stringify(shown, null, 2) }];
        if (total > shown.length) {
            content.push({
                type: 'text',
                text: `Showing ${shown.length} of ${total} callees (${total - shown.length} more omitted). Raise limit (at most ${MAX_LIMIT}) to see more.`
            });
        } else if (total === 0 && node.symbol_type === 'file') {
            content.push({
                type: 'text',
                text: 'Note: this is a file node; get_callees only returns direct calls. To inspect functions or methods defined in this file, use search_symbols with the filename.'
            });
        }
        return { content };
    }
};
