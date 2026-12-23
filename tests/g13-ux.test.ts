import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseManager } from '../src/db/database';
import { NodeRepository } from '../src/db/node-repository';
import { EdgeRepository } from '../src/db/edge-repository';
import { GraphEngine } from '../src/graph/graph-engine';
import { executeTool, ToolDeps } from '../src/server/tool-dispatcher';
import { StructuralTagger } from '../src/indexer/structural-tagger';
import { UpdatePipeline } from '../src/indexer/update-pipeline';
import { createDefaultParser } from '../src/indexer/default-parser';
import { toCanonical } from '../src/utils/paths';

describe('G13 Item 7: get_callees file-node hint', () => {
    let dir: string;
    let dbManager: DatabaseManager;
    let nodeRepo: NodeRepository;
    let deps: ToolDeps;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-g13-'));
        dbManager = new DatabaseManager(path.join(dir, 'index.db'));
        nodeRepo = new NodeRepository(dbManager.getDb());
        const edgeRepo = new EdgeRepository(dbManager.getDb());
        const graphEngine = new GraphEngine(nodeRepo, edgeRepo);
        deps = {
            getContext: () => ({ dbManager, graphEngine, projectPath: dir }) as any,
            remediationEngine: {} as any,
            initializeProject: async () => {},
            purgeIndex: async () => {},
            reTagProject: async () => ({ nodesTagged: 0, totalTags: 0 }),
            waitUntilReady: async () => {},
            isTerminal: () => false,
            getTerminalCoordinator: () => null,
        } as any;
    });

    afterEach(() => {
        dbManager.dispose();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('adds a second-block hint when get_callees is called on a file node with no direct calls', async () => {
        const filePath = path.join(dir, 'gui', 'src', 'pages', 'ImagePage.tsx');
        const fileQname = toCanonical(filePath);
        nodeRepo.createNode({
            qualified_name: fileQname,
            symbol_type: 'file',
            language: 'typescript',
            file_path: filePath,
            start_line: 1,
            end_line: 50,
            visibility: 'public',
            is_generated: false,
            last_updated_commit: 'abc',
            version: 1,
        });
        nodeRepo.createNode({
            qualified_name: `${fileQname}#imagepage`,
            symbol_type: 'function',
            language: 'typescript',
            file_path: filePath,
            start_line: 5,
            end_line: 45,
            visibility: 'public',
            is_generated: false,
            last_updated_commit: 'abc',
            version: 1,
        });

        const fileRes = await executeTool('get_callees', { qualified_name: fileQname }, deps);
        expect(fileRes.isError).toBeUndefined();
        expect(JSON.parse(fileRes.content[0].text)).toEqual([]);
        expect(fileRes.content).toHaveLength(2);
        expect(fileRes.content[1].text).toContain('file node');
        expect(fileRes.content[1].text).toContain('search_symbols');

        // Function node with no callees gets no extra hint block
        const fnRes = await executeTool('get_callees', { qualified_name: `${fileQname}#imagepage` }, deps);
        expect(fnRes.isError).toBeUndefined();
        expect(JSON.parse(fnRes.content[0].text)).toEqual([]);
        expect(fnRes.content).toHaveLength(1);
    });
});

