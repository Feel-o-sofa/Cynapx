/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import { ToolDeps } from '../tool-dispatcher.js';
import { ToolHandler, ToolResult } from './_types.js';
import { symbolNotFoundResult } from './_utils.js';
import { isConstructorName } from '../../utils/symbol-names.js';

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

export const getCallersHandler: ToolHandler = {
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
        const asValue = (r: { edge_type: string }) => r.edge_type === 'dynamic_calls' ? { as_value: true } : {};
        const callers: { qname: string | null; line: number | null; via?: string; as_value?: boolean }[] = ctx.graphEngine.getIncomingEdgesWithCallerNames(node.id!)
            .map(r => ({ qname: r.qualified_name, line: r.call_site_line, ...asValue(r) }));
        // A call through an interface or base type targets the method it
        // declares; it may run this one. Those callers are listed with `via`.
        for (const parent of ctx.graphEngine.overriddenMethods(node)) {
            for (const r of ctx.graphEngine.getIncomingEdgesWithCallerNames(parent.id!)) {
                callers.push({ qname: r.qualified_name, line: r.call_site_line, ...asValue(r), via: parent.qualified_name });
            }
        }
        // `new Foo()` names the class, which runs its constructor: those are the
        // constructor's callers, listed `via` the class.
        const [ownerName, member] = [node.qualified_name.slice(0, node.qualified_name.lastIndexOf('.')), node.qualified_name.slice(node.qualified_name.lastIndexOf('.') + 1)];
        const namedAfterClass = member === ownerName.split(/[#.]/).pop();
        if ((isConstructorName(member) || namedAfterClass) && callers.some(c => c.qname === ownerName)) {
            const owner = ctx.graphEngine.getNodeByQualifiedName(ownerName);
            for (const r of owner?.symbol_type === 'class' ? ctx.graphEngine.getIncomingEdgesWithCallerNames(owner.id!) : []) {
                callers.push({ qname: r.qualified_name, line: r.call_site_line, ...asValue(r), via: ownerName });
            }
        }
        // Stable call-site order so truncation is deterministic.
        callers.sort((a, b) =>
            (a.qname ?? '').localeCompare(b.qname ?? '')
            || (a.line ?? 0) - (b.line ?? 0)
            || (a.via ?? '').localeCompare(b.via ?? '')
        );
        const total = callers.length;
        const shown = callers.slice(0, limit);
        const content: ToolResult['content'] = [{ type: "text", text: JSON.stringify(shown, null, 2) }];
        if (total > shown.length) {
            content.push({
                type: 'text',
                text: `Showing ${shown.length} of ${total} callers (${total - shown.length} more omitted). Raise limit (at most ${MAX_LIMIT}) to see more.`
            });
        }
        return { content };
    }
};
