/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import { ToolDeps } from '../tool-dispatcher.js';
import { ToolHandler, ToolResult } from './_types.js';
import { symbolNotFoundResult } from './_utils.js';

/** The commits listed for a symbol. */
const HISTORY_SHOWN = 10;

export const getSymbolHistoryHandler: ToolHandler = {
    async execute(args: any, deps: ToolDeps): Promise<ToolResult> {
        if (typeof args.qualified_name !== 'string' || args.qualified_name.trim() === '') {
            return { isError: true, content: [{ type: 'text', text: 'Invalid argument: qualified_name must be a non-empty string.' }] };
        }

        const ctx = deps.getContext();
        if (!ctx || !ctx.graphEngine) {
            return { isError: true, content: [{ type: 'text', text: 'No active project. Call initialize_project first.' }] };
        }

        const node = ctx.graphEngine.getNodeByQualifiedName(args.qualified_name);
        if (!node) {
            return symbolNotFoundResult(args.qualified_name, ctx.graphEngine);
        }

        // The index keeps the commits of the file; which of them changed this symbol git tells by its lines.
        const lines = node.symbol_type === 'file' ? undefined
            : await ctx.gitService?.getLineHistory(node.file_path, node.start_line, node.end_line, HISTORY_SHOWN);
        if (lines && lines.length === 0) {
            return { content: [{ type: 'text', text: `## History: \`${node.qualified_name}\`\n\nNot committed yet: every line of it is new.` }] };
        }
        const history = lines ?? node.history;
        const ofFile = !lines && node.symbol_type !== 'file';
        if (!history || history.length === 0) {
            return { content: [{ type: 'text', text: `## History: \`${node.qualified_name}\`\n\nNo history recorded. Run \`backfill_history\` first to populate commit history.` }] };
        }

        let text = `## History: \`${node.qualified_name}\`\n\n`;
        for (const commit of history) {
            const shortHash = commit.hash.substring(0, 7);
            text += `- **[${shortHash}]** "${commit.message}" — ${commit.author} (${commit.date})\n`;
        }

        const mostRecent = history[0];
        text += ofFile
            ? `\nThese are the latest commits of its file (${node.file_path}); which of them changed this symbol is not known. Most recent change: "${mostRecent.message}".\n`
            : `\n**Intent summary**: ${history.length >= HISTORY_SHOWN ? `At least ${history.length} commits` : `${history.length} commit${history.length === 1 ? '' : 's'}`} changed these lines. Most recent change: "${mostRecent.message}".\n`;

        return { content: [{ type: 'text', text }] };
    }
};
