/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import * as fs from 'fs';
import * as path from 'path';
import { GraphEngine } from './graph-engine';
import { PolicyDiscoverer, LatentPolicy } from './policy-discoverer';
import { CodeNode, CodeEdge, EdgeType } from '../types';
import { PathMatcher, folderMatcher, layerMatcher, projectRelative } from './architecture-layers';
import { Logger } from '../utils/logger';

const log = new Logger('Architecture');

/** The edges by which one file depends on another; `defines`, `contains`, `tests` and the like are none. */
const DEPENDENCY_EDGES: ReadonlySet<EdgeType> = new Set<EdgeType>([
    'calls', 'dynamic_calls', 'inherits', 'implements', 'implements_trait', 'depends_on', 'reads', 'writes',
]);

export interface ArchRule {
    name: string;
    from: string;  // name of a declared layer, else of a folder
    to: string;    // name of a declared layer, else of a folder
    allowed: boolean;
    rationale?: string; // why this rule exists (P6)
}

/**
 * Declared layer definition (P6).
 */
export interface LayerDef {
    name: string;         // e.g. "api", "core", "data"
    pathPattern: string;  // regex or glob matched against the path relative to the project
    description?: string;
}

/**
 * The project's declared architecture intent (P6).
 */
export interface ArchitectureIntent {
    layers: LayerDef[];
    rules: ArchRule[];
    responsibilities: Record<string, string>; // layer name → what it does
}

/**
 * Drift detection report comparing declared intent against actual graph (P6).
 */
export interface DriftReport {
    declaredLayers: { name: string; nodeCount: number; description?: string }[];
    unmappedLayers: string[];  // declared but 0 matching nodes
    ruleHealth: { rule: ArchRule; violationCount: number; status: 'healthy' | 'violated' | 'unmatched'; unmatched: string[] }[];
    emergentPatterns: LatentPolicy[];  // from PolicyDiscoverer that aren't declared
}

export interface ArchitecturePolicy {
    id: string;
    description: string;
    forbidden: {
        from: string; // e.g. "layer:data"
        to: string;   // e.g. "layer:api"
    }[];
}

export interface ArchitectureViolation {
    source: CodeNode;
    target: CodeNode;
    edge: CodeEdge;
    policyId: string;
    description: string;
    rationale?: string; // present when the matched custom rule declares one (P6)
}

/**
 * ArchitectureEngine detects violations of architectural policies.
 */
export class ArchitectureEngine {
    private cycleCache: { timestamp: number; generation: number; cycles: number[][] } | null = null;
    /** Rules of the older `arch-rules.json`. */
    private legacyRules: ArchRule[] | null = null;
    private intent: ArchitectureIntent | null = null;
    /** Per declaration file: the content last read (null: no such file) and why it could not be used. */
    private readonly declarationFiles = new Map<string, { content: string | null; error?: string }>();

    private policies: ArchitecturePolicy[] = [
        {
            id: 'layer-hierarchy',
            description: 'Maintain strict layer hierarchy (API -> Core -> Data)',
            forbidden: [
                { from: 'layer:data', to: 'layer:api' },
                { from: 'layer:data', to: 'layer:core' },
                { from: 'layer:core', to: 'layer:api' },
                { from: 'layer:utility', to: 'layer:api' },
                { from: 'layer:utility', to: 'layer:core' },
                { from: 'layer:utility', to: 'layer:data' }
            ]
        },
        {
            id: 'role-integrity',
            description: 'Ensure role-based relationship integrity',
            forbidden: [
                { from: 'role:utility', to: 'role:service' },
                { from: 'role:utility', to: 'role:repository' },
                { from: 'role:repository', to: 'role:service' }
            ]
        },
        {
            id: 'api-integrity',
            description: 'API layer should only be accessed by external entrypoints or tests',
            forbidden: [
                { from: 'layer:core', to: 'layer:api' },
                { from: 'layer:data', to: 'layer:api' }
            ]
        },
        {
            id: 'domain-isolation',
            description: 'Prevent direct cross-domain repository access without service mediation',
            forbidden: [
                { from: 'role:repository', to: 'role:repository' }
            ]
        }
    ];

