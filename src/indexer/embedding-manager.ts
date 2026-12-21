/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import { Database } from 'better-sqlite3';
import { CodeNode } from '../types';
import { NodeRepository } from '../db/node-repository';
import { spawn, spawnSync, ChildProcess } from 'child_process';
import * as readline from 'readline';
import * as path from 'path';
import * as fs from 'fs';
import { Logger } from '../utils/logger';
import { isPathInside } from '../utils/paths';

/** S-3: opt-in switch for sending code bodies to a remote embedding provider. */
export const SEND_SOURCE_ENV_VAR = 'CYNAPX_EMBED_SEND_SOURCE';

/**
 * Reads the source code body for a node directly from its file.
 *
 * CodeNode does not store its source, so the body is read at snippet-creation
 * time using file_path/start_line/end_line. Returns null if the file cannot be
 * read (e.g. deleted before re-index). Truncated to maxChars with a '...' suffix.
 *
 * S-3: when `realProjectRoot` (an already realpath'd project root) is given,
 * the file's real path must lie inside it; symlinks that point outside the
 * project, and file paths outside it, yield null.
 */
function readSourceBody(node: CodeNode, maxChars: number = 1000, realProjectRoot?: string): string | null {
    try {
        let filePath = node.file_path;
        if (realProjectRoot !== undefined) {
            const absolute = path.isAbsolute(filePath) ? filePath : path.resolve(realProjectRoot, filePath);
            const realFile = fs.realpathSync(absolute);
            if (!isPathInside(realFile, realProjectRoot)) return null;
            filePath = realFile;
        }
        const content = fs.readFileSync(filePath, 'utf8');
        const lines = content.split('\n');
        const bodyLines = lines.slice(node.start_line - 1, node.end_line);
        const body = bodyLines.join('\n');
        return body.length > maxChars ? body.slice(0, maxChars) + '...' : body;
    } catch {
        return null; // File may not exist (e.g., after deletion but before re-index)
    }
}


const log = new Logger('Embedding');
/**
 * C-1(3)/P13-1: probes whether a command is runnable (used to pick the
 * Python interpreter). Kept separate so tests can inject a fake probe.
 */
function canRunCommand(cmd: string): boolean {
    try {
        const result = spawnSync(cmd, ['--version'], { stdio: 'ignore', timeout: 5000 });
        return !result.error && result.status === 0;
    } catch {
        return false;
    }
}

/**
 * C-1(3)/P13-1: resolves the Python interpreter command for the embedding
 * sidecar. Modern Linux distros (and the Docker runtime image, which installs
 * only `python3`) have no `python` binary, while some environments expose
 * only `python` — try `python3` first, then fall back to `python`.
 * Returns null when no interpreter is available.
 */
export function resolvePythonCommand(
    probe: (cmd: string) => boolean = canRunCommand
): string | null {
    for (const cmd of ['python3', 'python']) {
        if (probe(cmd)) return cmd;
    }
    return null;
}

export interface EmbeddingRequestOptions {
    /** Indexing work: a provider that queues requests runs it after the others. */
    background?: boolean;
    /**
     * What the texts are: a search text (`query`) or code to be found
     * (`document`, the default). The jina sidecar gives each its own
     * instruction; other providers embed both alike.
     */
    task?: EmbeddingTask;
}

export type EmbeddingTask = 'query' | 'document';

export interface EmbeddingProvider {
    generate(text: string, options?: EmbeddingRequestOptions): Promise<number[]>;
    generateBatch(texts: string[], options?: EmbeddingRequestOptions): Promise<number[][]>;
    getDimensions(): number;
    getModelName(): string;
    // H-5: providers backed by external processes (e.g. PythonEmbeddingProvider)
    // implement this to terminate child processes on shutdown.
    dispose?(): void;
    // S-3: true when the provider sends text off this machine. Code bodies are
    // then left out of snippets unless CYNAPX_EMBED_SEND_SOURCE=1. Undefined
    // means local (the jina sidecar, the null provider).
    readonly isRemote?: boolean;
    // True when every request settles by itself, with a time limit that starts
    // when the request runs. A caller's own timer would count the time spent
    // waiting behind other callers.
    readonly limitsRequestTime?: boolean;
    /** True after dispose(): every further request fails. */
    readonly disposed?: boolean;
}

