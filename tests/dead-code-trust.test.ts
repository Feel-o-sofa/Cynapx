/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 *
 * What an agent may trust in find_dead_code: each cause of a wrong report found
 * on two real projects is fixed, and its opposite (real dead code) is still reported.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseManager } from '../src/db/database';
import { NodeRepository } from '../src/db/node-repository';
import { EdgeRepository } from '../src/db/edge-repository';
import { UpdatePipeline } from '../src/indexer/update-pipeline';
import { createDefaultParser } from '../src/indexer/default-parser';
import { GraphEngine } from '../src/graph/graph-engine';
import { OptimizationEngine } from '../src/graph/optimization-engine';
import { toCanonical } from '../src/utils/paths';

let root: string;
let manager: DatabaseManager;
let reported: string[];
let setAside: number;
let candidates: string[];

const files: Record<string, string> = {
    // a CI job is filed as a function by the YAML parser; nothing calls it
    '.github/workflows/ci.yml': 'name: CI\non: push\njobs:\n  build_everything:\n    runs-on: ubuntu-latest\n    steps:\n      - run: make\n',
    // a handler named only in a config file is referenced
    'config/handlers.yml': 'handler: referenced_by_config\n',
    'app/handlers.py': 'def referenced_by_config():\n    return 1\n\ndef dead_python_fn():\n    return 2\n\ndef _dead_private_py():\n    return 3\n',
    // handed over as a value, never called by name
    'app/exit.py': 'import atexit\n\ndef handed_over():\n    return 5\n\natexit.register(handed_over)\n',
    // only the docs mention it: still unused
    'README.md': '# Notes\n\nThe function `only_docs_mention_this` was once the entry point.\n',
    'app/old.py': 'def only_docs_mention_this():\n    return 4\n',
    // a .vue page calls it; the index has no parser for .vue
    'gui/lib/api.ts': 'export async function fetchFromPage() { return 1; }\nexport async function neverCalledAnywhere() { return 2; }\n',
    'gui/page.vue': '<script>\nimport { fetchFromPage } from "./lib/api";\nfetchFromPage();\n</script>\n',
    // known unused functions of other kinds
    'src/lib.ts': [
        'export function unusedExportedTs() { return 1; }',
        'export class Box {',
        '  private hiddenUnusedTs() { return 2; }',
        '  public openUnusedTs() { return 3; }',
        '  public usedTs() { return 4; }',
        '}',
        'export function callsBox() { return new Box().usedTs(); }',
        '',
    ].join('\n'),
    // typed object literals are used through their type
    'src/descriptors.ts': [
        'export interface Plugin { reachedThroughType(): void; viaSatisfies(): void; viaAs(): void; }',
        'export const typed: Plugin = { reachedThroughType() {}, viaSatisfies() {}, viaAs() {} };',
        'export const sat = { viaSatisfies() {} } satisfies Plugin;',
        'export const asserted = { viaAs() {} } as Plugin;',
        'export const untyped = { orphanOfUntypedLiteral() {} };',
        'export const frozen = { orphanOfConstLiteral() {} } as const;',
        'export function runPlugin(p: Plugin) { p.reachedThroughType(); }',
        '',
    ].join('\n'),
    'src/main.go': 'package main\n\nfunc unusedGoFunc() int { return 1 }\n\nfunc main() {}\n',
    'src/Util.java': 'public class Util {\n    private void hiddenUnusedJava() {}\n    public void openUnusedJava() {}\n}\n',
    'src/lib.rs': 'fn unused_rust_fn() -> i32 { 1 }\n',
    'src/extra.py': 'class Tool:\n    def unused_py_method(self):\n        return 1\n\n    def used_py_method(self):\n        return 2\n\ndef make():\n    return Tool().used_py_method()\n',
};

beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-dead-trust-'));
    for (const [rel, text] of Object.entries(files)) {
        const full = path.join(root, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, text);
    }
    // an anonymous default export, as vitest's globalSetup uses
    fs.writeFileSync(path.join(root, 'src', 'setup.ts'), 'export default function () { return 1; }\n');
    manager = new DatabaseManager(':memory:');
    const db = manager.getDb();
    const nodeRepo = new NodeRepository(db);
    const edgeRepo = new EdgeRepository(db);
    const pipeline = new UpdatePipeline(db, nodeRepo, edgeRepo, createDefaultParser());
    (pipeline as any).embeddingManager = { refreshAll: async () => {}, isAvailable: false };
    const all = Object.keys(files).concat('src/setup.ts')
        .filter(rel => !rel.endsWith('.vue')) // the index has no parser for .vue: that is the point of the test
        .map(rel => path.join(root, rel));
    await pipeline.processBatch(all.map(file_path => ({ event: 'ADD' as const, file_path, commit: 'c' })), 1);
    const report = await new OptimizationEngine(new GraphEngine(nodeRepo, edgeRepo), root).findDeadCode();
    const prefix = toCanonical(root) + '/';
    reported = [...report.high, ...report.medium, ...report.low].map(n => n.qualified_name.slice(prefix.length));
    setAside = report.summary.referencedByName;
    candidates = (['high', 'medium', 'low'] as const).flatMap(tier => nodeRepo.findDeadCodeCandidates(tier)).map(n => n.qualified_name.slice(prefix.length));
});

