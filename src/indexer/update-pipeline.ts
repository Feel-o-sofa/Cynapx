/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import SQLiteDatabase from 'better-sqlite3';
import * as fs from 'fs';
import * as ts from 'typescript';
import { createHash } from 'crypto';
import { TS_EXTENSIONS } from './typescript-names';
import * as path from 'path';
import { NodeRepository } from '../db/node-repository';
import { EdgeRepository, IncomingFileEdge } from '../db/edge-repository';
import { MetadataRepository } from '../db/metadata-repository';
import { GitService, FileCommit, DiffFailedError, ListFilesFailedError } from './git-service';
import { ChangeType, CodeParser, DeltaGraph, FileChangeEvent, ImportedName, ModuleVar, RawCodeEdge, TestSpec, externalBaseKey, memberKey, seenKey, valueKey } from './types';
import { WorkerPool } from './worker-pool';
import { calculateChecksum, calculateFileChecksum } from '../utils/checksum';
import { importPathKey, toCanonical } from '../utils/paths';
import { FileFilter } from '../utils/file-filter';
import { loadProfile } from '../utils/profile';
import { CrossProjectResolver } from './cross-project-resolver';
import { StructuralTagger } from './structural-tagger';
import { EmbeddingManager, EmbeddingProvider } from './embedding-manager';
import { createEmbeddingProviderFromEnv } from './embedding-providers';
import { CodeNode } from '../types';
import { GraphEngine } from '../graph/graph-engine';
import { FullScanStrategy, IncrementalSyncStrategy } from './sync-strategies';
import { Logger } from '../utils/logger';
import { withoutNone } from './optional-type';
import { headingSlugsUpgraded, legacyHeadingQname } from './markdown-parser';
import { filesAffectedByConfigs, readConfigChanges, recordConfigChanges } from './typescript-config-sync';


/** Symbol types a call can target (a class, for a constructor call). */
const CALLABLE_TYPES = new Set(['function', 'method', 'class']);
const isCallable = (node: CodeNode) => CALLABLE_TYPES.has(node.symbol_type);

/**
 * Whether a bare call may construct a class of the same name. Names match
 * without case, so `env()` would find `class Env`: only a name that starts
 * (after `_`) with a capital, as types are written, may.
 */
const mayConstruct = (name: string) => /^[_$]*[A-Z]/.test(name);

/**
 * False when a function's signature shows it is spelled differently from the
 * call (`env()` for a call `Env()`). Nodes without a signature, and PHP,
 * whose function names are case-insensitive, always match.
 */
const spelledLike = (node: CodeNode, name: string) =>
    !node.signature || node.language === 'php' || !node.signature.toLowerCase().startsWith(`${name.toLowerCase()}(`)
    || node.signature.startsWith(name);

/** A qname that starts with a file path: `c:/proj/a.py#f`, `/proj/a.py#f`. */
const ABSOLUTE_PATH = /^(?:[a-zA-Z]:)?[\\/]/;
const HEADER_FILE = /\.(?:h|hh|hpp|hxx)$/;
const C_SOURCE_FILE = /\.(?:c|cc|cpp|cxx)$/;

/**
 * Picks the candidate in the caller's scope: its file, then a file it imports,
 * then its directory (a Go or Java package). Otherwise only a unique match.
 */
const PYTHON_FILE = /\.pyw?$/;
/** Files of languages that declare their package (DeltaGraph.packages). */
const PACKAGE_FILE = /\.(?:java|kts?|php)$/;
const PACKAGE_INIT = /\/__init__\.py$/;

function pickInScope(candidates: CodeNode[], callerFile: string, imports: ReadonlySet<string>): CodeNode | undefined {
    if (candidates.length === 0) return undefined;
    // Of two in one scope, the same one whatever order the files were stored in.
    candidates = [...candidates].sort((a, b) => a.qualified_name < b.qualified_name ? -1 : a.qualified_name > b.qualified_name ? 1 : 0);
    const fileOf = (n: CodeNode) => toCanonical(n.file_path);
    const callerDir = path.posix.dirname(callerFile);
    // Python has no package scope: a name is the file's own or imported. A same-named
    // function elsewhere is a different thing (`w = ln.append` is not `def w` of another script).
    if (PYTHON_FILE.test(callerFile)) return candidates.find(n => fileOf(n) === callerFile) ?? candidates.find(n => imports.has(fileOf(n)));
    // C/C++: the definitions behind an included `util.h` are in `util.c` / `util.cpp`.
    const headerStems = new Set([...imports].filter(f => HEADER_FILE.test(f)).map(f => path.posix.basename(f).replace(HEADER_FILE, '')));
    return candidates.find(n => fileOf(n) === callerFile)
        ?? candidates.find(n => imports.has(fileOf(n)))
        ?? (headerStems.size > 0 ? candidates.find(n => C_SOURCE_FILE.test(fileOf(n)) && headerStems.has(path.posix.basename(fileOf(n)).replace(C_SOURCE_FILE, ''))) : undefined)
        ?? candidates.find(n => path.posix.dirname(fileOf(n)) === callerDir)
        ?? (candidates.length === 1 ? candidates[0] : undefined);
}

/** `a.b(x, f(y))` → `a.b`; undefined when the text does not end in a call. */
function stripTrailingCall(text: string): string | undefined {
    if (!text.endsWith(')')) return undefined;
    let depth = 0;
    for (let i = text.length - 1; i >= 0; i--) {
        if (text[i] === ')') depth++;
        else if (text[i] === '(' && --depth === 0) return text.slice(0, i).trim() || undefined;
    }
    return undefined;
}

/**
 * The type a declared return type names: `*client.Client`, `&mut Client`,
 * `Optional[Client]`, `"Client"`, the first of Go's `(*Client, error)`.
 * Capitalized names only, as types are; `Self` stays `Self`.
 */
