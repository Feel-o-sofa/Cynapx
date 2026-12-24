/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import { NodeRepository } from '../db/node-repository';
import { EdgeRepository } from '../db/edge-repository';
import { CodeNode, CodeEdge, EdgeType } from '../types';
import { Logger } from '../utils/logger';
import { toCanonical } from '../utils/paths';
import { isConstructorName } from '../utils/symbol-names';

const log = new Logger('GraphEngine');

export type TraversalStrategy = 'DFS' | 'BFS';

const DEFAULT_CLUSTER_MAX_NODES = 200_000;

/** Parse CYNAPX_CLUSTER_SEED into a finite seed, or undefined when unset/invalid. */
export function parseClusterSeed(raw: string | undefined): number | undefined {
    if (raw === undefined || raw.trim() === '') return undefined;
    const n = Number(raw);
    if (!Number.isFinite(n)) return undefined;
    // mulberry32 seeds on a uint32; truncate to an integer for stability.
    return Math.trunc(n);
}

/** Parse CYNAPX_CLUSTER_MAX_NODES; falls back to the default for unset/invalid values. */
export function parseClusterMaxNodes(raw: string | undefined): number {
    if (raw === undefined || raw.trim() === '') return DEFAULT_CLUSTER_MAX_NODES;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return DEFAULT_CLUSTER_MAX_NODES;
    return Math.trunc(n);
}

/**
 * mulberry32 — a tiny, fast, well-distributed 32-bit seeded PRNG.
 * Returns a function producing floats in [0, 1). Used to make clustering
 * deterministic when CYNAPX_CLUSTER_SEED is set (A-5, Phase 14-4).
 */
export function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return function () {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * In-place Fisher-Yates (Knuth) shuffle — produces a uniform permutation.
 * Replaces the biased `sort(() => Math.random() - 0.5)` (A-5/O-4, Phase 14-4).
 * `rng` defaults to Math.random (non-deterministic); pass a seeded PRNG for
 * reproducible ordering. Mutates and returns `arr`.
 */
export function fisherYatesShuffle<T>(arr: T[], rng: () => number = Math.random): T[] {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        const tmp = arr[i];
        arr[i] = arr[j];
        arr[j] = tmp;
    }
    return arr;
}

/** Escapes LIKE wildcards so a name is matched literally (`ESCAPE '\\'`). */
/** Languages whose methods are defined out of line, in a file that includes the class's header. */
const C_FAMILY = new Set(['c', 'cpp']);

function escapeLike(text: string): string {
    return text.replace(/[\\%_]/g, c => `\\${c}`);
}

export interface TraversalPathStep {
    nodeId: number;
    edge?: CodeEdge;
}

export interface TraversalResult {
    node: CodeNode;
    distance: number;
    path: TraversalPathStep[];
}

/**
 * LRUCache is a simple Least Recently Used cache backed by a Map.
 * Map maintains insertion order; delete + re-insert on access gives O(1) LRU semantics.
 */
class LRUCache<K, V> {
    private readonly _map = new Map<K, V>();
    private readonly _max: number;

    constructor(max: number) {
        this._max = max;
    }

    get(key: K): V | undefined {
        if (!this._map.has(key)) return undefined;
        // Move to tail (most-recently-used position)
        const value = this._map.get(key)!;
        this._map.delete(key);
        this._map.set(key, value);
        return value;
    }

    set(key: K, value: V): void {
        if (this._map.has(key)) {
            this._map.delete(key);
        }
        this._map.set(key, value);
        // Evict least-recently-used entry (head of Map iteration)
        if (this._map.size > this._max) {
            const oldest = this._map.keys().next().value as K;
            this._map.delete(oldest);
        }
    }

    has(key: K): boolean {
        return this._map.has(key);
    }

    delete(key: K): boolean {
        return this._map.delete(key);
    }

    clear(): void {
        this._map.clear();
    }

    get size(): number {
        return this._map.size;
    }
}

/**
 * GraphEngine implements the logic for graph traversal and symbol resolution.
 */
export class GraphEngine {
    private nodeCache = new LRUCache<number, CodeNode>(10_000);
    private qnameCache = new LRUCache<string, CodeNode>(10_000);
    private impactCache = new LRUCache<string, { timestamp: number, results: TraversalResult[] }>(5_000);
    /** overriddenMethods() per method id; cleared with the other caches when the index changes. */
    private dispatchCache = new LRUCache<number, CodeNode[]>(10_000);
    /** Go interface methods by (lowercase) member name, built on first use. */
    private goInterfaceMethods?: Map<string, CodeNode[]>;

    constructor(
        public nodeRepo: NodeRepository,
        private _edgeRepo: EdgeRepository
    ) { }

    public get edgeRepo(): EdgeRepository {
        return this._edgeRepo;
    }

    private _generation = 0;
    /** Changes whenever the graph was written: results computed under another value are stale. */
    public get generation(): number { return this._generation; }