/**
 * Hybrid implementation using a Python Sidecar for full Jina 0.5b support.
 * Leverages GPU (CUDA) if available and supports bulk processing.
 *
 * One instance serves the whole process: searches and the indexing of every
 * project. The sidecar answers one request at a time, so requests wait in two
 * queues, each first in, first out. Searches go first: one waits for at most
 * the request in flight, which is never cancelled for it.
 */
type QueuedRequest = {
    texts: string[];
    task: EmbeddingTask;
    resolve: (v: number[][]) => void;
    reject: (e: Error) => void;
};
type PendingRequest = (QueuedRequest & { id: number; timer: NodeJS.Timeout }) | null;

export class PythonEmbeddingProvider implements EmbeddingProvider {
    private child: ChildProcess | null = null;
    private rl: readline.Interface | null = null;
    private ready: boolean = false;
    private pendingRequest: PendingRequest = null;
    private readonly searchQueue: QueuedRequest[] = [];
    private readonly backgroundQueue: QueuedRequest[] = [];
    /** Set while the queue waits for the sidecar to start. */
    private waitingForSidecar: boolean = false;
    public readonly limitsRequestTime = true;
    private static readonly REQUEST_TIMEOUT_MS = 120_000;
    private static readonly STARTUP_TIMEOUT_MS = 30_000;
    // A-7: monotonic request id. Each generateBatch() request carries a unique
    // id echoed back by the sidecar. A response whose id does not match the
    // current pending request is a stale/late reply (e.g. for a batch the
    // EmbeddingManager already timed out) and is discarded instead of being
    // mis-delivered to a subsequent batch's pending slot.
    private nextRequestId: number = 1;
    private dimensions: number = 896;
    // Named by the sidecar in its ready message. Stored with each vector, so
    // a change (other pooling, other instructions) makes the index embed again.
    // The fallback is the name a sidecar without that field was stored under.
    private static readonly LEGACY_MODEL_NAME = 'jinaai/jina-code-embeddings-0.5b (GPU Hybrid)';
    private modelName: string = PythonEmbeddingProvider.LEGACY_MODEL_NAME;
    // H-2(3): FTS5 폴백 모드 플래그 및 경고 출력 여부
    public fallbackMode: boolean = false;
    private fallbackWarned: boolean = false;
    // H-2(2): 자동 재시작 재시도 카운터
    private restartAttempts: number = 0;
    private restartTimer: NodeJS.Timeout | null = null;
    private static readonly MAX_RESTART_ATTEMPTS = 3;
    // H-5: set by dispose() to stop the auto-restart loop and any in-flight kill escalation.
    public disposed: boolean = false;
    private static readonly KILL_TIMEOUT_MS = 5000;

    // C-1(3): resolved lazily on first start(); null = no interpreter found.
    private pythonCmd: string | null | undefined = undefined;

    /**
     * H-2(3)/C-1(3): switches the provider into FTS5 fallback mode, warning
     * once and rejecting any in-flight request.
     */
    private enterFallbackMode(reason: string): void {
        this.fallbackMode = true;
        if (!this.fallbackWarned) {
            this.fallbackWarned = true;
            log.error(`[Embedding] WARNING: ${reason}. Switching to FTS5 fallback mode. Semantic search disabled.`);
        }
        this.takePending()?.reject(new Error(`${reason}; fallback mode active`));
        // L1: in fallback mode a request yields no vectors instead of failing.
        for (const request of this.takeQueued()) request.resolve([]);
    }

    /** Frees the single slot for the next request. */
    private takePending(): PendingRequest {
        const pending = this.pendingRequest;
        this.pendingRequest = null;
        if (pending) clearTimeout(pending.timer);
        return pending;
    }

    private takeQueued(): QueuedRequest[] {
        return [...this.searchQueue.splice(0), ...this.backgroundQueue.splice(0)];
    }