function returnTypeName(ret: string | undefined): string | undefined {
    if (!ret) return undefined;
    let t = ret.trim();
    if (t.startsWith('(')) t = t.slice(1).split(',')[0];
    t = withoutNone(t);
    t = t.replace(/^&\s*(?:'\w+\s+)?(?:mut\s+)?/, '').replace(/^\*+/, '').replace(/^(?:dyn|impl)\s+/, '');
    // A smart pointer is transparent to method calls: `Box<Client>` is a Client.
    const pointer = /^(?:[\w:]+::)?(?:Box|Rc|Arc)\s*<(.+)>$/s.exec(t);
    if (pointer) return returnTypeName(pointer[1]);
    t = t.replace(/[<\[].*$/s, '');
    const name = t.split(/::|\./).pop() ?? '';
    return /^_*[A-Z]\w*$/.test(name) ? name : undefined;
}

/**
 * `Result<Client, E>` / `Option<Client>` → `Client`: the value a Rust `?` or
 * `.unwrap()` yields. Other types are returned unchanged.
 */
function unwrapResultOption(declared: string): string {
    const m = /^(?:[\w:]+::)?(?:Result|Option)\s*<(.+)>$/s.exec(declared.trim());
    if (!m) return declared;
    let depth = 0;
    for (let i = 0; i < m[1].length; i++) {
        const c = m[1][i];
        if (c === '<' || c === '(' || c === '[') depth++;
        else if (c === '>' || c === ')' || c === ']') depth--;
        else if (c === ',' && depth === 0) return m[1].slice(0, i).trim();
    }
    return m[1].trim();
}

/** In index_metadata: files to resolve again because a type they use has other bases (noteTypeUsers). */
const TYPE_USERS = 'pending_type_users';
/** Rounds of that: a chain of classes, each found through the one before. */
const MAX_TYPE_ROUNDS = 10;
const INHERITANCE = new Set(['inherits', 'implements']);

/** Base type names per class qname, from parsed `inherits` / `implements` edges. */
function collectBases(deltas: DeltaGraph[]): Map<string, string[]> {
    const bases = new Map<string, string[]>();
    for (const delta of deltas) {
        for (const edge of delta.edges) {
            if (edge.edge_type !== 'inherits' && edge.edge_type !== 'implements') continue;
            const key = toCanonical(edge.from_qname);
            bases.set(key, [...(bases.get(key) ?? []), edge.to_qname]);
        }
    }
    return bases;
}

/** Python: what a package's `__init__.py` makes available under which name (`from .db import connect`: connect → db.py). */
function reexportsOf(delta: DeltaGraph): Record<string, string[]> {
    const names: Record<string, Set<string>> = Object.create(null);
    for (const edge of delta.edges) {
        if (edge.edge_type !== 'depends_on' || !edge.imported_names) continue;
        for (const name of edge.imported_names) (names[name] ??= new Set()).add(toCanonical(edge.to_qname));
    }
    return Object.fromEntries(Object.entries(names).map(([k, v]) => [k, [...v].sort()]));
}

/** Python: the names a file takes from each package `__init__.py` it imports (`from pkg import a, b`). */
function namesFromPackages(delta: DeltaGraph): Map<string, Set<string>> {
    const result = new Map<string, Set<string>>();
    for (const edge of delta.edges) {
        if (edge.edge_type !== 'depends_on' || !edge.imported_names || !PACKAGE_INIT.test(toCanonical(edge.to_qname))) continue;
        const names = result.get(toCanonical(edge.to_qname)) ?? new Set<string>();
        for (const name of edge.imported_names) names.add(name);
        result.set(toCanonical(edge.to_qname), names);
    }
    return result;
}

/** Canonical paths of the files a parsed file imports (its depends_on targets). */
function importedFiles(delta: DeltaGraph): Set<string> {
    const files = new Set<string>();
    for (const edge of delta.edges) {
        if (edge.edge_type === 'depends_on') files.add(toCanonical(edge.to_qname));
    }
    return files;
}

/**
 * Names a qualifier may use for a file's module: its stem, or its directory
 * for a package entry file (`mod.rs`, `__init__.py`, `index.js`) and for Go,
 * where the package is the directory.
 */
function moduleNames(file: string): string[] {
    const ext = path.posix.extname(file);
    const stem = path.posix.basename(file, ext);
    const dir = path.posix.basename(path.posix.dirname(file));
    if (ext === '.go' || ['mod', '__init__', 'index'].includes(stem)) return [dir, stem];
    return [stem];
}

/** The imported files that a module qualifier names: `utils`, `a.utils`, and in Python `.utils` for the one beside the caller. */
function filesOfModule(qualifier: string, callerFile: string, imports: ReadonlySet<string>): string[] {
    const last = qualifier.slice(qualifier.lastIndexOf('.') + 1).toLowerCase();
    const named = [...imports].filter(file => moduleNames(file).includes(last));
    if (!PYTHON_FILE.test(callerFile)) return named;
    const sibling = /^(\.+)(\w+(?:\.\w+)*)$/.exec(qualifier);
    if (sibling) {
        // `from . import utils as u`: the module beside the caller (`..`: one level up).
        let dir = path.dirname(callerFile);
        for (let i = 1; i < sibling[1].length; i++) dir = path.dirname(dir);
        const base = toCanonical(path.join(dir, ...sibling[2].toLowerCase().split('.')));
        return named.filter(file => file === `${base}.py` || file === `${base}/__init__.py`);
    }
    if (!qualifier.includes('.')) return named;
    // `a.utils.run()`: the whole dotted path names the file, so `b/utils.py` is not `a.utils`.
    const wanted = qualifier.toLowerCase().replace(/\./g, '/');
    return named.filter(file => file.endsWith(`/${wanted}.py`) || file.endsWith(`/${wanted}/__init__.py`) || file === `${wanted}.py`);
}

/** What DeltaGraph.importWords of other files may hold for a file: a name of its module, or its path. */
function importNames(file: string): string[] {
    const canonical = toCanonical(file);
    const key = importPathKey(canonical);
    if (key !== canonical) return key.endsWith('/index') ? [key, path.posix.dirname(key)] : [key];
    // `foo.bar.php` is imported by words split at the dots; the first one is enough.
    return [...new Set(moduleNames(canonical).map(name => name.split('.')[0]))];
}

/** The key under which unresolved_refs keeps a word of an import statement: no symbol has a slash in its name. */
const importKey = (word: string) => `import/${word}`;

/** A hash of a script file's text; undefined when it cannot be read. */
function codeFingerprint(file: string): string | undefined {
    try { return createHash('sha1').update(fs.readFileSync(file)).digest('hex'); } catch { return undefined; }
}

/** The key for a file a resolution of another file went through (DeltaGraph.resolvedThrough). */
const throughKey = (key: string) => `through/${key}`;

/** Files that decide which imports name a file of the project, with the language concerned. */
const MODULE_MAPS: Record<string, { language: string; read(text: string): string | undefined }> = {
    'go.mod': { language: 'go', read: text => /^\s*module\s+(\S+)/m.exec(text)?.[1] },
    'composer.json': {
        language: 'php',
        read: text => {
            const json = JSON.parse(text);
            const maps = [json.autoload?.['psr-4'], json['autoload-dev']?.['psr-4']];
            return maps.some(Boolean) ? JSON.stringify(maps) : undefined;
        },
    },
};

/** What such a file says; undefined when it is gone, cannot be read or says nothing. */
function moduleMapOf(file: string): string | undefined {
    try { return MODULE_MAPS[path.basename(file)].read(fs.readFileSync(file, 'utf8')); } catch { return undefined; }
}

/** The keys under which files may have looked for a symbol. */
function seenKeysOf(qname: string): string[] {
    const path = qname.slice(qname.indexOf('#') + 1), dot = path.lastIndexOf('.');
    return dot < 0 ? [seenKey(path)] : [seenKey(path), seenKey(path.slice(dot))];
}

/** Resolved by the parser (TypeScript) or by imports alone (Python): a new symbol of the same name elsewhere is not a candidate. */
const resolvesByImports = (file: string) => PYTHON_FILE.test(file) || TS_EXTENSIONS.some(e => file.endsWith(e));

/** Library bases that call no method of a class by its name: exceptions, markers, plain data. */
const NEUTRAL_BASE = /(?:^|[.\\:#])(?:object|ABC|Protocol|Generic|Enum|IntEnum|StrEnum|Flag|IntFlag|NamedTuple|TypedDict|BaseModel|Object|Serializable|Cloneable|Comparable|\w*(?:Error|Exception|Warning))(?:$|[<\[(])/;

const ofSeveralClasses = (variable: ModuleVar): boolean => (variable.returns?.length ?? 0) > 1;

/** `svc.run()` through a module variable (RawCodeEdge.module_var) that found no target: caller, `svc`, `run`, line, module_var. */
type VariableCall = [from: string, variable: string, member: string, line: number, sources: string[]];

function variableCallOf(edge: RawCodeEdge): VariableCall | undefined {
    const written = edge.edge_type === 'calls' && edge.module_var ? /^([\w.]+)\.(\w+)$/.exec(edge.to_qname) : null;
    return written && edge.call_site_line !== undefined ? [toCanonical(edge.from_qname), written[1], written[2], edge.call_site_line, edge.module_var!] : undefined;
}

/** In index_metadata: the edges that linkOpenCalls made, `[from, to, line]` with qualified names, sorted. */
const SELF_LINKS = 'selflinks';
/** A `self.m()` whose class and bases have no `m`: caller, class, `m`, line. Or `self.x.m()` where the class does not say what `x` is: the class is empty then, and `m` is `x.m`. */
type SelfCall = [from: string, owner: string, member: string, line: number];

/** Reads such a call from an edge that found no target (`Mixin.m` called from within `Mixin`, `self.x.m`). */
function selfCallOf(edge: RawCodeEdge): SelfCall | undefined {
    const written = edge.edge_type === 'calls' && !edge.constructs ? /^(\w+(?:\.\w+)*)\.(\w+)$/.exec(edge.to_qname) : null;
    if (!written || edge.call_site_line === undefined) return undefined;
    if (/^self\.\w+$/.test(written[1])) return [toCanonical(edge.from_qname), '', `${written[1].slice(5)}.${written[2]}`, edge.call_site_line];
    const from = toCanonical(edge.from_qname), hash = from.indexOf('#'), owner = written[1].toLowerCase();
    return hash >= 0 && from.startsWith(`${owner}.`, hash + 1) ? [from, `${from.slice(0, hash + 1)}${owner}`, written[2], edge.call_site_line] : undefined;
}

/** The decorators that make a Python method run when the attribute is read or written. */
const PYTHON_PROPERTY = /^@(?:[\w.]*\.)?(?:cached_property|property|setter|getter|deleter)\b/;

/** A reference to a package, not to a symbol of that name: `package:log`, `crate:Serialize`. */
const PACKAGE_REFERENCE = /^(?:package|pypi|crate|header):/;

type BatchResult =
    | { event: FileChangeEvent; delta: DeltaGraph; status: 'success' }
    | { event: FileChangeEvent; status: 'skipped' }
    | { event: FileChangeEvent; status: 'error'; error: string };

/** What a reference to a symbol depends on: while it stays the same, so do the edges to the symbol. */
const symbolKey = (n: CodeNode) =>
    [toCanonical(n.qualified_name), n.symbol_type, n.visibility, n.return_type ?? '', (n.modifiers ?? []).join(' ')].join('\0');

/** The top-level names a file defines, lowercase. */
const topLevelNames = (nodes: readonly CodeNode[]) => new Set(nodes.flatMap(n => {
    const name = n.symbol_type === 'file' ? '' : toCanonical(n.qualified_name).split('#')[1] ?? '';
    return name && !name.includes('.') ? [name] : [];
}));

/** Of DeltaGraph.exports, the names (lowercase), and the lines that do not end in the file itself. */
const exportedNames = (lines: readonly string[]) => new Set(lines.map(l => l.slice(0, l.indexOf(' = ')).toLowerCase()));
const passesOn = (lines: readonly string[]) => lines.filter(l => !l.endsWith(' = here'));
/** Whether what a file exports can change because another file does. */
const drawsOnOthers = (lines: readonly string[]) => lines.some(l => / from |\b(?:require|import) ?\(/.test(l));

/** Of what a package exports, the files that exist. */
function existingOf(exports: Record<string, string[]>, exists: (file: string) => boolean): Record<string, string[]> {
    const kept: Record<string, string[]> = {};
    for (const [name, files] of Object.entries(exports)) {
        const found = files.filter(exists);
        if (found.length > 0) kept[name] = found;
    }
    return kept;
}

/** Last part of a symbol's name, lowercase: `c:/p/a.py#client.run` → `run`. */
const lastName = (qname: string) => qname.slice(qname.lastIndexOf('#') + 1).split(/::|\./).pop()!.toLowerCase();

/** A name that more files than this wait for (`get`, `run`) is too common to parse them all again. */
const MAX_WAITING_FILES = 200;

/**
 * The name an unresolved reference waits for, or undefined when a new symbol
 * of the project cannot resolve it: a package, a library declaration, or a
 * form resolveCallTarget() never resolves.
 */
function awaitedName(edge: RawCodeEdge, imports: ReadonlySet<string>): string | undefined {
    const target = edge.free_fallback ?? edge.to_qname;
    if (PACKAGE_REFERENCE.test(target)) return undefined;
    const hash = target.lastIndexOf('#');
    if (hash >= 0) {
        if (/\.d\.[cm]?ts$|[\\/]node_modules[\\/]/.test(target.slice(0, hash))) return undefined;
    } else if (ABSOLUTE_PATH.test(target)) {
        return undefined; // a file
    } else {
        const qualifier = /^(.+)\.[^.]+$/s.exec(target)?.[1];
        if ((edge.edge_type === 'calls' || edge.edge_type === 'dynamic_calls') && !edge.constructs && qualifier !== undefined && !/[)?]$/.test(qualifier)) {
            if (/[()\[\]]/.test(qualifier) || /^(self|this)\./.test(qualifier)) return undefined;
            const last = qualifier.slice(qualifier.lastIndexOf('.') + 1);
            // A lowercase qualifier is a module when the file imports one of
            // that name, otherwise a variable whose type is not known.
            if (!/^_*[A-Z]/.test(last) && ![...imports].some(f => moduleNames(f).includes(last.toLowerCase()))) return undefined;
        }
    }
    const name = lastName(target.slice(hash + 1).replace(/^\w+:(?!:)/, '').replace(/[<\[].*$/s, ''));
    return /^[\w$]+$/.test(name) ? name : undefined;
}

const log = new Logger('UpdatePipeline');

export type RefusalReason = 'git-list-failed' | 'no-files' | 'all-parses-failed' | 'pool-closed';

/**
 * How a sync ended. `refused` means nothing was written and the index is as it
 * was: replacing it would have lost data. It is a value and not an exception
 * because the server keeps serving the old index; an exception stays what it
 * was, an unexpected failure.
 */
export type SyncOutcome =
    | { status: 'complete'; failedFiles: string[] }
    | { status: 'refused'; reason: RefusalReason; message: string };

export const COMPLETE: SyncOutcome = { status: 'complete', failedFiles: [] };

export function refuse(reason: RefusalReason, message: string): SyncOutcome {
    log.error(`[UpdatePipeline] Index left unchanged: ${message}`);
    return { status: 'refused', reason, message };
}

/**
 * UpdatePipeline manages the incremental update process for the knowledge graph.
 */
export class UpdatePipeline {
    /** Base type names per class qname, from the batch being stored (see resolveInherited). */
    private batchBases = new Map<string, string[]>();
    /** `pyattrs:` facts read by linkOpenCalls. */
    private attributeCache = new Map<string, Record<string, Record<string, string | null>>>();
    /** Imported files per file, from the batch being stored. */
    private batchImports = new Map<string, Set<string>>();
    /** Module variables per Python file, from the batch being stored. */
    private batchModuleVars = new Map<string, Record<string, ModuleVar>>();
    private batchPackageNames = new Map<string, Map<string, Set<string>>>();
    private batchReexports = new Map<string, Record<string, string[]>>();
    private storedImportsCache = new Map<string, Set<string>>();
    /** The names looked up for the file being resolved (seenKey); undefined where they are not kept. */
    private seenNames: Set<string> | undefined;
    /** Version of the latest batch (see nextVersion). */
    private lastVersion = 0;

    private embeddingManager: EmbeddingManager;

    constructor(
        private db: SQLiteDatabase.Database,
        private nodeRepo: NodeRepository,
        private edgeRepo: EdgeRepository,
        private parser: CodeParser,
        private metadataRepo?: MetadataRepository,
        private gitService?: GitService,
        private workerPool?: WorkerPool,
        private projectPath?: string,
        private graphEngine?: GraphEngine,
        // The server passes the one it shares with its tools, and disposes it.
        embeddingProvider: EmbeddingProvider = createEmbeddingProviderFromEnv()
    ) {
        // S-3: projectPath bounds which files may be read into embedding snippets.
        this.embeddingManager = new EmbeddingManager(this.db, this.nodeRepo, embeddingProvider, undefined, this.projectPath);
        if (this.projectPath) {
            this.crossProjectResolver = new CrossProjectResolver(this.nodeRepo, this.projectPath);
        }
    }

    private writeLock: Promise<void> = Promise.resolve();
    private crossProjectResolver?: CrossProjectResolver;

    /** Histories by file, valid while HEAD is `historyHead` (see prefetchHistories). */
    private historyCache = new Map<string, any[]>();
    private historyHead: string | undefined;
    private embeddingRefreshRunning = false;
    private embeddingRefreshAgain = false;

    /**
     * Starts an embedding refresh without waiting for it. One at a time: a
     * request that arrives while one runs makes it go round once more, so the
     * second pass sees what the first one stored and nothing is embedded twice.
     * A no-op for NullEmbeddingProvider.
     */
    public refreshEmbeddingsInBackground(): void {
        if (this.embeddingRefreshRunning) { this.embeddingRefreshAgain = true; return; }
        this.embeddingRefreshRunning = true;
        void (async () => {
            do {
                this.embeddingRefreshAgain = false;
                try {
                    await this.embeddingManager.refreshAll();
                } catch (err) {
                    log.error(`[UpdatePipeline] Background embedding refresh failed: ${err}`);
                }
            } while (this.embeddingRefreshAgain);
            // In the same step as the check above: a request in between would be lost.
            this.embeddingRefreshRunning = false;
        })();
    }

    public get embeddingsAvailable(): boolean {
        return this.embeddingManager.isAvailable;
    }

    public async reTagAllNodes(): Promise<void> {
        // Acquire write lock before starting the transaction so concurrent
        // processBatch() calls cannot interleave with our multi-pass propagation.
        const previousLock = this.writeLock;
        let resolveLock: () => void;
        this.writeLock = new Promise((resolve) => { resolveLock = resolve; });
        await previousLock;

        try {
            // A-4: dirty-set worklist propagation. Wrap baseline tagging +
            // propagation + persist in a single atomic transaction.
            // better-sqlite3 is fully synchronous, so no await / setImmediate
            // is needed (or permitted) inside the transaction body.
            const txn = this.db.transaction(() => {
                const nodes = this.nodeRepo.getAllNodes();

                // Pass 0: build node map with baseline tags (full run seeds
                // every node with its recomputed structural tags).
                const nodeMap = new Map<number, { node: CodeNode, tags: string[] }>();
                for (const node of nodes) {
                    if (node.id) {
                        const baselineTags = StructuralTagger.tagNode(node, this.projectPath);
                        nodeMap.set(node.id, { node, tags: baselineTags });
                    }
                }

                // Build the propagation adjacency once with a single edge scan
                // (previously: one getOutgoingEdges() query per node per pass).
                //   parentsOf[child]   → nodes the child inherits / implements from
                //   childrenOf[parent] → dependents to re-enqueue when parent tags change
                const parentsOf = new Map<number, number[]>();
                const childrenOf = new Map<number, number[]>();
                for (const edge of this.edgeRepo.getEdgesByTypes(['inherits', 'implements'])) {
                    if (!nodeMap.has(edge.from_id) || !nodeMap.has(edge.to_id)) continue;
                    let parents = parentsOf.get(edge.from_id);
                    if (!parents) { parents = []; parentsOf.set(edge.from_id, parents); }
                    parents.push(edge.to_id);
                    let children = childrenOf.get(edge.to_id);
                    if (!children) { children = []; childrenOf.set(edge.to_id, children); }
                    children.push(edge.from_id);
                }

                // Dirty-set worklist: seed with every node that has at least one
                // parent — only those can gain tags via propagation. When a node's
                // tags change, re-enqueue only its direct children (the nodes whose
                // merged tags depend on it) instead of rescanning the whole graph.
                const queue: number[] = Array.from(parentsOf.keys());
                const inQueue = new Set<number>(queue);
                let head = 0; // index-based FIFO — avoids O(n) Array.shift()
                // Safety bound against pathological merge oscillation; mirrors the
                // old MAX_PASSES=5 cap at worklist granularity.
                const maxIterations = Math.max(nodeMap.size, 1) * 5;
                let iterations = 0;
                while (head < queue.length) {
                    if (++iterations > maxIterations) {
                        log.error(`[UpdatePipeline] reTagAllNodes: worklist exceeded safety bound (${maxIterations}); stopping propagation early.`);
                        break;
                    }
                    const id = queue[head++];
                    inQueue.delete(id);
                    const data = nodeMap.get(id)!;

                    let merged = data.tags;
                    for (const parentId of parentsOf.get(id)!) {
                        const parentData = nodeMap.get(parentId);
                        if (parentData && parentData.tags.length > 0) {
                            merged = StructuralTagger.mergeRoles(merged, parentData.tags);
                        }
                    }

                    if (!UpdatePipeline.sameTagSet(merged, data.tags)) {
                        data.tags = merged;
                        for (const childId of childrenOf.get(id) ?? []) {
                            if (!inQueue.has(childId)) {
                                inQueue.add(childId);
                                queue.push(childId);
                            }
                        }
                    }
                }

                // Final: persist only nodes whose computed tags actually differ
                // from what is stored. M2: replaceTags() keeps the node_tags
                // mirror table in sync with nodes.tags (we're already inside
                // one transaction here).
                for (const [id, data] of nodeMap.entries()) {
                    if (!UpdatePipeline.sameTagSet(data.tags, data.node.tags ?? [])) {
                        this.nodeRepo.replaceTags(id, data.tags);
                    }
                }
            });
            txn();
            this.graphEngine?.invalidateCache();
        } finally {
            resolveLock!();
        }
    }

    /** Order-insensitive tag-set equality (A-4 dirty check). */
    private static sameTagSet(a: string[], b: string[]): boolean {
        const setA = new Set(a);
        const setB = new Set(b);
        if (setA.size !== setB.size) return false;
        for (const t of setA) {
            if (!setB.has(t)) return false;
        }
        return true;
    }

    public async mapHistoryToProject(): Promise<void> {
        if (!this.gitService) return;
        const filePaths = this.nodeRepo.getAllFilePaths();
        if (filePaths.length === 0) return;

        log.error(`[UpdatePipeline] Fetching git history for ${filePaths.length} files...`);

        const allHistory = await this.gitService.getHistories(filePaths);

        const previousLock = this.writeLock;
        let resolveLock: () => void;
        this.writeLock = new Promise((resolve) => { resolveLock = resolve; });
        await previousLock;

        try {
            this.db.transaction(() => {
                for (const [filePath, history] of allHistory) {
                    if (history && history.length > 0) {
                        const historyJson = JSON.stringify(history);
                        this.db.prepare('UPDATE nodes SET history = ? WHERE file_path = ?').run(historyJson, filePath);
                    }
                }
            })();
            this.graphEngine?.invalidateCache();
        } finally {
            resolveLock!();
        }

        log.error(`[UpdatePipeline] History backfill complete.`);
    }

    /**
     * H-4: Pre-fetches git history for the given file paths BEFORE any
     * transaction is opened. Returns a Map keyed by file path.
     *
     * This is the mechanism that lets the transaction body in processBatch()
     * and applyDelta() be purely synchronous: all `await`-ing git subprocess
     * work happens here, outside BEGIN/COMMIT, so the open SQLite transaction
     * never yields the event loop (which previously allowed a background
     * embeddingManager.refreshAll() write to join the outer transaction).
     */
    private async prefetchHistories(filePaths: string[]): Promise<Map<string, any[]>> {
        const result = new Map<string, any[]>();
        if (!this.gitService || filePaths.length === 0) return result;

        // A file's history depends on the commits only, so it is what it was
        // while HEAD is where it was (the watcher saves one file many times,
        // and each `git log` is a process, most of an update's time). Tested
        // before and after the fetch, so a HEAD that moved meanwhile caches nothing.
        const headBefore = this.gitService.readHeadSync?.();
        if (headBefore !== this.historyHead) { this.historyCache.clear(); this.historyHead = headBefore; }

        // De-duplicate so the same file isn't fetched twice within one batch.
        const unique = Array.from(new Set(filePaths));
        const missing: string[] = [];
        for (const fp of unique) {
            const hit = headBefore ? this.historyCache.get(fp) : undefined;
            if (hit) result.set(fp, hit); else missing.push(fp);
        }
        const fetchedNow = missing.length > 0 ? await this.gitService.getHistories(missing) : new Map<string, FileCommit[]>();
        for (const [fp, history] of fetchedNow) result.set(fp, history);
        // An empty history may be a failed `git log`, which looks the same: not kept.
        if (headBefore && this.historyHead === headBefore && this.gitService.readHeadSync?.() === headBefore) {
            for (const [fp, history] of fetchedNow) if (history.length > 0) this.historyCache.set(fp, history);
        }
        return result;
    }

    public async processChangeEvent(event: FileChangeEvent, version: number): Promise<void> {
        const { event: type, file_path, commit } = event;

        try {
            log.error(`Processing ${type} for ${file_path}`);
            version = this.nextVersion(version);

            let delta: DeltaGraph;
            if (type === 'ADD' || type === 'MODIFY') {
                if (this.workerPool) {
                    delta = await this.workerPool.runTask({ filePath: file_path, commit, version });
                } else {
                    delta = await this.parser.parse(file_path, commit, version);
                }
                await this.applyDelta(file_path, delta, type);
            } else if (type === 'DELETE') {
                await this.applyDeleteSerial(file_path);
            }

            if (this.metadataRepo && this.gitService && commit !== 'watcher-change' && commit !== 'deleted') {
                this.metadataRepo.setLastIndexedCommit(commit);
            }
        } catch (error) {
            log.error(`Failed to process ${file_path}:`, { detail: error });
            throw error;
        }
    }

    /**
     * Callers pass Date.now(), which two quick batches can share. Parsers take
     * a new version as the sign that files on disk may have changed.
     */
    private nextVersion(version: number): number {
        return this.lastVersion = Math.max(version, this.lastVersion + 1);
    }

    /** Parses the files of a batch. A file that fails to parse is reported, not thrown. */
    private async parseEvents(events: FileChangeEvent[], version: number): Promise<BatchResult[]> {
        // Chunk parse tasks to avoid overwhelming the WorkerPool's queue.
        // Use the pool's maxQueueSize as the chunk size, capped at 100 to avoid excessive memory usage.
        const CHUNK_SIZE = Math.min(this.workerPool?.maxQueueSize ?? 100, 100);
        const allResults: BatchResult[] = [];

        for (let i = 0; i < events.length; i += CHUNK_SIZE) {
            const chunk = events.slice(i, i + CHUNK_SIZE);
            const chunkResults = await Promise.all(chunk.map(async (event): Promise<BatchResult> => {
                if (event.event === 'DELETE') return { event, delta: { nodes: [], edges: [] }, status: 'success' as const };
                // Tracked files no parser handles (LICENSE, Dockerfile, .gitignore,
                // query files, ...) are not failures. Counting them as failures
                // held lastIndexedCommit back forever, so every start re-indexed
                // the whole repository.
                if (!this.parser.supports(event.file_path)) return { event, status: 'skipped' as const };
                try {
                    const delta = this.workerPool
                        ? await this.workerPool.runTask({ filePath: event.file_path, commit: event.commit, version })
                        : await this.parser.parse(event.file_path, event.commit, version);
                    return { event, delta, status: 'success' as const };
                } catch (error) {
                    log.error(`Failed to parse ${event.file_path}:`, { detail: error });
                    return { event, status: 'error' as const, error: (error as Error).message ?? String(error) };
                }
            }));
            allResults.push(...chunkResults);
        }
        return allResults;
    }

    /**
     * Files whose edges point at a symbol this batch removes (renamed, moved or
     * deleted), or turns into something else (a function into a class, an
     * exported one into a private one, another return type), have to be
     * resolved again: the call may now reach another definition, or none. So
     * do files that refer to a name nothing had until this batch adds it. Their
     * content did not change, so one round is enough, but for Python packages
     * (see packageUsers). A dependent that fails to parse is left alone; it is not a change of this batch and must not hold
     * back the watermark.
     */
    private async reparseDependents(results: BatchResult[], version: number, configFiles: Array<{ file_path: string; commit: string }> = [], fingerprints: Map<string, string | null> = new Map()): Promise<BatchResult[]> {
        const inBatch = new Set(results.map(r => toCanonical(r.event.file_path)));
        const dependents = new Map<string, FileChangeEvent>();
        const appeared = new Set<string>();
        // Names whose candidates are others now: a call may lead to a nearer one, or have become (un)ambiguous.
        const moved = new Set<string>();
        const move = (n: CodeNode) => { if (isCallable(n) || n.symbol_type === 'interface') for (const key of seenKeysOf(n.qualified_name)) moved.add(key); };
        for (const { file_path, commit } of configFiles) {
            if (!inBatch.has(toCanonical(file_path))) dependents.set(toCanonical(file_path), { event: 'MODIFY', file_path, commit });
        }
        const through = new Set<string>();
        for (const res of results) {
            if (res.status !== 'success') continue;
            // Overloads share a name, of which the last is stored: the others are not new each time.
            const nodes = res.event.event === 'DELETE' ? [] : [...new Map(res.delta.nodes.map(n => [toCanonical(n.qualified_name), n])).values()];
            const paths = this.pathsOf(res.event.file_path);
            const stored = paths.flatMap(f => this.nodeRepo.getNodesByFilePath(f));
            // A file that was there and changed may hold another value now than the
            // one a caller resolved through it, with every symbol still in place.
            if (stored.length > 0 && this.passesOnChanged(res.event, fingerprints)) through.add(throughKey(importPathKey(res.event.file_path)));
            else if (res.event.event !== 'DELETE') this.rememberCodeOf(res.event.file_path, fingerprints);
            const storedKeys = new Set(stored.map(symbolKey));
            if (stored.length === 0 && res.event.event !== 'DELETE') {
                for (const name of importNames(res.event.file_path)) appeared.add(importKey(name));
            }
            // Python picks a module by its path when exactly one file has it: one of two
            // being deleted makes the other the answer, which no importer has seen.
            if (res.event.event === 'DELETE' && PYTHON_FILE.test(res.event.file_path)) {
                for (const name of importNames(res.event.file_path)) appeared.add(importKey(name));
            }
            for (const n of nodes) {
                if (n.symbol_type === 'file' || storedKeys.has(symbolKey(n))) continue;
                appeared.add(lastName(n.qualified_name));
                appeared.add(valueKey(lastName(n.qualified_name)));
                move(n);
            }
            // `box.size` can lead to another class of a hierarchy, or nowhere, or to a value of another type.
            const hadMembers = TS_EXTENSIONS.some(e => res.event.file_path.endsWith(e)) ? this.storedFact<Record<string, string>>(`tsmem:${toCanonical(res.event.file_path)}`) : undefined;
            if (hadMembers) {
                const members = new Map(Object.entries(hadMembers)), hasMembers = new Map(Object.entries(res.event.event === 'DELETE' ? {} : res.delta.members ?? {}));
                for (const key of new Set([...members.keys(), ...hasMembers.keys()])) if (members.get(key) !== hasMembers.get(key)) appeared.add(memberKey(key.slice(key.indexOf('.') + 1)));
            }
            // Under a new spelling, an import of the old one may no longer find
            // the file (it does not where case counts), so all of it changed.
            // So it did in another package: an import names the package.
            const hadPackages = this.storedFact<string[]>(`pkg:${toCanonical(res.event.file_path)}`);
            const repackaged = hadPackages !== undefined && JSON.stringify(hadPackages) !== JSON.stringify(res.delta.packages);
            const kept = new Set(paths.length > 1 || repackaged ? [] : nodes.map(symbolKey));
            const gone = stored.filter(n => !kept.has(symbolKey(n)));
            gone.forEach(move);
            const changed = new Set(gone.map(n => toCanonical(n.qualified_name)));
            if (changed.size === 0) continue;
            for (const edge of paths.flatMap(f => this.edgeRepo.getEdgesIntoFile(f))) {
                const key = toCanonical(edge.from_file);
                if (!changed.has(toCanonical(edge.to_qname)) || dependents.has(key) || inBatch.has(key)) continue;
                const commit = this.nodeRepo.getNodeById(edge.from_id)?.last_updated_commit ?? res.event.commit;
                dependents.set(key, { event: 'MODIFY', file_path: edge.from_file, commit });
            }
        }
        const wake = (files: Iterable<string>) => {
            for (const file_path of files) {
                const key = toCanonical(file_path);
                if (dependents.has(key) || inBatch.has(key)) continue;
                const commit = this.nodeRepo.getNodesByFilePath(file_path)[0]?.last_updated_commit;
                if (commit !== undefined) dependents.set(key, { event: 'MODIFY', file_path, commit });
            }
        };
        wake(this.filesWaitingFor(appeared));
        wake(this.filesWaitingFor(moved));
        wake(this.exportUsers(results));
        // What an unchanged file resolves to can move with these too, and a value followed through it.
        for (const key of dependents.keys()) through.add(throughKey(importPathKey(key)));
        // A factory that a thousand files call is not a reason to leave them as they were.
        wake(this.filesWaitingFor(through, false));

        // What an unchanged `__init__.py` exports can differ once it is resolved again (a module
        // of it was created or deleted), which its importers see in turn: until no package is left.
        const parsed: BatchResult[] = [];
        let packages = results;
        while (true) {
            wake(this.packageUsers(packages, [...results, ...parsed]));
            // One that is gone from disk gets its own DELETE event. The TypeScript
            // parser would store it as an empty file until then.
            const round = [...dependents.values()].filter(event => fs.existsSync(event.file_path));
            if (round.length === 0) return parsed;
            log.info(`Resolving ${round.length} unchanged file(s) again that refer to symbols added, changed or removed.`);
            packages = (await this.parseEvents(round, version)).filter(r => r.status === 'success');
            parsed.push(...packages);
            for (const key of dependents.keys()) inBatch.add(key);
            dependents.clear();
        }
    }

    /**
     * The files whose calls can resolve differently because of what the packages
     * (`__init__.py`) among `changed` export now. What a package imports is in its
     * importers' scope (withPackageExports), though they do not change. `batch`: all
     * files parsed or deleted so far.
     */
    private packageUsers(changed: BatchResult[], batch: BatchResult[]): string[] {
        const inits = changed.filter(r => r.status === 'success' && PACKAGE_INIT.test(toCanonical(r.event.file_path)));
        if (inits.length === 0) return [];
        const present = new Set<string>(), deleted = new Set<string>();
        for (const r of batch) if (r.status === 'success') (r.event.event === 'DELETE' ? deleted : present).add(toCanonical(r.event.file_path));
        const exists = (f: string) => present.has(f) || (!deleted.has(f) && !!this.nodeRepo.getNodeByQualifiedName(f));
        const sorted = (v: Record<string, string[]>) => JSON.stringify(Object.keys(v).sort().map(k => [k, v[k]]));
        const have = new Set<string>();
        for (const res of inits) {
            const key = toCanonical(res.event.file_path);
            const before = this.storedFact<Record<string, string[]>>(`pyexp:${key}`) ?? {};
            const after = res.status !== 'success' || res.event.event === 'DELETE' ? {} : existingOf(reexportsOf(res.delta), exists);
            if (sorted(before) !== sorted(after)) for (const user of this.packageImporters(key)) have.add(user);
        }
        return [...have];
    }

    /**
     * TypeScript and JavaScript: the unchanged files whose imports can lead somewhere
     * else because of what the changed files export (DeltaGraph.exports).
     * They are found from the changed file upwards, over the stored imports: all files that
     * import it, and through those that pass names on themselves, theirs. That is more than
     * the names concerned, and never less.
     */
    private exportUsers(results: BatchResult[]): Set<string> {
        const users = new Set<string>();
        const isScript = (file: string) => TS_EXTENSIONS.some(e => file.endsWith(e));
        const storedExports = (file: string) => this.storedFact<string[]>(`tsexp:${toCanonical(file)}`) ?? [];
        const walked = new Set<string>();
        const addUsersOf = (start: string, direct: boolean) => {
            const queue = [start];
            for (const file of queue) {
                for (const user of this.importersOfFile(file)) {
                    const goesOn = drawsOnOthers(storedExports(user));
                    if (goesOn || direct || file !== start) users.add(user);
                    if (goesOn && !walked.has(user)) { walked.add(user); queue.push(user); }
                }
            }
        };
        for (const res of results) {
            const file = res.event.file_path;
            if (res.status !== 'success' || !isScript(file)) continue;
            const deleted = res.event.event === 'DELETE';
            const paths = this.pathsOf(file);
            const stored = paths.flatMap(f => this.nodeRepo.getNodesByFilePath(f));
            const before = storedExports(file), after = deleted ? [] : res.delta.exports ?? [];
            const old = topLevelNames(stored), now = topLevelNames(deleted ? [] : res.delta.nodes);
            const had = exportedNames(before), has = exportedNames(after);
            const gained = [...has].filter(n => !had.has(n));
            const moved = gained.concat([...had].filter(n => !has.has(n)));
            // Also a name that is no symbol, or was one but not exported.
            for (const user of this.filesWaitingFor(new Set(gained))) users.add(user);
            // A deleted file may have hidden another one (`b.ts` before `b/index.ts`). A symbol that is there
            // before and after but is exported only once does not come or go, so nobody waits for it.
            // With its first export a file becomes a module: until then nothing in it could be asked for.
            if (deleted || (had.size === 0) !== (has.size === 0) || passesOn(before).join('\n') !== passesOn(after).join('\n') || moved.some(n => old.has(n) && now.has(n))) {
                for (const f of paths) addUsersOf(f, true);
            // A name that two files have can hide or be hidden: `export *` of both gives neither.
            } else if (moved.some(n => this.exportedElsewhere(n, file))) {
                for (const f of paths) addUsersOf(f, drawsOnOthers(after));
            }
            // A new file: nobody has an import edge to it yet, but the ones that wait for it may pass it on.
            if (stored.length === 0 && !deleted) {
                for (const user of this.filesWaitingFor(new Set(importNames(file).map(importKey)), false)) {
                    users.add(user);
                    if (drawsOnOthers(storedExports(user))) addUsersOf(user, true);
                }
            }
        }
        return users;
    }

    /** Whether a script file other than `file` exports a name (lowercase), or takes it from somewhere (`export { run as go } from`). */
    private exportedElsewhere(name: string, file: string): boolean {
        return !!this.db.prepare("SELECT 1 FROM index_metadata WHERE key LIKE 'tsexp:%' AND key != ? AND (instr(lower(value), ?) > 0 OR instr(lower(value), ?) > 0 OR instr(lower(value), ?) > 0) LIMIT 1")
            .get(`tsexp:${toCanonical(file)}`, `"${name} = `, ` ${name} from `, `.${name}`);
    }

    /**
     * The spellings under which the index may hold a file's rows: the event's
     * own, and the stored one when it differs only in case and names the same
     * file or none (`util.py` renamed to `Util.py`; qualified names are
     * lowercase, so the new spelling would otherwise add its edges to the old
     * rows). Where the two are different files, the stored one is left alone.
     * Costs one indexed lookup by qualified name.
     */
    private pathsOf(filePath: string): string[] {
        const stored = this.nodeRepo.getNodeByQualifiedName(toCanonical(filePath))?.file_path;
        if (!stored || stored === filePath || toCanonical(stored) !== toCanonical(filePath)) return [filePath];
        const target = (file: string) => {
            try { return fs.realpathSync.native(file); } catch { return undefined; }
        };
        const storedTarget = target(stored);
        return storedTarget !== undefined && storedTarget !== target(filePath) ? [filePath] : [filePath, stored];
    }

    /**
     * The files of a batch that map imports to files (MODULE_MAPS, by canonical path) and say
     * something else than the index knew. Another requirement in a go.mod is no such change.
     */
    private changedModuleMaps(events: FileChangeEvent[], rebuilding: boolean): Map<string, string | undefined> {
        const changed = new Map<string, string | undefined>();
        const stored = this.db.prepare('SELECT value FROM index_metadata WHERE key = ?');
        for (const { file_path } of events) {
            if (!Object.prototype.hasOwnProperty.call(MODULE_MAPS, path.basename(file_path))) continue;
            const key = toCanonical(file_path), now = moduleMapOf(file_path);
            const before = rebuilding ? undefined : (stored.get(`modmap:${key}`) as { value: string } | undefined)?.value;
            if (now !== before) changed.set(key, now);
        }
        return changed;
    }

    /** The indexed files that one of these maps is for: those of its language in its folder, at any depth. */
    private filesUnderMaps(maps: Iterable<string>): Array<{ file_path: string; commit: string }> {
        const below = this.db.prepare("SELECT file_path, last_updated_commit AS \"commit\" FROM nodes WHERE symbol_type = 'file' AND language = ? AND substr(qualified_name, 1, ?) = ?");
        return [...maps].flatMap(map => {
            const folder = map.slice(0, map.lastIndexOf('/') + 1);
            return below.all(MODULE_MAPS[path.posix.basename(map)].language, folder.length, folder) as Array<{ file_path: string; commit: string }>;
        });
    }

    /** Files with an unresolved reference to one of these names, or an import (importKey) of a file named so. */
    private filesWaitingFor(names: ReadonlySet<string>, capped = true): Set<string> {
        const files = new Set<string>();
        if (names.size === 0 || !this.db.prepare('SELECT 1 FROM unresolved_refs LIMIT 1').get()) return files;
        const waiting = this.db.prepare('SELECT file_path FROM unresolved_refs WHERE name = ? LIMIT ?');
        for (const name of names) {
            const rows = waiting.all(name, capped ? MAX_WAITING_FILES + 1 : -1) as { file_path: string }[];
            if (capped && rows.length > MAX_WAITING_FILES) {
                log.warn(`More than ${MAX_WAITING_FILES} files refer to the name "${name.replace(/^(?:seen|value|member)\//, '')}"; not resolving them again. Run check_consistency with repair and force to do so.`);
                continue;
            }
            for (const row of rows) files.add(row.file_path);
        }
        return files;
    }

    /**
     * Whether the code of a TypeScript or JavaScript file differs from what it
     * was when callers last resolved through it. A deleted file, or one whose
     * old code is not known, counts as changed. Remembers the new code.
     */
    private passesOnChanged(event: FileChangeEvent, fingerprints: Map<string, string | null>): boolean {
        if (!TS_EXTENSIONS.some(e => event.file_path.endsWith(e))) return true;
        if (event.event === 'DELETE') return true;
        const key = `codefp:${importPathKey(event.file_path)}`;
        const now = codeFingerprint(event.file_path);
        const before = (this.db.prepare('SELECT value FROM index_metadata WHERE key = ?').get(key) as { value: string } | undefined)?.value;
        // Written with the batch (recordCodeFingerprints), not now: if the batch fails, the callers were not resolved again.
        if (now !== undefined) fingerprints.set(key, now);
        return now === undefined || now !== before;
    }

    private rememberCodeOf(filePath: string, fingerprints: Map<string, string | null>): void {
        if (!TS_EXTENSIONS.some(e => filePath.endsWith(e))) return;
        const now = codeFingerprint(filePath);
        if (now !== undefined) fingerprints.set(`codefp:${importPathKey(filePath)}`, now);
    }

    /** Inside the batch's transaction: the new fingerprints, and none for a deleted file. */
    private recordCodeFingerprints(fingerprints: Map<string, string | null>): void {
        const set = this.db.prepare('INSERT OR REPLACE INTO index_metadata (key, value) VALUES (?, ?)');
        const drop = this.db.prepare('DELETE FROM index_metadata WHERE key = ?');
        for (const [key, value] of fingerprints) {
            if (value === null) drop.run(key); else set.run(key, value);
        }
    }

    private replaceUnresolvedRefs(filePath: string, names: ReadonlySet<string>): void {
        this.db.prepare('DELETE FROM unresolved_refs WHERE file_path = ?').run(filePath);
        if (names.size === 0) return;
        const insert = this.db.prepare('INSERT INTO unresolved_refs (name, file_path) VALUES (?, ?)');
        for (const name of names) insert.run(name, filePath);
    }

    /**
     * What other files need of a file's imports, kept in index_metadata:
     * `tsexp:<file>` what a script exports (DeltaGraph.exports), `tsmem:<file>` the members of its classes, `pyimp:<file>` the names it takes from each package `__init__.py`, and
     * `pyexp:<init>` what an `__init__.py` makes available under which name (only
     * files that exist), `pyvars:<file>` its module variables (DeltaGraph.moduleVars), `pyattrs:<file>` the attributes its classes set, and `pkg:<file>` the packages it declares. Rewritten with the file, dropped with it.
     */
    private replaceImportFacts(filePath: string, delta: DeltaGraph | undefined): void {
        const file = toCanonical(filePath);
        const put = (key: string, value: unknown) => {
            if (value === undefined) this.db.prepare('DELETE FROM index_metadata WHERE key = ?').run(key);
            else this.db.prepare('INSERT OR REPLACE INTO index_metadata (key, value) VALUES (?, ?)').run(key, JSON.stringify(value));
        };
        if (TS_EXTENSIONS.some(e => filePath.endsWith(e))) {
            put(`tsexp:${file}`, delta?.exports?.length ? delta.exports : undefined);
            put(`tsmem:${file}`, delta && (delta.members ?? {}));
        }
        if (PACKAGE_FILE.test(file)) this.replacePackages(filePath, delta?.packages);
        if (!PYTHON_FILE.test(file)) return;
        const names = delta ? namesFromPackages(delta) : new Map<string, Set<string>>();
        put(`pyvars:${file}`, delta?.moduleVars);
        put(`pyattrs:${file}`, delta?.attributes);
        put(`pyimp:${file}`, names.size > 0 ? Object.fromEntries([...names].map(([k, v]) => [k, [...v].sort()])) : undefined);
        if (!PACKAGE_INIT.test(file)) return;
        const exports = delta ? this.existingReexports(delta) : {};
        put(`pyexp:${file}`, Object.keys(exports).length > 0 ? exports : undefined);
    }

    /** The calls of a file that linkOpenCalls looks up. */
    private replaceOpenCalls(filePath: string, selfCalls: SelfCall[], variableCalls: VariableCall[]): void {
        if (!PYTHON_FILE.test(filePath)) return;
        for (const [kind, calls] of [['selfcalls', selfCalls], ['varcalls', variableCalls]] as const) {
            const key = `${kind}:${toCanonical(filePath)}`;
            if (calls.length === 0) this.db.prepare('DELETE FROM index_metadata WHERE key = ?').run(key);
            else this.db.prepare('INSERT OR REPLACE INTO index_metadata (key, value) VALUES (?, ?)').run(key, JSON.stringify(calls));
        }
    }

    /**
     * Calls that can run more than one method, each of which is linked:
     *
     * `self.capture()` in a mixin that has no `capture`: the class that inherits the mixin has it, itself or
     * from another base. `self.db.save()`, where a base or such a class sets `self.db`. `svc.run()`, where `svc = make()` and make returns one of several classes.
     *
     * All such calls of the project are looked up after every batch, and only what differs from the
     * links of last time is written: a new subclass changes the answer for a file that nothing else wakes.
     * `written`: the files of this batch, whose own edges are new.
     */
    private linkOpenCalls(written: ReadonlySet<string>, changedNodeIds: Set<number>): void {
        const rows = this.db.prepare("SELECT value FROM index_metadata WHERE key LIKE 'selfcalls:%'").all() as { value: string }[];
        const before = this.storedFact<[string, string, number][]>(SELF_LINKS) ?? [];
        // The variables with several classes are few; the calls through any variable or module are many.
        const several = new Set((this.db.prepare("SELECT value FROM index_metadata WHERE key LIKE 'pyvars:%' AND instr(value, '\"returns\":[') > 0").all() as { value: string }[])
            .flatMap(r => Object.entries(JSON.parse(r.value) as Record<string, ModuleVar>).filter(([, v]) => ofSeveralClasses(v)).map(([name]) => name)));
        if (rows.length === 0 && before.length === 0 && several.size === 0) return;
        const targets = new Map<string, string[]>();
        const wanted = new Map<string, [string, string, number]>();
        this.attributeCache = new Map();
        for (const [from, written, member, line] of rows.flatMap(r => JSON.parse(r.value) as SelfCall[])) {
            const owner = written || this.classAround(from);
            if (!owner) continue;
            const key = `${owner}.${member}`;
            let found = targets.get(key);
            if (!found) targets.set(key, found = member.includes('.') ? this.onAttribute(owner, ...(member.split('.') as [string, string])) : this.onSubclasses(owner, member));
            for (const to of found) wanted.set(JSON.stringify([from, to, line]), [from, to, line]);
        }
        const throughVariables = several.size === 0 ? [] : this.db.prepare("SELECT substr(key, 10) AS file, value FROM index_metadata WHERE key LIKE 'varcalls:%'").all() as { file: string; value: string }[];
        for (const { file, value } of throughVariables) {
            for (const [from, variable, member, line, sources] of JSON.parse(value) as VariableCall[]) {
                if (!several.has(variable.slice(variable.lastIndexOf('.') + 1))) continue;
                for (const id of this.membersOnModuleVar(file, variable, member, this.importsOf(file), sources)) {
                    const to = this.nodeRepo.getNodeById(id)!.qualified_name;
                    wanted.set(JSON.stringify([from, to, line]), [from, to, line]);
                }
            }
        }
        const idOf = (qname: string) => this.nodeRepo.getNodeByQualifiedName(qname)?.id;
        const existing = this.db.prepare("SELECT id FROM edges WHERE from_id = ? AND to_id = ? AND edge_type = 'calls' AND call_site_line = ? LIMIT 1");
        for (const [from, to, line] of before) {
            if (wanted.has(JSON.stringify([from, to, line])) || written.has(from.slice(0, from.indexOf('#')))) continue;
            const fromId = idOf(from), toId = idOf(to);
            const edge = fromId !== undefined && toId !== undefined ? existing.get(fromId, toId, line) as { id: number } | undefined : undefined;
            if (!edge) continue;
            this.db.prepare('DELETE FROM edges WHERE id = ?').run(edge.id);
            changedNodeIds.add(fromId!).add(toId!);
        }
        for (const [from, to, line] of wanted.values()) {
            const fromId = idOf(from), toId = idOf(to);
            if (fromId === undefined || toId === undefined || existing.get(fromId, toId, line)) continue;
            this.edgeRepo.createEdge({ from_id: fromId, to_id: toId, edge_type: 'calls', dynamic: true, call_site_line: line });
            changedNodeIds.add(fromId).add(toId);
        }
        if (wanted.size === 0) this.db.prepare('DELETE FROM index_metadata WHERE key = ?').run(SELF_LINKS);
        else this.db.prepare('INSERT OR REPLACE INTO index_metadata (key, value) VALUES (?, ?)').run(SELF_LINKS, JSON.stringify([...wanted.keys()].sort().map(k => JSON.parse(k))));
    }

    /** The class that a method, or a function in it, belongs to. */
    private classAround(qname: string): string | undefined {
        const hash = qname.indexOf('#');
        for (let end = qname.lastIndexOf('.'); end > hash; end = qname.lastIndexOf('.', end - 1)) {
            const name = qname.slice(0, end);
            if (this.nodeRepo.getNodeByQualifiedName(name)?.symbol_type === 'class') return name;
        }
        return undefined;
    }

    /** What a class or the nearest of its bases sets the attribute to; undefined when none of them does. */
    private attributeOf(type: CodeNode, attribute: string, seen = new Set<string>()): { file: string; owner: string; type: string | null } | undefined {
        const name = type.qualified_name, hash = name.indexOf('#'), file = name.slice(0, hash);
        if (seen.has(name) || type.id === undefined) return undefined;
        seen.add(name);
        let classes = this.attributeCache.get(file);
        if (!classes) this.attributeCache.set(file, classes = this.storedFact<Record<string, Record<string, string | null>>>(`pyattrs:${file}`) ?? {});
        const own = classes[name.slice(hash + 1)];
        if (own && Object.prototype.hasOwnProperty.call(own, attribute)) return { file, owner: name, type: own[attribute] };
        for (const base of this.storedBasesOf(type.id)) {
            const found = base && this.attributeOf(base, attribute, seen);
            if (found) return found;
        }
        return undefined;
    }

    /** `self.attribute.member()` in a class that does not say what the attribute is: a base sets it, or else the classes that inherit from it. */
    private onAttribute(owner: string, attribute: string, member: string): string[] {
        const type = this.nodeRepo.getNodeByQualifiedName(owner);
        if (!type) return [];
        const inherited = this.attributeOf(type, attribute);
        const set = inherited ? [inherited] : this.allSubtypesOf(owner).flatMap(sub => this.attributeOf(sub, attribute) ?? []);
        const found = new Set<string>();
        for (const { file, owner: setter, type: written } of set) {
            const of = written ? this.resolveBase(setter, written, this.importsOf(file)) : undefined;
            const id = of && (this.nodeRepo.getNodeByQualifiedName(toCanonical(`${of.qualified_name}.${member}`))?.id ?? this.resolveInherited(of, member, new Set()));
            const target = id === undefined ? undefined : this.nodeRepo.getNodeById(id);
            if (target && isCallable(target)) found.add(target.qualified_name);
        }
        return [...found];
    }

    /** The Python classes that inherit from a class, at any depth. */
    private allSubtypesOf(owner: string): CodeNode[] {
        const names = this.subtypesOf(owner), seen = new Set(names);
        const types: CodeNode[] = [];
        for (const name of names) {
            const type = this.nodeRepo.getNodeByQualifiedName(name);
            if (!type || type.language !== 'python') continue;
            types.push(type);
            for (const sub of this.subtypesOf(name)) if (!seen.has(sub)) { seen.add(sub); names.push(sub); }
        }
        return types;
    }

    /** The methods that `self.member` can be in the classes that inherit from `owner`, which does not have it. */
    private onSubclasses(owner: string, member: string): string[] {
        const found = new Set<string>();
        const type = this.nodeRepo.getNodeByQualifiedName(owner);
        // `self.done = callback`: what an instance holds comes before any method.
        if (!type || this.attributeOf(type, member)) return [];
        // With a base from outside the project, the member may be that base's, unless the subclass itself has it.
        const outside = !!this.db.prepare('SELECT 1 FROM unresolved_refs WHERE name = ? LIMIT 1').get(externalBaseKey(owner));
        for (const sub of this.allSubtypesOf(owner)) {
            if (this.attributeOf(sub, member)) continue;
            const own = this.nodeRepo.getNodeByQualifiedName(toCanonical(`${sub.qualified_name}.${member}`));
            const inherited = own || outside ? undefined : this.resolveInherited(sub, member, new Set());
            const target = own ?? (inherited === undefined ? undefined : this.nodeRepo.getNodeById(inherited));
            if (target && isCallable(target)) found.add(target.qualified_name);
        }
        return [...found];
    }

    /** The packages a file declares (`pkg:<file>`), or undefined for a file that is gone. */
    private replacePackages(filePath: string, packages: string[] | undefined): void {
        const key = `pkg:${toCanonical(filePath)}`;
        if (packages === undefined) this.db.prepare('DELETE FROM index_metadata WHERE key = ?').run(key);
        else this.db.prepare('INSERT OR REPLACE INTO index_metadata (key, value) VALUES (?, ?)').run(key, JSON.stringify(packages));
    }

    /** A deleted module no longer stands behind any name an __init__.py exports. */
    private dropFromExports(file: string): void {
        const rows = this.db.prepare("SELECT key, value FROM index_metadata WHERE key LIKE 'pyexp:%' AND instr(value, ?) > 0").all(JSON.stringify(file).slice(1, -1)) as { key: string; value: string }[];
        for (const row of rows) {
            let exports: Record<string, string[]>;
            try { exports = JSON.parse(row.value); } catch { continue; }
            const kept: Record<string, string[]> = {};
            for (const [name, files] of Object.entries(exports)) {
                const rest = files.filter(f => f !== file);
                if (rest.length > 0) kept[name] = rest;
            }
            if (Object.keys(kept).length > 0) this.db.prepare('UPDATE index_metadata SET value = ? WHERE key = ?').run(JSON.stringify(kept), row.key);
            else this.db.prepare('DELETE FROM index_metadata WHERE key = ?').run(row.key);
        }
    }

    /** What an `__init__.py` exports, of the files that are stored (pass 1 of the batch is done). */
    private existingReexports(delta: DeltaGraph): Record<string, string[]> {
        return existingOf(reexportsOf(delta), f => !!this.nodeRepo.getNodeByQualifiedName(f));
    }

    private storedFact<T>(key: string): T | undefined {
        const row = this.db.prepare('SELECT value FROM index_metadata WHERE key = ?').get(key) as { value: string } | undefined;
        try { return row ? JSON.parse(row.value) as T : undefined; } catch { return undefined; }
    }

    private reexportsFrom(init: string): Record<string, string[]> {
        return this.batchReexports.get(init) ?? this.storedFact<Record<string, string[]>>(`pyexp:${init}`) ?? {};
    }

    private packageNamesOf(file: string): Map<string, Set<string>> {
        const fromBatch = this.batchPackageNames.get(file);
        if (fromBatch) return fromBatch;
        const stored = this.storedFact<Record<string, string[]>>(`pyimp:${file}`) ?? {};
        return new Map(Object.entries(stored).map(([init, names]) => [init, new Set(names)]));
    }

    /**
     * Puts back the edges that unchanged files have to replaced symbols.
     * Deleting a changed file's nodes drops them, and only parsing the other
     * files again would recreate them.
     */
    private restoreIncomingEdges(incoming: IncomingFileEdge[], symbolCache: Map<string, number>, changedNodeIds: Set<number>): void {
        for (const { from_file, to_qname, ...edge } of incoming) {
            const toId = symbolCache.get(toCanonical(to_qname));
            if (toId === undefined) continue;
            this.edgeRepo.createEdge({ ...edge, to_id: toId });
            changedNodeIds.add(edge.from_id);
            changedNodeIds.add(toId);
        }
    }

    /**
     * Parses the files of a batch, then stores them in one transaction.
     *
     * With `replaceAll` the events describe the whole project: the same
     * transaction first empties the index, so a reader or a crash sees either
     * the old index or the new one.
     */
    public async processBatch(
        events: FileChangeEvent[], version: number, targetCommit?: string,
        options: { replaceAll?: boolean } = {}
    ): Promise<SyncOutcome> {
        const outcome = await this.storeBatch(events, version, targetCommit, options);
        if (outcome.status === 'complete') await this.resolveTypeUsers(version);
        return outcome;
    }

    /**
     * Resolves the files again that use a type whose bases changed (noteTypeUsers).
     * Storing them can change the bases of a class of theirs, so until none is left.
     */
    private async resolveTypeUsers(version: number): Promise<void> {
        for (let round = 0; round < MAX_TYPE_ROUNDS; round++) {
            const files = this.storedFact<string[]>(TYPE_USERS);
            if (!files) return;
            const events = files.flatMap(file_path => {
                const commit = fs.existsSync(file_path) ? this.nodeRepo.getNodesByFilePath(file_path)[0]?.last_updated_commit : undefined;
                return commit === undefined ? [] : [{ event: 'MODIFY' as const, file_path, commit }];
            });
            const outcome = await this.storeBatch(events, version, undefined, { typeUsers: true });
            // What could not be parsed stays noted for the next batch or start.
            if (outcome.status !== 'complete' || outcome.failedFiles.length > 0) return;
        }
        log.warn('Some files that use a class whose base changed were left as they are. Run check_consistency with repair and force to resolve them.');
    }

    /** The bases of each class of the batch's files and the type of each module variable, as the index has them now. */
    private typesByName(results: BatchResult[]): Map<string, { file: string; bases: string }> {
        const rows = this.db.prepare(`
            SELECT f.qualified_name AS type, f.file_path AS file, t.qualified_name AS base FROM edges e
            JOIN nodes f ON f.id = e.from_id JOIN nodes t ON t.id = e.to_id
            WHERE f.file_path = ? AND e.edge_type IN ('inherits', 'implements') ORDER BY t.qualified_name`);
        const types = new Map<string, { file: string; bases: string }>();
        for (const file of new Set(results.flatMap(r => r.status === 'success' ? this.pathsOf(r.event.file_path) : []))) {
            for (const row of rows.all(file) as { type: string; file: string; base: string }[]) {
                types.set(row.type, { file: row.file, bases: `${types.get(row.type)?.bases ?? ''}\n${row.base}` });
            }
            if (!PYTHON_FILE.test(file)) continue;
            const key = toCanonical(file);
            for (const [name, variable] of Object.entries(this.moduleVarsOf(key))) {
                const found = this.typesOfModuleVar(key, variable);
                // Calls through a variable of several classes are resolved elsewhere (linkOpenCalls), so becoming one is a change too.
                const several = ofSeveralClasses(variable);
                if (several || found.length > 0) types.set(`${key}\0${name}`, { file, bases: `${several ? 'several\n' : ''}${found.map(t => t.qualified_name).join('\n')}` });
            }
        }
        return types;
    }

    /**
     * Notes the files that may call through a class whose bases are others than before:
     * `b.run()` with `b: Base` leads to a base of Base, which the calling file does not name.
     * So does `svc.run()` with a module variable `svc` of another file.
     * They are the files with a subclass, and all that import one of these files, also through
     * packages; where a folder is a scope (Java, Go, ...), its files too.
     */
    private noteTypeUsers(before: Map<string, { file: string; bases: string }>, after: Map<string, { file: string; bases: string }>, stored: ReadonlySet<string>): void {
        const changed = new Set<string>(), types = new Set<string>();
        for (const [one, other] of [[before, after], [after, before]]) {
            for (const [type, { file, bases }] of one) if (other.get(type)?.bases !== bases) { changed.add(file); types.add(type); }
        }
        if (changed.size === 0) return;
        const users = new Set(changed);
        // `import p.*` and `using P` name no file: these are found by the name of the type, or of a subtype.
        for (const type of types) for (const sub of this.subtypesOf(type)) types.add(sub);
        for (const file of this.filesWaitingFor(new Set([...types].flatMap(seenKeysOf)), false)) users.add(file);
        for (const file of users) for (const sub of this.subclassFiles(file)) users.add(sub);
        const queue = [...users], walked = new Set(queue);
        for (const file of queue) {
            for (const user of this.importersOfFile(file)) {
                users.add(user);
                if ((PACKAGE_INIT.test(toCanonical(user)) || this.storedFact(`pyvars:${toCanonical(user)}`)) && !walked.has(user)) { walked.add(user); queue.push(user); }
            }
            if (PYTHON_FILE.test(file) || TS_EXTENSIONS.some(e => file.endsWith(e))) continue;
            const folder = path.dirname(file) + path.sep;
            const near = this.db.prepare("SELECT file_path FROM nodes WHERE symbol_type = 'file' AND substr(file_path, 1, ?) = ?").all(folder.length, folder) as { file_path: string }[];
            for (const { file_path } of near) if (path.dirname(file_path) + path.sep === folder) users.add(file_path);
        }
        const waiting = new Set([...this.storedFact<string[]>(TYPE_USERS) ?? [], ...[...users].filter(f => !stored.has(toCanonical(f)))]);
        if (waiting.size > 0) this.db.prepare('INSERT OR REPLACE INTO index_metadata (key, value) VALUES (?, ?)').run(TYPE_USERS, JSON.stringify([...waiting]));
    }

    private async storeBatch(
        events: FileChangeEvent[], version: number, targetCommit?: string,
        { replaceAll = false, typeUsers = false }: { replaceAll?: boolean; typeUsers?: boolean } = {}
    ): Promise<SyncOutcome> {
        log.error(`Processing batch of ${events.length} files...`);
        version = this.nextVersion(version);

        // The watcher may report a file more than once. Stored twice, its edges
        // would be too; only the last event says what the file is now.
        const latest = new Map(events.map(e => [toCanonical(e.file_path), e]));
        const results = await this.parseEvents([...latest.values()], version);
        const failedFiles = results.filter(r => r.status === 'error').map(r => r.event.file_path);
        const poolClosed = () => refuse('pool-closed', 'the server is shutting down.');
        if (this.workerPool?.disposed) return poolClosed();
        if (replaceAll && failedFiles.length > 0 && !results.some(r => r.status === 'success')) {
            return refuse('all-parses-failed', `none of the ${failedFiles.length} file(s) could be parsed.`);
        }

        const skipped = results.filter(r => r.status === 'skipped').length;
        if (skipped > 0) log.info(`Skipped ${skipped} file(s) with no parser.`);
        // A full replacement has every file in the batch already.
        // A tsconfig whose module resolution settings changed: the files under it resolve their imports again.
        const configChanges = readConfigChanges(this.db, results.filter(r => r.status === 'success').map(r => r.event), replaceAll);
        const moduleMaps = this.changedModuleMaps(results.map(r => r.event), replaceAll);
        const fingerprints = new Map<string, string | null>();
        if (!replaceAll) results.push(...await this.reparseDependents(results, version, [...filesAffectedByConfigs(this.db, configChanges), ...this.filesUnderMaps(moduleMaps.keys())], fingerprints));
        // Deleted files forget theirs; a full index records every script file's, so the first edit later can tell a comment from code.
        for (const r of results) {
            if (r.status !== 'success' || !TS_EXTENSIONS.some(e => r.event.file_path.endsWith(e))) continue;
            const key = `codefp:${importPathKey(r.event.file_path)}`;
            if (r.event.event === 'DELETE') fingerprints.set(key, null);
            else if (replaceAll) { const now = codeFingerprint(r.event.file_path); if (now !== undefined) fingerprints.set(key, now); }
        }

        // H-4: pre-fetch git history for every non-DELETE file BEFORE opening
        // the transaction, so the transaction body below contains zero `await`
        // (no git subprocess spawn while BEGIN is held).
        const historyFiles = results
            .filter(r => r.status === 'success' && r.event.event !== 'DELETE')
            .map(r => r.event.file_path);
        const historyByFile = await this.prefetchHistories(historyFiles);

        const previousLock = this.writeLock;
        let resolveLock: () => void;
        this.writeLock = new Promise((resolve) => { resolveLock = resolve; });
        await previousLock;
        // The pool closes right before the database does.
        if (this.workerPool?.disposed) {
            resolveLock!();
            return poolClosed();
        }

        const symbolCache = new Map<string, number>();
        // A-4: node ids touched by this batch (created/replaced nodes + endpoints
        // of edges created here) so fan-metric reconciliation is scoped to them.
        const changedNodeIds = new Set<number>();
        // O-3: keep remote DB connections open for the duration of this batch
        // instead of opening/closing one per cross-project symbol resolution.
        this.crossProjectResolver?.beginBatch();

        try {
            this.db.prepare('BEGIN').run();
            if (replaceAll) this.clearIndex();
            if (typeUsers || replaceAll) this.db.prepare('DELETE FROM index_metadata WHERE key = ?').run(TYPE_USERS);
            if (typeUsers && failedFiles.length > 0) this.db.prepare('INSERT INTO index_metadata (key, value) VALUES (?, ?)').run(TYPE_USERS, JSON.stringify(failedFiles));

            const basesBefore = replaceAll ? undefined : this.typesByName(results);
            const replacedFiles = new Set(results.filter(r => r.status === 'success').map(r => toCanonical(r.event.file_path)));
            const incoming: IncomingFileEdge[] = [];

            // Pass 1: Definitions
            for (const res of results) {
                if (res.status === 'success') {
                    for (const oldPath of this.pathsOf(res.event.file_path)) {
                        incoming.push(...this.edgeRepo.getEdgesIntoFile(oldPath)
                            .filter(e => !replacedFiles.has(toCanonical(e.from_file))));
                        // Delete edges for nodes being removed, then delete the nodes
                        for (const id of this.nodeRepo.getNodeIdsByFilePath(oldPath)) {
                            this.edgeRepo.deleteEdgesByNodeId(id);
                        }
                        this.nodeRepo.deleteNodesByFilePath(oldPath);
                        if (oldPath !== res.event.file_path) {
                            this.db.prepare('DELETE FROM test_specs WHERE file_path = ?').run(oldPath);
                            this.db.prepare('DELETE FROM unresolved_refs WHERE file_path = ?').run(oldPath);
                            this.replaceImportFacts(oldPath, undefined);
                        }
                    }
                    this.replaceTestSpecs(res.event.file_path, res.event.event === 'DELETE' ? undefined : res.delta.testSpecs);
                    // Before any call is resolved: the caller may come first in the batch.
                    if (PACKAGE_FILE.test(res.event.file_path)) this.replacePackages(res.event.file_path, res.event.event === 'DELETE' ? undefined : res.delta.packages);
                    if (res.event.event !== 'DELETE') {
                        const history = this.gitService ? historyByFile.get(res.event.file_path) : undefined;
                        for (const node of res.delta.nodes) {
                            node.tags = StructuralTagger.tagNode(node, this.projectPath);
                            if (history) node.history = history;
                            const nodeId = this.nodeRepo.createNode(node);
                            symbolCache.set(toCanonical(node.qualified_name), nodeId);
                            changedNodeIds.add(nodeId);
                        }
                    }
                }
            }
            this.rekeyLegacyAnnotations(symbolCache.keys(), replaceAll);
            if (replaceAll) this.db.prepare("INSERT OR REPLACE INTO index_metadata (key, value) VALUES ('heading_slug_rule', 'unicode')").run();
            recordConfigChanges(this.db, configChanges);
            for (const [file, map] of moduleMaps) {
                if (map === undefined) this.db.prepare('DELETE FROM index_metadata WHERE key = ?').run(`modmap:${file}`);
                else this.db.prepare('INSERT OR REPLACE INTO index_metadata (key, value) VALUES (?, ?)').run(`modmap:${file}`, map);
            }
            this.recordCodeFingerprints(fingerprints);
            this.restoreIncomingEdges(incoming, symbolCache, changedNodeIds);

            // Pass 2: Relations
            this.batchBases = collectBases(results.flatMap(r => r.status === 'success' ? [r.delta] : []));
            this.batchImports = new Map(results.flatMap(r => r.status === 'success' && r.event.event !== 'DELETE'
                ? [[toCanonical(r.event.file_path), importedFiles(r.delta)] as [string, Set<string>]] : []));
            this.batchModuleVars = new Map(results.flatMap(r => r.status === 'success' && PYTHON_FILE.test(r.event.file_path)
                ? [[toCanonical(r.event.file_path), r.event.event === 'DELETE' ? {} : r.delta.moduleVars ?? {}] as [string, Record<string, ModuleVar>]] : []));
            this.batchPackageNames = new Map(results.flatMap(r => r.status === 'success' && r.event.event !== 'DELETE' && PYTHON_FILE.test(r.event.file_path)
                ? [[toCanonical(r.event.file_path), namesFromPackages(r.delta)] as [string, Map<string, Set<string>>]] : []));
            this.batchReexports = new Map(results.flatMap(r => r.status === 'success' && r.event.event !== 'DELETE' && PACKAGE_INIT.test(toCanonical(r.event.file_path))
                ? [[toCanonical(r.event.file_path), this.existingReexports(r.delta)] as [string, Record<string, string[]>]] : []));
            // A deleted __init__.py exports nothing from the start of this pass,
            // whatever order the batch lists its importers in.
            for (const r of results) {
                if (r.status !== 'success' || r.event.event !== 'DELETE' || !PYTHON_FILE.test(r.event.file_path)) continue;
                const file = toCanonical(r.event.file_path);
                if (PACKAGE_INIT.test(file)) this.batchReexports.set(file, {});
                this.dropFromExports(file);
            }
            this.storedImportsCache = new Map();
            let propertyNames: Set<string> | undefined;
            const properties = () => propertyNames ??= new Set((this.db.prepare("SELECT symbol_name AS name, modifiers FROM nodes WHERE language = 'python' AND (modifiers LIKE '%property%' OR modifiers LIKE '%.setter%' OR modifiers LIKE '%.getter%' OR modifiers LIKE '%.deleter%')").all() as { name: string }[]).map(r => lastName(r.name)));
            for (const res of results) {
                if (res.status !== 'success') continue;
                const unresolved = new Set<string>();
                const selfCalls: SelfCall[] = [], variableCalls: VariableCall[] = [];
                if (res.event.event !== 'DELETE') {
                    for (const word of res.delta.importWords ?? []) unresolved.add(importKey(word));
                    for (const key of res.delta.resolvedThrough ?? []) unresolved.add(throughKey(key));
                    for (const name of res.delta.awaitedNames ?? []) unresolved.add(name);
                    // `svc: Service`: no edge stands for the annotation, and the class may come later.
                    for (const { type, returns } of Object.values(res.delta.moduleVars ?? {})) for (const name of returns ?? (type ? [type] : [])) unresolved.add(lastName(name));
                    const imports = this.withPackageExports(importedFiles(res.delta), namesFromPackages(res.delta));
                    this.seenNames = resolvesByImports(res.event.file_path) ? undefined : new Set();
                    for (const raw of res.delta.edges) {
                        let edge = raw;
                        // `me.label` is a call when `label` is a property; most attributes are not, and need no lookup.
                        if (edge.only_property && !properties().has(lastName(edge.to_qname))) {
                            if (!edge.local_receiver) unresolved.add(valueKey(lastName(edge.to_qname)));
                            continue;
                        }
                        const fromId = this.resolveNodeId(edge, 'from', symbolCache);
                        const toId = this.resolveNodeId(edge, 'to', symbolCache, imports);

                        if (toId !== undefined && edge.edge_type === 'dynamic_calls' && PYTHON_FILE.test(res.event.file_path)) {
                            const isProperty = this.nodeRepo.getNodeById(toId)?.modifiers?.some(m => PYTHON_PROPERTY.test(m)) ?? false;
                            if (isProperty) edge = { ...edge, edge_type: 'calls', dynamic: false };
                            // Not a property: `client.run.x`, `client.run == y` hand over nothing.
                            else if (edge.only_property) { unresolved.add(valueKey(lastName(edge.to_qname))); continue; }
                        }
                        if (fromId !== undefined && toId !== undefined) {
                            this.edgeRepo.createEdge({ ...edge, from_id: fromId, to_id: toId });
                            // A-4: the edge's endpoints may live in files outside
                            // this batch (cross-file calls) but their fan metrics
                            // still change, so include them in the reconcile set.
                            changedNodeIds.add(fromId);
                            changedNodeIds.add(toId);
                        } else if (toId === undefined) {
                            const selfCall = PYTHON_FILE.test(res.event.file_path) ? selfCallOf(edge) : undefined;
                            if (selfCall) selfCalls.push(selfCall);
                            const variableCall = variableCallOf(edge);
                            if (variableCall) variableCalls.push(variableCall);
                            const name = awaitedName(edge, imports);
                            // Methods of a class with a base outside the project may be called by that base (see findDeadCodeCandidates).
                            if (INHERITANCE.has(edge.edge_type) && !NEUTRAL_BASE.test(edge.to_qname)) unresolved.add(externalBaseKey(toCanonical(edge.from_qname)));
                            // Any variable handed over is such a name: apart, so they do not crowd out the calls that wait for it.
                            if (name) unresolved.add(edge.edge_type === 'dynamic_calls' ? valueKey(name) : name);
                        }
                    }
                    for (const name of this.seenNames ?? []) unresolved.add(seenKey(name));
                    this.seenNames = undefined;
                }
                this.replaceUnresolvedRefs(res.event.file_path, unresolved);
                this.replaceImportFacts(res.event.file_path, res.event.event === 'DELETE' ? undefined : res.delta);
                this.replaceOpenCalls(res.event.file_path, selfCalls, variableCalls);
            }
            if (results.some(r => r.status === 'success' && PYTHON_FILE.test(r.event.file_path))) {
                this.linkOpenCalls(new Set(results.flatMap(r => r.status === 'success' ? [toCanonical(r.event.file_path)] : [])), changedNodeIds);
            }

            // Calls through a type lead to its bases. Which files that concerns is known only
            // now; they stay noted until they are done (resolveTypeUsers), also over a crash.
            if (basesBefore) this.noteTypeUsers(basesBefore, this.typesByName(results), replacedFiles);

            // A-4: reconcile fan_in / fan_out for the batch's changed nodes only
            // (the triggers already maintained them incrementally).
            this.recomputeFanMetrics(changedNodeIds);

            // H-7: only advance the watermark if every file in the batch was
            // processed. Failed files are left out of the new watermark so the
            // next syncWithGit() retries them. Part of the transaction: a crash
            // cannot leave new rows with an old watermark.
            if (targetCommit && this.metadataRepo && failedFiles.length === 0) {
                this.metadataRepo.setLastIndexedCommit(targetCommit);
            }

            this.db.prepare('COMMIT').run();
            this.graphEngine?.invalidateCache();

            if (targetCommit && failedFiles.length > 0) {
                const retry = replaceAll ? 'the next start rebuilds the whole index' : 'they will be retried';
                log.error(`[UpdatePipeline] Skipping lastIndexedCommit advance to ${targetCommit}: ${failedFiles.length} file(s) failed and ${retry} — ${failedFiles.join(', ')}`);
            }

            this.refreshEmbeddingsInBackground();
            return { status: 'complete', failedFiles };
        } catch (error) {
            if (this.db.inTransaction) this.db.prepare('ROLLBACK').run();
            throw error;
        } finally {
            this.batchBases = new Map();
            this.batchImports = new Map();
            this.batchModuleVars = new Map();
            this.batchPackageNames = new Map();
            this.batchReexports = new Map();
            this.seenNames = undefined;
            this.storedImportsCache = new Map();
            this.crossProjectResolver?.endBatch();
            resolveLock!();
        }
    }

    /**
     * Empties the index inside the caller's transaction. Annotations and the
     * declared architecture are the user's, not derived from the code: they stay.
     */
    private clearIndex(): void {
        this.db.prepare('DELETE FROM edges').run();
        // O-9: node_embeddings (vec0) has no FK cascade — clear it explicitly.
        try { this.db.prepare('DELETE FROM node_embeddings').run(); } catch (err) {
            if (!(err instanceof Error) || !err.message.includes('no such table')) throw err;
        }
        for (const table of ['nodes', 'logical_clusters', 'test_specs', 'unresolved_refs']) {
            this.db.prepare(`DELETE FROM ${table}`).run();
        }
        this.db.prepare("DELETE FROM index_metadata WHERE key = 'last_indexed_commit' OR key LIKE 'tsconfig:%' OR key LIKE 'codefp:%' OR key LIKE 'pyimp:%' OR key LIKE 'pyexp:%' OR key LIKE 'pyvars:%' OR key LIKE 'tsexp:%' OR key LIKE 'tsmem:%' OR key LIKE 'modmap:%' OR key LIKE 'pkg:%' OR key LIKE 'selfcalls:%' OR key LIKE 'varcalls:%' OR key LIKE 'pyattrs:%' OR key = 'selflinks'").run();
        // The triggers only subtract what was deleted, so a count that had
        // drifted would stay off by the same amount.
        this.db.prepare("UPDATE index_metadata SET value = '0' WHERE key IN ('total_calls_count', 'total_dynamic_calls_count')").run();
    }

    public async applyDelta(filePath: string, delta: DeltaGraph, type: ChangeType): Promise<void> {
        // H-4: pre-fetch git history BEFORE opening the transaction so the
        // transaction body below is purely synchronous (no await under BEGIN).
        const history = this.gitService
            ? (await this.prefetchHistories([filePath])).get(filePath)
            : undefined;

        const previousLock = this.writeLock;
        let resolveLock: () => void;
        this.writeLock = new Promise((resolve) => { resolveLock = resolve; });
        await previousLock;

        try {
            this.db.prepare('BEGIN').run();
            const incoming = type === 'MODIFY' ? this.edgeRepo.getEdgesIntoFile(filePath) : [];
            if (type === 'MODIFY') {
                // Delete edges for nodes being removed, then delete the nodes
                const nodeIds = this.nodeRepo.getNodeIdsByFilePath(filePath);
                for (const id of nodeIds) {
                    this.edgeRepo.deleteEdgesByNodeId(id);
                }
                this.nodeRepo.deleteNodesByFilePath(filePath);
            }

            const symbolCache = new Map<string, number>();
            const changedNodeIds = new Set<number>();
            for (const node of delta.nodes) {
                node.tags = StructuralTagger.tagNode(node, this.projectPath);
                if (history) node.history = history;
                const nodeId = this.nodeRepo.createNode(node);
                symbolCache.set(toCanonical(node.qualified_name), nodeId);
                changedNodeIds.add(nodeId);
            }
            this.rekeyLegacyAnnotations(symbolCache.keys());
            this.restoreIncomingEdges(incoming, symbolCache, changedNodeIds);

            this.batchBases = collectBases([delta]);
            this.batchImports = new Map([[toCanonical(filePath), importedFiles(delta)]]);
            this.batchModuleVars = new Map([[toCanonical(filePath), delta.moduleVars ?? {}]]);
            this.batchPackageNames = new Map([[toCanonical(filePath), namesFromPackages(delta)]]);
            this.batchReexports = new Map(PACKAGE_INIT.test(toCanonical(filePath)) ? [[toCanonical(filePath), this.existingReexports(delta)]] : []);
            this.storedImportsCache = new Map();
            const imports = this.withPackageExports(importedFiles(delta), namesFromPackages(delta));
            const selfCalls: SelfCall[] = [], variableCalls: VariableCall[] = [];
            for (const edge of delta.edges) {
                const fromId = this.resolveNodeId(edge, 'from', symbolCache);
                const toId = this.resolveNodeId(edge, 'to', symbolCache, imports);
                const selfCall = toId === undefined && PYTHON_FILE.test(filePath) ? selfCallOf(edge) : undefined;
                if (selfCall) selfCalls.push(selfCall);
                const variableCall = toId === undefined ? variableCallOf(edge) : undefined;
                if (variableCall) variableCalls.push(variableCall);
                if (fromId !== undefined && toId !== undefined) {
                    this.edgeRepo.createEdge({ ...edge, from_id: fromId, to_id: toId });
                    changedNodeIds.add(fromId);
                    changedNodeIds.add(toId);
                }
            }

            this.replaceOpenCalls(filePath, selfCalls, variableCalls);
            if (PYTHON_FILE.test(filePath)) this.linkOpenCalls(new Set([toCanonical(filePath)]), changedNodeIds);

            // A-4: reconcile fan_in / fan_out for the changed nodes only
            // (the triggers already maintained them incrementally).
            this.recomputeFanMetrics(changedNodeIds);

            this.replaceTestSpecs(filePath, delta.testSpecs);
            this.replaceImportFacts(filePath, delta);

            this.db.prepare('COMMIT').run();
            this.graphEngine?.invalidateCache();

            this.refreshEmbeddingsInBackground();
        } catch (e) {
            if (this.db.inTransaction) this.db.prepare('ROLLBACK').run();
            throw e;
        } finally {
            this.batchBases = new Map();
            this.batchImports = new Map();
            this.batchModuleVars = new Map();
            this.batchPackageNames = new Map();
            this.batchReexports = new Map();
            this.storedImportsCache = new Map();
            resolveLock!();
        }
    }

    public async applyDeleteSerial(filePath: string): Promise<void> {
        const previousLock = this.writeLock;
        let resolveLock: () => void;
        this.writeLock = new Promise((resolve) => { resolveLock = resolve; });
        await previousLock;
        try {
            this.db.prepare('BEGIN').run();
            // Delete edges for nodes being removed, then delete the nodes
            const nodeIds = this.nodeRepo.getNodeIdsByFilePath(filePath);
            for (const id of nodeIds) {
                this.edgeRepo.deleteEdgesByNodeId(id);
            }
            this.nodeRepo.deleteNodesByFilePath(filePath);
            // P7: drop any test specs captured from the deleted file.
            this.db.prepare('DELETE FROM test_specs WHERE file_path = ?').run(filePath);
            this.replaceImportFacts(filePath, undefined);
            this.db.prepare('COMMIT').run();
        } catch (e) {
            if (this.db.inTransaction) this.db.prepare('ROLLBACK').run();
            throw e;
        } finally {
            resolveLock!();
        }
    }

    /** Whether a parser reads files of this kind. */
    public supports(file: string): boolean {
        return this.parser.supports(file);
    }

    /** The path of every file in the index. */
    public indexedFiles(): string[] {
        return this.nodeRepo.getAllFilePaths();
    }

    /**
     * The events whose file the index does not hold as it is on disk now. After
     * a git sync these are the changes git does not know yet: uncommitted
     * edits, untracked files, deletions that were not committed. A file that is
     * gone is returned as DELETE, whatever its last event was.
     */
    public findUnindexed(events: FileChangeEvent[]): FileChangeEvent[] {
        const latest = new Map(events.map(e => [toCanonical(e.file_path), e]));
        return [...latest.values()].flatMap((event): FileChangeEvent[] => {
            const stored = this.nodeRepo.getNodesByFilePath(event.file_path);
            let onDisk: string | undefined;
            try {
                if (fs.statSync(event.file_path).isFile()) onDisk = calculateFileChecksum(event.file_path);
            } catch {
                // Gone, also when it went between the two calls. One such file
                // must not cost the others their update.
            }
            if (!onDisk) return stored.length > 0 ? [{ ...event, event: 'DELETE' }] : [];
            if (stored.find(n => n.symbol_type === 'file')?.checksum === onDisk) return [];
            return [{ ...event, event: event.event === 'DELETE' ? 'ADD' : event.event }];
        });
    }

    /**
     * Brings the index up to date with HEAD. `full` rebuilds it from every file
     * even when HEAD has not moved. A full scan always replaces the index, also
     * when it is a fallback: adding to the old rows would keep those of files
     * deleted since.
     */
    public async syncWithGit(projectPath: string, { full = false }: { full?: boolean } = {}): Promise<SyncOutcome> {
        if (!this.metadataRepo || !this.gitService) return COMPLETE;

        const lastCommit = this.metadataRepo.getLastIndexedCommit();
        if (full || !lastCommit) return this.rebuild(projectPath);

        const currentHead = await this.gitService.getCurrentHead();

        // Left by a process that ended between a batch and its follow-up.
        await this.resolveTypeUsers(Date.now());

        // Already up to date — nothing to do
        // The index is current, but the embeddings may not be: the provider or
        // model may have changed, or embeddings may have been turned on.
        if (lastCommit === currentHead) { this.refreshEmbeddingsInBackground(); return COMPLETE; }

        // H-3: if a prior watermark exists but its commit was rewritten away
        // (rebase/force-push/shallow fetch), an incremental diff against it
        // would fail and the watermark would never advance again. Detect that
        // up front and fall back to a full scan to recover the watermark.
        if (!(await this.gitService.commitExists(lastCommit))) {
            log.error(`[UpdatePipeline] lastIndexedCommit ${lastCommit} is missing from the repo (rebase/force-push?); falling back to full scan to recover.`);
            return this.rebuild(projectPath);
        }

        let result;
        try {
            result = await new IncrementalSyncStrategy(this.gitService, lastCommit, currentHead).buildEvents(projectPath);
        } catch (err) {
            if (!(err instanceof DiffFailedError)) throw err;
            // Secondary safety net: the diff failed for a reason the
            // up-front commitExists() check didn't catch. Recover via
            // full scan rather than stalling.
            log.error(`[UpdatePipeline] Incremental diff failed (${err.message}); falling back to full scan.`);
            return this.rebuild(projectPath);
        }
        if (!result) { this.refreshEmbeddingsInBackground(); return COMPLETE; }

        return this.processBatch(result.events, Date.now(), result.head);
    }

    /**
     * Takes in what was edited, added or deleted without a commit while no server
     * watched the project. A git sync sees commits only. A file git does not track
     * is new to the index only if it was written after `since`, the last indexing:
     * older ones were left out then, and the watcher would not have added them either.
     */
    public async syncWorkingTree(projectPath: string, since?: number): Promise<SyncOutcome> {
        if (!this.gitService) return COMPLETE;
        let tracked: string[], untracked: string[];
        try {
            tracked = await this.gitService.getAllTrackedFiles();
            untracked = since === undefined ? [] : await this.gitService.getUntrackedFiles();
        } catch (err) {
            if (!(err instanceof ListFilesFailedError)) throw err;
            return COMPLETE; // git cannot read the project: the index is served as it is
        }
        const commit = 'watcher-change';
        const events: FileChangeEvent[] = [];
        const indexed = new Set<string>();
        for (const { file_path, checksum } of this.nodeRepo.getFileChecksums()) {
            indexed.add(toCanonical(file_path));
            try {
                if (calculateChecksum(fs.readFileSync(file_path, 'utf8')) !== checksum) events.push({ event: 'MODIFY', file_path, commit });
            } catch (err) {
                // Only a file that is gone leaves the index, not one that is locked now.
                if ((err as NodeJS.ErrnoException).code === 'ENOENT') events.push({ event: 'DELETE', file_path, commit });
            }
        }
        const statOf = (file: string) => { try { return fs.statSync(file); } catch { return undefined; } };
        const isNew = (file: string) => !indexed.has(toCanonical(file)) && this.parser.supports(file);
        for (const name of tracked) {
            const file_path = path.resolve(projectPath, name);
            if (isNew(file_path) && statOf(file_path)?.isFile()) events.push({ event: 'ADD', file_path, commit });
        }
        const profile = loadProfile(projectPath);
        const filter = new FileFilter(projectPath, { excludePatterns: profile.excludePatterns, maxFileSize: profile.maxFileSize });
        for (const name of untracked) {
            const file_path = path.resolve(projectPath, name);
            if (/(^|\/)\./.test(name) || !isNew(file_path) || filter.shouldIgnoreFile(file_path)) continue;
            const stat = statOf(file_path);
            if (stat?.isFile() && Math.max(stat.mtimeMs, stat.ctimeMs) >= since!) events.push({ event: 'ADD', file_path, commit });
        }
        if (events.length === 0) return COMPLETE;
        log.info(`${events.length} file(s) changed without a commit since the last run.`);
        return this.processBatch(events, Date.now());
    }

    /** Replaces the index with a scan of every file, or refuses and leaves it alone. */
    private async rebuild(projectPath: string): Promise<SyncOutcome> {
        const indexed = this.nodeRepo.getAllFilePaths();
        const profile = loadProfile(projectPath);
        const filter = new FileFilter(projectPath, {
            excludePatterns: profile.excludePatterns,
            maxFileSize: profile.maxFileSize,
        });

        let result;
        try {
            result = await new FullScanStrategy(this.gitService!, { paths: indexed, filter }).buildEvents(projectPath);
        } catch (err) {
            if (!(err instanceof ListFilesFailedError)) throw err;
            return refuse('git-list-failed', err.message);
        }
        if (!result) {
            if (indexed.length === 0) return COMPLETE; // a new, empty repository
            return refuse('no-files', `git lists no files, but the index holds ${indexed.length}.`);
        }
        return this.processBatch(result.events, Date.now(), result.head, { replaceAll: true });
    }

    /**
     * A-4: reconciles fan_in / fan_out for the nodes touched by this batch only.
     *
     * The schema's edges_ai/ad/au_metrics triggers already maintain fan_in /
     * fan_out incrementally on every edge insert/delete/update, so the previous
     * full-table correlated-subquery UPDATE (over EVERY node, on every watcher
     * flush) was duplicate work that scaled with graph size rather than batch
     * size. We keep a bounded reconciliation pass as a safety net against any
     * drift, but scope it to the changed node set (the nodes created/replaced in
     * this batch plus the endpoints of edges created in this batch). When the
     * set is empty there is nothing to reconcile.
     */
    private recomputeFanMetrics(changedNodeIds?: Iterable<number>): void {
        if (changedNodeIds === undefined) {
            // Backward-compatible full reconciliation (used outside batch paths).
            this.db.prepare(
                'UPDATE nodes SET ' +
                'fan_in  = (SELECT COUNT(*) FROM edges WHERE to_id   = nodes.id AND edge_type = ?), ' +
                'fan_out = (SELECT COUNT(*) FROM edges WHERE from_id = nodes.id AND edge_type = ?)'
            ).run('calls', 'calls');
            return;
        }

        const ids = Array.from(new Set(changedNodeIds));
        if (ids.length === 0) return;

        const stmt = this.db.prepare(
            'UPDATE nodes SET ' +
            'fan_in  = (SELECT COUNT(*) FROM edges WHERE to_id   = nodes.id AND edge_type = \'calls\'), ' +
            'fan_out = (SELECT COUNT(*) FROM edges WHERE from_id = nodes.id AND edge_type = \'calls\') ' +
            'WHERE nodes.id = ?'
        );
        for (const id of ids) stmt.run(id);
    }

    private resolveNodeId(edge: any, side: 'from' | 'to', internalMap: Map<string, number>, imports: ReadonlySet<string> = new Set()): number | undefined {
        if (side === 'to' && edge.edge_type === 'dynamic_calls') {
            // A function handed over. A class, or a name of another project, is something else.
            if (edge.local_receiver) return undefined;
            const id = this.resolveCallTarget(edge.from_qname, edge.to_qname, internalMap, imports, edge.module_var, true);
            const type = id === undefined ? undefined : this.nodeRepo.getNodeById(id)?.symbol_type;
            return type === 'function' || type === 'method' ? id : undefined;
        }
        if (side === 'to' && edge.edge_type === 'calls') {
            if (edge.local_receiver) return undefined;
            if (edge.constructs) return this.resolveCreated(edge.from_qname, edge.to_qname, imports, edge.constructs)?.id;
            if (edge.imported_from) {
                // A member of the caller's own type comes first, then what the import names, and nothing else.
                return (edge.free_fallback ? this.resolveCallTarget(edge.from_qname, edge.to_qname, internalMap, imports) : undefined)
                    ?? this.resolveImportedName(edge.imported_from);
            }
            return this.resolveCallTarget(edge.from_qname, edge.to_qname, internalMap, imports, edge.module_var)
                ?? (edge.free_fallback ? this.resolveFreeCall(edge.from_qname, edge.free_fallback, imports) : undefined);
        }
        let qname = side === 'from' ? edge.from_qname : edge.to_qname;
        if (side === 'to' && INHERITANCE.has(edge.edge_type) && !ABSOLUTE_PATH.test(qname)) {
            return this.resolveBase(edge.from_qname, qname, imports)?.id ?? this.crossProjectResolver?.resolve(qname, toCanonical(qname));
        }
        // No symbol of the project, or of another one, is a package because it has the name of one.
        if (PACKAGE_REFERENCE.test(qname)) return undefined;
        let typeHint: string | undefined;
        // `class:Base`, `package:react`. The colon of an absolute path is not a
        // hint: cutting `c:` off made toCanonical() put the drive of
        // process.cwd() back, so a project on another drive got no edges.
        if (qname.includes(':') && !ABSOLUTE_PATH.test(qname)) {
            const parts = qname.split(':');
            typeHint = parts[0];
            qname = parts.slice(1).join(':');
        }

        // O-2: internalMap (symbolCache) is keyed by canonical qualified names,
        // so a direct lookup is sufficient — no need to re-scan the whole map.
        const canonicalQName = toCanonical(qname);
        if (internalMap.has(canonicalQName)) return internalMap.get(canonicalQName);

        const existingNode = this.nodeRepo.getNodeByQualifiedName(qname);
        if (existingNode) return existingNode.id;

        const candidates = this.nodeRepo.findNodesBySymbolName(qname);
        if (candidates.length > 0) {
            const bestMatch = typeHint 
                ? candidates.find(c => c.symbol_type === typeHint) || candidates[0]
                : candidates[0];
            return bestMatch.id;
        }

        // Boundaryless Edge Discovery (Task 31)
        if (side === 'to' && this.crossProjectResolver) {
            const result = this.crossProjectResolver.resolve(qname, canonicalQName);
            if (result !== undefined) return result;
        }

        return undefined;
    }
    /**
     * P7: replaces a file's test specs with the freshly parsed set (none for a
     * deleted file), so specs removed from the source don't linger. Both the
     * batch path (initial index, git sync) and the single-file path use it.
     */
    private replaceTestSpecs(filePath: string, specs: TestSpec[] | undefined): void {
        this.db.prepare('DELETE FROM test_specs WHERE file_path = ?').run(filePath);
        if (!specs || specs.length === 0) return;
        const insertSpec = this.db.prepare(
            'INSERT INTO test_specs (test_qname, title, target_qname, assertions, file_path, start_line) VALUES (?, ?, ?, ?, ?, ?)'
        );
        for (const spec of specs) {
            insertSpec.run(spec.testQname, spec.title, spec.targetQname ?? null, JSON.stringify(spec.assertions), spec.filePath, spec.startLine);
        }
    }

    /**
     * Before 4.1, tree-sitter languages named a member `file#member`; it is now
     * `file#Type.member`. Annotations are keyed by qname, so the re-index that
     * the version change triggers would orphan those on members. This moves an
     * annotation to the new name when nothing has the old name any more and
     * exactly one new member claims it: when two types had a same-named member,
     * the old name was shared and which one was meant is unknown.
     */
    private rekeyLegacyAnnotations(createdQNames: Iterable<string>, rebuilding = false): void {
        const annotated = this.db.prepare('SELECT 1 FROM annotations LIMIT 1').get();
        if (!annotated) return;
        createdQNames = [...createdQNames]; // read twice, and callers pass an iterator
        const claims = new Map<string, string[]>();
        for (const qname of createdQNames) {
            const hash = qname.indexOf('#');
            const member = qname.slice(hash + 1);
            if (hash < 0 || !member.includes('.')) continue;
            const legacy = `${qname.slice(0, hash)}#${member.slice(member.lastIndexOf('.') + 1)}`;
            claims.set(legacy, [...(claims.get(legacy) ?? []), qname]);
        }
        const hasAnnotation = this.db.prepare('SELECT 1 FROM annotations WHERE node_qname = ? LIMIT 1');
        const rekey = this.db.prepare('UPDATE annotations SET node_qname = ? WHERE node_qname = ?');
        for (const [legacy, qnames] of claims) {
            if (qnames.length !== 1 || !hasAnnotation.get(legacy)) continue;
            if (this.nodeRepo.getNodeByQualifiedName(legacy)) continue;
            rekey.run(qnames[0], legacy);
        }
        this.rekeyDroppedScopes(createdQNames, rekey);
        // Only the first time the whole index is built again, as the upgrade does: afterwards an
        // annotation under a slug whose heading was deleted must not move to another one.
        if (rebuilding && !headingSlugsUpgraded(this.db)) this.rekeyLegacyHeadings(createdQNames, rekey);
    }

    /**
     * Markdown headings used ASCII-only slugs (`## Café` was `#caf`) before
     * non-ASCII letters were kept. An annotation under the old name moves to
     * the heading only when exactly one heading of the file has that old slug
     * and nothing is named so now (legacyHeadingQname); otherwise it stays,
     * since which heading it was written for is unknown.
     */
    private rekeyLegacyHeadings(createdQNames: Iterable<string>, rekey: { run: (to: string, from: string) => unknown }): void {
        const hasAnnotation = this.db.prepare('SELECT 1 FROM annotations WHERE node_qname = ? LIMIT 1');
        const siblingsByFile = new Map<string, CodeNode[]>();
        for (const qname of createdQNames) {
            if (!/\.mdx?#/.test(qname)) continue;
            const node = this.nodeRepo.getNodeByQualifiedName(qname);
            if (!node || node.symbol_type !== 'section') continue;
            if (!siblingsByFile.has(node.file_path)) siblingsByFile.set(node.file_path, this.nodeRepo.getNodesByFilePath(node.file_path));
            const legacy = legacyHeadingQname(node, siblingsByFile.get(node.file_path)!);
            if (legacy && hasAnnotation.get(legacy)) rekey.run(node.qualified_name, legacy);
        }
    }

    /**
     * Since 4.8.0 a C++ namespace no longer qualifies names and an out-of-line
     * `Client::run` is `Client.run`: `util.cpp#gold.format` became
     * `util.cpp#format`, `client.cpp#gold.client::run` became
     * `client.cpp#client.run`. An annotation left on a qname that no longer
     * exists moves to the one symbol in the same file it names once the
     * file's namespaces are dropped and `::` is read as `.`.
     */
    private rekeyDroppedScopes(createdQNames: Iterable<string>, rekey: { run: (to: string, from: string) => unknown }): void {
        const byFile = new Map<string, string[]>();
        for (const qname of createdQNames) {
            const hash = qname.indexOf('#');
            if (hash < 0) continue;
            const file = qname.slice(0, hash);
            byFile.set(file, [...(byFile.get(file) ?? []), qname.slice(hash + 1)]);
        }
        const annotatedIn = this.db.prepare(`SELECT DISTINCT node_qname AS q FROM annotations WHERE substr(node_qname, 1, ?) = ?`);
        for (const [file, members] of byFile) {
            for (const { q } of annotatedIn.all(file.length + 1, `${file}#`) as { q: string }[]) {
                if (this.nodeRepo.getNodeByQualifiedName(q)) continue;
                const written = q.slice(file.length + 1);
                const legacy = written.replace(/::/g, '.');
                // Only what was dropped is a namespace of this file: an orphan
                // `client.helper` must not move to a free function `helper`.
                const isNamespace = (seg: string) => this.nodeRepo.getNodeByQualifiedName(`${file}#${seg}`)?.symbol_type === 'module';
                const matches = members.filter(m => (m === legacy && written.includes('::'))
                    || (legacy.endsWith(`.${m}`) && legacy.slice(0, -(m.length + 1)).split('.').every(isNamespace)));
                if (matches.length === 1) rekey.run(`${file}#${matches[0]}`, q);
            }
        }
    }

    /**
     * Resolves a call target. Parsers resolve what they can see to a full qname;
     * the rest arrives as source text, which is resolved here against the whole
     * index, scoped by the caller's imports:
     *
     * - `name`: a function or type of that name. Preference goes to the
     *   caller's file, then files it imports, then its directory (a Go package,
     *   a Java package). An ambiguous name with no candidate in scope is left
     *   unresolved: picking one would fabricate an edge.
     * - `Q.name` with `Q` capitalized like a type: a member of type `Q`
     *   (Java `Util.log`, Rust `Client::new`, or `Client.configure` for a call
     *   through a parameter the parser saw declared `c: Client`), preferred the
     *   same way.
     * - `q.name` otherwise: a function in an imported file whose module is `q`
     *   (Go `util.Format`, Rust `util::log`). A variable of unknown type
     *   (`c.configure`) or an expression qualifier is left unresolved.
     */
    private resolveCallTarget(fromQName: string, target: string, internalMap: Map<string, number>, imports: ReadonlySet<string>, variableIn?: string[], ownProject = false): number | undefined {
        const lookup = (qname: string): number | undefined => {
            const canonical = toCanonical(qname);
            return internalMap.get(canonical) ?? this.nodeRepo.getNodeByQualifiedName(canonical)?.id;
        };
        const exact = lookup(target);
        if (exact !== undefined) return exact;

        const callerFile = toCanonical(fromQName.split('#')[0]);
        const qualified = /^(.+)\.([^.]+)$/s.exec(target);
        let candidates: CodeNode[];
        if (target.includes('#')) {
            candidates = [];
        } else if (!qualified) {
            // Names match without case, and `env()` is not a call to `class Env`:
            // only a capitalized call constructs a type.
            candidates = this.symbolsNamed(target).filter(n => isCallable(n) && (n.symbol_type !== 'class' || mayConstruct(target)) && spelledLike(n, target));
        } else {
            const [, qualifier, name] = qualified;
            // `make().configure()`: the member of what the inner call returns.
            if (/[)?]$/.test(qualifier)) return this.resolveOnCallResult(fromQName, qualifier, name, internalMap, imports);
            if (/[()\[\]]/.test(qualifier)) return undefined;
            // `self.client`: an attribute whose type the parser could not tell.
            // Never a module, even when an imported module shares its name.
            if (/^(self|this)\./.test(qualifier)) return undefined;
            // Qnames are lowercase, so case is the only cue left: a qualifier
            // written like a type (`Util`, `Client`) names a type, otherwise a
            // module. Without it, a parameter `c: Client` would make `Client.run`
            // match module `client`, and a variable `logger` type `Logger`.
            const last = qualifier.slice(qualifier.lastIndexOf('.') + 1);
            const written = PYTHON_FILE.test(callerFile) ? /^(\.*(?!_*[A-Z])\w+(?:\.(?!_*[A-Z])\w+)*)\.(_*[A-Z]\w*(?:\._*[A-Z]\w*)*)$/.exec(qualifier) : null;
            if (written) {
                // Python `concurrent.futures.Future`: the class of that module, or one that a package of that name passes on.
                const files = filesOfModule(written[1], callerFile, imports);
                const scope = this.withPackageExports(new Set(files), new Map(files.map(f => [f, new Set([written[2].split('.')[0]])])));
                const type = this.symbolsNamed(written[2]).find(n => n.symbol_type === 'class' && scope.has(toCanonical(n.file_path)));
                if (type) return lookup(`${type.qualified_name}.${name}`) ?? this.resolveInherited(type, name, new Set());
                candidates = [];
            } else if (/^_*[A-Z]/.test(last)) { // `_Client` is a private class
                // Find the type first, then the member on it or its bases. Matching
                // `Type.member` by name alone would take a same-named member of a
                // different type that happens to share the type's name.
                // `SkipList.Iterator`, `Outer.Inner`: the nested type by its path first.
                const nested = /^_*[A-Z]\w*(?:\._*[A-Z]\w*)+$/.test(qualifier)
                    ? pickInScope(this.symbolsNamed(qualifier).filter(n => n.symbol_type === 'class' || n.symbol_type === 'interface'), callerFile, imports)
                    : undefined;
                const type = nested ?? this.typeInScope(last, callerFile, imports);
                if (type) {
                    return lookup(`${type.qualified_name}.${name}`) ?? this.memberElsewhere(type, name);
                }
                // `CACHE.get()`: no type, but perhaps a module variable written like a constant.
                const viaConstant = variableIn && this.resolveOnModuleVar(callerFile, qualifier, name, imports, variableIn);
                if (viaConstant !== undefined) return viaConstant;
                candidates = this.symbolsNamed(`${last}.${name}`).filter(isCallable);
            } else {
                this.seenNames?.add(name);
                for (const file of filesOfModule(qualifier, callerFile, imports)) {
                    const id = lookup(`${file}#${name}`);
                    if (id !== undefined) return id;
                }
                const viaVariable = variableIn && this.resolveOnModuleVar(callerFile, qualifier, name, imports, variableIn);
                if (viaVariable !== undefined) return viaVariable;
                candidates = [];
            }
        }

        if (candidates.length > 0) return pickInScope(candidates, callerFile, imports)?.id;

        // Boundaryless Edge Discovery (Task 31)
        return ownProject ? undefined : this.crossProjectResolver?.resolve(target, toCanonical(target));
    }

    /**
     * `Type.member` where the type does not define the member: look for it on
     * the type's bases, nearest first. Bases come from `inherits` /
     * `implements` edges, or from this batch's parse results, since a first
     * index stores those edges in the same pass as the calls.
     */
    /**
     * `inner(...).member`: resolves `inner` as a call, then `member` on the
     * type it returns: a class (calling it constructs one) or a function's
     * declared return type (`-> Client`, `*client.Client`, `Self`), named in
     * the function's own file.
     */
    private resolveOnCallResult(fromQName: string, qualifier: string, member: string, internalMap: Map<string, number>, imports: ReadonlySet<string>): number | undefined {
        const result = this.callResult(fromQName, qualifier, internalMap, imports, 0);
        let type: CodeNode | undefined;
        if (result && 'type' in result) {
            type = result.type;
        } else if (result) {
            const typeName = returnTypeName(result.declared);
            const calleeFile = toCanonical(result.callee.file_path);
            const owner = result.callee.qualified_name.slice(0, result.callee.qualified_name.lastIndexOf('.'));
            type = !typeName ? undefined
                : typeName === 'Self' ? this.nodeRepo.getNodeByQualifiedName(owner) ?? undefined
                : this.typeInScope(typeName, calleeFile, this.importsOf(calleeFile));
        }
        if (!type || type.id === undefined) return undefined;
        return this.nodeRepo.getNodeByQualifiedName(toCanonical(`${type.qualified_name}.${member}`))?.id
            ?? this.memberElsewhere(type, member);
    }

    /**
     * What a call expression evaluates to: a class it constructs, or the
     * callee's declared return type. `load()?` and `find().unwrap()` take the
     * value inside a Rust `Result` / `Option`.
     */
    private callResult(fromQName: string, text: string, internalMap: Map<string, number>, imports: ReadonlySet<string>, depth: number):
        { type: CodeNode } | { declared: string; callee: CodeNode } | undefined {
        if (depth > 4) return undefined;
        const unwrapped = (inner: string) => {
            const r = this.callResult(fromQName, inner, internalMap, imports, depth + 1);
            return r && 'declared' in r ? { declared: unwrapResultOption(r.declared), callee: r.callee } : r;
        };
        if (text.endsWith('?')) return unwrapped(text.slice(0, -1));
        const inner = stripTrailingCall(text);
        if (!inner) return undefined;
        const unwrapCall = /^(.+)\.(?:unwrap|expect|unwrap_or_default|unwrap_or|unwrap_or_else)$/s.exec(inner);
        if (unwrapCall && /[)?]$/.test(unwrapCall[1])) return unwrapped(unwrapCall[1]);
        const calleeId = this.resolveCallTarget(fromQName, inner, internalMap, imports);
        const callee = calleeId === undefined ? null : this.nodeRepo.getNodeById(calleeId);
        if (!callee) return undefined;
        if (callee.symbol_type === 'class' || callee.symbol_type === 'interface') return { type: callee };
        return callee.return_type ? { declared: callee.return_type, callee } : undefined;
    }

    /**
     * A bare call that is not a member of the caller's type: a top-level
     * function or class (a constructor call) the caller sees. Members of
     * other types are never candidates.
     */
    private resolveFreeCall(fromQName: string, name: string, imports: ReadonlySet<string>): number | undefined {
        return pickInScope(this.topLevelNamed(name), toCanonical(fromQName.split('#')[0]), imports)?.id;
    }

    private topLevelNamed(name: string): CodeNode[] {
        return this.symbolsNamed(name)
            .filter(n => isCallable(n) && (n.symbol_type !== 'class' || mayConstruct(name)) && spelledLike(n, name)
                && !n.qualified_name.slice(n.qualified_name.indexOf('#') + 1).includes('.'));
    }

    /** What an import names together with its package: the one symbol of that name in a file that declares the package. */
    private resolveImportedName(imported: ImportedName): number | undefined {
        // PHP writes namespaces in any case.
        const spelled = (n: CodeNode, name: string) => n.language === 'php' ? name.toLowerCase() : name;
        const wanted = imported.package.join('.');
        const found = this.topLevelNamed(imported.name).filter(n =>
            this.storedFact<string[]>(`pkg:${toCanonical(n.file_path)}`)?.some(p => spelled(n, p) === spelled(n, wanted)));
        return found.length === 1 ? found[0].id : undefined;
    }

    /**
     * A C/C++ method defined out of line: `void Client::run() {}` in a file
     * that includes the header declaring `class Client`. Only an including
     * file counts; elsewhere, the same member path is a different type that
     * happens to share the name.
     */
    private outOfLineMember(type: CodeNode, member: string): number | undefined {
        const typeFile = toCanonical(type.file_path);
        if (!HEADER_FILE.test(typeFile)) return undefined;
        const memberPath = `${type.qualified_name.slice(type.qualified_name.indexOf('#') + 1)}.${member}`;
        return this.symbolsNamed(memberPath)
            .find(n => isCallable(n) && toCanonical(n.file_path) !== typeFile && this.importsOf(toCanonical(n.file_path)).has(typeFile))?.id;
    }

    /** Every symbol of a name (`run`, `Client.run`). Notes the name: another symbol of it can change what the file resolves to. */
    private symbolsNamed(name: string): CodeNode[] {
        this.seenNames?.add(name);
        return this.nodeRepo.findNodesBySymbolName(name);
    }

    /**
     * A member that the type's own file does not define. Only the member's name is noted: which
     * names the bases are looked up by depends on whether they are stored already, and a change
     * of theirs is noticed by noteTypeUsers.
     */
    private memberElsewhere(type: CodeNode, member: string): number | undefined {
        this.seenNames?.add(`.${member}`);
        const seen = this.seenNames;
        this.seenNames = undefined;
        try {
            return this.outOfLineMember(type, member) ?? this.resolveInherited(type, member, new Set());
        } finally { this.seenNames = seen; }
    }

    private moduleVarsOf(file: string): Record<string, ModuleVar> {
        return this.batchModuleVars.get(file) ?? this.storedFact<Record<string, ModuleVar>>(`pyvars:${file}`) ?? {};
    }

    /** The class of a Python module variable: constructed, declared, or what the called function is annotated to return; the classes, when that function creates one of several. */
    private typesOfModuleVar(file: string, variable: ModuleVar): CodeNode[] {
        const scope = this.importsOf(file);
        if (variable.returns) {
            const types = variable.returns.flatMap(name => this.resolveBase(`${file}#`, name, scope) ?? []);
            return [...new Map(types.map(t => [t.id, t])).values()];
        }
        if (variable.type) return [this.resolveBase(`${file}#`, variable.type, scope) ?? []].flat();
        const result = this.callResult(file, `${variable.call}()`, new Map(), scope, 0);
        if (!result) return [];
        if ('type' in result) return [result.type];
        const name = returnTypeName(result.declared), home = toCanonical(result.callee.file_path);
        return name ? [this.typeInScope(name, home, this.importsOf(home)) ?? []].flat() : [];
    }

    /**
     * `svc.run()` or `m.svc.run()` where `svc` is a module variable of the caller's own file, or
     * of the file it imports the name from (RawCodeEdge.module_var), or of module `m`: the member of the variable's type.
     */
    private resolveOnModuleVar(callerFile: string, qualifier: string, member: string, imports: ReadonlySet<string>, sources: string[]): number | undefined {
        return this.membersOnModuleVar(callerFile, qualifier, member, imports, sources, true)[0];
    }

    /** The same for a variable that can be of several classes: the member of each that has it. `ofOne`: nothing for such a variable. */
    private membersOnModuleVar(callerFile: string, qualifier: string, member: string, imports: ReadonlySet<string>, sources: string[], ofOne = false): number[] {
        if (!PYTHON_FILE.test(callerFile)) return [];
        const [, module, name] = /^(?:(.*[^.])\.|(?=\.*\w+$))?\.*(\w+)$/s.exec(qualifier) ?? [];
        if (!name) return [];
        const has = (file: string) => Object.prototype.hasOwnProperty.call(this.moduleVarsOf(file), name);
        // The file the name was imported from, or for a package what it passes on under that name.
        const files = module ? filesOfModule(module, callerFile, imports)
            : [...this.withPackageExports(new Set(sources), new Map(sources.map(f => [f, new Set([name])])))];
        const owners = files.filter(f => PYTHON_FILE.test(f) && has(f));
        if (owners.length !== 1) return [];
        const variable = this.moduleVarsOf(owners[0])[name];
        if (ofOne && ofSeveralClasses(variable)) return []; // linkOpenCalls
        const members = this.typesOfModuleVar(owners[0], variable).flatMap(type =>
            this.nodeRepo.getNodeByQualifiedName(toCanonical(`${type.qualified_name}.${member}`))?.id ?? this.resolveInherited(type, member, new Set()) ?? []);
        return [...new Set(members)];
    }

    /** The class or interface named `name` that the caller sees (see pickInScope). */
    private typeInScope(name: string, scopeFile: string, imports: ReadonlySet<string>): CodeNode | undefined {
        const types = this.symbolsNamed(name).filter(n => n.symbol_type === 'class' || n.symbol_type === 'interface');
        return pickInScope(types, scopeFile, imports);
    }

    /**
     * A member the type does not define: look for it on the type's bases,
     * nearest first. Bases come from `inherits` / `implements` edges, or from
     * this batch's parse results, since a first index stores those edges in
     * the same pass as the calls. A base outside the project (`list`) ends
     * the search: the call stays unresolved.
     */
    private resolveInherited(type: CodeNode, member: string, seen: Set<number>): number | undefined {
        if (type.id === undefined || seen.has(type.id) || seen.size > 16) return undefined;
        seen.add(type.id);
        const typeFile = toCanonical(type.file_path);
        // A base is named in the type's own file, so resolve it from there.
        const scope = this.importsOf(typeFile);
        const written = this.batchBases.get(toCanonical(type.qualified_name));
        const bases = written ? written.map(text => this.resolveBase(type.qualified_name, text, scope)) : this.storedBasesOf(type.id);
        for (const base of bases) {
            if (!base) continue;
            const own = this.nodeRepo.getNodeByQualifiedName(toCanonical(`${base.qualified_name}.${member}`))?.id
                ?? this.outOfLineMember(base, member);
            if (own !== undefined) return own;
            const deeper = this.resolveInherited(base, member, seen);
            if (deeper !== undefined) return deeper;
        }
        return undefined;
    }

    /** Files a file imports: from this batch's parse results, else stored depends_on edges. */
    private importsOf(file: string): ReadonlySet<string> {
        return this.withPackageExports(this.ownImportsOf(file), this.packageNamesOf(file));
    }

    private ownImportsOf(file: string): ReadonlySet<string> {
        const fromBatch = this.batchImports.get(file);
        if (fromBatch) return fromBatch;
        return this.storedImportsOf(file);
    }

    /** The files a file imports according to the stored `depends_on` edges, also from within a function (as importedFiles has them). */
    private storedImportsOf(file: string): Set<string> {
        const cached = this.storedImportsCache.get(file);
        if (cached) return cached;
        const imports = new Set((this.db.prepare(`
            SELECT t.qualified_name AS q FROM edges e
            JOIN nodes f ON f.id = e.from_id JOIN nodes t ON t.id = e.to_id
            WHERE f.file_path = ? AND e.edge_type = 'depends_on'`).all(this.nodeRepo.getNodeByQualifiedName(file)?.file_path ?? file) as { q: string }[]).map(r => r.q));
        this.storedImportsCache.set(file, imports);
        return imports;
    }

    /** Files with an `import` edge to `file`. */
    private importersOfFile(file: string): string[] {
        return (this.db.prepare(`
            SELECT DISTINCT f.file_path AS file_path FROM edges e JOIN nodes f ON f.id = e.from_id JOIN nodes t ON t.id = e.to_id
            WHERE e.edge_type = 'depends_on' AND t.file_path = ? AND f.file_path != ?`).all(file, file) as { file_path: string }[]).map(r => r.file_path);
    }

    /** The types that name `type` as a base. */
    private subtypesOf(type: string): string[] {
        return (this.db.prepare(`
            SELECT f.qualified_name AS q FROM edges e JOIN nodes f ON f.id = e.from_id JOIN nodes t ON t.id = e.to_id
            WHERE e.edge_type IN ('inherits', 'implements') AND t.qualified_name = ?`).all(type) as { q: string }[]).map(r => r.q);
    }

    /** Files with a class that inherits from a class defined in `file`. */
    private subclassFiles(file: string): string[] {
        return (this.db.prepare(`
            SELECT DISTINCT f.file_path AS file_path FROM edges e JOIN nodes f ON f.id = e.from_id JOIN nodes t ON t.id = e.to_id
            WHERE e.edge_type = 'inherits' AND t.file_path = ? AND f.file_path != ?`).all(file, file) as { file_path: string }[]).map(r => r.file_path);
    }

    /**
     * The files that import a package, and those that import them while they are
     * packages themselves (a re-export through two levels), up to three deep.
     */
    private packageImporters(init: string): string[] {
        const found = new Set<string>();
        let frontier = [init];
        for (let depth = 0; depth < 3 && frontier.length > 0; depth++) {
            const next: string[] = [];
            for (const target of frontier) {
                const rows = this.db.prepare(`
                    SELECT f.file_path AS file_path FROM edges e JOIN nodes f ON f.id = e.from_id JOIN nodes t ON t.id = e.to_id
                    WHERE e.edge_type = 'depends_on' AND t.qualified_name = ?`).all(target) as { file_path: string }[];
                for (const { file_path } of rows) {
                    if (found.has(file_path)) continue;
                    found.add(file_path);
                    if (PACKAGE_INIT.test(toCanonical(file_path))) next.push(toCanonical(file_path));
                }
            }
            frontier = next;
        }
        return [...found];
    }

    /**
     * Python `from ui.mixins import ProcessingMixin` imports the package, whose
     * `__init__.py` re-exports the name from a module of its own. Of what a package
     * imports, only the files that provide a name the importer took from it are in the
     * importer's scope (a package imports `config` for its own use; that is not exported
     * to every importer). A name the package itself takes from a package goes on from
     * there, up to three packages deep.
     */
    private withPackageExports(imports: ReadonlySet<string>, names: ReadonlyMap<string, ReadonlySet<string>> = new Map()): ReadonlySet<string> {
        const inits = [...imports].filter(f => PACKAGE_INIT.test(f));
        if (inits.length === 0) return imports;
        const scope = new Set(imports);
        const followed = new Set<string>();
        const follow = (init: string, wanted: ReadonlySet<string>, depth: number) => {
            if (depth >= 3 || wanted.size === 0) return;
            const exported = this.reexportsFrom(init);
            const take = wanted.has('*') ? Object.keys(exported) : [...wanted, ...(exported['*'] ? ['*'] : [])];
            for (const name of take) {
                for (const file of exported[name] ?? []) {
                    if (file === init) continue;
                    scope.add(file);
                    // Once per package and name: a second name from the same package still goes on.
                    const step = `${file}\0${name === '*' ? `*:${[...wanted].sort().join(',')}` : name}`;
                    if (PACKAGE_INIT.test(file) && !followed.has(step)) {
                        followed.add(step);
                        follow(file, name === '*' ? wanted : new Set([name]), depth + 1);
                    }
                }
            }
        };
        for (const init of inits) follow(init, names.get(init) ?? new Set(), 0);
        return scope;
    }

    /**
     * The class `new Name()` creates: one nested in the types around the caller, or one
     * the file sees. What is written before the name (`java.util.Date`, `System.Text.Rune`)
     * must fit where the class is, or a class of a library would be taken for the
     * project's class of that name. In Java it is the package, which is the folder.
     */
    private resolveCreated(fromQName: string, text: string, imports: ReadonlySet<string>, seen: true | string[]): CodeNode | undefined {
        if (text.includes('#')) {
            const exact = this.nodeRepo.getNodeByQualifiedName(toCanonical(text));
            return exact?.symbol_type === 'class' ? exact : undefined;
        }
        const [file, member = ''] = toCanonical(fromQName).split('#');
        const parts = text.replace(/[<\[({].*$/s, '').trim().split(/::|\.|\\/).filter(Boolean);
        const around = member.split('.');
        for (let i = around.length; i > 0; i--) {
            const nested = this.nodeRepo.getNodeByQualifiedName(`${file}#${[...around.slice(0, i), ...parts].join('.').toLowerCase()}`);
            if (nested?.symbol_type === 'class') return nested;
        }
        const packages = Array.isArray(seen) ? seen : undefined, isJava = file.endsWith('.java');
        const dir = path.posix.dirname(file);
        for (let i = 0; i < parts.length; i++) {
            const qualifier = parts.slice(0, i).map(p => p.toLowerCase());
            const fits = (n: CodeNode): boolean => {
                const at = toCanonical(n.file_path), folder = path.posix.dirname(at);
                const inPackage = (pkg: string) => folder.endsWith(`/${pkg.toLowerCase().replace(/\./g, '/')}`);
                if (i > 0) return isJava ? inPackage(qualifier.join('.')) : at === file || imports.has(at) || at.replace(/\.[^./]+$/, '').split('/').includes(qualifier[i - 1]);
                return !packages || at === file || imports.has(at) || folder === dir || packages.some(inPackage);
            };
            const found = pickInScope(this.symbolsNamed(parts.slice(i).join('.')).filter(n => n.symbol_type === 'class' && fits(n)), file, imports);
            if (found) return found;
        }
        return undefined;
    }

    /** The bases a stored type has edges to. */
    private storedBasesOf(id: number): (CodeNode | undefined)[] {
        const rows = this.db.prepare("SELECT to_id AS base FROM edges WHERE from_id = ? AND edge_type IN ('inherits', 'implements') ORDER BY id").all(id) as { base: number }[];
        return rows.map(r => this.nodeRepo.getNodeById(r.base) ?? undefined);
    }

    /**
     * The type a base is written as in the type's own file: `Base`, `Base<T>`, `pkg.Base`.
     * It must be one that the file sees (pickInScope). With a qualifier it must be in an
     * imported file, the one the qualifier names if there is one: `nn.Module` is not the
     * project's `Module`, and `class Client(base.Client)` is not its own base.
     */
    private resolveBase(typeQName: string, text: string, imports: ReadonlySet<string>): CodeNode | undefined {
        const exact = text.includes('#') ? this.nodeRepo.getNodeByQualifiedName(toCanonical(text)) : undefined;
        if (exact) return exact;
        const file = toCanonical(typeQName.split('#')[0]);
        const parts = text.replace(/^\w+:(?!:)/, '').replace(/[<\[(].*$/s, '').trim().split(/::|\.|\\/).filter(Boolean);
        const name = parts.pop();
        if (!name) return undefined;
        const types = (named: string) => this.symbolsNamed(named)
            .filter(n => (n.symbol_type === 'class' || n.symbol_type === 'interface') && toCanonical(n.qualified_name) !== toCanonical(typeQName));
        if (parts.length === 0) return pickInScope(types(name), file, imports);
        const nested = pickInScope(types([...parts, name].join('.')), file, imports);
        if (nested) return nested;
        const module = parts[parts.length - 1].toLowerCase();
        const candidates = types(name), seen = candidates.filter(n => imports.has(toCanonical(n.file_path)));
        const named = seen.filter(n => moduleNames(toCanonical(n.file_path)).includes(module));
        if (named.length > 0 || seen.length > 0) return pickInScope(named.length > 0 ? named : seen, file, imports);
        // Elsewhere a qualifier is a package or a namespace, which files need not import.
        return PYTHON_FILE.test(file) ? undefined : pickInScope(candidates, file, imports);
    }

}
