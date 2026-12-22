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