    public invalidateCache(): void {
        this._generation++;
        this.impactCache = new LRUCache<string, { timestamp: number, results: TraversalResult[] }>(5_000);
        this.nodeCache = new LRUCache<number, CodeNode>(10_000);
        this.qnameCache = new LRUCache<string, CodeNode>(10_000);
        this.dispatchCache = new LRUCache<number, CodeNode[]>(10_000);
        this.goInterfaceMethods = undefined;
    }

    public getNodeByQualifiedName(qualifiedName: string): CodeNode | null {
        if (this.qnameCache.has(qualifiedName)) {
            return this.qnameCache.get(qualifiedName)!;
        }
        // Qnames are stored canonical (lowercase, `/`); an agent may write the
        // path as it appears on disk (`/src/App.php#App.handle`).
        const node = this.nodeRepo.getNodeByQualifiedName(qualifiedName)
            ?? (toCanonical(qualifiedName) !== qualifiedName ? this.nodeRepo.getNodeByQualifiedName(toCanonical(qualifiedName)) : null);
        if (node && node.id) {
            this.qnameCache.set(qualifiedName, node);
            this.nodeCache.set(node.id, node);
        }
        return node;
    }

    public getNodeById(id: number): CodeNode | null {
        if (this.nodeCache.has(id)) {
            return this.nodeCache.get(id)!;
        }
        const node = this.nodeRepo.getNodeById(id);
        if (node && node.id) {
            this.nodeCache.set(id, node);
            this.qnameCache.set(node.qualified_name, node);
        }
        return node;
    }

    /**
     * Checks if a node is a Shadow Node pointing to a remote project.
     */
    public isShadowNode(node: CodeNode): boolean {
        return !!node.remote_project_path;
    }

    public clearCache(): void {
        this.nodeCache.clear();
        this.qnameCache.clear();
        this.impactCache.clear();
        this.dispatchCache.clear();
        this.goInterfaceMethods = undefined;
    }

    public getOutgoingEdges(nodeId: number, edgeType?: EdgeType): CodeEdge[] {
        return this._edgeRepo.getOutgoingEdges(nodeId, edgeType);
    }

    public getIncomingEdges(nodeId: number, edgeType?: EdgeType): CodeEdge[] {
        return this._edgeRepo.getIncomingEdges(nodeId, edgeType);
    }

    public getIncomingEdgesWithCallerNames(nodeId: number): { qualified_name: string | null; call_site_line: number | null; edge_type: string }[] {
        return this._edgeRepo.getIncomingEdgesWithCallerNames(nodeId);
    }

    public getOutgoingEdgesWithCalleeNames(nodeId: number): { qualified_name: string | null; call_site_line: number | null; edge_type: string }[] {
        return this._edgeRepo.getOutgoingEdgesWithCalleeNames(nodeId);
    }

    /**
     * Returns all edges in the knowledge graph.
     */
    public getAllEdges(): CodeEdge[] {
        return this._edgeRepo.getAllEdges();
    }

    /**
     * Returns all nodes in the knowledge graph.
     */
    public getAllNodes(): CodeNode[] {
        return this.nodeRepo.getAllNodes();
    }

