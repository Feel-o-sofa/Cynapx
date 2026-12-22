/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 *
 * CrossProjectResolver: which names may link to another registered project.
 *  - Only an exact qualified name under another project's root links, looked
 *    up through the qualified_name index. A bare name never does: matching by
 *    name alone linked vitest's `it` to a Python function of another project.
 *  - A remote node that is itself a shadow (`remote:…`, is_generated) is never
 *    copied again, so no `remote:A:remote:B:…` chains.
 *  - A project nested in this one is not "remote"; when roots nest, the
 *    deepest one that has the name wins.
 *  - `file#` (an empty symbol name) names nothing.
 *  - A-3(2): a corrupted / untrusted remote DB (bad user_version or missing
 *    nodes table) is skipped gracefully.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { toCanonical } from '../src/utils/paths';
import { CrossProjectResolver } from '../src/indexer/cross-project-resolver';
import { NodeRepository, extractSymbolName } from '../src/db/node-repository';
import { Logger } from '../src/utils/logger';
import { DatabaseManager } from '../src/db/database';
import { EdgeRepository } from '../src/db/edge-repository';
import { UpdatePipeline } from '../src/indexer/update-pipeline';
import type { CodeParser, DeltaGraph } from '../src/indexer/types';

const schema = () => fs.readFileSync(path.resolve(__dirname, '../schema/schema.sql'), 'utf8')
    .split(';').filter(stmt => !stmt.includes('vec0')).join(';');

interface RemoteRow { qname: string; generated?: boolean; remoteOf?: string }

/** A remote index built from the real schema, holding the given nodes. symbol_name is set as createNode() sets it. */
function createRemoteDb(dbPath: string, rows: RemoteRow[]): void {
    const db = new Database(dbPath);
    db.exec(schema());
    const insert = db.prepare(`
        INSERT INTO nodes (qualified_name, symbol_name, symbol_type, language, file_path, start_line, end_line, visibility,
                           is_generated, last_updated_commit, version, remote_project_path)
        VALUES (?, ?, 'function', 'typescript', ?, 1, 5, 'public', ?, 'c', 1, ?)`);
    for (const r of rows) {
        insert.run(r.qname, extractSymbolName(r.qname), r.qname.split('#')[0], r.generated ? 1 : 0, r.remoteOf ?? null);
    }
    db.pragma(`user_version = ${DatabaseManager.SCHEMA_VERSION}`);
    db.close();
}

/** A legacy remote DB (schema v1): nodes table WITHOUT the symbol_name column. */
function createLegacyRemoteDb(dbPath: string, qualifiedName: string): void {
    const db = new Database(dbPath);
    db.exec(`
        CREATE TABLE nodes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            qualified_name TEXT NOT NULL,
            symbol_type TEXT NOT NULL,
            language TEXT NOT NULL,
            file_path TEXT NOT NULL,
            start_line INTEGER NOT NULL,
            end_line INTEGER NOT NULL,
            visibility TEXT NOT NULL,
            signature TEXT,
            return_type TEXT,
            tags TEXT,
            history TEXT
        );
    `);
    db.prepare(`
        INSERT INTO nodes (qualified_name, symbol_type, language, file_path, start_line, end_line, visibility)
        VALUES (?, 'function', 'typescript', 'remote.ts', 1, 5, 'public')
    `).run(qualifiedName);
    db.pragma('user_version = 1');
    db.close();
}

/** A crafted/garbage DB registered as a "remote project": no nodes table. */
function createCorruptRemoteDb(dbPath: string): void {
    const db = new Database(dbPath);
    db.exec('CREATE TABLE not_nodes (x INTEGER);');
    // user_version spoofed to a sane-looking value to prove the table check
    // (not only the version check) does the rejecting.
    db.pragma('user_version = 3');
    db.close();
}

function makeLocalRepo(): { localDb: Database.Database; nodeRepo: NodeRepository } {
    const localDb = new Database(':memory:');
    localDb.exec(schema());
    return { localDb, nodeRepo: new NodeRepository(localDb) };
}

const q = (s: string) => toCanonical(s);
const project = (name: string, root: string, db_path: string) =>
    ({ name, path: root, db_path, last_accessed_at: new Date().toISOString() });

