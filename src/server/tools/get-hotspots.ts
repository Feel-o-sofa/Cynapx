/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import { DATA_LANGUAGES } from '../../db/node-repository.js';
import { ToolDeps } from '../tool-dispatcher.js';
import { ToolHandler, ToolResult } from './_types.js';
import { jsonLines } from './_utils.js';

const ALLOWED_METRICS = ['cyclomatic', 'fan_in', 'fan_out', 'loc'] as const;
type AllowedMetric = typeof ALLOWED_METRICS[number];
/** A generated JSON schema is long, but nothing to refactor. */
const CODE = `language NOT IN (${DATA_LANGUAGES.map(l => `'${l}'`).join(', ')})`;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;

export const getHotspotsHandler: ToolHandler = {
    async execute(args: any, deps: ToolDeps): Promise<ToolResult> {
        // M-4: validate metric type and threshold type
        if (typeof args.metric !== 'string') {
            return { isError: true, content: [{ type: 'text', text: `Invalid argument: metric must be a string. Allowed values: ${ALLOWED_METRICS.join(', ')}` }] };
        }
        if (!ALLOWED_METRICS.includes(args.metric as AllowedMetric)) {
            return { isError: true, content: [{ type: 'text', text: `Invalid metric '${args.metric}'. Allowed values: ${ALLOWED_METRICS.join(', ')}` }] };
        }
        if (args.threshold !== undefined && (typeof args.threshold !== 'number' || Number.isNaN(args.threshold))) {
            return { isError: true, content: [{ type: 'text', text: 'Invalid argument: threshold must be a number.' }] };
        }
        if (args.limit !== undefined && !(Number.isInteger(args.limit) && args.limit >= 1)) {
            return { isError: true, content: [{ type: 'text', text: 'Invalid argument: limit must be a positive integer.' }] };
        }
        const limit = Math.min(args.limit ?? DEFAULT_LIMIT, MAX_LIMIT);
        const threshold = args.threshold || 0;
        // C-1: null guard for context
        const ctx = deps.getContext();
        if (!ctx || !ctx.dbManager) {
            return { isError: true, content: [{ type: 'text', text: 'No active project. Call initialize_project first.' }] };
        }
        const db = ctx.dbManager.getDb();
        const hotspots = db.prepare(`SELECT qualified_name, symbol_type, ${args.metric} FROM nodes WHERE ${args.metric} >= ? AND ${CODE} ORDER BY ${args.metric} DESC LIMIT ?`).all(threshold, limit);
        const content: ToolResult['content'] = [{ type: "text", text: jsonLines(hotspots) }];
        if (hotspots.length === limit) {
            const { total } = db.prepare(`SELECT COUNT(*) AS total FROM nodes WHERE ${args.metric} >= ? AND ${CODE}`).get(threshold) as { total: number };
            if (total > limit) {
                content.push({ type: 'text', text: `Showing the top ${limit} of ${total}. Raise limit (at most ${MAX_LIMIT}) or threshold to see others.` });
            }
        }
        return { content };
    }
};