    /**
     * Executes the Label Propagation Algorithm (LPA) for community detection.
     * O(V + E) per iteration, typically converges in <20 iterations.
     * Groups symbols into logical clusters and saves results to DB.
     */
    public async performClustering(): Promise<{ clusterCount: number, nodesClustered: number }> {
        // A-2 (Phase 14-4): large-graph guard. performClustering() loads the full
        // node/edge set plus adjacency + label maps into memory; on very large
        // monorepos (hundreds of thousands of symbols) this risks RSS blow-up / GC
        // pressure. Until the proper subgraph-partitioning approach (O-5, deferred)
        // lands, skip clustering above a threshold with a warning rather than risk
        // an OOM. Threshold is configurable via CYNAPX_CLUSTER_MAX_NODES (default 200k).
        //
        // M-4 (Phase 15-1): count-first guard. Probe the node count with a single
        // COUNT(*) BEFORE getAllNodes()/getAllEdges() materialize the full set, so
        // the guard's OOM defense triggers without first loading hundreds of MB of
        // node objects. Same return shape and warning as the P14-4 guard.
        const maxNodes = parseClusterMaxNodes(process.env.CYNAPX_CLUSTER_MAX_NODES);
        const nodeCount = this.nodeRepo.countNodes();
        if (nodeCount > maxNodes) {
            log.warn('Skipping clustering: node count exceeds CYNAPX_CLUSTER_MAX_NODES guard', {
                nodeCount,
                maxNodes,
                note: 'full subgraph partitioning is deferred (O-5)',
            });
            return { clusterCount: 0, nodesClustered: 0 };
        }

        const nodes = this.nodeRepo.getAllNodes();
        const edges = this._edgeRepo.getAllEdges();
        if (nodes.length === 0) return { clusterCount: 0, nodesClustered: 0 };

        // A-5 (Phase 14-4): optional deterministic clustering. When
        // CYNAPX_CLUSTER_SEED is set to a finite number, use a seeded PRNG so the
        // same input graph yields identical cluster assignments across runs.
        // Unset → Math.random() (non-deterministic, original behavior).
        const seed = parseClusterSeed(process.env.CYNAPX_CLUSTER_SEED);
        const rng: () => number = seed === undefined ? Math.random : mulberry32(seed);

        // Build adjacency (undirected) — O(E)
        const adjacency = new Map<number, number[]>();
        for (const n of nodes) adjacency.set(n.id!, []);
        for (const e of edges) {
            adjacency.get(e.from_id)?.push(e.to_id);
            adjacency.get(e.to_id)?.push(e.from_id);
        }

        const nodeMap = new Map(nodes.map(n => [n.id!, n]));

        // Initialize: each node gets its own label
        const label = new Map<number, number>();
        for (const n of nodes) label.set(n.id!, n.id!);

        // Label propagation — O(V + E) per iteration
        const MAX_ITER = 20;
        for (let iter = 0; iter < MAX_ITER; iter++) {
            let changed = false;

            // Shuffle node order each iteration to avoid label propagation bias.
            // Uses an unbiased Fisher-Yates shuffle (A-5/O-4). `rng` is seeded when
            // CYNAPX_CLUSTER_SEED is set (deterministic) and Math.random otherwise.
            const order = fisherYatesShuffle([...nodes], rng);

            for (const node of order) {
                const neighbors = adjacency.get(node.id!) || [];
                if (neighbors.length === 0) continue;

                // Count neighbor label frequencies
                const freq = new Map<number, number>();
                for (const nbId of neighbors) {
                    const lbl = label.get(nbId)!;
                    freq.set(lbl, (freq.get(lbl) || 0) + 1);
                }

                // File-proximity bonus: neighbors in same file get +0.5 count
                const currentNode = nodeMap.get(node.id!);
                for (const nbId of neighbors) {
                    const nb = nodeMap.get(nbId);
                    if (currentNode && nb && currentNode.file_path === nb.file_path) {
                        const lbl = label.get(nbId)!;
                        freq.set(lbl, (freq.get(lbl) || 0) + 0.5);
                    }
                }

                // Pick most frequent label (tie-break: keep current)
                let best = label.get(node.id!)!;
                let bestCount = freq.get(best) || 0;
                for (const [lbl, count] of freq) {
                    if (count > bestCount) { best = lbl; bestCount = count; }
                }

                if (best !== label.get(node.id!)) {
                    label.set(node.id!, best);
                    changed = true;
                }
            }

            if (!changed) break;
        }

        // Group nodes by label
        const groups = new Map<number, number[]>();
        for (const [nodeId, lbl] of label) {
            if (!groups.has(lbl)) groups.set(lbl, []);
            groups.get(lbl)!.push(nodeId);
        }
        const clusters = [...groups.values()];

        await this.persistClusters(clusters, nodeMap);
        return { clusterCount: clusters.length, nodesClustered: nodes.length };
    }

    private async persistClusters(clusters: number[][], nodeMap: Map<number, CodeNode>): Promise<void> {
        const db = this.nodeRepo.getDb();
        // A-5: wrap the FULL persist (reset + cluster INSERTs + per-node
        // updateCluster() calls) in a single transaction. Previously only the
        // DELETE/reset was transactional and the thousands of INSERT/UPDATE
        // statements ran in auto-commit mode — one WAL fsync per node and a
        // half-written cluster assignment surviving a mid-run crash.
        db.transaction(() => {
            db.prepare('DELETE FROM logical_clusters').run();
            db.prepare('UPDATE nodes SET cluster_id = NULL').run();

            const insertCluster = db.prepare('INSERT INTO logical_clusters (name, cluster_type, avg_complexity, central_symbol_qname) VALUES (?, ?, ?, ?)');

            for (let i = 0; i < clusters.length; i++) {
                const clusterNodes = clusters[i];
                if (clusterNodes.length < 2) {
                    const node = nodeMap.get(clusterNodes[0]);
                    if (node?.symbol_type !== 'file') continue;
                }

                // Semantic Classification
                let totalComplexity = 0;
                let totalFanIn = 0;
                let totalFanOut = 0;
                let maxCoreness = -1;
                let centralSymbol = '';

                for (const id of clusterNodes) {
                    const node = nodeMap.get(id);
                    if (node) {
                        const complexity = node.cyclomatic || 1;
                        const fanIn = node.fan_in || 0;
                        const fanOut = node.fan_out || 0;

                        totalComplexity += complexity;
                        totalFanIn += fanIn;
                        totalFanOut += fanOut;

                        const coreness = fanOut * complexity;
                        if (coreness > maxCoreness) {
                            maxCoreness = coreness;
                            centralSymbol = node.qualified_name;
                        }
                    }
                }

                const avgComplexity = clusterNodes.length > 0 ? totalComplexity / clusterNodes.length : 0;

                // Classification heuristic
                let type: 'core' | 'utility' | 'domain' = 'domain';
                if (totalFanIn > totalFanOut * 2) type = 'utility';
                else if (totalFanOut > 5 && avgComplexity > 5) type = 'core';

                const name = `cluster_${i + 1}_${type}`;
                const result = insertCluster.run(name, type, avgComplexity, centralSymbol);
                const clusterId = result.lastInsertRowid as number;

                for (const nodeId of clusterNodes) {
                    this.nodeRepo.updateCluster(nodeId, clusterId);
                }
            }
        })();
    }