let tmpDir: string;
async function registry(...projects: ReturnType<typeof project>[]): Promise<void> {
    const pathsModule = await import('../src/utils/paths');
    vi.spyOn(pathsModule, 'readRegistry').mockReturnValue(projects);
}
function tmp(): string {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-p142-'));
    return tmpDir;
}

afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
});

describe('CrossProjectResolver: a link needs an exact qualified name', () => {
    it('resolves an exact qname under another root, through the qualified_name index', async () => {
        const remoteDbPath = path.join(tmp(), 'remote.db');
        const helper = q('/other/project/src/util.ts#sharedhelper');
        createRemoteDb(remoteDbPath, [{ qname: helper }]);
        await registry(project('other-project', '/other/project', remoteDbPath));

        const { localDb, nodeRepo } = makeLocalRepo();
        const resolver = new CrossProjectResolver(nodeRepo, '/local/project');
        const id = resolver.resolve(helper, helper);
        expect(id).toBeDefined();
        expect(nodeRepo.getNodeById(id!)?.qualified_name).toBe(`remote:other-project:${helper}`);

        const probeDb = new Database(remoteDbPath, { readonly: true });
        const plan = (probeDb.prepare('EXPLAIN QUERY PLAN SELECT * FROM nodes WHERE qualified_name = ?')
            .all(helper) as { detail: string }[]).map(p => p.detail).join('\n');
        probeDb.close();
        expect(plan).toMatch(/SEARCH/);
        localDb.close();
    });

    it('resolves a file qname (an import of a file in another project)', async () => {
        const remoteDbPath = path.join(tmp(), 'remote.db');
        const file = q('/other/project/src/util.ts');
        createRemoteDb(remoteDbPath, [{ qname: file }]);
        await registry(project('other-project', '/other/project', remoteDbPath));

        const { localDb, nodeRepo } = makeLocalRepo();
        expect(new CrossProjectResolver(nodeRepo, '/local/project').resolve(file, file)).toBeDefined();
        localDb.close();
    });

    it('never links a bare name, even when the remote index has exactly that symbol', async () => {
        const remoteDbPath = path.join(tmp(), 'remote.db');
        // Both a global (no-#) symbol and a member, as the old symbol_name probe matched them.
        createRemoteDb(remoteDbPath, [{ qname: 'globalthing' }, { qname: q('/other/project/verify.py#it') }]);
        await registry(project('other-project', '/other/project', remoteDbPath));

        const { localDb, nodeRepo } = makeLocalRepo();
        const resolver = new CrossProjectResolver(nodeRepo, '/local/project');
        expect(resolver.resolve('GlobalThing', q('GlobalThing'))).toBeUndefined();
        expect(resolver.resolve('it', q('it'))).toBeUndefined();
        expect(resolver.resolve('describe.it', q('describe.it'))).toBeUndefined();
        expect((localDb.prepare('SELECT COUNT(*) AS c FROM nodes').get() as { c: number }).c).toBe(0);
        localDb.close();
    });

    it('does not link a name whose file is outside every registered root', async () => {
        const remoteDbPath = path.join(tmp(), 'remote.db');
        const elsewhere = q('/elsewhere/lib.ts#helper');
        createRemoteDb(remoteDbPath, [{ qname: elsewhere }]);
        await registry(project('other-project', '/other/project', remoteDbPath));

        const { localDb, nodeRepo } = makeLocalRepo();
        expect(new CrossProjectResolver(nodeRepo, '/local/project').resolve(elsewhere, elsewhere)).toBeUndefined();
        localDb.close();
    });

    it('never links an empty symbol name (`file#`)', async () => {
        const remoteDbPath = path.join(tmp(), 'remote.db');
        const empty = `${q('/other/project/claude.md')}#`;
        createRemoteDb(remoteDbPath, [{ qname: empty }]);
        await registry(project('other-project', '/other/project', remoteDbPath));

        const { localDb, nodeRepo } = makeLocalRepo();
        expect(new CrossProjectResolver(nodeRepo, '/local/project').resolve(empty, empty)).toBeUndefined();
        localDb.close();
    });

    it('does not copy a remote node that is itself a shadow or generated', async () => {
        const remoteDbPath = path.join(tmp(), 'remote.db');
        const shadow = q('/other/project/vendor/three.core.js#path');
        const generated = q('/other/project/gen.ts#made');
        createRemoteDb(remoteDbPath, [
            { qname: shadow, generated: true, remoteOf: '/third/project' },
            { qname: generated, generated: true },
            { qname: `remote:third:${q('/third/project/a.ts#x')}` },
        ]);
        await registry(project('other-project', '/other/project', remoteDbPath));

        const { localDb, nodeRepo } = makeLocalRepo();
        const resolver = new CrossProjectResolver(nodeRepo, '/local/project');
        expect(resolver.resolve(shadow, shadow)).toBeUndefined();
        expect(resolver.resolve(generated, generated)).toBeUndefined();
        const chained = `remote:third:${q('/third/project/a.ts#x')}`;
        expect(resolver.resolve(chained, chained)).toBeUndefined();
        localDb.close();
    });
});

