/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import { ConsistencyChecker } from '../../indexer/consistency-checker.js';
import { ToolDeps } from '../tool-dispatcher.js';
import * as fs from 'fs';
import { ToolHandler, ToolResult } from './_types.js';
import { requireEngine } from './_utils.js';
import { ProgressReporter, NOOP_PROGRESS } from './_progress.js';

/** Files named in each list of the answer. */
const MAX_LISTED = 100;

export const checkConsistencyHandler: ToolHandler = {
    async execute(args: any, deps: ToolDeps, progress: ProgressReporter = NOOP_PROGRESS): Promise<ToolResult> {
        const ctx = deps.getContext();
        if (!ctx) {
            return { content: [{ type: 'text', text: 'Error: No active project. Run initialize_project first.' }], isError: true };
        }
        const checker = new ConsistencyChecker(
            requireEngine(ctx, 'graphEngine').nodeRepo,
            requireEngine(ctx, 'gitService'),
            requireEngine(ctx, 'updatePipeline'),
            ctx.projectPath
        );
        // A-4 (Phase 14-5): coarse progress (no token => no-op).
        await progress.report(0, 1, 'Reconciling graph against disk and Git');
        if (!fs.existsSync(ctx.projectPath)) {
            return { isError: true, content: [{ type: 'text', text: `The project folder cannot be reached: ${ctx.projectPath}. The index was left as it is.` }] };
        }
        const results = await checker.validate(args.repair, args.force);
        await progress.report(1, 1, 'Consistency check complete');
        const content: ToolResult['content'] = [];
        const lists = Object.entries(results).map(([key, value]) => {
            if (!Array.isArray(value) || value.length <= MAX_LISTED) return [key, value];
            content.push({ type: 'text', text: `${key}: the first ${MAX_LISTED} of ${value.length}.` });
            return [key, value.slice(0, MAX_LISTED)];
        });
        return { content: [{ type: "text", text: JSON.stringify(Object.fromEntries(lists), null, 2) }, ...content] };
    }
};