    /**
     * Handles one parsed JSON message line from the Python sidecar. Extracted
     * from the readline 'line' handler so the A-7 request-id discipline is unit
     * testable without spawning a real sidecar.
     */
    private handleSidecarMessage(data: any): void {
        if (data.status === 'ready') {
            this.ready = true;
            this.restartAttempts = 0; // 정상 기동 시 재시도 카운터 초기화
            this.dimensions = data.dim;
            this.modelName = typeof data.model === 'string' && data.model
                ? data.model
                : PythonEmbeddingProvider.LEGACY_MODEL_NAME;
            log.error(`[Embedding] Python Sidecar Ready (${data.device}, Dim: ${this.dimensions})`);
        } else if (data.status === 'failed') {
            // The sidecar could not load and exits by itself. A missing
            // package stays missing, so retrying would only repeat the slow
            // start; anything else (a download, memory) may pass, and the
            // 'exit' handler retries it.
            const reason = `Python Sidecar failed to start: ${data.error ?? 'no reason given'}`;
            if (/^(ModuleNotFoundError|ImportError):/.test(String(data.error))) {
                this.enterFallbackMode(`${reason} (pip install -r scripts/requirements-ml.txt)`);
            } else {
                log.error(`[Embedding] ${reason}`);
            }
        } else if (data.vectors || data.vector || data.error) {
            // A-7: a data-bearing response. Only deliver it to the pending
            // request if its id matches (or the sidecar omitted an id, for
            // backward compatibility with an embedder that doesn't echo
            // it). A response whose id mismatches the current pending
            // request is a stale/late reply for an already-resolved batch
            // and is discarded so it can't be mis-mapped onto a later one.
            const pending = this.pendingRequest;
            if (!pending) {
                // No outstanding request — nothing legitimately expects
                // this response. Discard.
            } else if (typeof data.id === 'number' && data.id !== pending.id) {
                log.error(`[Embedding] Discarding stale sidecar response (id=${data.id}, expected=${pending.id}).`);
            } else {
                this.takePending();
                if (data.error) {
                    pending.reject(new Error(data.error));
                } else if (data.vectors) {
                    pending.resolve(data.vectors);
                } else {
                    pending.resolve([data.vector]);
                }
                this.sendNext();
            }
        }
    }

    private async start() {
        // L6: a disposed provider must never resurrect the sidecar.
        if (this.disposed) return;
        if (this.child) return;

        // C-1(3)/P13-1: pick python3 first (modern distros / Docker runtime
        // image ship python3 only), fall back to python; if neither exists,
        // degrade to FTS5 fallback mode instead of spawning a doomed child.
        if (this.pythonCmd === undefined) {
            this.pythonCmd = resolvePythonCommand();
        }
        if (this.pythonCmd === null) {
            this.enterFallbackMode('No python3/python interpreter found');
            return;
        }

        // C-2 (diagnostic-v10): resolve the sidecar script relative to the
        // package root (__dirname = <root>/dist/indexer or <root>/src/indexer),
        // not process.cwd() — cwd is wrong for global installs and when the
        // server is launched from another directory.
        const scriptPath = path.resolve(__dirname, '..', '..', 'scripts', 'cynapx_embedder.py');

        log.error(`[Embedding] Starting Python ML Sidecar (${this.pythonCmd})...`);
        this.child = spawn(this.pythonCmd, [scriptPath]);

        // M-7: Close any existing readline interface before creating a new one
        if (this.rl) {
            this.rl.close();
            this.rl = null;
        }
        this.rl = readline.createInterface({ input: this.child.stdout! });
        const reader = this.rl;
        // The sidecar may die between two writes; 'exit' below deals with it.
        this.child.stdin?.on?.('error', (err) => log.error(`[Embedding] Python Sidecar input closed: ${err.message}`));
        this.child.stderr!.on('data', (d) => log.error(`[Python-ML] ${d.toString().trim()}`));

        reader.on('line', (line) => {
            try {
                this.handleSidecarMessage(JSON.parse(line));
            } catch (e) {}
        });

        // H-2(2)/C-2: shared failure path for 'exit' AND 'error'. spawn
        // failures (e.g. ENOENT, EACCES) are reported via the 'error' event —
        // NOT 'exit' — and a listenerless 'error' on a ChildProcess throws,
        // escalating to uncaughtException → process.exit(1). Both events
        // funnel into the same retry/fallback logic; the guard makes the
        // handling idempotent in case both fire for the same child.
        const child = this.child;
        let failureHandled = false;
        const handleChildGone = () => {
            if (failureHandled) return;
            failureHandled = true;
            if (this.child === child) {
                this.child = null;
            }
            this.ready = false;
            if (this.disposed) return;
            // Nobody will answer the request in flight any more.
            this.takePending()?.reject(new Error('Python sidecar exited before answering'));
            // It named a cause that a restart cannot fix.
            if (this.fallbackMode) return;
            // 자동 재시작 (최대 3회, 지수 백오프: 1s/2s/4s)
            if (this.restartAttempts < PythonEmbeddingProvider.MAX_RESTART_ATTEMPTS) {
                const delay = Math.pow(2, this.restartAttempts) * 1000; // 1s, 2s, 4s
                this.restartAttempts++;
                log.error(`[Embedding] Restarting Python Sidecar (attempt ${this.restartAttempts}/${PythonEmbeddingProvider.MAX_RESTART_ATTEMPTS}) in ${delay}ms...`);
                this.restartTimer = setTimeout(() => {
                    this.restartTimer = null;
                    this.start();
                }, delay);
                this.sendNext();
            } else {
                // H-2(3): 재시도 소진 시 FTS5 폴백 모드 활성화
                this.enterFallbackMode(`Python Sidecar unavailable after ${PythonEmbeddingProvider.MAX_RESTART_ATTEMPTS} retries`);
            }
        };

        // C-2 (diagnostic-v10): without this listener a spawn failure crashes
        // the whole host process (uncaughtException). Mirror the exit handler.
        this.child.on('error', (err) => {
            log.error(`[Embedding] Python Sidecar spawn error: ${err.message}`);
            handleChildGone();
        });

        this.child.on('exit', (code) => {
            if (code !== 0 && code !== null) {
                log.error(`[Embedding] Python Sidecar crashed with code ${code}`);
            }
            handleChildGone();
        });
    }