describe('G13 (A): get_project_overview layout, inferred layers, README priority, and test-file exclusion', () => {
    let dir: string;
    let dbManager: DatabaseManager;
    let nodeRepo: NodeRepository;
    let deps: ToolDeps;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-g13a-'));
        dbManager = new DatabaseManager(path.join(dir, 'index.db'));
        nodeRepo = new NodeRepository(dbManager.getDb());
        const edgeRepo = new EdgeRepository(dbManager.getDb());
        const graphEngine = new GraphEngine(nodeRepo, edgeRepo);
        deps = {
            getContext: () => ({ dbManager, graphEngine, projectPath: dir }) as any,
            remediationEngine: {} as any,
            initializeProject: async () => {},
            purgeIndex: async () => {},
            reTagProject: async () => ({ nodesTagged: 0, totalTags: 0 }),
            waitUntilReady: async () => {},
            isTerminal: () => false,
            getTerminalCoordinator: () => null,
        } as any;
    });

    afterEach(() => {
        dbManager.dispose();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('shows Directory Layout (depth <= 2), labels inferred layers, excludes test hotspots, and prioritizes README', async () => {
        const prodFile = path.join(dir, 'server', 'app', 'services', 'llm.py');
        const prodCanon = toCanonical(prodFile);
        nodeRepo.createNode({
            qualified_name: prodCanon,
            symbol_type: 'file',
            language: 'python',
            file_path: prodFile,
            start_line: 1,
            end_line: 50,
            visibility: 'public',
            is_generated: false,
            last_updated_commit: 'abc',
            version: 1,
            tags: ['layer:core'],
        });
        nodeRepo.createNode({
            qualified_name: `${prodCanon}#translate`,
            symbol_type: 'function',
            language: 'python',
            file_path: prodFile,
            start_line: 5,
            end_line: 20,
            visibility: 'public',
            is_generated: false,
            last_updated_commit: 'abc',
            version: 1,
            fan_in: 12,
            tags: ['layer:core'],
        });

        const testFile = path.join(dir, 'server', 'tests', 'test_config.py');
        const testCanon = toCanonical(testFile);
        nodeRepo.createNode({
            qualified_name: `${testCanon}#_isolate`,
            symbol_type: 'function',
            language: 'python',
            file_path: testFile,
            start_line: 1,
            end_line: 10,
            visibility: 'public',
            is_generated: false,
            last_updated_commit: 'abc',
            version: 1,
            fan_in: 25,
        });

        // Alphabetically earlier agent_docs vs README.md
        const logMd = path.join(dir, 'agent_docs', 'plan.md');
        nodeRepo.createNode({
            qualified_name: `${toCanonical(logMd)}#old-log`,
            symbol_type: 'section',
            language: 'markdown',
            file_path: logMd,
            start_line: 1,
            end_line: 10,
            visibility: 'public',
            is_generated: false,
            last_updated_commit: 'abc',
            version: 1,
            signature: 'Old Session Log',
            docstring: 'Session notes',
        });
        const readmeMd = path.join(dir, 'README.md');
        nodeRepo.createNode({
            qualified_name: `${toCanonical(readmeMd)}#intro`,
            symbol_type: 'section',
            language: 'markdown',
            file_path: readmeMd,
            start_line: 1,
            end_line: 10,
            visibility: 'public',
            is_generated: false,
            last_updated_commit: 'abc',
            version: 1,
            signature: 'Project Intro',
            docstring: 'Word '.repeat(60),
        });

        const res = await executeTool('get_project_overview', {}, deps);
        expect(res.isError).toBeUndefined();
        const text = res.content[0].text;

        expect(text).toContain('## Directory Layout');
        expect(text).toContain('`server/app/` — 1 files, 1 symbols');
        expect(text).toContain('## Architecture Layers (inferred)');
        expect(text).toContain('#translate');
        expect(text).not.toContain('#_isolate');
        // README comes before agent_docs and includes relative path + ellipsis
        const readmeIdx = text.indexOf('### Project Intro (`README.md`)');
        const logIdx = text.indexOf('### Old Session Log (`agent_docs/plan.md`)');
        expect(readmeIdx).toBeGreaterThan(-1);
        expect(logIdx).toBeGreaterThan(readmeIdx);
        expect(text).toContain('…');
    });

    it('finds production hotspots even when more than 32 test symbols have higher fan_in', async () => {
        const testFile = path.join(dir, 'tests', 'helpers.test.ts');
        const testCanon = toCanonical(testFile);
        for (let i = 0; i < 40; i++) {
            nodeRepo.createNode({
                qualified_name: `${testCanon}#testHelper${i}`,
                symbol_type: 'function',
                language: 'typescript',
                file_path: testFile,
                start_line: i + 1,
                end_line: i + 2,
                visibility: 'public',
                is_generated: false,
                last_updated_commit: 'abc',
                version: 1,
                fan_in: 100 + i,
            });
        }
        const prodFile = path.join(dir, 'src', 'core', 'engine.ts');
        const prodCanon = toCanonical(prodFile);
        nodeRepo.createNode({
            qualified_name: `${prodCanon}#runEngine`,
            symbol_type: 'function',
            language: 'typescript',
            file_path: prodFile,
            start_line: 1,
            end_line: 20,
            visibility: 'public',
            is_generated: false,
            last_updated_commit: 'abc',
            version: 1,
            fan_in: 5,
        });

        const res = await executeTool('get_project_overview', {}, deps);
        expect(res.isError).toBeUndefined();
        const text = res.content[0].text;
        expect(text).toContain('## Most-Referenced Symbols');
        expect(text).toContain('#runEngine');
        expect(text).not.toContain('#testHelper');
    });
});

