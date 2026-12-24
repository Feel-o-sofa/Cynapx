/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import { Server as SdkMcpServer } from "@modelcontextprotocol/sdk/server/index.js";
import {
    CallToolRequestSchema,
    ErrorCode,
    ListToolsRequestSchema,
    McpError
} from "@modelcontextprotocol/sdk/types.js";
import { EngineContext, WorkspaceManager } from './workspace-manager.js';
import { EmbeddingProvider } from '../indexer/embedding-manager.js';
import { RemediationEngine } from '../graph/remediation-engine.js';
import { HostClosingError, IpcCoordinator } from './ipc-coordinator.js';
import { toolRegistry } from './tools/_registry.js';
import { EngineNotReadyError } from './tools/_utils.js';
import { resolveProjectPath } from './tools/initialize-project.js';
import { ProgressReporter, NOOP_PROGRESS, createProgressReporter } from './tools/_progress.js';
import { ToolProfile, isToolEnabled, disabledToolMessage } from '../utils/tool-profile.js';

export interface ToolDeps {
    waitUntilReady: () => Promise<void>;
    getContext: () => EngineContext;
    isTerminal: () => boolean;
    getTerminalCoordinator: () => IpcCoordinator | undefined;
    embeddingProvider: EmbeddingProvider;
    workspaceManager: WorkspaceManager;
    /** Working directory of the session that called. Absent = this process's. */
    callerCwd?: string;
    /** Projects the calling session may see. Absent = every mounted project. */
    visibleContexts?: () => EngineContext[];
    remediationEngine: RemediationEngine;
    onInitialize?: (targetPath: string) => Promise<void>;
    onPurge?: (hash: string) => Promise<void>;
    markReady: (state: boolean) => void;
    getIsInitialized: () => boolean;
    setIsInitialized: (value: boolean) => void;
    /** Hides tools the profile disables. Absent = every tool (no restriction). */
    toolProfile?: ToolProfile;
}

