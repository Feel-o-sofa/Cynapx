import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseManager } from '../src/db/database';
import { NodeRepository } from '../src/db/node-repository';
import { EdgeRepository } from '../src/db/edge-repository';
import { GraphEngine } from '../src/graph/graph-engine';
import { executeTool, ToolDeps } from '../src/server/tool-dispatcher';
import { MarkdownParser } from '../src/indexer/markdown-parser';
import { DependencyParser } from '../src/indexer/dependency-parser';
import { TreeSitterParser } from '../src/indexer/tree-sitter-parser';
import { RemediationEngine } from '../src/graph/remediation-engine';
import { toCanonical } from '../src/utils/paths';

function makeHarness() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-g12-'));
    const dbManager = new DatabaseManager(path.join(dir, 'index.db'));
    const nodeRepo = new NodeRepository(dbManager.getDb());
    const edgeRepo = new EdgeRepository(dbManager.getDb());
    const graphEngine = new GraphEngine(nodeRepo, edgeRepo);

    const deps: ToolDeps = {
        getContext: () => ({
            dbManager,
            graphEngine,
            projectPath: dir,
        }) as any,
        remediationEngine: {} as any,
        initializeProject: async () => {},
        purgeIndex: async () => {},
        reTagProject: async () => ({ nodesTagged: 0, totalTags: 0 }),
        waitUntilReady: async () => {},
        isTerminal: () => false,
        getTerminalCoordinator: () => null,
    } as any;

    const addNode = (
        qname: string,
        filePath: string,
        symbolType: 'file' | 'function' | 'class' | 'section' = 'function',
        extra: Partial<Parameters<NodeRepository['createNode']>[0]> = {}
    ) => nodeRepo.createNode({
        qualified_name: qname,
        symbol_type: symbolType,
        language: 'python',
        file_path: filePath,
        start_line: 1,
        end_line: 10,
        visibility: 'public',
        is_generated: false,
        last_updated_commit: 'abc1234',
        version: 1,
        ...extra,
    });

    const addEdge = (fromId: number, toId: number, edgeType: 'calls' | 'tests' | 'depends_on' | 'contains') => {
        edgeRepo.createEdge({ from_id: fromId, to_id: toId, edge_type: edgeType, dynamic: false, call_site_line: 5 });
    };

    const dispose = () => {
        dbManager.dispose();
        fs.rmSync(dir, { recursive: true, force: true });
    };

    return { dir, dbManager, nodeRepo, edgeRepo, graphEngine, deps, addNode, addEdge, dispose };
}

describe('G12 Item 1: get_related_tests includes test-file callers separately from tests edges', () => {
    let h: ReturnType<typeof makeHarness>;
    beforeEach(() => { h = makeHarness(); });
    afterEach(() => { h.dispose(); });

    it('reports test-file callers in calling_tests, excludes prod callers, and keeps tests-edge matches in tests', async () => {
        const prodFile = path.join(h.dir, 'server', 'app', 'services', 'llm.py');
        const prodCanon = toCanonical(prodFile);
        const targetId = h.addNode(`${prodCanon}#llmservice.translate`, prodFile);
        const prodFileId = h.addNode(prodCanon, prodFile, 'file');

        const prodCallerFile = path.join(h.dir, 'server', 'app', 'routers', 'translate.py');
        const prodCallerId = h.addNode(`${toCanonical(prodCallerFile)}#translate`, prodCallerFile);

        const pyTestFile = path.join(h.dir, 'server', 'tests', 'test_llm.py');
        const pyTestFnQname = `${toCanonical(pyTestFile)}#test_translate_plain`;
        const pyTestFnId = h.addNode(pyTestFnQname, pyTestFile);

        const directTestFile = path.join(h.dir, 'server', 'tests', 'llm.test.ts');
        const directTestQname = toCanonical(directTestFile);
        const directTestId = h.addNode(directTestQname, directTestFile, 'file');

        h.addEdge(prodCallerId, targetId, 'calls');
        h.addEdge(pyTestFnId, targetId, 'calls');
        h.addEdge(directTestId, prodFileId, 'tests');

        const res = await executeTool('get_related_tests', { qualified_name: `${prodCanon}#llmservice.translate` }, h.deps);
        expect(res.isError).toBeUndefined();
        const parsed = JSON.parse(res.content[0].text);
        expect(parsed.tests).toEqual([directTestQname]);
        expect(parsed.calling_tests).toEqual([pyTestFnQname]);
    });
});