describe('G13 (B): StructuralTagger relative deepest-dir layer tagging and re_tag_project parity', () => {
    it('uses projectRoot-relative path only, deepest directory wins, and assigns no layer tag to test files', () => {
        // Parent folder outside projectRoot is named "server" — must not leak layer:api
        const projectRoot = path.join(os.tmpdir(), 'server', 'my-app');
        const makeNode = (rel: string, oldTags?: string[]) => ({
            qualified_name: `${toCanonical(path.join(projectRoot, rel))}#fn`,
            symbol_type: 'function' as const,
            language: 'python',
            file_path: path.join(projectRoot, rel),
            start_line: 1,
            end_line: 10,
            visibility: 'public' as const,
            is_generated: false,
            last_updated_commit: 'abc',
            version: 1,
            tags: oldTags,
        });

        expect(StructuralTagger.tagNode(makeNode('src/plain/app.py'), projectRoot).filter(t => t.startsWith('layer:'))).toEqual([]);
        expect(StructuralTagger.tagNode(makeNode('server/app/config.py', ['layer:api']), projectRoot).filter(t => t.startsWith('layer:'))).toEqual([]);
        expect(StructuralTagger.tagNode(makeNode('server/run.py'), projectRoot).filter(t => t.startsWith('layer:'))).toEqual([]);
        expect(StructuralTagger.tagNode(makeNode('api/app/config.py'), projectRoot).filter(t => t.startsWith('layer:'))).toEqual([]);
        expect(StructuralTagger.tagNode(makeNode('src/server/mcp-server.ts'), projectRoot).filter(t => t.startsWith('layer:'))).toEqual(['layer:api']);
        expect(StructuralTagger.tagNode(makeNode('src/api/routes.ts'), projectRoot).filter(t => t.startsWith('layer:'))).toEqual(['layer:api']);
        expect(StructuralTagger.tagNode(makeNode('server/app/services/llm.py'), projectRoot).filter(t => t.startsWith('layer:'))).toEqual(['layer:core']);
        expect(StructuralTagger.tagNode(makeNode('server/app/routers/translate.py'), projectRoot).filter(t => t.startsWith('layer:'))).toEqual(['layer:api']);
        expect(StructuralTagger.tagNode(makeNode('server/tests/test_config.py', ['layer:api']), projectRoot).filter(t => t.startsWith('layer:'))).toEqual([]);
        expect(StructuralTagger.tagNode(makeNode('src/server/foo.test.ts', ['layer:api']), projectRoot).filter(t => t.startsWith('layer:'))).toEqual([]);
        expect(StructuralTagger.tagNode(makeNode('tests/setup/helper.ts', ['layer:api']), projectRoot).filter(t => t.startsWith('layer:'))).toEqual([]);

        // Object.prototype keys like "constructor" or "toString" must never leak as tags
        const ctorTags = StructuralTagger.tagNode(makeNode('src/constructor/a.ts'), projectRoot);
        expect(ctorTags.every(t => typeof t === 'string')).toBe(true);
        expect(ctorTags.filter(t => t.startsWith('layer:'))).toEqual([]);
        const toStrTags = StructuralTagger.tagNode(makeNode('src/toString/b.ts'), projectRoot);
        expect(toStrTags.every(t => typeof t === 'string')).toBe(true);
        expect(toStrTags.filter(t => t.startsWith('layer:'))).toEqual([]);
    });

    it('produces identical tags between incremental update (applyDelta) and re_tag_project (reTagAll)', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-g13-retag-'));
        const dbManager = new DatabaseManager(path.join(dir, 'index.db'));
        try {
            const db = dbManager.getDb();
            const nodeRepo = new NodeRepository(db);
            const edgeRepo = new EdgeRepository(db);
            const parser = createDefaultParser();
            const pipeline = new UpdatePipeline(db, nodeRepo, edgeRepo, parser, undefined, undefined, undefined, dir);

            const svcDir = path.join(dir, 'server', 'app', 'services');
            const testDir = path.join(dir, 'server', 'tests');
            fs.mkdirSync(svcDir, { recursive: true });
            fs.mkdirSync(testDir, { recursive: true });

            const svcFile = path.join(svcDir, 'llm.py');
            const testFile = path.join(testDir, 'test_llm.py');
            fs.writeFileSync(svcFile, 'class LLMService:\n    def translate(self):\n        return 1\n', 'utf8');
            fs.writeFileSync(testFile, 'def test_translate():\n    assert True\n', 'utf8');

            const svcDelta = await parser.parse(svcFile, 'abc', 1);
            const testDelta = await parser.parse(testFile, 'abc', 1);
            await pipeline.applyDelta(svcFile, svcDelta, 'ADD');
            await pipeline.applyDelta(testFile, testDelta, 'ADD');

            const snapshot = () => new Map(
                nodeRepo.getAllNodes().map(n => [n.qualified_name, [...(n.tags ?? [])].sort()])
            );
            const afterIncremental = snapshot();

            // Inject stale legacy layer:api tags to simulate a pre-G13 index, then run reTagAllNodes
            db.prepare(`UPDATE nodes SET tags = '["layer:api","trait:public"]'`).run();
            await pipeline.reTagAllNodes();
            const afterReTag = snapshot();

            expect(afterReTag).toEqual(afterIncremental);
            const svcFn = [...afterReTag.entries()].find(([q]) => q.endsWith('#llmservice.translate'))?.[1] ?? [];
            const testFn = [...afterReTag.entries()].find(([q]) => q.endsWith('#test_translate'))?.[1] ?? [];
            expect(svcFn).toContain('layer:core');
            expect(svcFn).not.toContain('layer:api');
            expect(testFn.filter(t => t.startsWith('layer:'))).toEqual([]);
        } finally {
            dbManager.dispose();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
