/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import { Database, Statement } from 'better-sqlite3';
import { CodeEdge, EdgeType } from '../types';

/** Raw SQLite row from the edges table */
interface EdgeRow {
    id: number;
    from_id: number;
    to_id: number;
    edge_type: EdgeType;
    dynamic: 0 | 1;
    call_site_line: number | null;
}

/** An edge from another file, identified by its target's name (see getEdgesIntoFile). */
export interface IncomingFileEdge extends Omit<CodeEdge, 'to_id'> {
    /** Kept when the edge is put back: the order of a class's bases is that of their edges. */
    id: number;
    from_file: string;
    to_qname: string;
}

/**
 * EdgeRepository handles CRUD operations for the 'edges' table.
 */
export class EdgeRepository {
    // Cached prepared statements
    private _insertStmt?: Statement;
    private _allStmt?: Statement;
    private _outAllStmt?: Statement;
    private _outTypedStmt?: Statement;
    private _inAllStmt?: Statement;
    private _inTypedStmt?: Statement;
    private _deleteStmt?: Statement;
    private _inWithCallerStmt?: Statement;
    private _outWithCalleeStmt?: Statement;
    private _intoFileStmt?: Statement;

    constructor(private db: Database) { }

    /**
     * A-11: drop all cached prepared statements so they get re-prepared
     * against the current schema. Call this after running migrations on
     * a database whose EdgeRepository was constructed beforehand.
     */
    public invalidateStatementCache(): void {
        this._insertStmt = undefined;
        this._allStmt = undefined;
        this._outAllStmt = undefined;
        this._outTypedStmt = undefined;
        this._inAllStmt = undefined;
        this._inTypedStmt = undefined;
        this._deleteStmt = undefined;
        this._inWithCallerStmt = undefined;
        this._outWithCalleeStmt = undefined;
        this._intoFileStmt = undefined;
    }

    public createEdge(edge: CodeEdge & { id?: number }): void {
        if (!this._insertStmt) {
            this._insertStmt = this.db.prepare(
                'INSERT INTO edges (id, from_id, to_id, edge_type, dynamic, call_site_line) VALUES (?, ?, ?, ?, ?, ?)'
            );
        }
        this._insertStmt.run(edge.id ?? null, edge.from_id, edge.to_id, edge.edge_type, edge.dynamic ? 1 : 0, edge.call_site_line || null);
    }

    public getAllEdges(): CodeEdge[] {
        if (!this._allStmt) {
            this._allStmt = this.db.prepare('SELECT * FROM edges');
        }
        return (this._allStmt.all() as EdgeRow[]).map(row => this.mapRowToEdge(row));
    }

    /**
     * A-4: returns all edges whose edge_type is in the given list, in a single
     * scan. Used by reTagAllNodes() to build the tag-propagation adjacency
     * once instead of issuing one getOutgoingEdges() query per node per pass.
     * Not cached: the placeholder arity varies with the input.
     */
    public getEdgesByTypes(types: EdgeType[]): CodeEdge[] {
        if (types.length === 0) return [];
        const placeholders = types.map(() => '?').join(', ');
        const stmt = this.db.prepare(`SELECT * FROM edges WHERE edge_type IN (${placeholders})`);
        return (stmt.all(...types) as EdgeRow[]).map(row => this.mapRowToEdge(row));
    }

    public getOutgoingEdges(nodeId: number, edgeType?: EdgeType): CodeEdge[] {
        if (edgeType) {
            if (!this._outTypedStmt) {
                this._outTypedStmt = this.db.prepare('SELECT * FROM edges WHERE from_id = ? AND edge_type = ?');
            }
            return (this._outTypedStmt.all(nodeId, edgeType) as EdgeRow[]).map(row => this.mapRowToEdge(row));
        }
        if (!this._outAllStmt) {
            this._outAllStmt = this.db.prepare('SELECT * FROM edges WHERE from_id = ?');
        }
        return (this._outAllStmt.all(nodeId) as EdgeRow[]).map(row => this.mapRowToEdge(row));
    }

