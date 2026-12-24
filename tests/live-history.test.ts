/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 *
 * get_symbol_history and get_recent_changes gave every symbol of a file all
 * commits of that file. They now ask git about the lines. Real repository.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseManager } from '../src/db/database';
import { NodeRepository } from '../src/db/node-repository';
import { EdgeRepository } from '../src/db/edge-repository';
import { UpdatePipeline } from '../src/indexer/update-pipeline';
import { createDefaultParser } from '../src/indexer/default-parser';
import { GitService } from '../src/indexer/git-service';
import { GraphEngine } from '../src/graph/graph-engine';
import { RefactoringEngine } from '../src/graph/refactoring-engine';
import { OptimizationEngine } from '../src/graph/optimization-engine';
import { executeTool } from '../src/server/tool-dispatcher';
import { toCanonical } from '../src/utils/paths';

const HEAD = 'import http.server\n\n';
const ALPHA = 'def alpha(x):\n    a = x + 1\n    return a\n\n';
const BETA = 'def beta(x):\n    b = x * 2\n    return b\n\n';

describe('history by line', () => {
    let root: string, project: string, manager: DatabaseManager, engine: GraphEngine, deps: any, pipeline: UpdatePipeline;
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    let minute = 0;
    const commit = (message: string) => {
        const date = `2026-01-01T00:${String(minute++).padStart(2, '0')}:00Z`;
        git('add', '-A');
        execFileSync('git', ['commit', '-q', '-m', message], { cwd: root, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
    };
    const write = (name: string, text: string) => fs.writeFileSync(path.join(project, name), text);
    const index = async (...names: string[]) => { await pipeline.processBatch(names.map(n => ({ event: 'MODIFY' as const, file_path: path.join(project, n), commit: 'c' })), 2); };
    const run = async (tool: string, args: any) => (await executeTool(tool, args, deps)).content.map((c: any) => c.text).join('\n');
    const history = (symbol: string) => run('get_symbol_history', { qualified_name: `${toCanonical(path.join(project, 'new.py'))}#${symbol}` });

    beforeAll(async () => {
        root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-lines-')));
        project = path.join(root, 'sub'); // the project is a folder of the repository
        fs.mkdirSync(project);
        git('init', '-q'); git('config', 'user.name', 'T'); git('config', 'user.email', 't@example.invalid'); git('config', 'core.autocrlf', 'false');
        write('old.py', HEAD + ALPHA + BETA); commit('one: both');
        write('old.py', HEAD + ALPHA + BETA.replace('* 2', '* 3')); commit('two: beta');
        git('mv', 'sub/old.py', 'sub/new.py'); commit('three: rename');
        write('new.py', HEAD + ALPHA.replace('+ 1', '+ 2') + BETA.replace('* 2', '* 3')); commit('four: alpha');
        fs.writeFileSync(path.join(root, 'outside.txt'), 'x'); commit('five: outside the project');

        manager = new DatabaseManager(':memory:');
        const db = manager.getDb(), nodeRepo = new NodeRepository(db), edgeRepo = new EdgeRepository(db);
        pipeline = new UpdatePipeline(db, nodeRepo, edgeRepo, createDefaultParser());
        (pipeline as any).embeddingManager = { refreshAll: async () => {}, isAvailable: false };
        engine = new GraphEngine(nodeRepo, edgeRepo);
        (pipeline as any).graphEngine = engine; // as in the server: an update empties the engine's caches
        const ctx: any = { graphEngine: engine, refactorEngine: new RefactoringEngine(engine), dbManager: manager, gitService: new GitService(project), projectPath: project };
        deps = { waitUntilReady: async () => {}, getContext: () => ctx, isTerminal: () => false, getTerminalCoordinator: () => undefined, workspaceManager: { getAllContexts: () => [ctx] } };
        await index('new.py');
    });
    afterAll(() => { manager?.dispose(); if (root) fs.rmSync(root, { recursive: true, force: true }); });

    it('a symbol has the commits that changed its lines, also from before a rename', async () => {
        const alpha = await history('alpha'), beta = await history('beta');
        expect([...alpha.matchAll(/"(\w+):.*" —/g)].map(m => m[1])).toEqual(['four', 'one']);
        expect([...beta.matchAll(/"(\w+):.*" —/g)].map(m => m[1])).toEqual(['two', 'one']);
        expect(beta).toContain('2 commits changed these lines');
    });

    it('recent changes name the symbols a commit wrote, and only commits in the project', async () => {
        const text = await run('get_recent_changes', { limit: 10 });
        expect(text).not.toContain('five:');
        const section = (name: string) => text.split('### ').find(s => s.includes(`"${name}:`))!;
        expect(section('four')).toContain('`#alpha`');
        expect(section('four')).not.toContain('`#beta`');
        expect(section('two')).toContain('`#beta`');
        expect(section('two')).not.toContain('`#alpha`');
        expect(await run('get_recent_changes', { limit: 1 })).toContain('Showing the latest 1 commits');
        expect(await run('get_recent_changes', { since_days: 0.0001 })).toMatch(/No changes in the last/);
    });

    it('uncommitted edits above a symbol do not shift its history; a new symbol has none', async () => {
        write('new.py', HEAD + 'def fresh():\n    return 0\n\n' + ALPHA.replace('+ 1', '+ 2') + BETA.replace('* 2', '* 3').replace('    return b', '    b += 1\n    return b'));
        await index('new.py');
        expect([...(await history('alpha')).matchAll(/"(\w+):.*" —/g)].map(m => m[1])).toEqual(['four', 'one']);
        expect([...(await history('beta')).matchAll(/"(\w+):.*" —/g)].map(m => m[1])).toEqual(['two', 'one']);
        expect(await history('fresh')).toContain('Not committed yet');
    });

    it('get_risk_profile counts the commits of the symbol, and all 20 that count', async () => {
        const qname = `${toCanonical(path.join(project, 'busy.py'))}#`;
        const busy = (i: number) => `def busy(x):\n    return x + ${i}\n\ndef calm(x):\n    return x\n`;
        for (let i = 0; i < 22; i++) { write('busy.py', busy(i)); commit(`busy ${i}`); }
        await index('busy.py');
        const churn = async (name: string) => JSON.parse(await run('get_risk_profile', { qualified_name: qname + name })).factors[0];
        expect(await churn('busy')).toMatchObject({ value: 20, impact: 0.4 });
        expect(await churn('calm')).toMatchObject({ value: 1, impact: 0.02 });
    }, 60_000);

    it('says that there is no history outside git, and gives no advice that cannot help', async () => {
        const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-nogit-'));
        try {
            const ctx = { ...deps.getContext(), gitService: new GitService(outside), graphEngine: { nodeRepo: engine.nodeRepo, getNodeByQualifiedName: () => ({ qualified_name: 'x#y', symbol_type: 'function', file_path: path.join(outside, 'x.py'), start_line: 1, end_line: 2 }) } };
            const ask = async (tool: string) => (await executeTool(tool, { qualified_name: 'x#y' }, { ...deps, getContext: () => ctx })).content[0].text;
            for (const tool of ['get_symbol_history', 'get_recent_changes']) {
                const answer = await ask(tool);
                expect(answer).toContain('not in a git repository');
                expect(answer).not.toContain('backfill_history');
            }
        } finally { fs.rmSync(outside, { recursive: true, force: true }); }
    });

    it('says that the commits are those of the file when git cannot tell the lines', async () => {
        const node = engine.getNodeByQualifiedName(`${toCanonical(path.join(project, 'new.py'))}#alpha`)!;
        const without = { ...deps, getContext: () => ({ ...deps.getContext(), gitService: undefined, graphEngine: { getNodeByQualifiedName: () => ({ ...node, history: [{ hash: 'a'.repeat(40), message: 'm', author: 'T', date: '2026-01-01' }] }) } }) };
        const text = (await executeTool('get_symbol_history', { qualified_name: node.qualified_name }, without)).content[0].text;
        expect(text).toContain('latest commits of its file');
        expect(text).not.toContain('Intent summary');
    });

    it('find_dead_code leaves methods a library base may call, not those of a plain class or an exception', async () => {
        write('web.py', 'import http.server\n\nclass Handler(http.server.BaseHTTPRequestHandler):\n    def do_GET(self):\n        pass\n\nclass Plain:\n    def never_plain(self):\n        pass\n\nclass Oops(Exception):\n    def never_oops(self):\n        pass\n');
        await index('web.py');
        const report = await new OptimizationEngine(engine).findDeadCode();
        const names = [...report.high, ...report.medium, ...report.low].map(n => n.qualified_name.split('#')[1]);
        expect(names).toEqual(expect.arrayContaining(['plain.never_plain', 'oops.never_oops']));
        expect(names).not.toContain('handler.do_get');
    });
});