    /**
     * With a `projectPath`, the declaration is what the two files at the project
     * root say whenever it is asked for: an edit counts without a restart, and
     * neither a deleted nor a broken file leaves its old rules behind.
     */
    constructor(private graphEngine: GraphEngine, private readonly projectPath?: string) {}

    /**
     * Checks for architectural violations in the current knowledge graph.
     */
    public async checkViolations(): Promise<ArchitectureViolation[]> {
        const violations: ArchitectureViolation[] = [];
        const edges = this.graphEngine.getAllEdges();

        // 1. Policy-based violations
        for (const edge of edges) {
            // We only care about active dependency edges
            if (!['calls', 'dynamic_calls', 'inherits', 'implements', 'depends_on', 'reads', 'writes'].includes(edge.edge_type)) {
                continue;
            }

            const fromNode = this.graphEngine.getNodeById(edge.from_id);
            const toNode = this.graphEngine.getNodeById(edge.to_id);

            if (!fromNode || !toNode) continue;

            // [Phase 13] Contextual Filtering
            // 1. Ignore calls within the same file
            if (fromNode.file_path === toNode.file_path) continue;

            // 2. Ignore calls within the same class/object (shared prefix before #)
            const fromPrefix = fromNode.qualified_name.split('#')[0];
            const toPrefix = toNode.qualified_name.split('#')[0];
            if (fromPrefix === toPrefix) continue;

            for (const policy of this.policies) {
                // 3. Special handling for domain-isolation
                if (policy.id === 'domain-isolation' && this.hasTag(toNode, 'trait:internal')) {
                    continue;
                }

                for (const rule of policy.forbidden) {
                    if (this.hasTag(fromNode, rule.from) && this.hasTag(toNode, rule.to)) {
                        violations.push({
                            source: fromNode,
                            target: toNode,
                            edge: edge,
                            policyId: policy.id,
                            description: `Illegal relationship: ${rule.from} -> ${rule.to}`
                        });
                    }
                }
            }
        }

        // 2. Violations of declared rules
        for (const { violations: found } of this.checkDeclaredRules(edges)) violations.push(...found);

        // 3. Circular Dependency Detection
        // Build an O(1) (from_id, to_id) -> edge index once, replacing the
        // former per-cycle O(E) `edges.find(...)` linear scan. `edges.find`
        // returns the FIRST match, so when multiple edges share the same
        // (from_id, to_id) pair (e.g. differing edge_type) we must preserve
        // the first one — hence the `if (!has)` guard (Map.set is last-wins).
        const edgeByPair = new Map<string, CodeEdge>();
        for (const e of edges) {
            const k = `${e.from_id}:${e.to_id}`;
            if (!edgeByPair.has(k)) edgeByPair.set(k, e);
        }

        const cycles = this.detectCycles();
        for (const cycle of cycles) {
            const source = this.graphEngine.getNodeById(cycle[0]);
            const target = this.graphEngine.getNodeById(cycle[1]);
            if (source && target) {
                // Check if we already reported this cycle to avoid redundancy
                const existing = violations.find(v => v.policyId === 'circular-dependency' && 
                    v.description.includes(source.qualified_name) && v.description.includes(target.qualified_name));
                
                if (!existing) {
                    violations.push({
                        source,
                        target,
                        edge: edgeByPair.get(`${cycle[0]}:${cycle[1]}`)!,
                        policyId: 'circular-dependency',
                        description: `Circular dependency detected: ${cycle.map(id => this.graphEngine.getNodeById(id)?.qualified_name).join(' -> ')} -> ${source.qualified_name}`
                    });
                }
            }
        }

        return violations;
    }