    public getIncomingEdges(nodeId: number, edgeType?: EdgeType): CodeEdge[] {
        if (edgeType) {
            if (!this._inTypedStmt) {
                this._inTypedStmt = this.db.prepare('SELECT * FROM edges WHERE to_id = ? AND edge_type = ?');
            }
            return (this._inTypedStmt.all(nodeId, edgeType) as EdgeRow[]).map(row => this.mapRowToEdge(row));
        }
        if (!this._inAllStmt) {
            this._inAllStmt = this.db.prepare('SELECT * FROM edges WHERE to_id = ?');
        }
        return (this._inAllStmt.all(nodeId) as EdgeRow[]).map(row => this.mapRowToEdge(row));
    }

    /**
     * Callers of a node, with their qualified names (one JOIN, no N+1): incoming
     * call edges only, not the file's `defines`, nor subclasses' `inherits`.
     */
    public getIncomingEdgesWithCallerNames(nodeId: number): { qualified_name: string | null; call_site_line: number | null; edge_type: string }[] {
        if (!this._inWithCallerStmt) {
            this._inWithCallerStmt = this.db.prepare(
                `SELECT n.qualified_name, e.call_site_line, e.edge_type
                 FROM edges e
                 LEFT JOIN nodes n ON n.id = e.from_id
                 WHERE e.to_id = ? AND e.edge_type IN ('calls', 'dynamic_calls')`
            );
        }
        return this._inWithCallerStmt.all(nodeId) as { qualified_name: string | null; call_site_line: number | null; edge_type: string }[];
    }

    /**
     * Callees of a node, with their qualified names (one JOIN, no N+1): outgoing
     * call edges only, not what it `defines`, `contains` or `inherits`.
     */
    public getOutgoingEdgesWithCalleeNames(nodeId: number): { qualified_name: string | null; call_site_line: number | null; edge_type: string }[] {
        if (!this._outWithCalleeStmt) {
            this._outWithCalleeStmt = this.db.prepare(
                `SELECT n.qualified_name, e.call_site_line, e.edge_type
                 FROM edges e
                 LEFT JOIN nodes n ON n.id = e.to_id
                 WHERE e.from_id = ? AND e.edge_type IN ('calls', 'dynamic_calls')`
            );
        }
        return this._outWithCalleeStmt.all(nodeId) as { qualified_name: string | null; call_site_line: number | null; edge_type: string }[];
    }

    /**
     * The edges that nodes of other files have to the nodes of `filePath`,
     * with the target's qualified name: what is needed to put an edge back
     * after the file's nodes were replaced and got new ids.
     */
    public getEdgesIntoFile(filePath: string): IncomingFileEdge[] {
        if (!this._intoFileStmt) {
            this._intoFileStmt = this.db.prepare(
                `SELECT e.id, e.from_id, f.file_path AS from_file, t.qualified_name AS to_qname,
                        e.edge_type, e.dynamic, e.call_site_line
                 FROM nodes t
                 JOIN edges e ON e.to_id = t.id
                 JOIN nodes f ON f.id = e.from_id
                 WHERE t.file_path = ? AND f.file_path <> t.file_path`
            );
        }
        return (this._intoFileStmt.all(filePath) as any[]).map(row => ({
            id: row.id,
            from_id: row.from_id,
            from_file: row.from_file,
            to_qname: row.to_qname,
            edge_type: row.edge_type as EdgeType,
            dynamic: row.dynamic === 1,
            call_site_line: row.call_site_line ?? undefined,
        }));
    }

    public deleteEdgesByNodeId(nodeId: number): void {
        if (!this._deleteStmt) {
            this._deleteStmt = this.db.prepare('DELETE FROM edges WHERE from_id = ? OR to_id = ?');
        }
        this._deleteStmt.run(nodeId, nodeId);
    }

    private mapRowToEdge(row: any): CodeEdge {
        return {
            from_id: row.from_id,
            to_id: row.to_id,
            edge_type: row.edge_type as EdgeType,
            dynamic: row.dynamic === 1,
            call_site_line: row.call_site_line
        };
    }
}