    public async generate(text: string, options?: EmbeddingRequestOptions): Promise<number[]> {
        const batch = await this.generateBatch([text], options);
        // L1: an empty batch means fallback mode / no embeddings produced —
        // signal it explicitly instead of returning undefined.
        if (batch.length === 0) {
            throw new Error('Embedding provider unavailable (fallback mode): no embeddings produced');
        }
        return batch[0];
    }

    public async generateBatch(texts: string[], { background = false, task = 'document' }: EmbeddingRequestOptions = {}): Promise<number[][]> {
        if (this.disposed) throw new Error('PythonEmbeddingProvider disposed');
        // H-2(3)/L1: 폴백 모드면 빈 배열을 graceful하게 반환 (타입 위반 null 대신)
        if (this.fallbackMode) return [];

        return new Promise((resolve, reject) => {
            (background ? this.backgroundQueue : this.searchQueue).push({ texts, task, resolve, reject });
            this.sendNext();
        });
    }

    /** Sends the next request if the sidecar is free, starting it when needed. */
    private sendNext(): void {
        if (this.pendingRequest || this.waitingForSidecar) return;
        if (this.searchQueue.length + this.backgroundQueue.length === 0) return;
        if (!this.ready) {
            this.waitingForSidecar = true;
            this.waitUntilReady()
                .catch((err: Error) => { for (const request of this.takeQueued()) request.reject(err); })
                .finally(() => { this.waitingForSidecar = false; this.sendNext(); });
            return;
        }

        const request = (this.searchQueue.shift() ?? this.backgroundQueue.shift())!;
        const id = this.nextRequestId++;
        const timer = setTimeout(() => {
            this.takePending()?.reject(new Error(`Embedding request timed out after ${PythonEmbeddingProvider.REQUEST_TIMEOUT_MS}ms`));
            // The sidecar is still busy with it, so whatever came next would
            // time out as well. Its exit starts a new one.
            log.error('[Embedding] Python Sidecar does not answer; restarting it.');
            this.ready = false;
            this.child?.kill('SIGKILL');
        }, PythonEmbeddingProvider.REQUEST_TIMEOUT_MS);
        this.pendingRequest = { ...request, id, timer };
        this.child?.stdin?.write(JSON.stringify({ id, texts: request.texts, task: request.task }) + '\n');
    }