describe('CrossProjectResolver: nested projects are not remote', () => {
    it('skips a project inside this one (its files are this project\'s own)', async () => {
        const remoteDbPath = path.join(tmp(), 'server.db');
        const own = q('/local/project/server/app/llm.py#probe');
        createRemoteDb(remoteDbPath, [{ qname: own }]);
        await registry(project('server', '/local/project/server', remoteDbPath));

        const { localDb, nodeRepo } = makeLocalRepo();
        expect(new CrossProjectResolver(nodeRepo, '/local/project').resolve(own, own)).toBeUndefined();
        localDb.close();
    });

    it('links through a project that holds this one, but only outside this one', async () => {
        const remoteDbPath = path.join(tmp(), 'parent.db');
        const sibling = q('/local/gui/api.ts#request');
        const own = q('/local/project/a.ts#f');
        createRemoteDb(remoteDbPath, [{ qname: sibling }, { qname: own }]);
        await registry(project('parent', '/local', remoteDbPath));

        const { localDb, nodeRepo } = makeLocalRepo();
        const resolver = new CrossProjectResolver(nodeRepo, '/local/project');
        expect(resolver.resolve(sibling, sibling)).toBeDefined();
        expect(resolver.resolve(own, own)).toBeUndefined();
        localDb.close();
    });

    it('falls back to an outer root when the inner project has no index', async () => {
        const dir = tmp();
        const outerDb = path.join(dir, 'outer.db');
        const name = q('/other/inner/a.ts#f');
        createRemoteDb(outerDb, [{ qname: name }]);
        await registry(project('outer', '/other', outerDb), project('inner', '/other/inner', path.join(dir, 'missing.db')));

        const { localDb, nodeRepo } = makeLocalRepo();
        const id = new CrossProjectResolver(nodeRepo, '/local/project').resolve(name, name);
        expect(nodeRepo.getNodeById(id!)?.qualified_name).toBe(`remote:outer:${name}`);
        localDb.close();
    });

    it('takes the deepest of two other roots that both hold the file', async () => {
        const dir = tmp();
        const outerDb = path.join(dir, 'outer.db');
        const innerDb = path.join(dir, 'inner.db');
        const name = q('/other/inner/a.ts#f');
        createRemoteDb(outerDb, [{ qname: name }]);
        createRemoteDb(innerDb, [{ qname: name }]);
        await registry(project('outer', '/other', outerDb), project('inner', '/other/inner', innerDb));

        const { localDb, nodeRepo } = makeLocalRepo();
        const id = new CrossProjectResolver(nodeRepo, '/local/project').resolve(name, name);
        expect(nodeRepo.getNodeById(id!)?.qualified_name).toBe(`remote:inner:${name}`);
        localDb.close();
    });
});

