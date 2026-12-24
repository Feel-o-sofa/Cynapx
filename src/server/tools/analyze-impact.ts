/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import { ToolDeps } from '../tool-dispatcher.js';
import { ToolHandler, ToolResult } from './_types.js';
import { jsonLines, symbolNotFoundResult } from './_utils.js';

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

export const analyzeImpactHandler: ToolHandler = {
    async execute(args: any, deps: ToolDeps): Promise<ToolResult> {
        // M-4: validate args.qualified_name is a string
        if (typeof args.qualified_name !== 'string' || args.qualified_name.trim() === '') {
            return { isError: true, content: [{ type: 'text', text: 'Invalid argument: qualified_name must be a non-empty string.' }] };
        }
        if (args.max_depth !== undefined && !(typeof args.max_depth === 'number' && args.max_depth >= 0)) {
            return { isError: true, content: [{ type: 'text', text: 'Invalid argument: max_depth must be a number, 0 or more.' }] };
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
        const depth = Math.min(args.max_depth ?? 5, 20);
        // Dispatch: callers of the interface or base methods this implements
        // or overrides are affected too, since they may run this code.
        const results = ctx.graphEngine.traverse(node.id!, 'BFS', { direction: 'incoming', maxDepth: depth, useCache: args.use_cache, dispatch: true });
        // The traversal starts at the symbol itself, which is not its own impact.
        // Order nearest first, and within the same distance highest fan_in first.
        const impacted = results
            .filter(r => r.node.id !== node.id)
            .sort((a, b) =>
                a.distance - b.distance
                || (b.node.fan_in ?? 0) - (a.node.fan_in ?? 0)
                || a.node.qualified_name.localeCompare(b.node.qualified_name)
            );
        const total = impacted.length;
        const formatted = impacted.slice(0, limit).map(r => {
            const viaDispatch = r.path.some(step => step.edge?.edge_type === 'overrides' && step.edge.dynamic);
            // The path runs from the symbol to `node`; only what lies between them is news.
            const between = r.path.slice(1, -1).map(step => ctx.graphEngine!.getNodeById(step.nodeId)?.qualified_name).reverse();
            return {
                node: r.node.qualified_name,
                distance: r.distance,
                ...(between.length > 0 ? { through: between } : {}),
                ...(viaDispatch ? { via_dispatch: true } : {})
            };
        });
        const content: ToolResult['content'] = [{ type: "text", text: jsonLines(formatted) }];
        if (total > formatted.length) {
            content.push({
                type: 'text',
                text: `Showing ${formatted.length} of ${total} impacted symbols (${total - formatted.length} more omitted). Raise limit (at most ${MAX_LIMIT}) or lower max_depth to see others.`
            });
        }
        return { content };
    }
};