    /** Starts the sidecar if needed. Returns early when it cannot run any more. */
    private async waitUntilReady(): Promise<void> {
        // A scheduled restart keeps its backoff.
        if (!this.child && !this.restartTimer) await this.start();

        // Wait for readiness with timeout
        const POLL_MS = 100;
        for (let waited = 0; !this.ready; waited += POLL_MS) {
            if (this.fallbackMode || this.disposed) return; // the queues are empty
            if (waited >= PythonEmbeddingProvider.STARTUP_TIMEOUT_MS) throw new Error('Python sidecar startup timed out.');
            if (waited > 0 && waited % 5000 === 0) {
                log.error(`[Embedding] Still waiting for ML Sidecar... (${waited / 1000}s)`);
            }
            await new Promise(r => setTimeout(r, POLL_MS));
        }
    }

    public getDimensions(): number { return this.dimensions; }
    public getModelName(): string { return this.modelName; }

    public dispose() {
        // H-5: stop the auto-restart loop before tearing down the child process.
        this.disposed = true;

        if (this.restartTimer) {
            clearTimeout(this.restartTimer);
            this.restartTimer = null;
        }
        const pendingOnDispose = this.takePending();
        for (const request of [pendingOnDispose, ...this.takeQueued()]) {
            request?.reject(new Error('PythonEmbeddingProvider disposed'));
        }
        // M-7: Close readline interface to prevent resource leak
        if (this.rl) {
            this.rl.close();
            this.rl = null;
        }
        if (this.child) {
            const child = this.child;
            this.child = null;
            child.kill('SIGTERM');
            const killTimer = setTimeout(() => {
                if (child.exitCode === null && child.signalCode === null) {
                    child.kill('SIGKILL');
                }
            }, PythonEmbeddingProvider.KILL_TIMEOUT_MS);
            killTimer.unref?.();
        }
    }
}

/**
 * True when a provider cannot produce embeddings: the null provider (embeddings
 * off, the frontier-profile default) or a sidecar that exhausted its restarts.
 */
export function isEmbeddingUnavailable(provider: EmbeddingProvider): boolean {
    return (provider as { unavailable?: boolean }).unavailable === true
        || (provider as { fallbackMode?: boolean }).fallbackMode === true;
}

/**
 * NullEmbeddingProvider is used when embeddings are unavailable
 * (e.g., Python sidecar failed and max retries exhausted).
 * Returns null/empty values, allowing the system to degrade gracefully.
 */
export class NullEmbeddingProvider implements EmbeddingProvider {
    public readonly unavailable = true;

    public async generate(_text: string): Promise<number[]> {
        return [];
    }

    public async generateBatch(_texts: string[]): Promise<number[][]> {
        return [];
    }

    public getDimensions(): number { return 0; }
    public getModelName(): string { return 'null (unavailable)'; }
}

/**
 * Manages the lifecycle of embeddings for the knowledge graph.
 * Owns the serialization queue and per-batch timeout for all provider calls.
 */
export class EmbeddingManager {
    private provider: EmbeddingProvider;
    private queueTail: Promise<void> = Promise.resolve();
    private static readonly BATCH_TIMEOUT_MS = 120_000; // 2 minutes per batch
    private _available: boolean = false;

    public get isAvailable(): boolean {
        return this._available;
    }

    /** S-3: realpath of projectPath; null when it is missing or cannot be resolved. */
    private readonly realProjectRoot: string | null;
    private readonly providerIsRemote: boolean;

    constructor(
        private db: Database,
        private nodeRepo: NodeRepository,
        provider?: EmbeddingProvider,
        private onProviderFallback?: () => void,
        projectPath?: string
    ) {
        this.provider = provider || new PythonEmbeddingProvider();
        this.providerIsRemote = this.provider.isRemote === true;
        let root: string | null = null;
        if (projectPath) {
            try {
                root = fs.realpathSync(projectPath);
            } catch {
                root = null;
            }
        }
        this.realProjectRoot = root;
        if (this.providerIsRemote && !EmbeddingManager.sendSourceOptIn()) {
            log.warn(`Remote embedding provider ${this.provider.getModelName()}: code bodies are not sent; set ${SEND_SOURCE_ENV_VAR}=1 to include them.`);
        }
    }

