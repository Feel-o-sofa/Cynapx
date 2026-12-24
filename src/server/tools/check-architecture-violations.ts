/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import { CodeNode } from '../../types/index.js';
import { ToolDeps } from '../tool-dispatcher.js';
import { ToolHandler, ToolResult } from './_types.js';
import { requireEngine } from './_utils.js';

/**
 * Compact node projection for violation responses. Keeps every field read by
 * `get_remediation_strategy` (qualified_name, tags, cyclomatic, loc) plus file
 * location, while omitting bulky fields such as git history and checksums.
 */
function summarizeViolationNode(node: CodeNode) {
    return {
        qualified_name: node.qualified_name,
        symbol_type: node.symbol_type,
        file_path: node.file_path,
        start_line: node.start_line,
        tags: node.tags,
        cyclomatic: node.cyclomatic,
        loc: node.loc,
    };
}

/**
 * Violations of the project's declared architecture (`cynapx.architecture.json`,
 * or the older `arch-rules.json`). Without a declaration there is nothing to
 * violate: the built-in policies only guess layers from paths and names, and
 * on leveldb they reported `util → data` "violations" in a codebase that
 * declares no such rule. So an undeclared project is told that first, and
 * the heuristic check runs only when asked for (`include_heuristic: true`).
 */
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;

export const checkArchitectureViolationsHandler: ToolHandler = {
    async execute(args: any, deps: ToolDeps): Promise<ToolResult> {
        if (args?.limit !== undefined && !(Number.isInteger(args.limit) && args.limit >= 1)) {
            return { isError: true, content: [{ type: 'text', text: 'Invalid argument: limit must be a positive integer.' }] };
        }
        const limit = Math.min(args?.limit ?? DEFAULT_LIMIT, MAX_LIMIT);
        const ctx = deps.getContext();
        if (!ctx) {
            return { content: [{ type: 'text', text: 'Error: No active project. Run initialize_project first.' }], isError: true };
        }
        const archEngine = requireEngine(ctx, 'archEngine');
        const declared = archEngine.getIntent() !== null || archEngine.hasCustomRules;
        const includeHeuristic = args?.include_heuristic === true;
        const loadErrors = archEngine.loadErrors;

        if (!declared && loadErrors.length > 0 && !includeHeuristic) {
            return { isError: true, content: [{ type: 'text', text: `The declared architecture could not be read, so nothing was checked:\n${loadErrors.join('\n')}` }] };
        }

        if (!declared && !includeHeuristic) {
            const payload = {
                declared: false,
                status: 'NO_DECLARED_ARCHITECTURE',
                message: 'This project declares no architecture, so there are no violations to check against. '
                    + 'Declare layers and rules in cynapx.architecture.json at the project root (get_architecture shows the format), then run this tool again.',
                heuristic: 'include_heuristic: true runs the built-in policies, which infer layers from paths and names. '
                    + 'Their findings are guesses about structure, not violations of a declared rule.'
            };
            return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
        }

        const allViolations = await archEngine.checkViolations();
        // Declared (custom) rule violations come before built-in heuristic ones.
        const sorted = [...allViolations].sort((a, b) =>
            Number(b.policyId.startsWith('custom:')) - Number(a.policyId.startsWith('custom:'))
        );
        const violations = sorted.slice(0, limit).map(v => ({
            ...v,
            source: summarizeViolationNode(v.source),
            target: summarizeViolationNode(v.target),
        }));
        const payload: Record<string, unknown> = { declared, violations, customRulesLoaded: archEngine.hasCustomRules };
        if (loadErrors.length > 0) payload.loadErrors = loadErrors;
        const unmatched = archEngine.unmatchedRules().filter(u => !u.rule.allowed);
        if (unmatched.length > 0) {
            payload.unmatchedRules = unmatched.map(u => ({
                rule: u.rule.name,
                reason: `No indexed file belongs to ${u.unmatched.map(n => `'${n}'`).join(' or ')}, so this rule cannot find a violation. Check the layer's pathPattern, or the folder name.`
            }));
        }
        if (!declared) {
            payload.heuristic = true;
            payload.note = 'No architecture is declared: these come from layers inferred from paths and names, not from declared rules.';
        }
        const content: ToolResult['content'] = [{ type: 'text', text: JSON.stringify(payload, null, 2) }];
        if (sorted.length > violations.length) {
            const byPolicy = new Map<string, number>();
            for (const v of sorted) byPolicy.set(v.policyId, (byPolicy.get(v.policyId) ?? 0) + 1);
            const breakdown = [...byPolicy.entries()].map(([id, n]) => `${id}: ${n}`).join(', ');
            content.push({
                type: 'text',
                text: `Showing ${violations.length} of ${sorted.length} violations (${sorted.length - violations.length} more omitted; by policy: ${breakdown}). Raise limit (at most ${MAX_LIMIT}) to see more.`
            });
        }
        return { content };
    }
};
