/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import { Database, Statement } from 'better-sqlite3';
import { CodeNode, CodeEdge, SymbolType, Visibility } from '../types';

/** Raw SQLite row from the nodes table (all columns, JSON fields as strings) */
type NodeRow = Record<string, unknown>;

/**
 * A-4: extracts the bare symbol name from a qualified_name. qualified_name uses
 * a single '#' separator (`${file}#${parts}`), so the bare name is everything
 * after the first '#'. Names with no '#' (e.g. `package:foo`, file nodes) are
 * returned unchanged. This mirrors the SQL backfill in migration 2 → 3.
 */
export function extractSymbolName(qualifiedName: string): string {
    const idx = qualifiedName.indexOf('#');
    return idx === -1 ? qualifiedName : qualifiedName.slice(idx + 1);
}

/** Symbol types whose call fan-in can show them unused. */
const DEAD_CODE_SYMBOL_TYPES = ['function', 'method'];

/**
 * Names a runtime calls implicitly: constructors (`constructor`, or named
 * after their class as in C++ `Writer::Writer` and Java), destructors
 * (`~Writer`), operators (`operator=`, run by `a = b`), Python dunders, Go
 * `init`, entry `main`.
 */
function isImplicitlyCalled(node: CodeNode): boolean {
    const path = extractSymbolName(node.qualified_name).toLowerCase().split('.');
    const name = path.pop() ?? '';
    const owner = path.pop();
    return name === 'constructor' || name === 'main' || name === 'init' || /^__\w+__$/.test(name)
        || name.startsWith('~') || /^operator\W/.test(name) || name === 'operator' || (owner !== undefined && name === owner);
}

/**
 * Safely parses a JSON string, returning a fallback value on parse failure or empty input.
 */
function safeJsonParse<T>(value: string | null | undefined, fallback: T): T {
    if (!value) return fallback;
    try {
        return JSON.parse(value) as T;
    } catch {
        return fallback;
    }
}

/**
 * NodeRepository handles CRUD operations for the 'nodes' table.
 */
export class NodeRepository {
    // A-5: cached prepared statements for hot paths. better-sqlite3 re-uses a
    // compiled statement across calls, so caching avoids re-parsing SQL on every
    // createNode()/replaceTags()/etc. Mirrors EdgeRepository's pattern.
    private _upsertStmt?: Statement;
    private _deleteTagsStmt?: Statement;
    private _insertTagStmt?: Statement;
    private _updateTagsStmt?: Statement;
    private _bySymbolNameStmt?: Statement;
    private _updateClusterStmt?: Statement;

    constructor(public db: Database) { }

    public getDb(): Database {
        return this.db;
    }

    /**
     * A-5/A-11: drops all cached prepared statements so they get re-prepared
     * against the current schema. Call after running migrations on a database
     * whose NodeRepository was constructed beforehand (the symbol_name column
     * added by migration 2 → 3 changes the createNode() statement shape).
     */
    public invalidateStatementCache(): void {
        this._upsertStmt = undefined;
        this._deleteTagsStmt = undefined;
        this._insertTagStmt = undefined;
        this._updateTagsStmt = undefined;
        this._bySymbolNameStmt = undefined;
        this._updateClusterStmt = undefined;
    }

