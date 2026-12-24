/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import { toCanonical } from '../../utils/paths.js';
import { isTestFilePath } from '../../indexer/languages/test-spec-helpers.js';
import { ToolDeps } from '../tool-dispatcher.js';
import { ToolHandler, ToolResult } from './_types.js';
import { jsonObjectLines, requireEngine, symbolNotFoundResult } from './_utils.js';

/** How far up the calls a test may be, and how many tests are listed of each kind (the nearest). */
const MAX_DEPTH = 8;
const MAX_LISTED = 30;

export const getRelatedTestsHandler: ToolHandler = {
    async execute(args: any, deps: ToolDeps): Promise<ToolResult> {
        const ctx = deps.getContext();
        if (!ctx) {
            return { content: [{ type: 'text', text: 'Error: No active project. Run initialize_project first.' }], isError: true };
        }
        if (typeof args.qualified_name !== 'string' || args.qualified_name.trim() === '') {
            return { isError: true, content: [{ type: 'text', text: 'Invalid argument: qualified_name must be a non-empty string.' }] };
        }
        const graphEngine = requireEngine(ctx, 'graphEngine');
        const node = graphEngine.getNodeByQualifiedName(args.qualified_name);
        if (!node) return symbolNotFoundResult(args.qualified_name, graphEngine);

        // 1. Direct tests edges pointing to this node
        const directTests = graphEngine.getIncomingEdges(node.id!)
            .filter(e => e.edge_type === 'tests')
            .map(e => graphEngine.getNodeById(e.from_id)?.qualified_name)
            .filter((q): q is string => q != null);

        // 2. File-level tests edges (test file → production file that contains this symbol)
        let fileTests: string[] = [];
        let fileQname: string | undefined;
        if (node.symbol_type !== 'file') {
            fileQname = toCanonical(node.file_path);
            const fileNode = graphEngine.getNodeByQualifiedName(fileQname);
            if (fileNode) {
                fileTests = graphEngine.getIncomingEdges(fileNode.id!)
                    .filter(e => e.edge_type === 'tests')
                    .map(e => graphEngine.getNodeById(e.from_id)?.qualified_name)
                    .filter((q): q is string => q != null);
            }
        }

        const allTests = [...new Set([...directTests, ...fileTests])];
        const testsEdgeSet = new Set(allTests);

        const db = graphEngine.nodeRepo.getDb();

        // 3. Test callers: functions/methods in test files that directly call this symbol,
        // kept separate from `tests`-edge links so callers know how each test was found.
        const testSpecFiles = new Set(
            (db.prepare('SELECT DISTINCT file_path FROM test_specs').all() as { file_path: string }[])
                .map(r => r.file_path)
        );
        const isTest = (file: string) => isTestFilePath(file) || testSpecFiles.has(file);
        const callingTests = [...new Set(
            graphEngine.getIncomingEdges(node.id!)
                .filter(e => e.edge_type === 'calls' || e.edge_type === 'dynamic_calls')
                .map(e => graphEngine.getNodeById(e.from_id))
                .filter((caller): caller is NonNullable<typeof caller> =>
                    caller != null
                    && !testsEdgeSet.has(caller.qualified_name)
                    && isTest(caller.file_path)
                )
                .map(caller => caller.qualified_name)
        )].sort();

        // 4. Tests that reach the symbol through other functions, the nearest first: a private
        // helper is seldom called by a test, but the tests of what uses it run it.
        const known = new Set([...allTests, ...callingTests, node.qualified_name]);
        const testsReaching = (dispatch: boolean) => isTest(node.file_path) ? [] : graphEngine.traverse(node.id!, 'BFS', { direction: 'incoming', edgeTypes: ['calls', 'dynamic_calls'], maxDepth: MAX_DEPTH, dispatch })
            .filter(r => !known.has(r.node.qualified_name) && isTest(r.node.file_path))
            .sort((a, b) => a.distance - b.distance || (a.node.qualified_name < b.node.qualified_name ? -1 : 1));
        const reaching = testsReaching(false);
        // Dozens of tests come in through one function: it is named once, with its tests.
        const indirect = new Map<string, { through?: string; distance: number; tests: string[] }>();
        for (const r of reaching.slice(0, MAX_LISTED)) {
            // The path starts at the symbol: the last step outside the tests is what the test calls.
            const steps = r.path.map(step => graphEngine.getNodeById(step.nodeId)).filter(n => n != null);
            const through = steps.filter(n => !isTest(n.file_path)).pop();
            const key = `${r.distance} ${through?.qualified_name}`;
            const group = indirect.get(key) ?? { through: through?.qualified_name, distance: r.distance, tests: [] };
            group.tests.push(r.node.qualified_name);
            indirect.set(key, group);
        }
        const fileOf = (qname: string) => graphEngine.getNodeByQualifiedName(qname)?.file_path;
        const testFiles = [...new Set([...allTests.map(fileOf), ...callingTests.map(fileOf), ...reaching.map(r => r.node.file_path)].filter((f): f is string => !!f))];

        // 5. Tests that call an interface or base method on the way: which implementation runs there
        // is not known, and there may be dozens. Files only, apart from the tests found for certain.
        for (const r of reaching) known.add(r.node.qualified_name);
        const possible = testsReaching(true);
        const possibleFiles = [...new Set(possible.map(r => r.node.file_path))].filter(f => !testFiles.includes(f));
        const interfaces = [...new Set(possible.filter(r => possibleFiles.includes(r.node.file_path)).flatMap(r => r.path)
            .filter(step => step.edge?.edge_type === 'overrides').map(step => graphEngine.getNodeById(step.nodeId)?.qualified_name))];

        // P7: behavioral contracts — the captured it()/test() specs and their
        // expect() assertions linked to this symbol (and to its file-level qname).
        const specs = db.prepare(
            'SELECT title, assertions, file_path, start_line FROM test_specs WHERE target_qname = ?'
        ).all(node.qualified_name) as { title: string; assertions: string; file_path: string; start_line: number }[];

        if (node.symbol_type !== 'file') {
            const fileSpecs = db.prepare(
                'SELECT title, assertions, file_path, start_line FROM test_specs WHERE target_qname = ?'
            ).all(fileQname ?? '') as { title: string; assertions: string; file_path: string; start_line: number }[];
            specs.push(...fileSpecs);
        }

        const allSpecs = specs.map(s => ({
            title: s.title,
            assertions: JSON.parse(s.assertions) as string[],
            location: `${s.file_path}:${s.start_line}`
        }));

        return { content: [{ type: "text", text: jsonObjectLines({
            tests: allTests,
            calling_tests: callingTests.slice(0, MAX_LISTED),
            ...(callingTests.length > MAX_LISTED ? { calling_tests_total: callingTests.length } : {}),
            indirect_tests: [...indirect.values()],
            ...(reaching.length > MAX_LISTED ? { indirect_tests_total: reaching.length } : {}),
            test_files: testFiles,
            ...(possibleFiles.length > 0 ? { possible_test_files: { through_interface: interfaces, files: possibleFiles } } : {}),
            specs: allSpecs
        }) }] };
    }
};
