/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 *
 * The graph engine keeps the symbols it was asked for. What writes to them
 * outside a batch must make it forget them, or the tools go on giving the old answer.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseManager } from '../src/db/database';
import { EdgeRepository } from '../src/db/edge-repository';
import { NodeRepository } from '../src/db/node-repository';
import { GraphEngine } from '../src/graph/graph-engine';
import { UpdatePipeline } from '../src/indexer/update-pipeline';

const SAVE = 'c:/p/a.ts#save';
let manager: DatabaseManager, nodes: NodeRepository, engine: GraphEngine, pipeline: UpdatePipeline;

beforeEach(() => {
    manager = new DatabaseManager(':memory:');
    nodes = new NodeRepository(manager.getDb());
    const edges = new EdgeRepository(manager.getDb());
    engine = new GraphEngine(nodes, edges);
    const git = { getHistories: async (files: string[]) => new Map(files.map(f => [f, [{ hash: 'abc', message: 'why', author: 'a', date: '2026' }]])) };
    pipeline = new UpdatePipeline(manager.getDb(), nodes, edges, {} as any, undefined, git as any);
    (pipeline as any).graphEngine = engine;
    nodes.createNode({
        qualified_name: SAVE, symbol_type: 'function', language: 'typescript', file_path: 'C:\\p\\a.ts', start_line: 1, end_line: 2,
        visibility: 'public', is_generated: false, last_updated_commit: 'c', version: 1,
    } as any);
});
afterEach(() => manager.dispose());

describe('a symbol that was asked for before', () => {
    it('has its history after a backfill', async () => {
        expect(engine.getNodeByQualifiedName(SAVE)?.history ?? []).toEqual([]);
        await pipeline.mapHistoryToProject();
        expect(engine.getNodeByQualifiedName(SAVE)?.history?.map(c => c.hash)).toEqual(['abc']);
    });

    it('has its tags after all were set again', async () => {
        expect(engine.getNodeByQualifiedName(SAVE)?.tags ?? []).toEqual([]);
        await pipeline.reTagAllNodes();
        const stored = nodes.getNodeByQualifiedName(SAVE)?.tags;
        expect(stored?.length).toBeGreaterThan(0);
        expect(engine.getNodeByQualifiedName(SAVE)?.tags).toEqual(stored);
    });
});
