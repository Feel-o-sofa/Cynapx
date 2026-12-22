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