    /** S-3: exactly "1" opts in; any other value (0, true, ...) does not. */
    private static sendSourceOptIn(): boolean {
        return process.env[SEND_SOURCE_ENV_VAR] === '1';
    }

    /**
     * S-3: decides whether a code body may go into a snippet, and under which
     * boundary. Returns `false` to leave the body out, or the realpath'd
     * project root to check against (`undefined` = no boundary, the pre-S-3
     * behaviour, kept for local providers built without a project path).
     */
    private sourceBodyBoundary(): string | undefined | false {
        if (this.providerIsRemote) {
            if (!EmbeddingManager.sendSourceOptIn()) return false;
            // A remote provider never gets a body without a project boundary.
            return this.realProjectRoot ?? false;
        }
        return this.realProjectRoot ?? undefined;
    }

    public createSnippet(node: CodeNode): string {
        let snippet = `Symbol: ${node.qualified_name}\nType: ${node.symbol_type}\n`;
        if (node.signature) snippet += `Signature: ${node.signature}\n`;

        let tags: string[] = [];
        if (node.tags) {
            tags = typeof node.tags === 'string' ? JSON.parse(node.tags) : node.tags;
        }
        if (tags.length > 0) snippet += `Context: ${tags.join(', ')}\n`;

        // P2: include intent/meaning for richer semantic search
        if (node.docstring) {
            snippet += `Description: ${node.docstring.slice(0, 500)}\n`;
        }

        // P9-1: include a truncated code body for symbols where it adds semantic
        // signal. File/module/package nodes are skipped since they'd embed entire
        // files. Kept last so it has lower attention priority and stays bounded.
        // S-3: for a remote provider the body is sent only with
        // CYNAPX_EMBED_SEND_SOURCE=1, and only from inside the project.
        if (node.symbol_type !== 'file' && node.symbol_type !== 'module' && node.symbol_type !== 'package') {
            const boundary = this.sourceBodyBoundary();
            if (boundary !== false) {
                const body = readSourceBody(node, 1000, boundary);
                if (body) snippet += `Code:\n${body}\n`;
            }
        }

        return snippet;
    }

    /**
     * Enqueues a batch request through the sequential promise chain and wraps it
     * with a per-batch timeout. On timeout, rejects this batch but allows
     * refreshAll() to catch and continue processing remaining batches.
     */
    private enqueuedBatch(texts: string[]): Promise<number[][]> {
        const timeoutMs = EmbeddingManager.BATCH_TIMEOUT_MS;
        let resolve!: (result: Promise<number[][]>) => void;
        const slot = new Promise<number[][]>((res) => { resolve = res; });

        this.queueTail = this.queueTail.then(() => {
            const batchPromise = this.provider.generateBatch(texts, { background: true, task: 'document' });
            if (this.provider.limitsRequestTime) {
                resolve(batchPromise);
                return batchPromise.then(() => {}, () => {});
            }
            // M-2 (Phase 15-1): capture the timeout handle so it can be cleared once
            // the race settles. Previously the setTimeout was never cleared on success,
            // leaving a live BATCH_TIMEOUT_MS timer per batch (hundreds during a large
            // repo initial index). Mirrors the clear/unref discipline in
            // worker-pool.ts:154-159 and ipc-coordinator.ts:184. Result semantics are
            // unchanged: resolve on success, reject on timeout.
            let timeoutHandle: ReturnType<typeof setTimeout>;
            const timeoutPromise = new Promise<never>((_res, rej) => {
                timeoutHandle = setTimeout(
                    () => rej(new Error(`Batch timed out after ${timeoutMs}ms`)),
                    timeoutMs
                );
            });
            const raced = Promise.race([batchPromise, timeoutPromise]);
            // Clear the timer whether the race settled via success or timeout, so no
            // live timer outlives the resolved batch.
            const settled = raced.finally(() => clearTimeout(timeoutHandle));
            resolve(settled);
            // Wait for the batch (or timeout) before releasing the queue slot
            return settled.then(() => {}, () => {});
        });

        return slot;
    }