afterAll(() => {
    manager.dispose();
    fs.rmSync(root, { recursive: true, force: true });
});

describe('find_dead_code: wrong reports that are fixed', () => {
    it('does not report a CI job from a YAML file; still reports a dead Python function', () => {
        expect(reported.filter(q => q.startsWith('.github/'))).toEqual([]);
        expect(reported).toContain('app/handlers.py#dead_python_fn');
    });

    it('does not report an anonymous default export; still reports a named unused function', () => {
        expect(reported.filter(q => q.startsWith('src/setup.ts'))).toEqual([]);
        expect(reported).toContain('src/lib.ts#unusedexportedts');
    });

    it('counts a call from a source file the index cannot parse (.vue); still reports what no file calls', () => {
        expect(reported).not.toContain('gui/lib/api.ts#fetchfrompage');
        expect(reported).toContain('gui/lib/api.ts#nevercalledanywhere');
    });

    it('does not let the docs hide dead code; a config entry still counts as a reference', () => {
        expect(reported).toContain('app/old.py#only_docs_mention_this');
        expect(reported).not.toContain('app/handlers.py#referenced_by_config');
        expect(setAside).toBeGreaterThanOrEqual(1);
    });
});

describe('find_dead_code: a function handed over as a value', () => {
    it('is used, and does not wait for its name to be found in the text', () => {
        expect(candidates).not.toContain('app/exit.py#handed_over');
        expect(candidates).toContain('app/handlers.py#referenced_by_config');
    });
});

describe('find_dead_code: real dead code is found', () => {
    it.each([
        'src/lib.ts#box.hiddenunusedts',
        'src/lib.ts#box.openunusedts',
        'src/main.go#unusedgofunc',
        'src/Util.java#util.hiddenunusedjava',
        'src/Util.java#util.openunusedjava',
        'src/lib.rs#unused_rust_fn',
        'src/extra.py#tool.unused_py_method',
        'app/handlers.py#_dead_private_py',
    ].map(q => q.toLowerCase().startsWith('src/util.java') ? q : q))('reports %s', (q) => {
        const lower = reported.map(r => r.toLowerCase());
        expect(lower).toContain(q.toLowerCase());
    });

    it('does not report what is called', () => {
        expect(reported).not.toContain('src/lib.ts#box.usedts');
        expect(reported).not.toContain('src/extra.py#tool.used_py_method');
    });
});

describe('find_dead_code: members of a typed object literal', () => {
    it('does not report members of a literal typed by annotation, satisfies or as', () => {
        expect(reported.filter(q => /^src\/descriptors\.ts#(typed|sat|asserted)\./.test(q))).toEqual([]);
    });

    it('still reports members of an untyped literal and of an `as const` literal', () => {
        expect(reported).toContain('src/descriptors.ts#untyped.orphanofuntypedliteral');
        expect(reported).toContain('src/descriptors.ts#frozen.orphanofconstliteral');
    });

    it('keeps typed plain data out of the index', async () => {
        const file = path.join(root, 'src/settings.ts');
        fs.writeFileSync(file, 'interface S { port: number }\nexport const settings: S = { port: 1 };\nexport const hooks: { S: S } & S = { S: settings, port: 2 };\n');
        const delta = await createDefaultParser().parse(file, 'c', 1);
        expect(delta.nodes.filter(n => n.symbol_type === 'class')).toEqual([]);
        expect(delta.edges.filter(e => e.edge_type === 'implements')).toEqual([]);
        fs.rmSync(file);
    });

    it('lets callers of the interface method reach the literal member', () => {
        const db = manager.getDb();
        const repo = new NodeRepository(db);
        const engine = new GraphEngine(repo, new EdgeRepository(db));
        const member = repo.getNodeByQualifiedName(toCanonical(path.join(root, 'src/descriptors.ts')) + '#typed.reachedthroughtype');
        expect(member).toBeTruthy();
        const callers = engine.traverse(member!.id!, 'BFS', { direction: 'incoming', dispatch: true, edgeType: 'calls' }).map(r => r.node.qualified_name.split('#')[1]);
        expect(callers).toContain('runplugin');
    });
});

describe('find_dead_code answer text', () => {
    it('says what each tier means and what was not judged', async () => {
        const { findDeadCodeHandler } = await import('../src/server/tools/find-dead-code');
        const summary = { totalSymbols: 3, highConfidenceDead: 0, mediumConfidenceDead: 0, lowConfidenceDead: 0, deadSymbols: 0, notAnalyzed: 1, referencedByName: 2, optimizationPotential: '0.00%' };
        const ctx: any = { optEngine: { findDeadCode: async () => ({ high: [], medium: [], low: [], summary }) } };
        const result = await findDeadCodeHandler.execute({}, { getContext: () => ctx } as any);
        const text = result.content.map((c: any) => c.text).join('\n');
        for (const part of ['HIGH confidence (private)', 'MEDIUM confidence', 'LOW confidence (public', 'Not analyzed', 'Not judged', 'same name hide each other', 'Markdown does not count']) {
            expect(text).toContain(part);
        }
    });
});
