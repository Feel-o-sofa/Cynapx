/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import * as net from 'net';
import * as readline from 'readline';
import * as crypto from 'crypto';
import { McpServer } from './mcp-server';
import { EventEmitter } from 'events';
import { Logger } from '../utils/logger';


const log = new Logger('IPC');
export interface IpcRequest {
    id: string;
    method: 'executeTool';
    params: {
        name: string;
        args: any;
        caller?: ToolCaller;
    };
}

/**
 * The Terminal session a forwarded call comes from. A Host can serve several
 * projects, and its own active project and working directory are not the
 * Terminal's.
 */
export interface ToolCaller {
    cwd: string;
    /** Paths of the Terminal's projects, its active one first. */
    projects: string[];
}

export interface IpcResponse {
    id: string;
    result?: any;
    error?: string;
    /** The Host is closing and has not started the request. */
    retry?: boolean;
}

/** The Host closed before it started the request, so it can be sent again. */
export class HostClosingError extends Error {
    constructor() {
        super('The Cynapx Host of this session is closing');
        this.name = 'HostClosingError';
    }
}

/** How long a closing Host goes on with the requests it has started. */
const DRAIN_TIMEOUT_MS = 5_000;
/** How long it waits for its last answers to be received. */
const FLUSH_TIMEOUT_MS = 1_000;

const MAX_MSG_BYTES = 1 * 1024 * 1024; // 1 MB

/**
 * A-12: per-tool IPC timeouts. A single global 30s timeout is wrong for both
 * ends of the latency spectrum: quick metadata reads should fail fast if the
 * Host is wedged, while whole-project operations (initial index, re-tag,
 * history backfill, consistency repair, clustering) legitimately run for
 * minutes on a large repo and must not be aborted prematurely.
 *
 * Values are deliberately generous on the long-running side — the Host keepalive
 * ping (below) keeps the connection alive across the gap, and the operations are
 * bounded by their own internal limits. Tools not listed use DEFAULT_IPC_TIMEOUT_MS.
 *
 * NOTE (A-4 / Phase 14-5): minimal MCP `notifications/progress` emission is now
 * wired for the long-running tools (initialize_project, backfill_history,
 * re_tag_project, check_consistency) — see src/server/tools/_progress.ts. When a
 * caller supplies a `_meta.progressToken`, the Host MCP session streams coarse
 * progress at stage boundaries via the request-scoped sendNotification; without a
 * token nothing is emitted (spec compliance).
 *
 * Relaying that progress across THIS Host↔Terminal IPC boundary is intentionally
 * NOT done (A-4(2)): the framing here is strict request/response correlated by
 * `id`, and interleaving out-of-band progress lines would require a demux +
 * back-correlation into the Terminal's MCP request context — meaningful added
 * complexity in a security-sensitive layer. The keepalive ping (above) already
 * keeps Terminal-forwarded long calls connected, so Terminal-mode tools simply
 * report no progress.
 *
 * M-1 (Phase 15-3) — spec tracking. The 2026-07-28 spec RC demotes Tasks
 * (SEP-1686) from the core spec to an extension with a server-directed lifecycle:
 * the server returns a task handle from the `tools/call` response and the client
 * drives it via `tasks/get`/`tasks/update`/`tasks/cancel` (`tasks/list` is
 * removed). The progress-token opt-in wired in P14-5 is RETAINED in the RC and is
 * NOT deprecated. IPC progress relay across this Host↔Terminal boundary remains a
 * documented future direction; if/when a full task lifecycle is adopted it must
 * target the 2026-07-28 extension model (not the 2025-11-25 core API). Verdict:
 * DEFERRED until SDK v2 stable (current SDK `latest` is 1.x, session-id model).
 * Refs: see src/server/tools/_progress.ts (RC blog, SEP-1686, sdk#2042).
 */
const DEFAULT_IPC_TIMEOUT_MS = 30_000;
const IPC_TOOL_TIMEOUTS_MS: Record<string, number> = {
    // Whole-project, potentially multi-minute operations.
    initialize_project: 30 * 60_000, // full index of a fresh repo
    re_tag_project: 15 * 60_000,
    backfill_history: 30 * 60_000,   // walks git history
    check_consistency: 15 * 60_000,  // full FS/DB/git reconciliation (+ repair)
    purge_index: 5 * 60_000,
    export_graph: 5 * 60_000,        // can serialise a large graph
    // Embedding-heavy / analysis tools that may invoke the ML sidecar.
    discover_latent_policies: 5 * 60_000,
    propose_refactor: 3 * 60_000,
    analyze_impact: 2 * 60_000,
    // Everything else (quick metadata reads: search_symbols, get_callers, …)
    // falls back to DEFAULT_IPC_TIMEOUT_MS.
};

