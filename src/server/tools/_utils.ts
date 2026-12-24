/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import { EngineContext } from '../workspace-manager.js';
import { ToolResult } from './_types.js';

/**
 * Returns a standardized `Symbol not found` error with up to 5 candidate
 * qualified_names (never auto-selecting even when only one candidate matches).
 */
export function symbolNotFoundResult(
    qualifiedName: string,
    graphEngine?: { nodeRepo?: { searchSymbols?: (query: string, limit?: number) => { qualified_name: string }[] } },
    extra?: string
): ToolResult {
    let candidates: string[] = [];
    try {
        const matches = graphEngine?.nodeRepo?.searchSymbols?.(qualifiedName, 5) ?? [];
        candidates = matches.map(m => m.qualified_name).filter(Boolean).slice(0, 5);
    } catch {
        // Ignore search failures on partial/mock engines
    }
    let text = `Symbol not found: ${qualifiedName}.`;
    if (extra) text += ` ${extra}`;
    if (candidates.length > 0) {
        text += `\nDid you mean one of:\n${candidates.map(c => `- ${c}`).join('\n')}`;
    } else {
        text += ' Use search_symbols to find the exact qualified_name.';
    }
    return { isError: true, content: [{ type: 'text', text }] };
}

/**
 * H-1: Thrown by requireEngine() when a tool handler is invoked before the
 * relevant engine component has been constructed (e.g. during the brief
 * window between Host promotion and startHostServices() completing). The
 * tool dispatcher converts this into an `isError` ToolResult instead of
 * letting a TypeError on `undefined` crash the request.
 */
export class EngineNotReadyError extends Error {
    constructor(public readonly field: string) {
        super(`Engine component '${field}' is not ready yet — the host is still initializing. Please retry shortly.`);
        this.name = 'EngineNotReadyError';
    }
}

/**
 * Returns `ctx[key]`, throwing EngineNotReadyError if it hasn't been
 * initialized yet. Replaces unsafe `ctx.xxx!` non-null assertions in tool
 * handlers.
 */
export function requireEngine<K extends keyof EngineContext>(ctx: EngineContext, key: K): NonNullable<EngineContext[K]> {
    const value = ctx[key];
    if (value === undefined || value === null) {
        throw new EngineNotReadyError(String(key));
    }
    return value as NonNullable<EngineContext[K]>;
}

/**
 * P9-4: Merge keyword and vector search results via Reciprocal Rank Fusion.
 * Returns `{ node, score }` pairs (sorted by descending RRF score) instead of
 * bare nodes so callers can surface a confidence/relevance score to the user.
 * A node appearing in both result lists accumulates both contributions and
 * therefore ranks higher (additive RRF).
 */
export function mergeResultsRRF(keywordNodes: any[], vectorNodes: any[], limit: number): Array<{ node: any, score: number }> {
    const k = 60;
    const scores = new Map<number, number>();
    const nodeMap = new Map<number, any>();
    const applyRRF = (nodes: any[]) => {
        nodes.forEach((node, rank) => {
            const id = node.id!;
            nodeMap.set(id, node);
            scores.set(id, (scores.get(id) || 0) + (1 / (k + rank + 1)));
        });
    };
    applyRRF(keywordNodes);
    applyRRF(vectorNodes);
    return Array.from(scores.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, limit)
        .map(([id, score]) => ({ node: nodeMap.get(id), score }));
}

/**
 * P9-5: Rich structured representation of a symbol for search results. Gives
 * any AI model enough signal (signature, docstring, tags, fan_in, score) to
 * reason over results instead of just qnames.
 */
export interface StructuredSymbolResult {
    qname: string;
    type: string;
    file: string;
    signature?: string;
    docstring_snippet?: string;
    tags?: string[];
    fan_in?: number;
    score?: number;
}

/** What to say where no commit is recorded: outside git there is none to be had. */
export function noHistoryHint(gitService?: { isRepository(): boolean }): string {
    return gitService && !gitService.isRepository() ? 'This project is not in a git repository, so it has no commit history.'
        : 'Run `backfill_history` first to populate commit history.';
}

/** A list as JSON with one entry on each line: half the size of indented JSON, and still easy to read. */
export function jsonLines(entries: readonly unknown[]): string {
    return entries.length === 0 ? '[]' : `[\n${entries.map(e => JSON.stringify(e)).join(',\n')}\n]`;
}

/** An object as JSON with one key on each line, and one entry of a list on each line. */
export function jsonObjectLines(object: Record<string, unknown>): string {
    const value = (v: unknown) => Array.isArray(v) && v.length > 1 ? jsonLines(v) : JSON.stringify(v);
    return `{\n${Object.entries(object).filter(([, v]) => v !== undefined).map(([k, v]) => `${JSON.stringify(k)}: ${value(v)}`).join(',\n')}\n}`;
}

const MAX_SIGNATURE = 300;
export const oneLine = (text: string, max: number): string => {
    const line = text.replace(/\s+/g, ' ').trim();
    return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

export function toStructuredResult(node: any, opts?: { score?: number }): StructuredSymbolResult {
    const result: StructuredSymbolResult = {
        qname: node.qualified_name,
        type: node.symbol_type,
        file: node.file_path,
    };
    if (node.signature) result.signature = oneLine(node.signature, MAX_SIGNATURE);
    if (node.docstring) result.docstring_snippet = oneLine(node.docstring, 200);
    if (node.tags) {
        const tags = typeof node.tags === 'string' ? JSON.parse(node.tags) : node.tags;
        if (tags.length > 0) result.tags = tags;
    }
    if (node.fan_in && node.fan_in > 0) result.fan_in = node.fan_in;
    if (opts?.score !== undefined) result.score = opts.score;
    return result;
}

export { escapeXml, escapeDot } from '../../graph/graph-engine.js';
