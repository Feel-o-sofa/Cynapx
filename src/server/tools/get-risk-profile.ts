/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import { ToolDeps } from '../tool-dispatcher.js';
import { ToolHandler, ToolResult } from './_types.js';
import { CHURN_FULL } from '../../graph/refactoring-engine.js';
import { requireEngine, symbolNotFoundResult } from './_utils.js';

export const getRiskProfileHandler: ToolHandler = {
    async execute(args: any, deps: ToolDeps): Promise<ToolResult> {
        if (typeof args.qualified_name !== 'string' || args.qualified_name.trim() === '') {
            return { content: [{ type: 'text', text: 'Invalid argument: qualified_name must be a non-empty string.' }], isError: true };
        }
        const ctx = deps.getContext();
        if (!ctx) {
            return { content: [{ type: 'text', text: 'Error: No active project. Run initialize_project first.' }], isError: true };
        }
        const node = ctx.graphEngine?.getNodeByQualifiedName(args.qualified_name);
        // The index keeps five commits of each file; git knows those of the symbol.
        const commits = node && node.symbol_type !== 'file'
            ? await ctx.gitService?.getLineHistory(node.file_path, node.start_line, node.end_line, CHURN_FULL) : undefined;
        const profile = await requireEngine(ctx, 'refactorEngine').getRiskProfile(args.qualified_name, commits?.length);
        if (!profile) return symbolNotFoundResult(args.qualified_name, ctx.graphEngine);
        return { content: [{ type: "text", text: JSON.stringify(profile, null, 2) }] };
    }
};