/** A-12: resolves the IPC timeout for a tool name. */
export function getIpcTimeoutMs(toolName: string): number {
    return IPC_TOOL_TIMEOUTS_MS[toolName] ?? DEFAULT_IPC_TIMEOUT_MS;
}

/**
 * A-12: Host -> Terminal keepalive ping interval. Sent on otherwise idle
 * connections so a long-running tool call (which may produce no traffic for
 * minutes) does not get reaped by an OS/intermediary idle timeout. The Terminal
 * ignores ping lines (they carry no `id`). Overridable via env for tests.
 */
const IPC_KEEPALIVE_INTERVAL_MS = (() => {
    const v = Number(process.env.CYNAPX_IPC_KEEPALIVE_MS);
    return Number.isFinite(v) && v > 0 ? v : 15_000;
})();

/**
 * C-3 (diagnostic-v10): computes the authentication response for the IPC
 * challenge-response handshake. The shared secret (the lock-file nonce) is
 * never sent on the wire in either direction — the Host sends a random
 * one-time challenge and the Terminal proves knowledge of the nonce by
 * returning HMAC-SHA256(key = nonce, msg = challenge).
 */
export function computeAuthResponse(nonce: string, challenge: string): string {
    return crypto.createHmac('sha256', nonce).update(challenge).digest('hex');
}

/** Waits for all of `work`, but no longer than `ms`. */
async function within(ms: number, work: Promise<unknown>[]): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all(work), new Promise(resolve => { timer = setTimeout(resolve, ms); })]);
    clearTimeout(timer);
}

/**
 * Coordinates communication between Host and Terminal sessions.
 */
export class IpcCoordinator extends EventEmitter {
    private server: net.Server | null = null;
    private client: net.Socket | null = null;
    private mcpServer: McpServer | null = null;
    private readonly terminals = new Set<net.Socket>();
    /** Requests this Host is working on, by id. */
    private readonly running = new Map<string, { work: Promise<void>; giveUp: () => void }>();
    private draining = false;
    private pendingRequests = new Map<string, { resolve: (val: any) => void, reject: (err: any) => void }>();

    constructor(mcpServer?: McpServer) {
        super();
        this.mcpServer = mcpServer || null;
    }

    public setMcpServer(mcpServer: McpServer) {
        this.mcpServer = mcpServer;
    }