describe('G12 Item 2: get_recent_changes cap and non-ASCII Markdown slugs with annotation continuity', () => {
    let h: ReturnType<typeof makeHarness>;
    beforeEach(() => { h = makeHarness(); });
    afterEach(() => { h.dispose(); });

    it('caps per-commit symbols in get_recent_changes and reports total count', async () => {
        const file = path.join(h.dir, 'big.py');
        const canon = toCanonical(file);
        const history = [{ hash: '1234567890abcdef', message: 'big refactor', author: 'dev', date: new Date().toISOString() }];
        for (let i = 0; i < 30; i++) {
            h.addNode(`${canon}#fn_${i}`, file, 'function', { history });
        }

        const res = await executeTool('get_recent_changes', {}, h.deps);
        expect(res.isError).toBeUndefined();
        const text = res.content[0].text;
        expect(text).toContain('... and 10 more (30 total)');
        expect(text).toContain('#fn_0');
        expect(text).toContain('#fn_19');
        expect(text).not.toContain('#fn_20');
    });

    it('preserves non-ASCII characters in Markdown section slugs and falls back for punctuation-only headings', async () => {
        const mdPath = path.join(h.dir, 'plan.md');
        fs.writeFileSync(mdPath, '# 다음 세션 — 후보 작업\n내용\n\n## 번역 모델 A/B (2026-06-03)\n결과\n\n## ---\n구분선\n', 'utf8');
        const parser = new MarkdownParser();
        const delta = await parser.parse(mdPath, 'abc', 1);
        const sections = delta.nodes.filter(n => n.symbol_type === 'section');
        const canon = toCanonical(mdPath);
        expect(sections.map(s => s.qualified_name)).toEqual([
            `${canon}#다음-세션-후보-작업`,
            `${canon}#번역-모델-a-b-2026-06-03`,
            `${canon}#section-7`,
        ]);
    });

    it('keeps legacy ASCII-slug annotations visible in get_annotations and get_symbol_details after Unicode slug upgrade', async () => {
        const mdPath = path.join(h.dir, 'plan.md');
        fs.writeFileSync(mdPath, '## 번역 모델 A/B (2026-06-03)\n결과\n', 'utf8');
        const canon = toCanonical(mdPath);
        const newQname = `${canon}#번역-모델-a-b-2026-06-03`;
        const legacyQname = `${canon}#a-b-2026-06-03`;

        h.addNode(newQname, mdPath, 'section', {
            language: 'markdown',
            signature: '번역 모델 A/B (2026-06-03)',
        });
        h.dbManager.getDb().prepare(
            'INSERT INTO annotations (node_qname, kind, body, author, created_at) VALUES (?, ?, ?, ?, ?)'
        ).run(legacyQname, 'decision', 'Keep gemma as default', 'agent', Math.floor(Date.now() / 1000));

        const annRes = await executeTool('get_annotations', { qualified_name: newQname }, h.deps);
        expect(annRes.isError).toBeUndefined();
        expect(annRes.content[0].text).toContain('Keep gemma as default');

        const detRes = await executeTool('get_symbol_details', { qualified_name: newQname, include_source: false }, h.deps);
        expect(detRes.isError).toBeUndefined();
        expect(detRes.content[0].text).toContain('Keep gemma as default');
    });
});

describe('G12 Item 2b: an annotation under an ambiguous old heading slug is not shown on either heading', () => {
    it('shows it on neither of two headings that had the same ASCII slug', async () => {
        const h = makeHarness();
        try {
            const mdPath = path.join(h.dir, 'plan.md');
            fs.writeFileSync(mdPath, '## Café menu\na\n## Cafè menu\nb\n', 'utf8');
            const canon = toCanonical(mdPath);
            const one = `${canon}#café-menu`;
            const two = `${canon}#cafè-menu`;
            h.addNode(one, mdPath, 'section', { language: 'markdown', signature: 'Café menu' });
            h.addNode(two, mdPath, 'section', { language: 'markdown', signature: 'Cafè menu' });
            h.dbManager.getDb().prepare('INSERT INTO annotations (node_qname, kind, body, author, created_at) VALUES (?, ?, ?, ?, ?)')
                .run(`${canon}#caf-menu`, 'decision', 'Which one?', 'agent', Math.floor(Date.now() / 1000));
            for (const q of [one, two]) {
                expect((await executeTool('get_annotations', { qualified_name: q }, h.deps)).content[0].text).not.toContain('Which one?');
                expect((await executeTool('get_symbol_details', { qualified_name: q, include_source: false }, h.deps)).content[0].text).not.toContain('Which one?');
            }
        } finally {
            h.dispose();
        }
    });
});