/** Every tool Cynapx implements. The served list is filtered by the tool profile. */
export const TOOL_DEFINITIONS = [
    {
        name: "get_setup_context",
        description: "Get project initialization status and registry info.",
        inputSchema: { type: "object", properties: {} }
    },
    {
        name: "get_project_overview",
        description: "Returns a token-efficient briefing of the indexed project: purpose, tech stack, architecture shape, entry points, hotspots, and documentation headers. Call this first when starting work on an unfamiliar codebase.",
        inputSchema: {
            type: "object",
            properties: {
                include_clusters: { type: "boolean", default: true }
            }
        }
    },
    {
        name: "initialize_project",
        description: "Initialize and register a project in the central registry.",
        inputSchema: {
            type: "object",
            properties: {
                mode: { type: "string", enum: ["current", "existing", "custom"] },
                path: { type: "string" },
                zero_pollution: { type: "boolean", default: true }
            },
            required: ["mode"]
        }
    },
    {
        name: "search_symbols",
        description: "Search for symbols with semantic support.",
        inputSchema: {
            type: "object",
            properties: {
                query: { type: "string" },
                semantic: { type: "boolean" },
                limit: { type: "number" },
                symbol_type: { type: "string" },
                query_embedding: {
                    type: "array",
                    items: { type: "number" },
                    description: "Pre-computed embedding vector for the query. When provided, skips server-side embedding generation and uses this vector directly for semantic search. Useful when the calling agent has already computed an embedding. It must come from the model and method the index was embedded with; the server adds nothing to it."
                }
            },
            required: ["query"]
        }
    },
    {
        name: "find_similar_symbols",
        description: "Find symbols semantically similar to a given symbol using vector embeddings. Useful for identifying duplicates, patterns, or related code during refactoring.",
        inputSchema: {
            type: "object",
            properties: {
                qualified_name: { type: "string", description: "Exact qualified_name returned by search_symbols (e.g. /abs/path/file.ts#Class.method)." },
                limit: { type: "number", default: 10 }
            },
            required: ["qualified_name"]
        }
    },
    {
        name: "get_symbol_details",
        description: "Get comprehensive details, metrics, and pruned source code for a symbol.",
        inputSchema: {
            type: "object",
            properties: {
                qualified_name: { type: "string", description: "Exact qualified_name returned by search_symbols (e.g. /abs/path/file.ts#Class.method)." },
                include_source: { type: "boolean", default: true },
                summary_only: { type: "boolean", default: false }
            },
            required: ["qualified_name"]
        }
    },
    {
        name: "analyze_impact",
        description: "Identify what a change of this symbol can affect (ripple effect): from a function or method its callers, direct and indirect, including those through an interface or base method it implements or overrides (marked via_dispatch); from a class, type or file everything that depends on its file.",
        inputSchema: {
            type: "object",
            properties: {
                qualified_name: { type: "string", description: "Exact qualified_name returned by search_symbols (e.g. /abs/path/file.ts#Class.method)." },
                max_depth: { type: "number", default: 5, description: "BFS depth, at most 20" },
                use_cache: { type: "boolean", default: true },
                limit: { type: "number", default: 100, description: "Results to return, at most 1000. A note says when more match." }
            },
            required: ["qualified_name"]
        }
    },
    {
        name: "get_callers",
        description: "Get direct callers of a symbol, plus callers through an interface or base method it implements or overrides, and for a constructor whoever creates its class (marked via). Marked as_value: the function is handed over there (a callback), not called.",
        inputSchema: {
            type: "object",
            properties: {
                qualified_name: { type: "string", description: "Exact qualified_name returned by search_symbols (e.g. /abs/path/file.ts#Class.method)." },
                limit: { type: "number", default: 100, description: "Results to return, at most 1000. A note says when more match." }
            },
            required: ["qualified_name"]
        }
    },
    {
        name: "get_callees",
        description: "Get symbols called by a symbol (calls only, not what it contains or inherits).",
        inputSchema: {
            type: "object",
            properties: {
                qualified_name: { type: "string", description: "Exact qualified_name returned by search_symbols (e.g. /abs/path/file.ts#Class.method)." },
                limit: { type: "number", default: 100, description: "Results to return, at most 1000. A note says when more match." }
            },
            required: ["qualified_name"]
        }
    },
    {
        name: "get_related_tests",
        description: "Find the tests to run after changing a symbol: tests linked to it or its file (tests), tests that call it (calling_tests), the nearest tests that reach it through other functions (indirect_tests), and all their files, nearest first (test_files). possible_test_files call an interface or base method that the symbol may stand behind.",
        inputSchema: { type: "object", properties: { qualified_name: { type: "string", description: "Exact qualified_name returned by search_symbols (e.g. /abs/path/file.ts#Class.method)." } }, required: ["qualified_name"] }
    },
    {
        name: "check_architecture_violations",
        description: "Check the code against the project's declared architecture (cynapx.architecture.json). Without a declaration it says so instead of reporting violations; include_heuristic: true runs the built-in, path-and-name based layer policies.",
        inputSchema: {
            type: "object",
            properties: {
                include_heuristic: { type: "boolean", default: false, description: "With no declared architecture, run the built-in heuristic layer policies anyway (their findings are guesses, not violations of a declared rule)." },
                limit: { type: "number", default: 50, description: "Violations to return, at most 500. Declared rules come first; a note says when more match." }
            }
        }
    },
    {
        name: "get_remediation_strategy",
        description: "Get structural guidance for fixing violations.",
        inputSchema: { type: "object", properties: { violation: { type: "object" } }, required: ["violation"] }
    },
    {
        name: "propose_refactor",
        description: "Get a risk-aware refactoring proposal.",
        inputSchema: { type: "object", properties: { qualified_name: { type: "string", description: "Exact qualified_name returned by search_symbols (e.g. /abs/path/file.ts#Class.method)." } }, required: ["qualified_name"] }
    },
    {
        name: "get_risk_profile",
        description: "Calculate risk profile based on CC, churn and coupling.",
        inputSchema: { type: "object", properties: { qualified_name: { type: "string", description: "Exact qualified_name returned by search_symbols (e.g. /abs/path/file.ts#Class.method)." } }, required: ["qualified_name"] }
    },
    {
        name: "get_hotspots",
        description: "Identify technical debt hotspots via specific metrics.",
        inputSchema: {
            type: "object",
            properties: {
                metric: { type: "string", enum: ["cyclomatic", "fan_in", "fan_out", "loc"] },
                threshold: { type: "number", default: 0 },
                limit: { type: "number", default: 20, description: "Results to return, at most 200. A note says when more match." }
            },
            required: ["metric"]
        }
    },
    {
        name: "find_dead_code",
        description: "Identify unreachable or unused symbols.",
        inputSchema: { type: "object", properties: {} }
    },
    {
        name: "export_graph",
        description: "Export the dependency graph. Supports json (Mermaid summary), graphml, and dot formats.",
        inputSchema: {
            type: "object",
            properties: {
                root_qname: { type: "string" },
                max_depth: { type: "number", default: 2 },
                format: { type: "string", enum: ["json", "graphml", "dot"], default: "json" }
            }
        }
    },
    {
        name: "check_consistency",
        description: "Verify graph integrity against disk and Git.",
        inputSchema: {
            type: "object",
            properties: {
                repair: { type: "boolean", default: false },
                force: { type: "boolean", default: false }
            }
        }
    },
    {
        name: "purge_index",
        description: "Completely delete local database index. Annotations are kept and restored on the next initialize_project unless keep_annotations is false.",
        inputSchema: {
            type: "object",
            properties: {
                confirm: { type: "boolean" },
                unregister: { type: "boolean" },
                keep_annotations: { type: "boolean", description: "Keep annotations across the purge (default: true, or false with unregister)" }
            },
            required: ["confirm"]
        }
    },
    {
        name: "re_tag_project",
        description: "Re-run structural characteristic tagging.",
        inputSchema: { type: "object", properties: {} }
    },
    {
        name: "backfill_history",
        description: "Fetch and map Git commit history.",
        inputSchema: { type: "object", properties: {} }
    },
    {
        name: "discover_latent_policies",
        description: "Discover implicit architectural patterns.",
        inputSchema: {
            type: "object",
            properties: {
                threshold: { type: "number", default: 0.9 },
                min_count: { type: "number", default: 5 }
            }
        }
    },
    {
        name: "get_recent_changes",
        description: "List the latest commits, the files each changed and the symbols with lines it wrote (answers 'what changed recently'). Read from git, uncommitted edits aside.",
        inputSchema: {
            type: "object",
            properties: {
                limit: { type: "number", default: 20 },
                since_days: { type: "number" }
            }
        }
    },
    {
        name: "get_symbol_history",
        description: "Show the latest commits that changed the lines of one symbol, newest first, through edits and renames (answers 'why is this the way it is'). Read from git.",
        inputSchema: {
            type: "object",
            properties: {
                qualified_name: { type: "string", description: "Exact qualified_name returned by search_symbols (e.g. /abs/path/file.ts#Class.method)." }
            },
            required: ["qualified_name"]
        }
    },
    {
        name: "add_annotation",
        description: "Record an agent annotation (decision, gotcha, todo, or rationale) against a symbol for future context.",
        inputSchema: {
            type: "object",
            properties: {
                qualified_name: { type: "string", description: "Exact qualified_name returned by search_symbols (e.g. /abs/path/file.ts#Class.method)." },
                kind: { type: "string", enum: ["decision", "gotcha", "todo", "rationale"] },
                body: { type: "string" },
                author: { type: "string", default: "agent" }
            },
            required: ["qualified_name", "kind", "body"]
        }
    },
    {
        name: "get_annotations",
        description: "Retrieve agent annotations for a symbol, or recent annotations across the codebase if no symbol is given.",
        inputSchema: {
            type: "object",
            properties: {
                qualified_name: { type: "string", description: "Exact qualified_name returned by search_symbols (e.g. /abs/path/file.ts#Class.method)." },
                kind: { type: "string", enum: ["decision", "gotcha", "todo", "rationale"] },
                limit: { type: "number", default: 20 }
            }
        }
    },
    {
        name: "get_architecture",
        description: "Returns declared architecture intent (layers, rules, responsibilities) and drift detection showing where reality diverges from the declared design.",
        inputSchema: { type: "object", properties: {} }
    }
];