    /**
     * Traverses the graph starting from a specific node using the given strategy.
     * Includes a hard limit on recursion/iteration depth to preserve invariants.
     */
    public traverse(
        startNodeId: number,
        strategy: TraversalStrategy,
        options: {
            maxDepth?: number;
            direction?: 'outgoing' | 'incoming';
            edgeType?: EdgeType;
            edgeTypes?: readonly EdgeType[];
            useCache?: boolean;
            /**
             * Incoming only: from a method, also step to the interface or base
             * methods it implements or overrides, so callers that reach it
             * through dynamic dispatch are included (see overriddenMethods).
             */
            dispatch?: boolean;
        } = {}
    ): TraversalResult[] {
        const maxDepth = options.maxDepth ?? 5;
        const direction = options.direction ?? 'outgoing';
        const edgeTypes = options.edgeTypes ?? (options.edgeType ? [options.edgeType] : undefined);
        const edgeKey = edgeTypes ? edgeTypes.join(',') : '';
        const useCache = options.useCache ?? true;
        const dispatch = direction === 'incoming' && options.dispatch === true;

        if (useCache && strategy === 'BFS') {
            const cacheKey = `${startNodeId}:${direction}:${edgeKey}:${maxDepth}:${dispatch}`;
            const cached = this.impactCache.get(cacheKey);
            if (cached && (Date.now() - cached.timestamp < 60000)) { // 1 minute cache
                return cached.results;
            }
        }

        const results: TraversalResult[] = [];
        const visited = new Set<number>();

        if (strategy === 'BFS') {
            this.bfs(startNodeId, direction, edgeTypes, maxDepth, results, visited, dispatch);
            
            if (useCache) {
                const cacheKey = `${startNodeId}:${direction}:${edgeKey}:${maxDepth}:${dispatch}`;
                this.impactCache.set(cacheKey, { timestamp: Date.now(), results });
            }
        } else {
            this.dfs(startNodeId, direction, edgeTypes, maxDepth, results);
        }

        return results;
    }

    /**
     * Retrieves nodes and edges for a subgraph, centered around a root symbol.
     */
    public async getGraphData(options: {
        rootQName?: string;
        maxDepth?: number;
    } = {}): Promise<{ nodes: CodeNode[], edges: CodeEdge[] }> {
        let nodesToExport: CodeNode[] = [];
        let edgesToExport: CodeEdge[] = [];

        if (options.rootQName) {
            const root = this.getNodeByQualifiedName(options.rootQName);
            if (!root || !root.id) return { nodes: [], edges: [] };

            const results = this.traverse(root.id, 'BFS', { maxDepth: options.maxDepth ?? 3 });
            nodesToExport = results.map(r => r.node);
            const nodeIds = new Set(nodesToExport.map(n => n.id!));

            for (const id of nodeIds) {
                const outgoing = this.getOutgoingEdges(id);
                for (const e of outgoing) {
                    if (nodeIds.has(e.to_id)) {
                        edgesToExport.push(e);
                    }
                }
            }
        } else {
            const allFiles = this.nodeRepo.getAllNodes().filter(n => n.symbol_type === 'file').slice(0, 10);
            const nodeIds = new Set<number>();
            
            for (const file of allFiles) {
                const results = this.traverse(file.id!, 'BFS', { maxDepth: 1 });
                results.forEach(r => {
                    nodesToExport.push(r.node);
                    nodeIds.add(r.node.id!);
                });
            }

            for (const id of nodeIds) {
                const outgoing = this.getOutgoingEdges(id);
                for (const e of outgoing) {
                    if (nodeIds.has(e.to_id)) {
                        edgesToExport.push(e);
                    }
                }
            }
        }

        // Return unique nodes
        const uniqueNodes = Array.from(new Map(nodesToExport.map(n => [n.id, n])).values());
        return { nodes: uniqueNodes, edges: edgesToExport };
    }