    /**
     * Starts as a Host (IPC Server).
     * @param nonce - Session nonce stored in lock file; used for challenge-response auth.
     */
    public async startHost(nonce: string): Promise<number> {
        this.close();
        this.draining = false;
        return new Promise((resolve, reject) => {
            this.server = net.createServer((socket) => {
                socket.on('error', (err) => {
                    // Ignore common disconnect errors
                    log.error('[IPC Host] Socket error:', { detail: err.message });
                });

                // SEC-H-3 / H-8 (diagnostic-v10): enforce the 1 MB limit per
                // MESSAGE (line), not cumulatively over the socket lifetime —
                // long-lived Terminal sessions legitimately exceed 1 MB of
                // total traffic. Only the current (unterminated) line buffer
                // and each completed line are checked.
                let currentLineBytes = 0;
                socket.on('data', (chunk) => {
                    let start = 0;
                    while (start <= chunk.length) {
                        const nl = chunk.indexOf(0x0a, start); // '\n'
                        if (nl === -1) {
                            currentLineBytes += chunk.length - start;
                            break;
                        }
                        currentLineBytes += nl - start;
                        if (currentLineBytes > MAX_MSG_BYTES) {
                            socket.destroy(new Error('IPC message size limit exceeded'));
                            return;
                        }
                        currentLineBytes = 0; // message boundary — reset counter
                        start = nl + 1;
                    }
                    if (currentLineBytes > MAX_MSG_BYTES) {
                        socket.destroy(new Error('IPC message size limit exceeded'));
                    }
                });

                // SEC-C-1 / C-3 (diagnostic-v10): send a random ONE-TIME
                // challenge (unrelated to the nonce). The nonce itself must
                // never travel on the wire — any local user can connect to
                // this 127.0.0.1 port.
                const challenge = crypto.randomBytes(32).toString('hex');
                const expectedAuth = computeAuthResponse(nonce, challenge);
                socket.write(JSON.stringify({ challenge }) + '\n');

                let authenticated = false;

                // A-12: keepalive ping on idle connections. A long-running tool
                // call can leave the socket silent for minutes; periodic pings
                // keep it from being reaped. The interval is unref()'d so it
                // never holds the process open, and cleared on close/error.
                const keepalive = setInterval(() => {
                    if (!authenticated) return;
                    try {
                        socket.write(JSON.stringify({ ping: true, ts: Date.now() }) + '\n');
                    } catch {
                        clearInterval(keepalive);
                    }
                }, IPC_KEEPALIVE_INTERVAL_MS);
                if (typeof keepalive.unref === 'function') keepalive.unref();
                socket.on('close', () => clearInterval(keepalive));
                socket.on('error', () => clearInterval(keepalive));

                const rl = readline.createInterface({ input: socket });
                rl.on('error', (err) => {
                    log.error('[IPC Host] Readline error:', { detail: err.message });
                });
                rl.on('line', async (line) => {
                    try {
                        // SEC-C-1 / C-3: if not yet authenticated, expect an
                        // HMAC-SHA256(key=nonce, msg=challenge) response first.
                        if (!authenticated) {
                            const msg: { auth?: string } = JSON.parse(line);
                            const provided = typeof msg.auth === 'string' ? Buffer.from(msg.auth) : Buffer.alloc(0);
                            const expected = Buffer.from(expectedAuth);
                            const valid = provided.length === expected.length
                                && crypto.timingSafeEqual(provided, expected);
                            if (!valid) {
                                log.error('[IPC Host] Authentication failed — closing socket.');
                                socket.destroy();
                                return;
                            }
                            authenticated = true;
                            this.terminals.add(socket);
                            socket.on('close', () => this.terminals.delete(socket));
                            return;
                        }

                        const req: IpcRequest = JSON.parse(line);
                        if (req.method === 'executeTool' && this.mcpServer) {
                            if (this.draining) {
                                socket.write(JSON.stringify({ id: req.id, retry: true }) + '\n');
                                return;
                            }
                            let answered = false;
                            const answer = (response: Omit<IpcResponse, 'id'>) => {
                                if (answered) return;
                                answered = true;
                                socket.write(JSON.stringify({ id: req.id, ...response }) + '\n');
                            };
                            const work = this.mcpServer.executeTool(req.params.name, req.params.args, req.params.caller).then(
                                result => answer({ result }),
                                (err: unknown) => answer({ error: err instanceof Error ? err.message : String(err) }),
                            );
                            this.running.set(req.id, { work, giveUp: () => answer({ error: 'The Cynapx Host closed before the request was finished' }) });
                            await work;
                            this.running.delete(req.id);
                        }
                    } catch (err) {
                        log.error('[IPC Host] Failed to process line:', { detail: err });
                    }
                });
            });

            this.server.on('error', reject);
            this.server.listen(0, '127.0.0.1', () => {
                const port = (this.server!.address() as net.AddressInfo).port;
                log.error(`[IPC Host] Server listening on port ${port}`);
                resolve(port);
            });
        });
    }

    /**
     * Prepares a Host for its end: finishes the requests it has started and
     * has Terminals send new ones again, to whoever is Host next.
     */
    public async drain(): Promise<void> {
        if (!this.server) return;
        this.draining = true;
        this.server.close();
        // The ids tell a Terminal which requests it must not send again, even if
        // their answers get lost.
        const started = [...this.running.keys()];
        for (const socket of this.terminals) socket.write(JSON.stringify({ closing: true, started }) + '\n');
        await within(DRAIN_TIMEOUT_MS, [...this.running.values()].map(r => r.work));
        for (const { giveUp } of this.running.values()) giveUp();
        await within(FLUSH_TIMEOUT_MS, [...this.terminals].map(socket => new Promise(resolve => {
            socket.once('close', resolve);
            socket.end();
        })));
    }