    /**
     * True once the project was unmounted or the server is closing: vectors
     * could not be stored, and asking for more would hold up other projects.
     */
    private isClosed(): boolean {
        return this.db.open === false || this.provider.disposed === true;
    }

    public async refreshAll(): Promise<void> {
        // If provider entered fallback mode, switch to NullEmbeddingProvider
        if (this.provider instanceof PythonEmbeddingProvider && this.provider.fallbackMode) {
            log.error('[EmbeddingManager] Primary provider in fallback mode — switching to NullEmbeddingProvider');
            this.provider = new NullEmbeddingProvider();
            this._available = false;
            this.onProviderFallback?.();
        }

        // NullEmbeddingProvider: skip embedding refresh entirely
        if (this.provider instanceof NullEmbeddingProvider) {
            return;
        }

        if (this.isClosed()) return;
        // Ensure model is ready and check dimensions
        await this.provider.generate("ping", { background: true, task: 'document' });
        if (this.isClosed()) return;
        this._available = true;
        const dim = this.provider.getDimensions();
        const modelName = this.provider.getModelName();

        try {
            const schema = this.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'node_embeddings'").get() as { sql?: string } | undefined;
            if (schema?.sql && !schema.sql.includes(`float[${dim}]`)) {
                log.warn(`[EmbeddingManager] Dimension mismatch detected. Recreating node_embeddings table (Target: ${dim}).`);
                this.db.exec('DROP TABLE IF EXISTS node_embeddings');
                this.db.exec(`CREATE VIRTUAL TABLE node_embeddings USING vec0(rowid INTEGER PRIMARY KEY, embedding float[${dim}])`);
                this.db.exec('DELETE FROM embedding_metadata');
            }
        } catch (e) {
            this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS node_embeddings USING vec0(rowid INTEGER PRIMARY KEY, embedding float[${dim}])`);
        }

        // A vector is stale when its code changed or when another model, or
        // the same model pooled or prompted another way, made it: vectors of
        // two kinds cannot be compared with one query vector.
        const nodesToProcess = this.db.prepare(`
            SELECT n.* FROM nodes n
            LEFT JOIN embedding_metadata m ON n.id = m.node_id
            WHERE m.node_id IS NULL OR n.checksum != m.checksum OR m.model_name IS NOT ?
        `).all(modelName) as (CodeNode & { id: number })[];

        if (nodesToProcess.length === 0) return;

        log.error(`[EmbeddingManager] Refreshing embeddings for ${nodesToProcess.length} nodes...`);

        const batchSize = 50;
        for (let i = 0; i < nodesToProcess.length; i += batchSize) {
            if (this.isClosed()) return;
            const batch = nodesToProcess.slice(i, i + batchSize);
            const snippets = batch.map(node => this.createSnippet(node));

            try {
                const vectors = await this.enqueuedBatch(snippets);
                if (this.isClosed()) return;
                // L1: fallback mode now returns [] instead of null — treat
                // both as "no embeddings produced" and skip the batch.
                if (!vectors || vectors.length === 0) {
                    log.error('[EmbeddingManager] Batch returned no vectors — skipping (fallback mode)');
                    continue;
                }

                this.db.transaction(() => {
                    vectors.forEach((vector, idx) => {
                        const node = batch[idx];
                        const nodeId = BigInt(node.id);
                        const buffer = Buffer.from(new Float32Array(vector).buffer);
                        this.db.prepare('INSERT OR REPLACE INTO node_embeddings(rowid, embedding) VALUES (?, ?)').run(nodeId, buffer);
                        this.db.prepare('INSERT OR REPLACE INTO embedding_metadata(node_id, checksum, model_name) VALUES (?, ?, ?)').run(
                            nodeId, node.checksum, modelName
                        );
                    });
                })();

                log.error(`[EmbeddingManager] Progress: ${Math.min(i + batchSize, nodesToProcess.length)}/${nodesToProcess.length}`);
            } catch (err) {
                log.error(`[EmbeddingManager] Batch failed: ${err}`);
            }
        }

        log.error(`[EmbeddingManager] Refresh complete.`);
    }
}