    public createNode(node: CodeNode): number {
        // A-1: explicit UPSERT on qualified_name instead of INSERT OR REPLACE.
        // INSERT OR REPLACE deletes the conflicting row and inserts a new one,
        // which (a) allocates a fresh id — silently breaking every edge in
        // other files that referenced the old id via the FK ON DELETE CASCADE,
        // and (b) fires nodes_ad/nodes_ai instead of nodes_au. ON CONFLICT DO
        // UPDATE keeps the existing id and fires nodes_au (which keeps
        // fts_symbols in sync), so cross-file edges and the FTS index survive a
        // re-index of the same symbol. RETURNING id works for both the INSERT
        // and the UPDATE branch (lastInsertRowid is not set on a pure UPDATE).
        // A-5: cache the upsert statement across calls.
        if (!this._upsertStmt) {
            this._upsertStmt = this.db.prepare(`
      INSERT INTO nodes (
        qualified_name, symbol_name, symbol_type, language, file_path, start_line, end_line,
        visibility, is_generated, last_updated_commit, version,
        checksum, modifiers, signature, return_type, field_type,
        loc, cyclomatic, fan_in, fan_out, fan_in_dynamic, fan_out_dynamic,
        cluster_id, remote_project_path, tags, history, docstring
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?
      )
      ON CONFLICT(qualified_name) DO UPDATE SET
        symbol_name = excluded.symbol_name,
        symbol_type = excluded.symbol_type,
        language = excluded.language,
        file_path = excluded.file_path,
        start_line = excluded.start_line,
        end_line = excluded.end_line,
        visibility = excluded.visibility,
        is_generated = excluded.is_generated,
        last_updated_commit = excluded.last_updated_commit,
        version = excluded.version,
        checksum = excluded.checksum,
        modifiers = excluded.modifiers,
        signature = excluded.signature,
        return_type = excluded.return_type,
        field_type = excluded.field_type,
        loc = excluded.loc,
        cyclomatic = excluded.cyclomatic,
        fan_in = excluded.fan_in,
        fan_out = excluded.fan_out,
        fan_in_dynamic = excluded.fan_in_dynamic,
        fan_out_dynamic = excluded.fan_out_dynamic,
        cluster_id = excluded.cluster_id,
        remote_project_path = excluded.remote_project_path,
        tags = excluded.tags,
        history = excluded.history,
        docstring = excluded.docstring
      RETURNING id
    `);
        }
        const stmt = this._upsertStmt;

        const row = stmt.get(
            node.qualified_name,
            extractSymbolName(node.qualified_name),
            node.symbol_type,
            node.language,
            node.file_path,
            node.start_line,
            node.end_line,
            node.visibility,
            node.is_generated ? 1 : 0,
            node.last_updated_commit,
            node.version,
            node.checksum || null,
            node.modifiers ? JSON.stringify(node.modifiers) : null,
            node.signature || null,
            node.return_type || null,
            node.field_type || null,
            node.loc || 0,
            node.cyclomatic || 0,
            node.fan_in || 0,
            node.fan_out || 0,
            node.fan_in_dynamic || 0,
            node.fan_out_dynamic || 0,
            node.cluster_id || null,
            node.remote_project_path || null,
            node.tags ? JSON.stringify(node.tags) : null,
            node.history ? JSON.stringify(node.history) : null,
            node.docstring || null
        ) as { id: number };

        const nodeId = row.id;

        // A-2/A-1: keep node_tags in sync with the nodes.tags JSON column. On a
        // DO UPDATE branch the node id is preserved, so stale tags from a prior
        // index of this symbol would otherwise remain — clear them first, then
        // re-insert the current tag set.
        if (!this._deleteTagsStmt) this._deleteTagsStmt = this.db.prepare('DELETE FROM node_tags WHERE node_id = ?');
        this._deleteTagsStmt.run(nodeId);
        if (node.tags && node.tags.length > 0) {
            if (!this._insertTagStmt) this._insertTagStmt = this.db.prepare('INSERT OR IGNORE INTO node_tags (node_id, tag) VALUES (?, ?)');
            for (const tag of node.tags) {
                this._insertTagStmt.run(nodeId, tag);
            }
        }

        return nodeId;
    }

    /**
     * M2: Replaces a node's tags, keeping the node_tags mirror table in sync
     * with the nodes.tags JSON column (invariant established by migration 2).
     * Callers performing bulk updates should wrap calls in a transaction.
     */
    public replaceTags(nodeId: number, tags: string[]): void {
        if (!this._updateTagsStmt) this._updateTagsStmt = this.db.prepare('UPDATE nodes SET tags = ? WHERE id = ?');
        this._updateTagsStmt.run(JSON.stringify(tags), nodeId);
        if (!this._deleteTagsStmt) this._deleteTagsStmt = this.db.prepare('DELETE FROM node_tags WHERE node_id = ?');
        this._deleteTagsStmt.run(nodeId);
        if (tags.length > 0) {
            if (!this._insertTagStmt) this._insertTagStmt = this.db.prepare('INSERT OR IGNORE INTO node_tags (node_id, tag) VALUES (?, ?)');
            for (const tag of tags) {
                this._insertTagStmt.run(nodeId, tag);
            }
        }
    }