describe('G12 Item 3: check_architecture_violations returns compact nodes compatible with get_remediation_strategy', () => {
    it('omits history/checksum/version from violation nodes while preserving fields needed by RemediationEngine', async () => {
        const fakeViolation = {
            source: {
                id: 1,
                qualified_name: 'c:/p/src/big.ts#god',
                symbol_type: 'class',
                language: 'typescript',
                file_path: 'c:/p/src/big.ts',
                start_line: 10,
                end_line: 700,
                visibility: 'public',
                is_generated: false,
                last_updated_commit: 'abc1234',
                version: 12345,
                checksum: 'deadbeef',
                loc: 690,
                cyclomatic: 42,
                tags: ['layer:core'],
                history: [{ hash: 'abc', message: 'm', author: 'a', date: '2026-01-01' }],
            },
            target: {
                id: 2,
                qualified_name: 'c:/p/src/other.ts#helper',
                symbol_type: 'function',
                language: 'typescript',
                file_path: 'c:/p/src/other.ts',
                start_line: 1,
                end_line: 20,
                visibility: 'public',
                is_generated: false,
                last_updated_commit: 'abc1234',
                version: 12345,
                checksum: 'cafebabe',
                loc: 20,
                cyclomatic: 2,
                tags: ['layer:util'],
                history: [{ hash: 'abc', message: 'm', author: 'a', date: '2026-01-01' }],
            },
            edge: { from_id: 1, to_id: 2, edge_type: 'calls', dynamic: false },
            policyId: 'custom:no-util',
            description: 'Custom violation',
        };
        const deps: ToolDeps = {
            getContext: () => ({
                archEngine: {
                    getIntent: () => ({ layers: [], rules: [], responsibilities: {} }),
                    hasCustomRules: true,
                    loadErrors: [],
                    unmatchedRules: () => [],
                    checkViolations: async () => [fakeViolation],
                },
            }) as any,
            remediationEngine: new RemediationEngine(),
            initializeProject: async () => {},
            purgeIndex: async () => {},
            reTagProject: async () => ({ nodesTagged: 0, totalTags: 0 }),
            waitUntilReady: async () => {},
            isTerminal: () => false,
            getTerminalCoordinator: () => null,
        } as any;

        const res = await executeTool('check_architecture_violations', {}, deps);
        expect(res.isError).toBeUndefined();
        const parsed = JSON.parse(res.content[0].text);
        const v = parsed.violations[0];
        expect(v.source.history).toBeUndefined();
        expect(v.source.checksum).toBeUndefined();
        expect(v.source.version).toBeUndefined();
        expect(v.source.qualified_name).toBe('c:/p/src/big.ts#god');
        expect(v.source.cyclomatic).toBe(42);
        expect(v.source.loc).toBe(690);

        // Passing the compact violation directly to get_remediation_strategy still triggers God Object SRP rule
        const rem = await executeTool('get_remediation_strategy', { violation: v }, deps);
        expect(rem.isError).toBeUndefined();
        const recipe = JSON.parse(rem.content[0].text);
        expect(recipe.strategy).toContain('SRP');
    });
});

