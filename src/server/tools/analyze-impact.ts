/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import { ToolDeps } from '../tool-dispatcher.js';
import { ToolHandler, ToolResult } from './_types.js';

export const analyzeImpactHandler: ToolHandler = {
    async execute(args: any, deps: ToolDeps): Promise<ToolResult> {
        // M-4: validate args.qualified_name is a string
        if (typeof args.qualified_name !== 'string' || args.qualified_name.trim() === '') {
            return { isError: true, content: [{ type: 'text', text: 'Invalid argument: qualified_name must be a non-empty string.' }] };
        }
        if (args.max_depth !== undefined && !(typeof args.max_depth === 'number' && args.max_depth >= 0)) {
            return { isError: true, content: [{ type: 'text', text: 'Invalid argument: max_depth must be a number, 0 or more.' }] };
        }
        // C-1: null guard for context
        const ctx = deps.getContext();
        if (!ctx || !ctx.graphEngine) {
            return { isError: true, content: [{ type: 'text', text: 'No active project. Call initialize_project first.' }] };
        }
        const node = ctx.graphEngine.getNodeByQualifiedName(args.qualified_name);
        if (!node) return { isError: true, content: [{ type: "text", text: "Symbol not found" }] };
        const depth = Math.min(args.max_depth ?? 5, 20);
        // Dispatch: callers of the interface or base methods this implements
        // or overrides are affected too, since they may run this code.
        const results = ctx.graphEngine.traverse(node.id!, 'BFS', { direction: 'incoming', maxDepth: depth, useCache: args.use_cache, dispatch: true });
        // The traversal starts at the symbol itself, which is not its own impact.
        const formatted = results.filter(r => r.node.id !== node.id).map(r => {
            const viaDispatch = r.path.some(step => step.edge?.edge_type === 'overrides' && step.edge.dynamic);
            return {
                node: r.node.qualified_name,
                distance: r.distance,
                impact_path: r.path.map(step => ctx.graphEngine!.getNodeById(step.nodeId)?.qualified_name).reverse().join(' -> '),
                ...(viaDispatch ? { via_dispatch: true } : {})
            };
        });
        return { content: [{ type: "text", text: JSON.stringify(formatted, null, 2) }] };
    }
};