/** The tools a session of this profile offers. */
export function listTools(profile: ToolProfile = 'full') {
    return TOOL_DEFINITIONS.filter(t => isToolEnabled(t.name, profile));
}

export function registerToolHandlers(sdkServer: SdkMcpServer, deps: ToolDeps): void {
    sdkServer.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: listTools(deps.toolProfile)
    }));

    sdkServer.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
        // A-4 (Phase 14-5): emit notifications/progress only when the caller
        // opted in via `_meta.progressToken` on the originating request. The
        // SDK's request-scoped `extra.sendNotification` correlates the progress
        // notification with this request. When no token is present we pass a
        // no-op reporter so handlers can call report() unconditionally.
        //
        // M-1 (Phase 15-3) — spec tracking. The 2026-07-28 spec RC demotes Tasks
        // (SEP-1686) from core to an extension (server-directed handle returned
        // from this `tools/call` response, then `tasks/get`/`update`/`cancel`;
        // `tasks/list` removed). The progress-token opt-in used here is RETAINED
        // in the RC and is NOT deprecated, so this wiring stays compatible. Full
        // task-lifecycle adoption is DEFERRED until SDK v2 stable. See
        // src/server/tools/_progress.ts for refs (RC blog, SEP-1686, sdk#2042).
        const progressToken = request.params?._meta?.progressToken;
        const progress = createProgressReporter(
            progressToken,
            extra.sendNotification as Parameters<typeof createProgressReporter>[1]
        );
        return executeTool(request.params.name, request.params.arguments, deps, progress);
    });
}