describe('Phase 14-2 A-3(2): untrusted / corrupt remote DB is skipped gracefully', () => {
    it('skips a corrupt remote DB (no nodes table) while other DBs still resolve', async () => {
        const dir = tmp();
        const goodDbPath = path.join(dir, 'good.db');
        const corruptDbPath = path.join(dir, 'corrupt.db');
        const good = q('/good/project/remote.ts#sharedhelper');
        const bad = q('/corrupt/project/remote.ts#sharedhelper');
        createRemoteDb(goodDbPath, [{ qname: good }]);
        createCorruptRemoteDb(corruptDbPath);
        await registry(
            project('corrupt-project', '/corrupt/project', corruptDbPath),
            project('good-project', '/good/project', goodDbPath),
        );
        const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});

        const { localDb, nodeRepo } = makeLocalRepo();
        const resolver = new CrossProjectResolver(nodeRepo, '/local/project');
        expect(resolver.resolve(bad, bad)).toBeUndefined();
        expect(warnSpy.mock.calls.some(c => /Skipping remote DB/.test(String(c[0])))).toBe(true);
        expect(resolver.resolve(good, good)).toBeDefined();
        localDb.close();
    });

    it('skips a remote DB with an absurd user_version (crafted file)', async () => {
        const craftedPath = path.join(tmp(), 'crafted.db');
        const evil = q('/crafted/remote.ts#evil');
        createRemoteDb(craftedPath, [{ qname: evil }]);
        const db = new Database(craftedPath);
        db.pragma('user_version = 999999999'); // far outside the trusted range
        db.close();
        await registry(project('crafted', '/crafted', craftedPath));
        const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});

        const { localDb, nodeRepo } = makeLocalRepo();
        expect(new CrossProjectResolver(nodeRepo, '/local/project').resolve(evil, evil)).toBeUndefined();
        expect(warnSpy.mock.calls.some(c => /unexpected schema version/.test(String(c[0])))).toBe(true);
        localDb.close();
    });

    it('still reads a legacy remote DB, whose names may not be lowercase', async () => {
        const legacyDbPath = path.join(tmp(), 'legacy.db');
        const helper = q('/legacy/project/remote.ts#legacyhelper');
        createLegacyRemoteDb(legacyDbPath, helper.toUpperCase());
        await registry(project('legacy-project', '/legacy/project', legacyDbPath));

        const { localDb, nodeRepo } = makeLocalRepo();
        expect(new CrossProjectResolver(nodeRepo, '/local/project').resolve(helper, helper)).toBeDefined();
        localDb.close();
    });
});

describe('CrossProjectResolver within a batch', () => {
    it('does not open or warn about a rejected remote DB again in the same batch', async () => {
        const corruptDbPath = path.join(tmp(), 'corrupt.db');
        createCorruptRemoteDb(corruptDbPath);
        await registry(project('corrupt-project', '/corrupt/project', corruptDbPath));
        const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});

        const { localDb, nodeRepo } = makeLocalRepo();
        const resolver = new CrossProjectResolver(nodeRepo, '/local/project');
        resolver.beginBatch();
        for (const name of ['a', 'b', 'c']) {
            const qname = q(`/corrupt/project/x.ts#${name}`);
            expect(resolver.resolve(qname, qname)).toBeUndefined();
        }
        resolver.endBatch();
        expect(warnSpy.mock.calls.filter(c => /Skipping remote DB/.test(String(c[0]))).length).toBe(1);
        localDb.close();
    });

    it('reads the project registry once per batch, not for every name', async () => {
        const pathsModule = await import('../src/utils/paths');
        const read = vi.spyOn(pathsModule, 'readRegistry').mockReturnValue([]);
        const { localDb, nodeRepo } = makeLocalRepo();
        const resolver = new CrossProjectResolver(nodeRepo, '/local/project');
        const ask = () => { for (const n of ['a', 'b', 'c']) resolver.resolve(q(`/x/y.ts#${n}`), q(`/x/y.ts#${n}`)); };
        resolver.beginBatch();
        ask();
        expect(read).toHaveBeenCalledTimes(1);
        resolver.endBatch();
        resolver.beginBatch(); // a new batch sees a project registered meanwhile
        ask();
        resolver.endBatch();
        expect(read).toHaveBeenCalledTimes(2);
        ask(); // outside a batch every lookup reads, as before
        expect(read).toHaveBeenCalledTimes(5);
        localDb.close();
    });

    it('does not retry a file that cannot be opened as a database in the same batch', async () => {
        const dir = tmp();
        // A directory where the DB file should be: SQLite cannot open it.
        const notADb = path.join(dir, 'dir.db');
        fs.mkdirSync(notADb);
        await registry(project('broken', '/broken/project', notADb));

        const { localDb, nodeRepo } = makeLocalRepo();
        const resolver = new CrossProjectResolver(nodeRepo, '/local/project');
        resolver.beginBatch();
        const name = q('/broken/project/x.ts#a');
        expect(resolver.resolve(name, name)).toBeUndefined();
        expect((resolver as any).rejectedInBatch.has(notADb)).toBe(true);
        expect(resolver.resolve(name, name)).toBeUndefined();
        resolver.endBatch();
        localDb.close();
    });

    it('closes the connections of a batch left open when a new one begins', async () => {
        const remoteDbPath = path.join(tmp(), 'remote.db');
        const name = q('/other/project/a.ts#f');
        createRemoteDb(remoteDbPath, [{ qname: name }]);
        await registry(project('other-project', '/other/project', remoteDbPath));

        const { localDb, nodeRepo } = makeLocalRepo();
        const resolver = new CrossProjectResolver(nodeRepo, '/local/project');
        resolver.beginBatch();
        resolver.resolve(name, name);
        const first = ((resolver as any).batchDbCache as Map<string, Database.Database>).get(remoteDbPath)!;
        resolver.beginBatch();
        expect(first.open).toBe(false);
        resolver.endBatch();
        localDb.close();
    });

    it('keeps the cached connection when copying a remote row fails', async () => {
        const remoteDbPath = path.join(tmp(), 'remote.db');
        const bad = q('/other/project/a.ts#bad');
        const good = q('/other/project/a.ts#good');
        createRemoteDb(remoteDbPath, [{ qname: bad }, { qname: good }]);
        const db = new Database(remoteDbPath);
        db.prepare("UPDATE nodes SET tags = '{not json' WHERE qualified_name = ?").run(bad);
        db.close();
        await registry(project('other-project', '/other/project', remoteDbPath));

        const { localDb, nodeRepo } = makeLocalRepo();
        const resolver = new CrossProjectResolver(nodeRepo, '/local/project');
        resolver.beginBatch();
        expect(resolver.resolve(bad, bad)).toBeUndefined();
        const cache = (resolver as any).batchDbCache as Map<string, Database.Database>;
        const cached = cache.get(remoteDbPath);
        expect(cached?.open).toBe(true);
        expect(resolver.resolve(good, good)).toBeDefined();
        expect(cache.get(remoteDbPath)).toBe(cached);
        resolver.endBatch();
        localDb.close();
    });
});

