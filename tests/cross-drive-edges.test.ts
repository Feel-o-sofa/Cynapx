/**
 * Edges must not depend on the drive the server was started from. A stored
 * qname such as `c:/proj/a.py#f` has a colon, and it was once read as a type
 * hint (`class:Base`): the rest, `/proj/a.py#f`, was then completed with the
 * drive of process.cwd(). With the project on another drive, every edge of the
 * index was silently dropped.
 *
 * The parser is a stub, so the paths need not exist and the test fails the
 * same way on every platform, whatever drive the temp directory is on.
 */
import { describe, it, expect } from 'vitest';
import { DatabaseManager } from '../src/db/database';
import { NodeRepository } from '../src/db/node-repository';
import { EdgeRepository } from '../src/db/edge-repository';
import { UpdatePipeline } from '../src/indexer/update-pipeline';
import type { CodeParser, DeltaGraph } from '../src/indexer/types';

// A drive the test process is not running from.
const DRIVE = process.cwd().toLowerCase().startsWith('q:') ? 'r:' : 'q:';

const node = (qualified_name: string, symbol_type: string, file_path: string) => ({
    qualified_name, symbol_type, file_path, language: 'python', start_line: 1, end_line: 1,
    visibility: 'public', is_generated: false, last_updated_commit: 'c', version: 1,
});
const edge = (from_qname: string, to_qname: string, edge_type: string) => ({ from_qname, to_qname, edge_type, dynamic: false });

/** Two files: `a.py` imports `b.py`, calls into it and derives a class from its `Base`. */
function deltas(root: string): Record<string, DeltaGraph> {
    const a = `${root}/a.py`;
    const b = `${root}/b.py`;
    return {
        [a]: {
            nodes: [node(a, 'file', a), node(`${a}#f`, 'function', a), node(`${a}#child`, 'class', a)],
            edges: [
                edge(a, `${a}#f`, 'defines'),
                edge(a, b, 'depends_on'),
                edge(`${a}#f`, `${b}#g`, 'calls'),
                edge(`${a}#child`, 'class:base', 'inherits'),
            ],
        },
        [b]: {
            nodes: [node(b, 'file', b), node(`${b}#g`, 'function', b), node(`${b}#base`, 'class', b)],
            edges: [],
        },
    } as unknown as Record<string, DeltaGraph>;
}

const EXPECTED = [
    'calls a.py#f -> b.py#g',
    'defines a.py -> a.py#f',
    'depends_on a.py -> b.py',
    'inherits a.py#child -> b.py#base',
];

async function storedEdges(root: string, store: (pipeline: UpdatePipeline, graphs: Record<string, DeltaGraph>) => Promise<void>): Promise<string[]> {
    const manager = new DatabaseManager(':memory:');
    try {
        const db = manager.getDb();
        const graphs = deltas(root);
        const parser = { supports: () => true, parse: async (file: string) => graphs[file] } as unknown as CodeParser;
        const pipeline = new UpdatePipeline(db, new NodeRepository(db), new EdgeRepository(db), parser);
        (pipeline as any).embeddingManager = { refreshAll: async () => {}, isAvailable: false };
        await store(pipeline, graphs);
        return (db.prepare(`
            SELECT e.edge_type AS type, f.qualified_name AS f, t.qualified_name AS t FROM edges e
            JOIN nodes f ON f.id = e.from_id JOIN nodes t ON t.id = e.to_id`).all() as { type: string; f: string; t: string }[])
            .map(r => `${r.type} ${r.f.slice(root.length + 1)} -> ${r.t.slice(root.length + 1)}`).sort();
    } finally {
        manager.dispose();
    }
}

const batch = (pipeline: UpdatePipeline, graphs: Record<string, DeltaGraph>) =>
    pipeline.processBatch(Object.keys(graphs).map(file_path => ({ event: 'ADD' as const, file_path, commit: 'c' })), 1);

describe('edges of a project on another drive than process.cwd()', () => {
    it('stores every edge of a batch', async () => {
        expect(await storedEdges(`${DRIVE}/proj`, batch)).toEqual(EXPECTED);
    });

    it('stores every edge of a single-file update', async () => {
        const edges = await storedEdges(`${DRIVE}/proj`, async (pipeline, graphs) => {
            for (const [file, delta] of Object.entries(graphs).reverse()) await pipeline.applyDelta(file, delta, 'ADD');
        });
        expect(edges).toEqual(EXPECTED);
    });
});