/** Tools that answer without waiting for the project's index to be ready. */
const NO_WAIT_TOOLS = new Set(['get_setup_context']);

/**
 * How long a call waits for an index that is being built. A large project takes
 * minutes, above all after an update of Cynapx; clients give up on a call before
 * that (a Terminal after 30 s, some after 60 s) and learn nothing from it.
 */
const READY_WAIT_MS = 20_000;

const STILL_INDEXING = 'The project is still being indexed, so there is no answer yet. This is normal after an update of Cynapx or for a new project, ' +
    'and can take minutes in a large one. Read the files directly for now, or call again in a minute.';

/** Whether `ready` came in time. It goes on if not. */
async function inTime(ready: Promise<unknown>): Promise<boolean> {
    const limit = Number(process.env.CYNAPX_READY_WAIT_MS) || READY_WAIT_MS;
    let timer: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([ready.then(() => true), new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), limit); })]);
    } finally { clearTimeout(timer); }
}

const stillIndexing = () => ({ isError: true, content: [{ type: 'text', text: STILL_INDEXING }] });

/** Pause before a call that a closing Host did not take is made again. */
const HOST_CHANGE_RETRY_MS = 200;

/**
 * The initialize_project call that gives a session without a project its first
 * one. Calls sent together with it wait for it; they would find nothing.
 */
let firstProject: Promise<unknown> | undefined;

export async function executeTool(
    name: string,
    args: any,
    deps: ToolDeps,
    progress: ProgressReporter = NOOP_PROGRESS
): Promise<any> {
    if (firstProject || name !== 'initialize_project' || deps.isTerminal() || deps.workspaceManager.getAllContexts().length > 0) {
        if (firstProject && name !== 'initialize_project' && !NO_WAIT_TOOLS.has(name) && !await inTime(firstProject)) return stillIndexing();
        return runTool(name, args, deps, progress);
    }
    const call = runTool(name, args, deps, progress);
    const settled = call.catch(() => { /* the caller gets it */ }).finally(() => {
        if (firstProject === settled) firstProject = undefined;
    });
    firstProject = settled;
    return call;
}

async function runTool(
    name: string,
    args: any,
    deps: ToolDeps,
    progress: ProgressReporter = NOOP_PROGRESS
): Promise<any> {
    if (deps.toolProfile && !isToolEnabled(name, deps.toolProfile)) {
        // An explicit result instead of MethodNotFound: an agent with a cached
        // tool list (or a local model following old instructions) learns why
        // the tool is unavailable and how to enable it.
        return { isError: true, content: [{ type: 'text', text: disabledToolMessage(name, deps.toolProfile) }] };
    }
    // Name checks need no engine, so they answer before waiting on readiness;
    // otherwise an unknown name would hang until the project finished indexing.
    const handler = toolRegistry.get(name);
    if (!handler) throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
    // Setup status needs no engine and is what a client asks while waiting.
    // Waiting comes first: whether this session is a Terminal can change in it.
    if (name === 'initialize_project') await deps.waitUntilReady();
    else if (!NO_WAIT_TOOLS.has(name) && !await inTime(deps.waitUntilReady())) return stillIndexing();
    if (deps.isTerminal() && deps.getTerminalCoordinator()) {
        // A-4(2): progress is not relayed across the Host↔Terminal IPC boundary
        // (see ipc-coordinator.ts) — Terminal-forwarded tools report no progress.
        const active = deps.workspaceManager.getActiveContext();
        const projects = deps.workspaceManager.getAllContexts()
            .sort((a, b) => Number(b === active) - Number(a === active))
            .map(ctx => ctx.projectPath);
        const cwd = process.cwd();
        let result: any;
        try {
            result = await deps.getTerminalCoordinator()!.forwardExecuteTool(name, args, { cwd, projects });
        } catch (err) {
            if (!(err instanceof HostClosingError)) throw err;
            // Not started there. This session finds the next Host, or becomes it.
            await new Promise(r => setTimeout(r, HOST_CHANGE_RETRY_MS));
            return executeTool(name, args, deps, progress);
        }
        // The Host added the project; later calls of this session may see it too.
        if (name === 'initialize_project' && !result?.isError) {
            await deps.workspaceManager.mountProject(resolveProjectPath(args?.path, cwd));
        }
        return result;
    }
    try {
        return await handler.execute(args, deps, progress);
    } catch (err) {
        // H-1: the active project's engine context can briefly be incomplete
        // right after Host promotion, before startHostServices() finishes.
        // Surface this as a retryable tool error instead of crashing.
        if (err instanceof EngineNotReadyError) {
            return { isError: true, content: [{ type: 'text', text: err.message }] };
        }
        throw err;
    }
}