    public getNodeById(id: number): CodeNode | null {
        const stmt = this.db.prepare('SELECT * FROM nodes WHERE id = ?');
        const row = stmt.get(id) as NodeRow | undefined;
        return row ? this.mapRowToNode(row) : null;
    }

    public getNodeByQualifiedName(qualifiedName: string): CodeNode | null {
        const stmt = this.db.prepare('SELECT * FROM nodes WHERE qualified_name = ?');
        const row = stmt.get(qualifiedName) as NodeRow | undefined;
        return row ? this.mapRowToNode(row) : null;
    }

    public getNodeIdsByFilePath(filePath: string): number[] {
        const rows = this.db.prepare(
            'SELECT id FROM nodes WHERE file_path = ?'
        ).all(filePath) as { id: number }[];
        return rows.map(r => r.id);
    }

    public deleteNodesByFilePath(filePath: string): void {
        // O-9: node_embeddings is a vec0 virtual table without FK support, so
        // orphaned embedding rows aren't cleaned up by ON DELETE CASCADE.
        const ids = this.getNodeIdsByFilePath(filePath);
        this.purgeEmbeddings(ids);
        const stmt = this.db.prepare('DELETE FROM nodes WHERE file_path = ?');
        stmt.run(filePath);
    }

    /**
     * Removes node_embeddings rows for the given node ids. node_embeddings
     * is a vec0 virtual table that may not exist in environments where the
     * sqlite-vec extension isn't loaded (e.g. in-memory test databases) —
     * "no such table" is silently ignored in that case.
     */
    public purgeEmbeddings(nodeIds: number[]): void {
        if (nodeIds.length === 0) return;
        try {
            const placeholders = nodeIds.map(() => '?').join(',');
            this.db.prepare(`DELETE FROM node_embeddings WHERE rowid IN (${placeholders})`).run(...nodeIds);
        } catch (err) {
            if (!(err instanceof Error) || !err.message.includes('no such table')) throw err;
        }
    }

    public getNodesByFilePath(filePath: string): CodeNode[] {
        const stmt = this.db.prepare('SELECT * FROM nodes WHERE file_path = ?');
        const rows = stmt.all(filePath) as NodeRow[];
        return rows.map(row => this.mapRowToNode(row));
    }

    public getAllFilePaths(): string[] {
        const stmt = this.db.prepare('SELECT DISTINCT file_path FROM nodes');
        const rows = stmt.all() as { file_path: string }[];
        return rows.map(r => r.file_path);
    }

    public getAllNodes(): CodeNode[] {
        const stmt = this.db.prepare('SELECT * FROM nodes');
        const rows = stmt.all() as NodeRow[];
        return rows.map(row => this.mapRowToNode(row));
    }

    /**
     * Returns the total node count via a single COUNT(*) probe, without
     * materializing the node array. Used by the count-first clustering guard
     * (M-4, Phase 15-1) to short-circuit before getAllNodes() loads the full set.
     */
    public countNodes(): number {
        const row = this.db.prepare('SELECT COUNT(*) AS n FROM nodes').get() as { n: number };
        return row.n;
    }

    public updateCluster(id: number, clusterId: number | null): void {
        // A-5: cached — persistClusters() calls this once per clustered node.
        if (!this._updateClusterStmt) this._updateClusterStmt = this.db.prepare('UPDATE nodes SET cluster_id = ? WHERE id = ?');
        this._updateClusterStmt.run(clusterId, id);
    }

