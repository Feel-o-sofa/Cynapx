/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import { ToolDeps } from '../tool-dispatcher.js';
import { ToolHandler, ToolResult } from './_types.js';
import { noHistoryHint } from './_utils.js';
import type { GitService } from '../../indexer/git-service.js';
import type { NodeRepository } from '../../db/node-repository.js';
import type { CodeNode } from '../../types/index.js';
import { toCanonical } from '../../utils/paths.js';

interface CommitEntry {
    hash: string;
    message: string;
    author: string;
    date: string;
}

interface NodeRow {
    qualified_name: string;
    symbol_type: string;
    language: string;
    file_path: string;
    history: string;
}

const MAX_NODES_PER_COMMIT = 20;
/** Files whose lines are looked at: git needs a process, up to a second, for each. */
const MAX_FILES_READ = 40;

/**
 * The latest commits as git has them, each with the symbols that still have lines it wrote.
 * (The index only knows the last commits of each file, not what in the file they changed.)
 */
async function liveChanges(git: GitService, nodeRepo: NodeRepository, limit: number, cutoffMs: number | null, sinceDays: unknown): Promise<ToolResult | undefined> {
    let commits: Awaited<ReturnType<GitService['getRecentCommits']>>;
    try {
        commits = await git.getRecentCommits(limit + 1, cutoffMs === null ? undefined : new Date(cutoffMs));
    } catch {
        return undefined; // no repository, or no commit
    }
    const more = commits.length > limit;
    commits = commits.slice(0, limit);
    if (commits.length === 0) {
        return cutoffMs === null ? undefined
            : { content: [{ type: 'text', text: `No changes in the last ${sinceDays} day(s). Older commits are recorded; raise since_days to see them.` }] };
    }

    const files = [...new Set(commits.flatMap(c => c.files))].filter(f => nodeRepo.getNodesByFilePath(f).some(n => n.symbol_type !== 'file')).slice(0, MAX_FILES_READ);
    /** Symbols by the commit that last wrote a line of theirs, per file. */
    const written = new Map<string, Map<string, Set<CodeNode>>>();
    for (let i = 0; i < files.length; i += 6) {
        await Promise.all(files.slice(i, i + 6).map(async file => {
            const lines = await git.getLineCommits(file);
            if (!lines) return;
            // The innermost symbol of each line: the smaller ones are written over the larger.
            const owner: CodeNode[] = [];
            for (const n of nodeRepo.getNodesByFilePath(file).filter(n => n.symbol_type !== 'file').sort((a, b) => (b.end_line - b.start_line) - (a.end_line - a.start_line))) {
                for (let l = n.start_line; l <= n.end_line; l++) owner[l - 1] = n;
            }
            const byCommit = new Map<string, Set<CodeNode>>();
            lines.forEach((hash, l) => {
                if (!owner[l]) return;
                let symbols = byCommit.get(hash);
                if (!symbols) byCommit.set(hash, symbols = new Set());
                symbols.add(owner[l]);
            });
            written.set(file, byCommit);
        }));
    }

    let text = '## Recent Changes\nUnder a file: the symbols that have lines the commit wrote. What was deleted or written again since is not shown.\n';
    for (const { commit, files: changed } of commits) {
        text += `\n### [${commit.hash.substring(0, 7)}] "${commit.message}" — ${commit.author} (${commit.date.slice(0, 10)})\n`;
        // Blame follows a file through renames: the commit may know it under another name.
        const renamed = [...written.keys()].filter(file => !changed.includes(file) && written.get(file)!.has(commit.hash));
        const entries = [...changed, ...renamed].flatMap(file => [`- \`${toCanonical(file)}\` (file${renamed.includes(file) ? ', renamed since' : ''})\n`,
            ...[...written.get(file)?.get(commit.hash) ?? []].sort((a, b) => a.start_line - b.start_line).map(n => `  - \`${n.qualified_name.slice(n.qualified_name.indexOf('#'))}\` (${n.symbol_type})\n`)]);
        text += entries.slice(0, MAX_NODES_PER_COMMIT).join('');
        if (entries.length > MAX_NODES_PER_COMMIT) text += `- ... and ${entries.length - MAX_NODES_PER_COMMIT} more (${changed.length} files in all)\n`;
    }
    if (more) text += `\nShowing the latest ${commits.length} commits. Raise limit (at most 50) to see more.\n`;
    return { content: [{ type: 'text', text }] };
}

