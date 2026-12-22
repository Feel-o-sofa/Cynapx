/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import { ToolDeps } from '../tool-dispatcher.js';
import { ToolHandler, ToolResult } from './_types.js';
import { requireEngine, symbolNotFoundResult } from './_utils.js';

export const proposeRefactorHandler: ToolHandler = {
    async execute(args: any, deps: ToolDeps): Promise<ToolResult> {
        if (typeof args.qualified_name !== 'string' || args.qualified_name.trim() === '') {
            return { content: [{ type: 'text', text: 'Invalid argument: qualified_name must be a non-empty string.' }], isError: true };
        }
        const ctx = deps.getContext();
        if (!ctx) {
            return { content: [{ type: 'text', text: 'Error: No active project. Run initialize_project first.' }], isError: true };
        }
        const proposal = await requireEngine(ctx, 'refactorEngine').proposeRefactor(args.qualified_name);
        if (!proposal) return symbolNotFoundResult(args.qualified_name, ctx.graphEngine);
        return { content: [{ type: "text", text: JSON.stringify(proposal, null, 2) }] };
    }
};
