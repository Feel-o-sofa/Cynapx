import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseManager } from '../src/db/database';
import { NodeRepository } from '../src/db/node-repository';
import { EdgeRepository } from '../src/db/edge-repository';
import { GraphEngine } from '../src/graph/graph-engine';
import { executeTool, ToolDeps } from '../src/server/tool-dispatcher';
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
});