export const getRecentChangesHandler: ToolHandler = {
    async execute(args: any, deps: ToolDeps): Promise<ToolResult> {
        const ctx = deps.getContext();
        if (!ctx || !ctx.graphEngine) {
            return { isError: true, content: [{ type: 'text', text: 'No active project. Call initialize_project first.' }] };
        }

        if (args.limit !== undefined && !(Number.isInteger(args.limit) && args.limit >= 1)) {
            return { isError: true, content: [{ type: 'text', text: 'Invalid argument: limit must be a positive integer.' }] };
        }
        const limit = Math.min(args.limit ?? 20, 50);

        // Optional since_days filter
        let cutoffMs: number | null = null;
        if (typeof args.since_days === 'number' && Number.isFinite(args.since_days) && args.since_days > 0) {
            cutoffMs = Date.now() - args.since_days * 24 * 60 * 60 * 1000;
        }

        if (ctx.gitService) {
            const live = await liveChanges(ctx.gitService, ctx.graphEngine.nodeRepo, limit, cutoffMs, args.since_days);
            if (live) return live;
        }

        const db = ctx.graphEngine.nodeRepo.getDb();
        const rows = db.prepare(
            "SELECT qualified_name, symbol_type, language, file_path, history FROM nodes WHERE history IS NOT NULL AND history != '[]'"
        ).all() as NodeRow[];

        // Map of hash -> commit info + changed nodes
        const commits = new Map<string, {
            info: CommitEntry;
            nodes: { qualified_name: string; symbol_type: string }[];
        }>();

        for (const row of rows) {
            let history: CommitEntry[];
            try {
                history = JSON.parse(row.history);
            } catch {
                continue;
            }
            if (!Array.isArray(history)) continue;

            for (const commit of history) {
                if (!commit || typeof commit.hash !== 'string') continue;

                if (cutoffMs !== null) {
                    const t = Date.parse(commit.date);
                    if (!Number.isNaN(t) && t < cutoffMs) continue;
                }

                let entry = commits.get(commit.hash);
                if (!entry) {
                    entry = { info: commit, nodes: [] };
                    commits.set(commit.hash, entry);
                }
                entry.nodes.push({ qualified_name: row.qualified_name, symbol_type: row.symbol_type });
            }
        }

        // Sort by date descending
        const sorted = Array.from(commits.values()).sort((a, b) => {
            const ta = Date.parse(a.info.date) || 0;
            const tb = Date.parse(b.info.date) || 0;
            return tb - ta;
        }).slice(0, limit);

        if (sorted.length === 0 && cutoffMs !== null && rows.length > 0) {
            return { content: [{ type: 'text', text: `No changes in the last ${args.since_days} day(s). Older commits are recorded; raise since_days to see them.` }] };
        }

        if (sorted.length === 0) {
            return { content: [{ type: 'text', text: `No recent changes found. ${noHistoryHint(ctx.gitService)}` }] };
        }

        let text = `## Recent Changes\n`;
        for (const c of sorted) {
            const shortHash = c.info.hash.substring(0, 7);
            const dateStr = (c.info.date || '').slice(0, 10);
            text += `\n### [${shortHash}] "${c.info.message}" — ${c.info.author} (${dateStr})\n`;
            const shown = c.nodes.slice(0, MAX_NODES_PER_COMMIT);
            for (const n of shown) {
                text += `- \`${n.qualified_name}\` (${n.symbol_type})\n`;
            }
            if (c.nodes.length > shown.length) {
                text += `- ... and ${c.nodes.length - shown.length} more (${c.nodes.length} total)\n`;
            }
        }
        if (commits.size > sorted.length) {
            text += `\nShowing ${sorted.length} of ${commits.size} commits. Raise limit (at most 50) to see more.\n`;
        }

        return { content: [{ type: 'text', text }] };
    }
};