    public async exportToMermaid(options: {
        rootQName?: string;
        maxDepth?: number;
    } = {}): Promise<string> {
        let nodesToExport: CodeNode[] = [];
        let edgesToExport: CodeEdge[] = [];

        if (options.rootQName) {
            const root = this.getNodeByQualifiedName(options.rootQName);
            if (!root || !root.id) return 'graph TD\n  RootNotFound["Root Symbol Not Found"]';

            const results = this.traverse(root.id, 'BFS', { maxDepth: options.maxDepth ?? 3 });
            nodesToExport = results.map(r => r.node);
            const nodeIds = new Set(nodesToExport.map(n => n.id!));

            for (const id of nodeIds) {
                const outgoing = this.getOutgoingEdges(id);
                for (const e of outgoing) {
                    if (nodeIds.has(e.to_id)) {
                        edgesToExport.push(e);
                    }
                }
            }
        } else {
            // Limited full export of the first few files and their contents
            const allFiles = this.nodeRepo.getAllNodes().filter(n => n.symbol_type === 'file').slice(0, 10);
            const nodeIds = new Set<number>();
            
            for (const file of allFiles) {
                const results = this.traverse(file.id!, 'BFS', { maxDepth: 1 });
                results.forEach(r => {
                    nodesToExport.push(r.node);
                    nodeIds.add(r.node.id!);
                });
            }

            for (const id of nodeIds) {
                const outgoing = this.getOutgoingEdges(id);
                for (const e of outgoing) {
                    if (nodeIds.has(e.to_id)) {
                        edgesToExport.push(e);
                    }
                }
            }
        }

        let mermaid = 'graph TD\n';
        
        // Add styling definitions
        mermaid += '  classDef file fill:#fff,stroke:#333,stroke-width:1px,stroke-dasharray: 5 5\n';
        mermaid += '  classDef class fill:#f9f,stroke:#333,stroke-width:2px\n';
        mermaid += '  classDef interface fill:#9ff,stroke:#333,stroke-width:2px\n';
        mermaid += '  classDef method fill:#bbf,stroke:#333,stroke-width:1px\n';
        mermaid += '  classDef function fill:#dfd,stroke:#333,stroke-width:1px\n';
        mermaid += '  classDef remote fill:#ffd,stroke:#f66,stroke-width:2px,stroke-dasharray: 5 5\n';

        // Dedup nodes
        const uniqueNodes = Array.from(new Map(nodesToExport.map(n => [n.id, n])).values());
        
        for (const node of uniqueNodes) {
            const shortName = node.qualified_name.split(/[#.\/]/).pop();
            let label = `${node.symbol_type}: ${shortName}`;
            
            let cssClass = node.symbol_type === 'file' ? ':::file' : 
                           node.symbol_type === 'class' ? ':::class' :
                           node.symbol_type === 'interface' ? ':::interface' :
                           node.symbol_type === 'method' ? ':::method' :
                           node.symbol_type === 'function' ? ':::function' : '';

            if (node.remote_project_path) {
                const projectName = node.qualified_name.split(':')[1];
                label = `[${projectName}] ${label}`;
                cssClass = ':::remote';
            }
            
            mermaid += `  N${node.id}["${label}"]${cssClass}\n`;
        }
        for (const edge of edgesToExport) {
            mermaid += `  N${edge.from_id} -- ${edge.edge_type} --> N${edge.to_id}\n`;
        }
        return mermaid;
    }

    private bfs(
        startId: number,
        direction: 'outgoing' | 'incoming',
        edgeTypes: readonly EdgeType[] | undefined,
        maxDepth: number,
        results: TraversalResult[],
        visited: Set<number>,
        dispatch = false
    ): void {
        interface BfsEntry { id: number; depth: number; parentIndex: number; edge?: CodeEdge; }
        const entries: BfsEntry[] = [];
        // O-1: index-pointer queue (head++) instead of Array.shift() to avoid the
        // O(n) re-index on every dequeue (matches the dfs/reTag pattern in this file).
        const queue: number[] = []; // indices into entries
        let head = 0;

        entries.push({ id: startId, depth: 0, parentIndex: -1 });
        queue.push(0);
        visited.add(startId);

        const reconstructPath = (idx: number): TraversalPathStep[] => {
            const path: TraversalPathStep[] = [];
            while (idx >= 0) {
                path.unshift({ nodeId: entries[idx].id, edge: entries[idx].edge });
                idx = entries[idx].parentIndex;
            }
            return path;
        };

        while (head < queue.length) {
            const entryIdx = queue[head++];
            const entry = entries[entryIdx];

            const node = this.getNodeById(entry.id);
            if (node) {
                results.push({ node, distance: entry.depth, path: reconstructPath(entryIdx) });
            }

            if (entry.depth >= maxDepth) continue;

            const singleType = edgeTypes?.length === 1 ? edgeTypes[0] : undefined;
            const rawEdges = direction === 'outgoing'
                ? this._edgeRepo.getOutgoingEdges(entry.id, singleType)
                : this._edgeRepo.getIncomingEdges(entry.id, singleType);
            const edges = edgeTypes && edgeTypes.length > 1
                ? rawEdges.filter(e => edgeTypes.includes(e.edge_type))
                : rawEdges;
            // A caller of `Repo.save` may run `FileRepo.save`: step from the
            // implementation to the method it implements, at no extra depth,
            // over a synthetic `overrides` edge that marks the path.
            const dispatchEdges: CodeEdge[] = dispatch && node
                ? this.overriddenMethods(node).map(m => ({ from_id: m.id!, to_id: entry.id, edge_type: 'overrides' as EdgeType, dynamic: true }))
                : [];

            for (const edge of [...dispatchEdges, ...edges]) {
                const nextId = direction === 'outgoing' ? edge.to_id : edge.from_id;
                if (!visited.has(nextId)) {
                    visited.add(nextId);
                    const newIdx = entries.length;
                    const depth = edge.edge_type === 'overrides' && edge.dynamic ? entry.depth : entry.depth + 1;
                    entries.push({ id: nextId, depth, parentIndex: entryIdx, edge });
                    queue.push(newIdx);
                }
            }
        }
    }

    /**
     * The interface, trait or base-class methods a method implements or
     * overrides, nearest first, up the whole hierarchy: `FileRepo.save` →
     * `Repo.save`. Explicit `inherits` / `implements` edges give the bases.
     * Go interfaces are implemented implicitly, so there a type implements an
     * interface when its methods include every method the interface declares.
     */
    public overriddenMethods(method: CodeNode): CodeNode[] {
        if (method.id === undefined) return this.computeOverriddenMethods(method);
        let found = this.dispatchCache.get(method.id);
        if (!found) this.dispatchCache.set(method.id, found = this.computeOverriddenMethods(method));
        return found;
    }

    private computeOverriddenMethods(method: CodeNode): CodeNode[] {
        const qname = method.qualified_name;
        const dot = qname.lastIndexOf('.');
        if (method.symbol_type !== 'method' && method.symbol_type !== 'function') return [];
        if (dot < 0 || dot < qname.indexOf('#')) return [];
        const member = qname.slice(dot + 1);
        // `new Base()` never runs the constructor of a subclass.
        if (isConstructorName(member)) return [];
        const ownerPath = qname.slice(qname.indexOf('#') + 1, dot);
        const owner = this.getNodeByQualifiedName(qname.slice(0, dot))
            ?? (method.language === 'go' ? this.goTypeInPackage(method, ownerPath)
                : C_FAMILY.has(method.language) ? this.cTypeInIncludedHeader(method, ownerPath) : null);
        if (!owner || (owner.symbol_type !== 'class' && owner.symbol_type !== 'interface')) return [];

        const found: CodeNode[] = [];
        const seen = new Set<number>([owner.id!]);
        const queue: CodeNode[] = [owner];
        for (let head = 0; head < queue.length && head < 64; head++) {
            for (const base of this.basesOf(queue[head])) {
                if (seen.has(base.id!)) continue;
                seen.add(base.id!);
                const own = this.getNodeByQualifiedName(`${base.qualified_name}.${member}`)
                    ?? (C_FAMILY.has(base.language) ? this.cOutOfLineMember(base, member) : null);
                if (own) found.push(own);
                queue.push(base);
            }
        }
        if (method.language === 'go') found.push(...this.goInterfacesImplementedBy(owner, member).filter(m => !seen.has(m.id!)));
        return found;
    }

    /** Files a file includes (its resolved `depends_on` edges). */
    private includedFiles(filePath: string): Set<string> {
        const db = this.nodeRepo.getDb();
        return new Set((db.prepare(`
            SELECT t.qualified_name AS q FROM edges e JOIN nodes f ON f.id = e.from_id JOIN nodes t ON t.id = e.to_id
            WHERE f.qualified_name = ? AND e.edge_type = 'depends_on'`).all(toCanonical(filePath)) as { q: string }[]).map(r => r.q));
    }

    /** The class a C++ method defined out of line belongs to, declared in a header its file includes. */
    private cTypeInIncludedHeader(method: CodeNode, ownerPath: string): CodeNode | null {
        const headers = this.includedFiles(method.file_path);
        if (headers.size === 0) return null;
        const row = (this.nodeRepo.getDb().prepare(
            `SELECT * FROM nodes WHERE symbol_type IN ('class', 'interface') AND symbol_name = ?`
        ).all(ownerPath) as any[]).find(r => headers.has(r.qualified_name.slice(0, r.qualified_name.indexOf('#'))));
        return row ? this.nodeRepo.mapRowToNode(row) : null;
    }

    /** A C++ base's method defined out of line, in a file that includes the base's header. */
    private cOutOfLineMember(base: CodeNode, member: string): CodeNode | null {
        const basePath = base.qualified_name.slice(base.qualified_name.indexOf('#') + 1);
        const header = toCanonical(base.file_path);
        for (const row of this.nodeRepo.getDb().prepare(
            `SELECT * FROM nodes WHERE symbol_type IN ('function', 'method') AND symbol_name = ?`
        ).all(`${basePath}.${member}`) as any[]) {
            const node = this.nodeRepo.mapRowToNode(row);
            if (toCanonical(node.file_path) !== header && this.includedFiles(node.file_path).has(header)) return node;
        }
        return null;
    }

    /** A Go method's receiver type, declared in another file of the same package. */
    private goTypeInPackage(method: CodeNode, typeName: string): CodeNode | null {
        const pkgDir = method.file_path.replace(/[\\/][^\\/]*$/, '');
        const sep = method.file_path.slice(pkgDir.length, pkgDir.length + 1);
        const row = this.nodeRepo.getDb().prepare(
            `SELECT * FROM nodes WHERE language = 'go' AND symbol_type IN ('class', 'interface') AND symbol_name = ? AND file_path LIKE ? ESCAPE '\\' AND file_path NOT LIKE ? ESCAPE '\\'`
        ).get(typeName, `${escapeLike(pkgDir + sep)}%`, `${escapeLike(pkgDir + sep)}%${sep}%`);
        return row ? this.nodeRepo.mapRowToNode(row) : null;
    }

    private basesOf(type: CodeNode): CodeNode[] {
        return [...this._edgeRepo.getOutgoingEdges(type.id!, 'inherits'), ...this._edgeRepo.getOutgoingEdges(type.id!, 'implements')]
            .map(e => this.getNodeById(e.to_id))
            .filter((n): n is CodeNode => !!n && (n.symbol_type === 'class' || n.symbol_type === 'interface'));
    }

    /** Go interface methods named `member` whose interface `type` satisfies (by method set). */
    private goInterfacesImplementedBy(type: CodeNode, member: string): CodeNode[] {
        // `type` and every type that embeds it (directly or not), which gets
        // `member` promoted and may be the one that satisfies the interface.
        const holders: CodeNode[] = [type];
        const seen = new Set<number>([type.id!]);
        for (let head = 0; head < holders.length && head < 64; head++) {
            for (const e of this._edgeRepo.getIncomingEdges(holders[head].id!, 'inherits')) {
                const embedder = this.getNodeById(e.from_id);
                if (embedder && !seen.has(embedder.id!)) { seen.add(embedder.id!); holders.push(embedder); }
            }
        }
        const candidates = this.goInterfaceMethodsNamed(member);
        if (candidates.length === 0) return [];
        const methodSets = holders.map(h => this.goMethodSet(h, new Set()));
        return candidates.filter(m => {
            const iface = this.getNodeByQualifiedName(m.qualified_name.slice(0, m.qualified_name.lastIndexOf('.')));
            const required = iface ? this.goMethodSet(iface, new Set()) : new Set<string>();
            return required.size > 0 && methodSets.some(own => [...required].every(name => own.has(name)));
        });
    }

    /** Methods declared by Go interfaces, by member name: one scan, then cached. */
    private goInterfaceMethodsNamed(member: string): CodeNode[] {
        if (!this.goInterfaceMethods) {
            const rows = this.nodeRepo.getDb().prepare(
                `SELECT m.* FROM nodes i JOIN nodes m ON m.file_path = i.file_path AND m.qualified_name LIKE i.qualified_name || '.%'
                 WHERE i.language = 'go' AND i.symbol_type = 'interface' AND m.symbol_type = 'method'`
            ).all() as any[];
            this.goInterfaceMethods = new Map();
            for (const row of rows) {
                const node = this.nodeRepo.mapRowToNode(row);
                const name = node.qualified_name.slice(node.qualified_name.lastIndexOf('.') + 1);
                this.goInterfaceMethods.set(name, [...(this.goInterfaceMethods.get(name) ?? []), node]);
            }
        }
        return this.goInterfaceMethods.get(member) ?? [];
    }

    /**
     * A Go type's method names: those declared with it as receiver anywhere in
     * its package (its directory, not subdirectories), plus those promoted
     * from the types it embeds (its `inherits` edges), recursively.
     */
    private goMethodSet(type: CodeNode, seen: Set<number>): Set<string> {
        const names = new Set<string>();
        if (seen.has(type.id!)) return names;
        seen.add(type.id!);
        const typeName = type.qualified_name.slice(type.qualified_name.indexOf('#') + 1);
        const pkgDir = type.file_path.replace(/[\\/][^\\/]*$/, '');
        const sep = type.file_path.slice(pkgDir.length, pkgDir.length + 1);
        const rows = this.nodeRepo.getDb().prepare(
            `SELECT symbol_name FROM nodes WHERE language = 'go' AND symbol_type = 'method' AND symbol_name LIKE ? ESCAPE '\\'
             AND file_path LIKE ? ESCAPE '\\' AND file_path NOT LIKE ? ESCAPE '\\'`
        ).all(`${escapeLike(typeName)}.%`, `${escapeLike(pkgDir + sep)}%`, `${escapeLike(pkgDir + sep)}%${sep}%`) as { symbol_name: string }[];
        for (const r of rows) names.add(r.symbol_name.slice(typeName.length + 1));
        for (const embedded of this.basesOf(type)) for (const name of this.goMethodSet(embedded, seen)) names.add(name);
        return names;
    }

    private dfs(
        currentId: number,
        direction: 'outgoing' | 'incoming',
        edgeTypes: readonly EdgeType[] | undefined,
        maxDepth: number,
        results: TraversalResult[]
    ): void {
        // depth and path removed from signature — initialized internally
        interface DfsEntry { id: number; depth: number; parentIndex: number; edge?: CodeEdge; }
        const entries: DfsEntry[] = [];
        const stack: DfsEntry[] = [{ id: currentId, depth: 0, parentIndex: -1 }];
        const reached = new Map<number, { depth: number; result?: TraversalResult }>();

        const reconstructPath = (idx: number): TraversalPathStep[] => {
            const p: TraversalPathStep[] = [];
            while (idx >= 0) {
                p.unshift({ nodeId: entries[idx].id, edge: entries[idx].edge });
                idx = entries[idx].parentIndex;
            }
            return p;
        };

        while (stack.length > 0) {
            const entry = stack.pop()!;
            // A node met again on a shorter way is followed again: what lies behind
            // it may be within maxDepth only from there.
            const before = reached.get(entry.id);
            if (entry.depth > maxDepth || (before && before.depth <= entry.depth)) continue;

            const entryIndex = entries.length;
            entries.push(entry);

            let result = before?.result;
            const node = result?.node ?? this.getNodeById(entry.id);
            if (result) {
                result.distance = entry.depth;
                result.path = reconstructPath(entryIndex);
            } else if (node) {
                result = { node, distance: entry.depth, path: reconstructPath(entryIndex) };
                results.push(result);
            }
            reached.set(entry.id, { depth: entry.depth, result });

            if (entry.depth < maxDepth) {
                const singleType = edgeTypes?.length === 1 ? edgeTypes[0] : undefined;
                const rawEdges = direction === 'outgoing'
                    ? this._edgeRepo.getOutgoingEdges(entry.id, singleType)
                    : this._edgeRepo.getIncomingEdges(entry.id, singleType);
                const edges = edgeTypes && edgeTypes.length > 1
                    ? rawEdges.filter(e => edgeTypes.includes(e.edge_type))
                    : rawEdges;

                for (const edge of edges) {
                    const nextId = direction === 'outgoing' ? edge.to_id : edge.from_id;
                    stack.push({ id: nextId, depth: entry.depth + 1, parentIndex: entryIndex, edge });
                }
            }
        }
    }
}

export function escapeXml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

export function escapeDot(value: string): string {
    return value
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\n/g, '\\n');
}

/** Shared GraphML serializer used by REST and MCP graph export. */
export function serializeGraphML(data: { nodes: CodeNode[]; edges: CodeEdge[] }): string {
    const nodeMap = new Map<number, string>(
        data.nodes.map(n => [n.id!, n.qualified_name ?? String(n.id!)])
    );
    let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
    xml += '<graphml xmlns="http://graphml.graphdrawing.org/graphml">\n';
    xml += '  <graph id="G" edgedefault="directed">\n';
    for (const n of data.nodes) {
        xml += `    <node id="${escapeXml(n.qualified_name ?? String(n.id!))}"/>\n`;
    }
    for (const e of data.edges) {
        const src = nodeMap.get(e.from_id) ?? String(e.from_id);
        const tgt = nodeMap.get(e.to_id) ?? String(e.to_id);
        xml += `    <edge source="${escapeXml(src)}" target="${escapeXml(tgt)}"/>\n`;
    }
    xml += '  </graph>\n</graphml>';
    return xml;
}

/** Shared Graphviz DOT serializer used by REST and MCP graph export. */
export function serializeDot(data: { nodes: CodeNode[]; edges: CodeEdge[] }): string {
    const nodeMap = new Map<number, string>(
        data.nodes.map(n => [n.id!, n.qualified_name ?? String(n.id!)])
    );
    let dot = 'digraph G {\n';
    for (const n of data.nodes) {
        dot += `  "${escapeDot(n.qualified_name ?? String(n.id!))}";\n`;
    }
    for (const e of data.edges) {
        const src = nodeMap.get(e.from_id) ?? String(e.from_id);
        const tgt = nodeMap.get(e.to_id) ?? String(e.to_id);
        dot += `  "${escapeDot(src)}" -> "${escapeDot(tgt)}";\n`;
    }
    dot += '}';
    return dot;
}