describe('indexing a project next to another registered project', () => {
    it('stores no edge from an unresolved call to a same-named symbol of the other project', async () => {
        const remoteDbPath = path.join(tmp(), 'remote.db');
        // The other project has `it` and `path`, like the Python helper vitest's `it` was linked to.
        createRemoteDb(remoteDbPath, [{ qname: q('/other/project/verify.py#it') }, { qname: q('/other/project/three.js#path') }]);
        await registry(project('other-project', '/other/project', remoteDbPath));

        const root = q('/local/project');
        const file = `${root}/a.test.ts`;
        const node = (qualified_name: string, symbol_type: string) => ({
            qualified_name, symbol_type, file_path: file, language: 'typescript', start_line: 1, end_line: 1,
            visibility: 'public', is_generated: false, last_updated_commit: 'c', version: 1,
        });
        const edge = (from_qname: string, to_qname: string, edge_type: string) => ({ from_qname, to_qname, edge_type, dynamic: false });
        const delta = {
            nodes: [node(file, 'file'), node(`${file}#suite`, 'function')],
            edges: [
                edge(file, `${file}#suite`, 'defines'),
                edge(`${file}#suite`, 'it', 'calls'),
                edge(`${file}#suite`, 'path', 'references'),
            ],
        } as unknown as DeltaGraph;

        const manager = new DatabaseManager(':memory:');
        try {
            const db = manager.getDb();
            const parser = { supports: () => true, parse: async () => delta } as unknown as CodeParser;
            const pipeline = new UpdatePipeline(db, new NodeRepository(db), new EdgeRepository(db), parser,
                undefined, undefined, undefined, '/local/project');
            (pipeline as any).embeddingManager = { refreshAll: async () => {}, isAvailable: false };
            await pipeline.processBatch([{ event: 'ADD', file_path: file, commit: 'c' }], 1);

            const remote = db.prepare("SELECT COUNT(*) AS c FROM nodes WHERE qualified_name LIKE 'remote:%'").get() as { c: number };
            expect(remote.c).toBe(0);
            const edges = db.prepare('SELECT edge_type FROM edges').all() as { edge_type: string }[];
            expect(edges.map(e => e.edge_type)).toEqual(['defines']);
        } finally {
            manager.dispose();
        }
    });
});