    private detectCycles(): number[][] {
        // Return cached result if fresh (< 60 seconds, and nothing indexed since)
        const generation = this.graphEngine.generation;
        if (this.cycleCache && this.cycleCache.generation === generation && (Date.now() - this.cycleCache.timestamp < 60_000)) {
            return this.cycleCache.cycles;
        }

        const cycles: number[][] = [];
        const visited = new Set<number>();
        const allNodes = this.graphEngine.getAllNodes();

        // Iterative DFS replacing the former recursive findCycles.
        // Each stack frame is either an "enter" frame (visit the node) or an
        // "exit" frame (pop the node from recStack after all neighbours are done).
        type Frame =
            | { kind: 'enter'; nodeId: number; path: number[] }
            | { kind: 'exit';  nodeId: number };

        for (const node of allNodes) {
            if (node.id === undefined || visited.has(node.id)) continue;

            const recStack = new Set<number>();
            const stack: Frame[] = [{ kind: 'enter', nodeId: node.id, path: [] }];

            while (stack.length > 0) {
                const frame = stack.pop()!;

                if (frame.kind === 'exit') {
                    recStack.delete(frame.nodeId);
                    continue;
                }

                const { nodeId, path } = frame;

                if (visited.has(nodeId)) {
                    // Node was already fully processed in a previous iteration;
                    // we still need to check recStack for the cycle-detection
                    // path that led here, but since it is visited we just skip.
                    continue;
                }

                visited.add(nodeId);
                recStack.add(nodeId);
                const currentPath = [...path, nodeId];

                // Schedule the exit action so recStack is cleaned up after all
                // descendants of this node have been processed.
                stack.push({ kind: 'exit', nodeId });

                const outgoing = this.graphEngine.getOutgoingEdges(nodeId).filter(e =>
                    ['calls', 'dynamic_calls', 'inherits', 'implements', 'depends_on'].includes(e.edge_type)
                );

                for (const edge of outgoing) {
                    if (!visited.has(edge.to_id)) {
                        stack.push({ kind: 'enter', nodeId: edge.to_id, path: currentPath });
                    } else if (recStack.has(edge.to_id)) {
                        // Cycle found
                        const cycleStartIdx = currentPath.indexOf(edge.to_id);
                        if (cycleStartIdx !== -1) {
                            cycles.push(currentPath.slice(cycleStartIdx));
                        }
                    }
                }
            }
        }

        this.cycleCache = { timestamp: Date.now(), generation, cycles };
        return cycles;
    }

    private hasTag(node: CodeNode, tag: string): boolean {
        if (!node.tags) return false;
        const lowerTag = tag.toLowerCase();
        return node.tags.some(t => t.toLowerCase() === lowerTag);
    }

    /**
     * Loads custom layer rules from a JSON file.
     * Throws if the file contains invalid JSON or is not an array of objects.
     */
    public loadRules(rulesPath: string): void {
        this.legacyRules = this.parseRules(this.readDeclaration('arch-rules.json', rulesPath), rulesPath);
    }

    private parseRules(raw: string, rulesPath: string): ArchRule[] {
        const parsed = this.parseJson('arch-rules.json', raw, rulesPath);
        if (!Array.isArray(parsed)) {
            throw new Error(`arch-rules.json: expected a JSON array in '${rulesPath}', got ${typeof parsed}`);
        }
        if (parsed.some(rule => rule === null || typeof rule !== 'object' || Array.isArray(rule))) {
            throw new Error(`arch-rules.json: each rule in '${rulesPath}' must be an object`);
        }
        return parsed as ArchRule[];
    }

    private readDeclaration(label: string, filePath: string): string {
        try {
            return fs.readFileSync(filePath, 'utf-8');
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            throw new Error(`${label}: failed to read file at '${filePath}': ${msg}`);
        }
    }

    private parseJson(label: string, raw: string, filePath: string): unknown {
        try {
            return JSON.parse(raw.replace(/^\uFEFF/, ''));
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            throw new Error(`${label}: invalid JSON in '${filePath}': ${msg}`);
        }
    }