    public updateMetrics(id: number, metrics: { loc?: number, cyclomatic?: number, fan_in?: number, fan_out?: number, fan_in_dynamic?: number, fan_out_dynamic?: number }): void {
        const sets: string[] = [];
        const values: any[] = [];

        if (metrics.loc !== undefined) { sets.push('loc = ?'); values.push(metrics.loc); }
        if (metrics.cyclomatic !== undefined) { sets.push('cyclomatic = ?'); values.push(metrics.cyclomatic); }
        if (metrics.fan_in !== undefined) { sets.push('fan_in = ?'); values.push(metrics.fan_in); }
        if (metrics.fan_out !== undefined) { sets.push('fan_out = ?'); values.push(metrics.fan_out); }
        if (metrics.fan_in_dynamic !== undefined) { sets.push('fan_in_dynamic = ?'); values.push(metrics.fan_in_dynamic); }
        if (metrics.fan_out_dynamic !== undefined) { sets.push('fan_out_dynamic = ?'); values.push(metrics.fan_out_dynamic); }

        if (sets.length === 0) return;

        values.push(id);
        const stmt = this.db.prepare(`UPDATE nodes SET ${sets.join(', ')} WHERE id = ?`);
        stmt.run(...values);
    }

    /**
     * Breaks a search query into the pieces the keyword search needs.
     * `terms` are lowercase words (camelCase, snake_case, paths and punctuation
     * all split), `joined` is the query as one identifier ("calculate_checksum"
     * and "calculateChecksum" both give "calculatechecksum"), and `pathKey` is
     * the query as a lowercase forward-slash path or `path#symbol` suffix.
     */
    private static parseSearchQuery(query: string): { terms: string[]; joined: string; pathKey: string } {
        // "executeTool()" and "calculateChecksum(file)" name the function, not its arguments.
        const norm = query.replace(/\([^)]*\)?/g, ' ').replace(/[*"']/g, '').replace(/\\/g, '/').trim();
        const split = norm
            .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
            .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
            .toLowerCase()
            .split(/[^\p{L}\p{N}]+/u)
            .filter(t => t.length > 0);
        const terms = [...new Set(split)].slice(0, 8);
        const hash = norm.lastIndexOf('#');
        const namePart = hash >= 0 ? norm.slice(hash + 1) : (norm.includes('/') ? '' : norm);
        const joined = namePart.toLowerCase().replace(/[^\p{L}\p{N}.]+/gu, '').replace(/^\.+|\.+$/g, '');
        const pathKey = norm.toLowerCase().replace(/\s+/g, '');
        return { terms, joined, pathKey };
    }

    private static escapeLike(term: string): string {
        return term.replace(/[\\%_]/g, '\\$&');
    }

    /** Edit distance, giving up (returning max + 1) once it must exceed `max`. */
    private static boundedEditDistance(a: string, b: string, max: number): number {
        if (Math.abs(a.length - b.length) > max) return max + 1;
        let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
        for (let i = 1; i <= a.length; i++) {
            const cur = [i];
            let rowMin = i;
            for (let j = 1; j <= b.length; j++) {
                cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
                if (cur[j] < rowMin) rowMin = cur[j];
            }
            if (rowMin > max) return max + 1;
            prev = cur;
        }
        return prev[b.length];
    }

    public searchSymbols(
        query: string, 
        limit: number = 20, 
        filters?: { 
            symbol_type?: SymbolType, 
            language?: string, 
            visibility?: Visibility 
        }
    ): CodeNode[] {
        const parsed = NodeRepository.parseSearchQuery(query);
        if (parsed.terms.length === 0) return [];
        const { joined, pathKey } = parsed;

        const filterClauses: string[] = [];
        const filterParams: any[] = [];
        if (filters?.symbol_type) {
            filterClauses.push('n.symbol_type = ?');
            filterParams.push(filters.symbol_type);
        }
        if (filters?.language) {
            filterClauses.push('n.language = ?');
            filterParams.push(filters.language);
        }
        if (filters?.visibility) {
            filterClauses.push('n.visibility = ?');
            filterParams.push(filters.visibility);
        }
        const whereClause = filterClauses.length > 0 ? `AND ${filterClauses.join(' AND ')}` : '';
        const fetchCap = Math.max(limit * 10, 100);

        const nameOf = (row: NodeRow): string => {
            const qn = String(row.qualified_name).toLowerCase();
            return String(row.symbol_name ?? qn.slice(qn.lastIndexOf('#') + 1)).toLowerCase();
        };

        // Candidates, by id; `fromDoc` marks rows found only through their docstring.
        const found = new Map<number, { row: NodeRow; order: number; fromDoc: boolean }>();
        const add = (rows: NodeRow[], fromDoc = false): void => {
            for (const row of rows) {
                const id = row.id as number;
                if (!found.has(id)) found.set(id, { row, order: found.size, fromDoc });
            }
        };
        const all = (sql: string, ...params: any[]): NodeRow[] => {
            try {
                return this.db.prepare(sql).all(...params) as NodeRow[];
            } catch {
                return [];
            }
        };
        const hasNameHit = (terms: string[]): boolean => {
            for (const { row } of found.values()) {
                const name = nameOf(row);
                if ((joined && name.includes(joined)) || terms.every(t => name.includes(t))) return true;
            }
            return false;
        };
        const like = (column: string, terms: string[]) => ({
            sql: terms.map(() => `${column} LIKE ? ESCAPE '\\'`).join(' AND '),
            params: terms.map(t => `%${NodeRepository.escapeLike(t)}%`),
        });

        const gather = (terms: string[], mode: 'and' | 'or'): void => {
            if (mode === 'and' && joined) {
                add(all(`SELECT n.* FROM nodes n WHERE n.symbol_name = ? ${whereClause} LIMIT 50`, joined, ...filterParams));
            }
            // Every word is a prefix, so "calc check" finds calculate_checksum's file;
            // the joined form finds a whole identifier whose camelCase parts were
            // lost when it was lowercased. Quoting keeps AND/OR/NOT plain words.
            const group = terms.map(t => `"${t}"*`).join(mode === 'and' ? ' ' : ' OR ');
            const ftsQuery = mode === 'and' && joined && /^[\p{L}\p{N}]+$/u.test(joined) && joined.length > 1
                ? `(${group}) OR "${joined}"*` : group;
            add(all(
                `SELECT n.* FROM fts_symbols f JOIN nodes n ON f.rowid = n.id WHERE fts_symbols MATCH ? ${whereClause} ORDER BY rank LIMIT ?`,
                ftsQuery, ...filterParams, fetchCap));
            if (mode === 'and' && !hasNameHit(terms)) {
                // The words are inside identifiers ("calculate" and "checksum" in
                // calculatechecksum): only a substring match finds them.
                const l = like('n.qualified_name', terms);
                add(all(`SELECT n.* FROM nodes n WHERE ${l.sql} ${whereClause} ORDER BY length(n.qualified_name) LIMIT 300`, ...l.params, ...filterParams));
                if (terms.length >= 2 && !hasNameHit(terms)) {
                    const d = like('n.docstring', terms);
                    add(all(`SELECT n.* FROM nodes n WHERE n.docstring IS NOT NULL AND ${d.sql} ${whereClause} LIMIT 50`, ...d.params, ...filterParams), true);
                }
            }
        };

        let terms = parsed.terms;
        gather(terms, 'and');
        if (found.size === 0) {
            const ascii = terms.filter(t => /^[\x00-\x7f]+$/.test(t));
            if (ascii.length > 0 && ascii.length < terms.length) {
                terms = ascii; // a Korean word beside an identifier: the identifier is the search
                gather(terms, 'and');
            }
        }
        if (found.size === 0 && terms.length > 1) gather(terms, 'or');
        let editDistance = new Map<number, number>();
        if (found.size === 0 && /^[a-z0-9_.]{5,}$/.test(joined)) {
            // A typo: nothing contains the words, so look for the nearest name.
            const maxEdits = joined.length >= 8 ? 2 : 1;
            const names = all(`SELECT n.id, n.symbol_name, n.qualified_name FROM nodes n WHERE n.symbol_type != 'file' ${whereClause}`, ...filterParams);
            const near: Array<{ id: number; d: number }> = [];
            for (const r of names) {
                const name = nameOf(r);
                const d = Math.min(
                    NodeRepository.boundedEditDistance(joined, name, maxEdits),
                    NodeRepository.boundedEditDistance(joined, name.slice(name.lastIndexOf('.') + 1), maxEdits));
                if (d <= maxEdits) near.push({ id: r.id as number, d });
            }
            near.sort((a, b) => a.d - b.d);
            const top = near.slice(0, 50);
            if (top.length > 0) {
                add(all(`SELECT n.* FROM nodes n WHERE n.id IN (${top.map(() => '?').join(',')})`, ...top.map(t => t.id)));
                editDistance = new Map(top.map(t => [t.id, t.d]));
            }
        }
        if (found.size === 0) return [];

        const mentionsTests = terms.some(t => t.startsWith('test') || t.startsWith('fixture') || t.startsWith('example'));
        const pathy = pathKey.includes('/') || pathKey.includes('#');
        const scored = [...found.values()].map(({ row, order, fromDoc }) => {
            const qn = String(row.qualified_name).toLowerCase();
            const name = nameOf(row);
            const last = name.slice(name.lastIndexOf('.') + 1);
            let s = 0;
            if (joined) {
                if (name === joined) s += 100;
                else if (last === joined) s += 90;
                else if (name.startsWith(joined) || last.startsWith(joined)) s += 60;
                else if (name.includes(joined)) s += 45;
            }
            if (pathy && qn.endsWith(pathKey)) s += 120;
            let nameHits = 0;
            let pathHits = 0;
            for (const t of terms) {
                if (name.includes(t)) nameHits++;
                else if (qn.includes(t)) pathHits++;
            }
            s += nameHits * 12 + pathHits * 3;
            if (nameHits + pathHits === terms.length) s += 15;
            if (nameHits === terms.length) s += 15;
            const type = String(row.symbol_type);
            if (type === 'class' || type === 'interface' || type === 'function' || type === 'method') s += 6;
            else if (type !== 'file') s -= 4;
            if (!mentionsTests && /\/(tests?|fixtures?|examples?)\//.test(qn)) s -= 12;
            if (fromDoc) s += 10;
            const d = editDistance.get(row.id as number);
            if (d !== undefined) s += 80 - 20 * d;
            s += Math.log1p(Number(row.fan_in) || 0) * 1.5;
            s -= name.length * 0.05 + order * 0.02;
            return { row, s };
        });
        scored.sort((a, b) => b.s - a.s);
        return scored.slice(0, limit).map(x => this.mapRowToNode(x.row));
    }

    /**
     * Dead-code candidates: functions and methods with no callers.
     *
     * fan_in counts `calls` edges, so it says nothing about symbols that are
     * never called by name: data assets (JSON / YAML keys, Markdown sections),
     * fields, imports and types. Those are not candidates (#21). Also excluded:
     * - names the runtime calls implicitly (constructors, Python `__x__`, Go
     *   `init`, `main`) and code in test files (run by the test framework)
     * - entry points, abstract members, decorated or annotated definitions
     *   (`@app.route`, `@property`, `@Override`: framework or dispatch calls)
     * - members of types that inherit or implement (polymorphic overrides)
     * - local functions defined inside another function (returned or passed
     *   by reference, as decorators and callbacks are)
     *
     * HIGH   : private — nothing outside its scope can call it
     * MEDIUM : not private but marked internal (`_name`, protected)
     * LOW    : public — may still be external API or a registered callback
     */
    public findDeadCodeCandidates(tier: 'high' | 'medium' | 'low'): CodeNode[] {
        const hasTag = (tag: string) => `EXISTS (SELECT 1 FROM node_tags nt WHERE nt.node_id = n.id AND nt.tag = '${tag}')`;
        const COMMON_FILTER = `
            WHERE n.fan_in = 0
            AND n.symbol_type IN (${DEAD_CODE_SYMBOL_TYPES.map(t => `'${t}'`).join(', ')})
            AND NOT ${hasTag('trait:entrypoint')}
            AND NOT ${hasTag('trait:abstract')}
            AND NOT ${hasTag('trait:decorated')}
            AND NOT EXISTS (
                SELECT 1 FROM edges cont
                JOIN edges impl ON impl.from_id = cont.from_id
                WHERE cont.to_id = n.id
                AND cont.edge_type = 'contains'
                AND impl.edge_type IN ('implements', 'inherits')
            )
            AND NOT EXISTS (
                SELECT 1 FROM nodes outer_fn
                WHERE outer_fn.file_path = n.file_path
                AND outer_fn.id != n.id
                AND outer_fn.symbol_type IN ('function', 'method')
                AND outer_fn.start_line <= n.start_line AND outer_fn.end_line >= n.end_line
                AND (outer_fn.start_line < n.start_line OR outer_fn.end_line > n.end_line)
            )
            AND NOT EXISTS (
                SELECT 1 FROM nodes owner
                JOIN edges rel ON rel.from_id = owner.id AND rel.edge_type IN ('implements', 'inherits')
                WHERE owner.file_path = n.file_path
                AND owner.symbol_type IN ('class', 'interface')
                AND n.qualified_name LIKE owner.qualified_name || '.%'
            )
        `;

        let tierFilter: string;
        switch (tier) {
            case 'high':
                tierFilter = `AND n.visibility = 'private'`;
                break;
            case 'medium':
                tierFilter = `AND n.visibility != 'private' AND ${hasTag('trait:internal')}`;
                break;
            case 'low':
                tierFilter = `AND n.visibility != 'private' AND NOT ${hasTag('trait:internal')}`;
                break;
        }

        const rows = this.db.prepare(`SELECT n.* FROM nodes n ${COMMON_FILTER} ${tierFilter}`).all() as NodeRow[];
        const testFiles = new Set((this.db.prepare('SELECT DISTINCT file_path FROM test_specs').all() as { file_path: string }[]).map(r => r.file_path));
        return rows.map(row => this.mapRowToNode(row))
            .filter(node => !isImplicitlyCalled(node) && !testFiles.has(node.file_path));
    }

    /** Number of symbols find_dead_code can judge (see findDeadCodeCandidates). */
    public countDeadCodeAnalyzable(): number {
        return (this.db.prepare(
            `SELECT COUNT(*) AS c FROM nodes WHERE symbol_type IN (${DEAD_CODE_SYMBOL_TYPES.map(t => `'${t}'`).join(', ')})`
        ).get() as { c: number }).c;
    }

    public findNodesBySymbolName(name: string): CodeNode[] {
        // A-4: probe the indexed symbol_name column (the bare name after '#'),
        // replacing the unindexable `qualified_name LIKE '%#name'` full scan.
        // createNode() sets symbol_name = extractSymbolName(qualified_name), so a
        // GLOBAL symbol (no '#') has symbol_name == qualified_name — a single
        // equality probe on symbol_name therefore covers both suffixed and
        // global forms, and an OR on qualified_name would be redundant.
        //
        // idx_nodes_symbol_name is declared COLLATE NOCASE so this
        // case-insensitive equality resolves to an indexed SEARCH rather than a
        // full SCAN. A `... COLLATE NOCASE` query against a BINARY index cannot
        // use the index, so the index collation MUST match the query collation.
        if (!this._bySymbolNameStmt) {
            this._bySymbolNameStmt = this.db.prepare(
                'SELECT * FROM nodes WHERE symbol_name = ? COLLATE NOCASE'
            );
        }
        const rows = this._bySymbolNameStmt.all(name);
        return rows.map(row => this.mapRowToNode(row));
    }

    public mapRowToNode(row: any): CodeNode {
        return {
            id: row.id,
            qualified_name: row.qualified_name,
            symbol_type: row.symbol_type as SymbolType,
            language: row.language,
            file_path: row.file_path,
            start_line: row.start_line,
            end_line: row.end_line,
            visibility: row.visibility as Visibility,
            is_generated: row.is_generated === 1,
            last_updated_commit: row.last_updated_commit,
            version: row.version,
            checksum: row.checksum,
            modifiers: row.modifiers ? safeJsonParse<string[]>(row.modifiers, []) : undefined,
            signature: row.signature,
            return_type: row.return_type,
            field_type: row.field_type,
            loc: row.loc,
            cyclomatic: row.cyclomatic,
            fan_in: row.fan_in,
            fan_out: row.fan_out,
            fan_in_dynamic: row.fan_in_dynamic,
            fan_out_dynamic: row.fan_out_dynamic,
            cluster_id: row.cluster_id,
            remote_project_path: row.remote_project_path,
            tags: row.tags ? safeJsonParse<string[]>(row.tags, []) : undefined,
            history: row.history ? safeJsonParse<{ hash: string; message: string; author: string; date: string }[]>(row.history, []) : undefined,
            docstring: row.docstring ?? undefined
        };
    }
}
