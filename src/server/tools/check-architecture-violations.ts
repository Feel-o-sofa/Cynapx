/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import { ToolDeps } from '../tool-dispatcher.js';
import { ToolHandler, ToolResult } from './_types.js';
import { requireEngine } from './_utils.js';

/**
 * Violations of the project's declared architecture (`cynapx.architecture.json`,
 * or the older `arch-rules.json`). Without a declaration there is nothing to
 * violate: the built-in policies only guess layers from paths and names, and
 * on leveldb they reported `util → data` "violations" in a codebase that
 * declares no such rule. So an undeclared project is told that first, and
 * the heuristic check runs only when asked for (`include_heuristic: true`).
 */
export const checkArchitectureViolationsHandler: ToolHandler = {
    async execute(args: any, deps: ToolDeps): Promise<ToolResult> {
        const ctx = deps.getContext();
        if (!ctx) {
            return { content: [{ type: 'text', text: 'Error: No active project. Run initialize_project first.' }], isError: true };
        }
        const archEngine = requireEngine(ctx, 'archEngine');
        const declared = archEngine.getIntent() !== null || archEngine.hasCustomRules;
        const includeHeuristic = args?.include_heuristic === true;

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

        const violations = await archEngine.checkViolations();
        const payload: Record<string, unknown> = { declared, violations, customRulesLoaded: archEngine.hasCustomRules };
        if (!declared) {
            payload.heuristic = true;
            payload.note = 'No architecture is declared: these come from layers inferred from paths and names, not from declared rules.';
        }
        return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
    }
};