describe('G12 Item 4: Symbol not found returns up to 5 candidates without auto-selecting', () => {
    let h: ReturnType<typeof makeHarness>;
    beforeEach(() => { h = makeHarness(); });
    afterEach(() => { h.dispose(); });

    it('does not auto-select when exactly 1 candidate matches; returns error with candidate', async () => {
        const file = path.join(h.dir, 'server', 'llm.py');
        const qname = `${toCanonical(file)}#llmservice.translate`;
        h.addNode(qname, file);

        const res = await executeTool('get_symbol_details', { qualified_name: 'LLMService.translate' }, h.deps);
        expect(res.isError).toBe(true);
        expect(res.content[0].text).toContain('Symbol not found: LLMService.translate.');
        expect(res.content[0].text).toContain(`- ${qname}`);
    });

    it('caps suggested candidates at 5 and suggests search_symbols when none match', async () => {
        const file = path.join(h.dir, 'server', 'handlers.py');
        const canon = toCanonical(file);
        for (let i = 0; i < 8; i++) {
            h.addNode(`${canon}#handle_request_${i}`, file);
        }

        const many = await executeTool('get_callers', { qualified_name: 'handle_request' }, h.deps);
        expect(many.isError).toBe(true);
        const bullets = many.content[0].text.split('\n').filter(l => l.startsWith('- '));
        expect(bullets.length).toBe(5);

        const none = await executeTool('analyze_impact', { qualified_name: 'completely_missing_xyz_999' }, h.deps);
        expect(none.isError).toBe(true);
        expect(none.content[0].text).toContain('search_symbols');
    });
});

describe('G12 Item 5: Python PEP 257 docstring extraction', () => {
    let dir: string;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-g12-py-')); });
    afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

    it('extracts Python body docstring over preceding divider comment and ignores divider-only comments', async () => {
        const pyPath = path.join(dir, 'llm.py');
        fs.writeFileSync(pyPath, [
            'class LLMService:',
            '    # ------------------------------------------------------------------',
            '    async def translate(self, text: str) -> str:',
            '        """Translate a single text string."""',
            '        return text',
            '',
            '    # ==================================================================',
            '    def divider_only(self):',
            '        return 1',
            '',
            '    # Helpful fallback comment',
            '    def comment_only(self):',
            '        return 2',
            '',
        ].join('\n'), 'utf8');

        const parser = new TreeSitterParser();
        const delta = await parser.parse(pyPath, 'abc', 1);
        const byName = (suffix: string) => delta.nodes.find(n => n.qualified_name.toLowerCase().endsWith(suffix));

        expect(byName('#llmservice.translate')?.docstring).toBe('Translate a single text string.');
        expect(byName('#llmservice.divider_only')?.docstring).toBeUndefined();
        expect(byName('#llmservice.comment_only')?.docstring).toBe('Helpful fallback comment');
    });

    it('leaves non-Python leading comment docstrings unchanged', async () => {
        const goPath = path.join(dir, 'util.go');
        fs.writeFileSync(goPath, 'package util\n\n// Greet returns a greeting.\nfunc Greet() string { return "hi" }\n', 'utf8');
        const parser = new TreeSitterParser();
        const delta = await parser.parse(goPath, 'abc', 1);
        const fn = delta.nodes.find(n => n.qualified_name.toLowerCase().endsWith('#greet'));
        expect(fn?.docstring).toBe('Greet returns a greeting.');
    });
});

describe('G12 Item 8: consistency fixes (canonical package.json qname, get_hotspots allowed metrics)', () => {
    let h: ReturnType<typeof makeHarness>;
    beforeEach(() => { h = makeHarness(); });
    afterEach(() => { h.dispose(); });

    it('normalizes package.json and requirements.txt file qnames and edge from_qnames with toCanonical', async () => {
        const pkgPath = path.join(h.dir, 'package.json');
        fs.writeFileSync(pkgPath, JSON.stringify({ dependencies: { express: '^4.0.0' } }), 'utf8');
        const parser = new DependencyParser();
        const delta = await parser.parse(pkgPath, 'abc', 1);
        const canon = toCanonical(pkgPath);
        const fileNode = delta.nodes.find(n => n.symbol_type === 'file');
        expect(fileNode?.qualified_name).toBe(canon);
        expect(delta.edges[0]?.from_qname).toBe(canon);
        expect(delta.edges[0]?.to_qname).toBe('package:express');
    });

    it('lists allowed metric values when get_hotspots is called without metric', async () => {
        const res = await executeTool('get_hotspots', {}, h.deps);
        expect(res.isError).toBe(true);
        expect(res.content[0].text).toContain('cyclomatic');
        expect(res.content[0].text).toContain('fan_in');
        expect(res.content[0].text).toContain('fan_out');
        expect(res.content[0].text).toContain('loc');
    });
});