    /** Reads the declaration files of the project again where they changed. */
    private refresh(): void {
        if (!this.projectPath) return;
        this.refreshFile('arch-rules.json', (raw, filePath) => {
            this.legacyRules = null;
            if (raw !== null) this.legacyRules = this.parseRules(raw, filePath);
        });
        this.refreshFile('cynapx.architecture.json', (raw, filePath) => {
            this.intent = null;
            try {
                if (raw !== null) this.intent = this.parseIntent(raw, filePath);
            } finally {
                try {
                    this.storeIntent(this.intent);
                } catch (err: unknown) {
                    log.warn(`could not store the architecture intent: ${err instanceof Error ? err.message : String(err)}`);
                }
            }
        });
    }

    private refreshFile(name: string, apply: (raw: string | null, filePath: string) => void): void {
        const filePath = path.join(this.projectPath!, name);
        let content: string | null = null;
        let error: string | undefined;
        try {
            content = fs.readFileSync(filePath, 'utf-8');
        } catch (err: unknown) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
                error = `${name}: failed to read file at '${filePath}': ${err instanceof Error ? err.message : String(err)}`;
            }
        }
        const known = this.declarationFiles.get(name);
        if (known && known.content === content && (content !== null || known.error === error)) return;
        try {
            apply(content, filePath);
        } catch (err: unknown) {
            error = err instanceof Error ? err.message : String(err);
        }
        this.declarationFiles.set(name, { content, error });
    }

    /** Why a declaration file that exists could not be used; its rules are not checked. */
    public get loadErrors(): string[] {
        this.refresh();
        return [...this.declarationFiles.values()].flatMap(f => f.error ? [f.error] : []);
    }

    /**
     * Returns true if custom rules have been loaded.
     */
    public get hasCustomRules(): boolean {
        this.refresh();
        return this.legacyRules !== null || this.intent !== null;
    }

    /** The declared rules. Of two with one name, that of `cynapx.architecture.json` counts, not the older file's. */
    private declaredRules(): ArchRule[] {
        this.refresh();
        const rules = this.intent?.rules ?? [];
        const names = new Set(rules.map(r => r.name));
        return [...rules, ...(this.legacyRules ?? []).filter(r => !names.has(r.name))];
    }

    /** The files a rule's `from` or `to` stands for: those of the layer of that name, else those below a folder of that name. */
    private sideMatcher(name: string): PathMatcher {
        const layers = (this.intent?.layers ?? []).filter(l => l.name === name).map(l => layerMatcher(l.pathPattern));
        const matches = layers.length > 0 ? (p: string) => layers.some(m => m(p)) : folderMatcher(name);
        const known = new Map<string, boolean>();
        return filePath => {
            let result = known.get(filePath);
            if (result === undefined) known.set(filePath, result = matches(projectRelative(filePath, this.projectPath)));
            return result;
        };
    }

    private checkDeclaredRules(edges: CodeEdge[]): { rule: ArchRule; violations: ArchitectureViolation[] }[] {
        const matchers = new Map<string, PathMatcher>();
        const side = (name: string) => {
            if (!matchers.has(name)) matchers.set(name, this.sideMatcher(name));
            return matchers.get(name)!;
        };
        const checked = this.declaredRules().map(rule => ({ rule, from: side(rule.from), to: side(rule.to), violations: [] as ArchitectureViolation[] }));
        const forbidding = checked.filter(c => !c.rule.allowed);
        if (forbidding.length === 0) return checked;

        for (const edge of edges) {
            if (!DEPENDENCY_EDGES.has(edge.edge_type)) continue;

            const source = this.graphEngine.getNodeById(edge.from_id);
            const target = this.graphEngine.getNodeById(edge.to_id);
            if (!source?.file_path || !target?.file_path || source.file_path === target.file_path) continue;

            for (const { rule, from, to, violations } of forbidding) {
                if (!from(source.file_path) || !to(target.file_path)) continue;
                violations.push({
                    source,
                    target,
                    edge,
                    policyId: `custom:${rule.name}`,
                    description: `Custom rule violation "${rule.name}": ${rule.from} -> ${rule.to} is not allowed`,
                    ...(rule.rationale ? { rationale: rule.rationale } : {})
                });
            }
        }
        return checked;
    }

    /** Declared rules that cannot find anything, since no indexed file belongs to the `unmatched` sides. */
    public unmatchedRules(): { rule: ArchRule; unmatched: string[] }[] {
        const rules = this.declaredRules();
        if (rules.length === 0) return [];
        const files = [...new Set(this.graphEngine.getAllNodes().map(n => n.file_path).filter(Boolean))];
        const matched = new Map<string, boolean>();
        for (const name of new Set(rules.flatMap(r => [r.from, r.to]))) matched.set(name, files.some(this.sideMatcher(name)));
        return rules
            .map(rule => ({ rule, unmatched: [...new Set([rule.from, rule.to])].filter(name => !matched.get(name)) }))
            .filter(r => r.unmatched.length > 0);
    }

    /**
     * Adds a custom policy.
     */
    public addPolicy(policy: ArchitecturePolicy): void {
        this.policies.push(policy);
    }

    // -----------------------------------------------------------------------
    // P6 — Architecture Intent Model
    // -----------------------------------------------------------------------

    /**
     * Returns the underlying SQLite handle via the graph engine's node repo.
     * Mirrors the access pattern used in get-symbol-details / project overview.
     */
    private getDb() {
        return this.graphEngine.nodeRepo.getDb();
    }

    /**
     * Validates that a parsed value is a structurally-sound ArchitectureIntent.
     * Throws a descriptive error otherwise.
     */
    private validateIntent(parsed: unknown): ArchitectureIntent {
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error(`cynapx.architecture.json: expected a JSON object, got ${Array.isArray(parsed) ? 'array' : typeof parsed}`);
        }
        const obj = parsed as Record<string, unknown>;

        if (!Array.isArray(obj.layers)) {
            throw new Error("cynapx.architecture.json: 'layers' must be an array of LayerDef");
        }
        for (const layer of obj.layers) {
            if (layer === null || typeof layer !== 'object' || Array.isArray(layer)) {
                throw new Error("cynapx.architecture.json: each layer must be an object with 'name' and 'pathPattern'");
            }
            const l = layer as Record<string, unknown>;
            if (typeof l.name !== 'string' || typeof l.pathPattern !== 'string') {
                throw new Error("cynapx.architecture.json: each layer requires string 'name' and 'pathPattern' fields");
            }
        }

        if (!Array.isArray(obj.rules)) {
            throw new Error("cynapx.architecture.json: 'rules' must be an array of ArchRule");
        }
        for (const rule of obj.rules) {
            if (rule === null || typeof rule !== 'object' || Array.isArray(rule)) {
                throw new Error("cynapx.architecture.json: each rule must be an object");
            }
            const r = rule as Record<string, unknown>;
            if (typeof r.name !== 'string' || typeof r.from !== 'string' || typeof r.to !== 'string' || typeof r.allowed !== 'boolean') {
                throw new Error("cynapx.architecture.json: each rule requires 'name', 'from', 'to' (strings) and 'allowed' (boolean)");
            }
        }

        if (obj.responsibilities === undefined || obj.responsibilities === null ||
            typeof obj.responsibilities !== 'object' || Array.isArray(obj.responsibilities)) {
            throw new Error("cynapx.architecture.json: 'responsibilities' must be an object mapping layer names to descriptions");
        }

        return {
            layers: obj.layers as LayerDef[],
            rules: obj.rules as ArchRule[],
            responsibilities: obj.responsibilities as Record<string, string>,
        };
    }

    /**
     * Loads architecture intent from cynapx.architecture.json, validates it,
     * persists it into the singleton architecture_intent table (upsert id=1),
     * and makes its rules the declared ones.
     * Throws if the file is missing, malformed, or structurally invalid.
     */
    public loadIntent(intentPath: string): ArchitectureIntent {
        const intent = this.parseIntent(this.readDeclaration('cynapx.architecture.json', intentPath), intentPath);
        this.storeIntent(intent);
        this.intent = intent;
        return intent;
    }

    private parseIntent(raw: string, intentPath: string): ArchitectureIntent {
        return this.validateIntent(this.parseJson('cynapx.architecture.json', raw, intentPath));
    }

    /** Keeps the singleton row (id = 1) the same as the declaration; null: none. */
    private storeIntent(intent: ArchitectureIntent | null): void {
        const db = this.getDb();
        if (!intent) {
            db.prepare('DELETE FROM architecture_intent').run();
            return;
        }
        db.prepare(`
            INSERT INTO architecture_intent (id, layers, rules, responsibilities)
            VALUES (1, @layers, @rules, @responsibilities)
            ON CONFLICT(id) DO UPDATE SET
                layers = excluded.layers,
                rules = excluded.rules,
                responsibilities = excluded.responsibilities
        `).run({
            layers: JSON.stringify(intent.layers),
            rules: JSON.stringify(intent.rules),
            responsibilities: JSON.stringify(intent.responsibilities),
        });
    }

    /** The declared architecture intent, or null when none is declared (or it could not be read, see `loadErrors`). */
    public getIntent(): ArchitectureIntent | null {
        this.refresh();
        return this.intent;
    }

    /** Counts how many nodes lie in the files of a layer's pathPattern. */
    private countNodesForLayer(layer: LayerDef, nodes: CodeNode[]): number {
        const matches = layerMatcher(layer.pathPattern);
        return nodes.filter(n => n.file_path && matches(projectRelative(n.file_path, this.projectPath))).length;
    }

    /**
     * Compares the declared architecture intent against the actual graph,
     * producing a drift report: per-layer node counts, unmapped (empty) layers,
     * rule health (violated vs healthy), and emergent patterns discovered
     * statistically that were not declared.
     *
     * @param discoverer Optional PolicyDiscoverer; one is constructed from the
     *                   graph engine when not supplied.
     */
    public async compareIntentVsReality(discoverer?: PolicyDiscoverer): Promise<DriftReport> {
        const intent = this.getIntent();
        if (!intent) {
            return { declaredLayers: [], unmappedLayers: [], ruleHealth: [], emergentPatterns: [] };
        }

        const nodes = this.graphEngine.getAllNodes();

        // 1. Layer mapping
        const declaredLayers: DriftReport['declaredLayers'] = [];
        const unmappedLayers: string[] = [];
        for (const layer of intent.layers) {
            const nodeCount = this.countNodesForLayer(layer, nodes);
            declaredLayers.push({ name: layer.name, nodeCount, description: layer.description });
            if (nodeCount === 0) {
                unmappedLayers.push(layer.name);
            }
        }

        // 2. Rule health: count violations attributable to each declared rule.
        // A rule that no file can break is not healthy: its layer or folder is likely misnamed.
        const checked = new Map(this.checkDeclaredRules(this.graphEngine.getAllEdges()).map(c => [c.rule, c.violations.length]));
        const unmatchedSides = new Map(this.unmatchedRules().map(u => [u.rule, u.unmatched]));
        const ruleHealth: DriftReport['ruleHealth'] = intent.rules.map(rule => {
            const violationCount = checked.get(rule) ?? 0;
            const unmatched = unmatchedSides.get(rule) ?? [];
            return {
                rule,
                violationCount,
                status: violationCount > 0 ? 'violated' : unmatched.length > 0 ? 'unmatched' : 'healthy',
                unmatched,
            };
        });

        // 3. Emergent patterns: discovered policies that are not represented by a
        // declared rule (drift between intended and statistically-observed design).
        const disc = discoverer ?? new PolicyDiscoverer(this.graphEngine);
        const latent = await disc.discoverPolicies();
        const declaredPairs = new Set(
            intent.rules.map(r => `${r.from.toLowerCase()}->${r.to.toLowerCase()}`)
        );
        const emergentPatterns = latent.filter(p => {
            const fromLayer = p.fromTag.replace(/^layer:/i, '').toLowerCase();
            const toLayer = p.toTag.replace(/^layer:/i, '').toLowerCase();
            return !declaredPairs.has(`${fromLayer}->${toLayer}`);
        });

        return { declaredLayers, unmappedLayers, ruleHealth, emergentPatterns };
    }
}