    /**
     * Starts as a Terminal (IPC Client).
     * @param port - Host IPC port to connect to.
     * @param nonce - Session nonce read from lock file; used to respond to challenge.
     */
    public async connectToHost(port: number, nonce: string): Promise<void> {
        return new Promise((resolve, reject) => {
            this.client = net.createConnection({ port, host: '127.0.0.1' });
            /** Set when the Host is closing: the requests it has started. */
            let startedAtClose: Set<string> | undefined;

            this.client.on('error', (err) => {
                log.error('[IPC Terminal] Connection error:', { detail: err });
                reject(err);
            });

            this.client.on('close', () => {
                log.error('[IPC Terminal] Connection closed.');
                reject(new Error('IPC connection closed')); // before the handshake was done
                // A-9: reject any in-flight requests so callers don't hang forever.
                // A closing Host has said what it had started; the rest can be sent again.
                for (const [id, pending] of this.pendingRequests) {
                    const notStarted = startedAtClose && !startedAtClose.has(id);
                    pending.reject(notStarted ? new HostClosingError() : new Error('IPC connection closed'));
                }
                this.pendingRequests.clear();
                this.emit('disconnected');
            });

            let authResolved = false;
            const rl = readline.createInterface({ input: this.client });
            rl.on('error', (err) => {
                log.error('[IPC Terminal] Readline error:', { detail: err.message });
            });
            rl.on('line', (line) => {
                try {
                    // SEC-C-1 / C-3: first message from Host is a random
                    // one-time challenge; prove knowledge of the lock-file
                    // nonce with HMAC-SHA256(key=nonce, msg=challenge).
                    // The nonce itself is never written to the socket.
                    if (!authResolved) {
                        const msg: { challenge?: string } = JSON.parse(line);
                        if (typeof msg.challenge !== 'string') {
                            const err = new Error('[IPC Terminal] Expected challenge from Host but got unexpected message.');
                            reject(err);
                            this.client?.destroy();
                            return;
                        }
                        this.client!.write(JSON.stringify({ auth: computeAuthResponse(nonce, msg.challenge) }) + '\n');
                        authResolved = true;
                        log.error(`[IPC Terminal] Connected to Host on port ${port}`);
                        resolve();
                        return;
                    }

                    const parsed = JSON.parse(line);
                    // A-12: keepalive pings from the Host carry no `id` — ignore.
                    if (parsed && parsed.ping === true) return;
                    if (parsed && parsed.closing === true) {
                        startedAtClose = new Set(parsed.started);
                        return;
                    }
                    const res: IpcResponse = parsed;
                    const pending = this.pendingRequests.get(res.id);
                    if (pending) {
                        if (res.retry) {
                            pending.reject(new HostClosingError());
                        } else if (res.error) {
                            pending.reject(new Error(res.error));
                        } else {
                            pending.resolve(res.result);
                        }
                        this.pendingRequests.delete(res.id);
                    }
                } catch (err) {
                    log.error('[IPC Terminal] Failed to process line:', { detail: err });
                }
            });
        });
    }

    /**
     * Forwards a tool execution request to the Host.
     */
    public async forwardExecuteTool(name: string, args: any, caller?: ToolCaller): Promise<any> {
        if (!this.client) throw new Error('Not connected to Host');

        const id = crypto.randomUUID();
        const req: IpcRequest = {
            id,
            method: 'executeTool',
            params: { name, args, caller }
        };

        const timeoutMs = getIpcTimeoutMs(name);
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                this.pendingRequests.delete(id);
                reject(new Error(`IPC request '${name}' timed out after ${Math.round(timeoutMs / 1000)}s`));
            }, timeoutMs);

            this.pendingRequests.set(id, {
                resolve: (v: any) => { clearTimeout(timeout); resolve(v); },
                reject: (e: any) => { clearTimeout(timeout); reject(e); }
            });
            this.client!.write(JSON.stringify(req) + '\n');
        });
    }

    public close() {
        // Reject all pending requests
        for (const [id, pending] of this.pendingRequests) {
            pending.reject(new Error('IPC connection closed'));
        }
        this.pendingRequests.clear();

        if (this.server) {
            this.server.close();
            this.server = null;
        }
        if (this.client) {
            this.client.destroy();
            this.client = null;
        }
    }
}
