# 🧠 Cynapx v4.11.0 — User Guide

> Complete how-to reference for the AI-native Code Knowledge Engine

---

[🏠 README (EN)](./README.md) | [🏠 홈 (KR)](./README_KR.md) | [📖 사용자 가이드 (KR)](./GUIDE_KR.md)

---

## Table of Contents

1. [Architecture Overview](#1-architecture-overview)
2. [Setup](#2-setup)
   - [2.1 Prerequisites](#21-prerequisites)
   - [2.2 Installation](#22-installation)
   - [2.3 Connecting to Claude Code](#23-connecting-to-claude-code)
   - [2.4 Developer Workflow (Live Source Changes)](#24-developer-workflow-live-source-changes)
   - [2.5 CLI Options](#25-cli-options)
   - [2.6 Model-Agnostic Embeddings](#26-model-agnostic-embeddings)
   - [2.7 Tool Profiles](#27-tool-profiles)
3. [Project Lifecycle](#3-project-lifecycle)
4. [MCP Tool Reference](#4-mcp-tool-reference)
   - [4.1 Setup & Lifecycle](#41-setup--lifecycle)
   - [4.2 Symbol Navigation & Semantic Search](#42-symbol-navigation--semantic-search)
   - [4.3 Temporal Context & Agent Memory](#43-temporal-context--agent-memory)
   - [4.4 Architecture Analysis](#44-architecture-analysis)
   - [4.5 Quality & Risk](#45-quality--risk)
   - [4.6 Refactoring & Export](#46-refactoring--export)
5. [Admin CLI Reference](#5-admin-cli-reference)
6. [Real-World Workflows](#6-real-world-workflows)
   - [6.1 Understanding an Unfamiliar Codebase](#61-understanding-an-unfamiliar-codebase)
   - [6.2 Pre-Change Impact Analysis](#62-pre-change-impact-analysis)
   - [6.3 Technical Debt Sprint](#63-technical-debt-sprint)
7. [Storage & Data Management](#7-storage--data-management)
8. [Supported Languages](#8-supported-languages)
9. [Extending Language Support](#9-extending-language-support)

---

## 1. Architecture Overview

```
Your Project (any of 12 supported languages)
        │
        ▼
┌──────────────────────────────────────────────────────┐
│                  Indexing Pipeline                   │
│                                                      │
│  Tree-sitter Parser   →  Symbol Extraction           │
│  TypeScript Compiler API  →  Type-Aware Edge Build   │
│  Git Service          →  Commit History Mapping      │
│  Structural Tagger    →  5-Pass Tag Propagation      │
│  Embedding Provider   →  Vector Embeddings (pluggable)│
│   (OpenAI · Ollama · Jina sidecar · Null)            │
└──────────────────────────┬───────────────────────────┘
                           │
                           ▼
              SQLite Knowledge Graph
              stored in ~/.cynapx/<project-hash>_v2.db
              ┌────────────────────────────────────┐
              │  Nodes: symbols + metrics + tags   │
              │  Edges: calls · contains · inherits│
              │         implements · overrides     │
              │         imports                    │
              └────────────────────────────────────┘
                           │
            ┌──────────────┼──────────────┐
            ▼              ▼              ▼
       MCP Server      REST API      Graph Engine
       (stdio)        (:3000)      (BFS/DFS/LRU cache)
       27 tools     Swagger UI     Impact traversal
```

### Key Concepts

**Nodes — Symbols with Metrics**

Every function, method, class, field, interface, and module is a node. Each node carries:

| Metric | Meaning |
|--------|---------|
| `loc` | Lines of code |
| `cyclomatic` (CC) | McCabe cyclomatic complexity |
| `fan_in` | Number of callers (how many things depend on this) |
| `fan_out` | Number of callees (how many things this depends on) |

**Edges — Typed Relationships**

| Edge Type | Meaning |
|-----------|---------|
| `calls` | Direct invocation |
| `dynamic_calls` | Dynamic / indirect invocation |
| `contains` | Structural containment (class → method) |
| `defines` | File-level symbol definition |
| `inherits` | Class inheritance |
| `implements` | Interface / trait implementation |
| `overrides` | Method override |
| `depends_on` | Module / file import or dependency |
| `reads` / `writes` | Field or state access |
| `tests` | Test-to-production symbol link |

**Structural Tags**

Each node is labeled during the 5-pass tagging phase with tags like `layer:api`, `layer:db`, `role:repository`, `role:service`, `domain:auth`, `trait:internal`. These tags power heuristic `check_architecture_violations` and `discover_latent_policies`.

**Confidence Tiers**

Dead code analysis (`find_dead_code`) stratifies functions and methods with `fan_in = 0` and no textual references into three tiers:

- **HIGH** — `private` symbols (declared private, Rust without `pub`, Go unexported). Very reliable; act immediately.
- **MEDIUM** — internal by convention (`_name`, `protected`). Review in context before deleting.
- **LOW** — public symbols (first 30 entries shown). Likely external API or callback; confirm before deleting.

**Zero-Pollution**

Cynapx never writes to your project directory. All persistent data lives in `~/.cynapx/`. The only exception is when `initialize_project` is called with `zero_pollution: false`, which writes a `.cynapx-config` anchor file to the project root.

---

## 2. Setup

### 2.1 Prerequisites

| Requirement | Version | Notes |
|-------------|---------|-------|
| Node.js | >= 22 | Required |
| Git | Any recent | Required for history, recent changes and churn |
| Python | 3.9+ | Optional — runs the Jina embedding sidecar, the default provider under the `full` profile (§2.7). Needs `torch` and `transformers` 4.53 or later (`pip install -r scripts/requirements-ml.txt`) |

> Cynapx is **not published to npm**. Installation is via `git clone` only.

### 2.2 Installation

```bash
# 1. Clone the repository
git clone https://github.com/Feel-o-sofa/Cynapx.git
cd Cynapx

# 2. Install dependencies
npm install

# 3. Compile TypeScript to dist/
npm run build

# Verify the build
node dist/bootstrap.js --help
```

The compiled entry point is `dist/bootstrap.js`. The admin CLI binary (`cynapx-admin`) is also available at `dist/cli/admin.js` after the build.

### 2.3 Connecting to Claude Code

Create or edit `.mcp.json` in your project's root directory (or in `~/.claude/` for global registration):

```json
{
  "mcpServers": {
    "cynapx": {
      "command": "node",
      "args": ["/absolute/path/to/Cynapx/dist/bootstrap.js", "--path", "."]
    }
  }
}
```

Replace `/absolute/path/to/Cynapx` with the actual path where you cloned the repository.

**With explicit options:**

```json
{
  "mcpServers": {
    "cynapx": {
      "command": "node",
      "args": [
        "/absolute/path/to/Cynapx/dist/bootstrap.js",
        "--path", "/absolute/path/to/your-project",
        "--api", "--api-port", "3000"
      ]
    }
  }
}
```

After saving `.mcp.json`, restart Claude Code. Cynapx appears in the MCP tools panel with 21 tools under the default `frontier` profile, or all 27 with `CYNAPX_TOOL_PROFILE=full` (§2.7).

### 2.4 Developer Workflow (Live Source Changes)

When developing Cynapx itself (or testing patches in a worktree), use `tsx` to skip the build step and pick up source changes immediately:

```json
{
  "mcpServers": {
    "cynapx": {
      "command": "npx",
      "args": ["tsx", "src/bootstrap.ts", "--path", "."],
      "cwd": "/absolute/path/to/Cynapx"
    },
    "cynapx-dev": {
      "command": "npx",
      "args": ["tsx", "src/bootstrap.ts", "--path", "."],
      "cwd": "/absolute/path/to/Cynapx/.claude/worktrees/<branch-name>"
    }
  }
}
```

`cynapx-dev` points to the worktree for the feature branch being developed. After editing source in the worktree, restart the Claude Code session — `tsx` transpiles on the fly, no `npm run build` needed. Because its `cwd` is machine-specific, register it in your local scope (`claude mcp add --scope local …`) rather than in the shared `.mcp.json`.

> `ts-node` cannot run the source tree: imports use `.js` suffixes (required for the compiled output), which ts-node's CommonJS mode does not map back to `.ts`. Use `tsx` (`npm start`, `npm run dev`).

### 2.5 CLI Options

These options are passed to `node dist/bootstrap.js` (or `npx tsx src/bootstrap.ts`):

| Option | Default | Description |
|--------|---------|-------------|
| `-p, --path <paths...>` | `cwd` | One or more project paths to analyze (space-separated) |
| `--api` | off | Start the REST API server (off by default — MCP stdio only) |
| `--api-port <number>` | `3000` | Port for the REST API and Swagger UI |
| `--bind <address>` | `127.0.0.1` | Bind address. Use `0.0.0.0` for LAN access |
| `--https` | off | Enable an ephemeral self-signed HTTPS cert for the API server |
| `--no-index` | indexing on | Skip the initial index sync on startup. An index built by an earlier version is kept as it is, with a warning. Projects added later with `initialize_project` are indexed |
| `--no-watch` | watching on | Disable the file watcher (no incremental re-index on save) |
| `--force` | off | Rebuild the index from every file, even when it looks up to date (see below) |
| `--interactive` | off | Start in interactive REPL mode instead of MCP stdio |

**When to use `--force`:** once, when the index looks wrong although the files have not changed. It parses every file first and then replaces the index in one step, so an interrupted rebuild leaves the old index in place. Do not leave it in an MCP client configuration: it takes as long as a first index on every start, and every embedding is computed again, which costs money with a paid provider. Annotations are kept. It applies to the projects given with `--path` at start, and is ignored with a warning when another Cynapx server already owns the project. If git cannot list the files, nothing is replaced and the server keeps serving the old index. `check_consistency` with `repair: true, force: true` does a similar job on a running server: it reads the folder instead of git's file list, so it also adds untracked files, and it does not change the recorded commit or version.

**Running a single tool:** name a tool after the server options to run it once and exit. The result goes to stdout and messages go to stderr; the exit code is 1 when the tool fails. Tool arguments are written as `--name value` and are read by the types in the tool's schema (JSON for arrays). A project `--path` may come before or after the tool name; other server options must come before it.

```bash
node dist/bootstrap.js --path ./app --no-watch search_symbols --query main --limit 5
node dist/bootstrap.js check_consistency --path ./app --repair --force
```

**Authentication (REST only):** the API Bearer token is read from the `KNOWLEDGE_TOOL_TOKEN` environment variable. When that variable is unset, a token is auto-generated and written to `~/.cynapx/api-token` (file mode `0600`) — it is **not** printed to stdout/stderr. Send it as `Authorization: Bearer <token>` on REST requests. The MCP server (stdio) does not use the token — it is REST-only. `GET /healthz` is always unauthenticated.

**Environment variables:** `CYNAPX_LOG_LEVEL` (`debug`\|`info`\|`warn`\|`error`\|`silent`) tunes log verbosity (logs go to stderr); `CYNAPX_LOG_PAYLOADS=1` enables redacted request-payload logging; `NODE_ENV=production` disables the Swagger UI at `/api/docs`. Embedding-provider variables are covered in [§2.6](#26-model-agnostic-embeddings).

---

### 2.6 Model-Agnostic Embeddings

Cynapx's semantic layer (vector search, `find_similar_symbols`, and the optional `semantic: true` mode of `search_symbols`) is **pluggable**. The embedding provider is chosen at runtime so Cynapx can serve any AI agent model — Claude, ChatGPT Codex, local LLMs, and future models — without vendor lock-in. If no provider is configured, embeddings are off under the default `frontier` profile; under `full` the Jina code-embeddings sidecar is used (§2.7).

**Provider selection via environment variables:**

| Env var | Purpose | Example |
|---------|---------|---------|
| `CYNAPX_EMBED_PROVIDER` | `openai` \| `ollama` \| `jina-sidecar` \| `null` | `openai` |
| `CYNAPX_EMBED_MODEL` | Model name for the chosen provider | `text-embedding-3-small` |
| `CYNAPX_EMBED_API_KEY` | API key (OpenAI-compatible providers) | `sk-...` |
| `CYNAPX_EMBED_ENDPOINT` | Base URL override (Azure / vLLM / LM Studio / self-hosted) | `https://api.openai.com` |
| `CYNAPX_EMBED_DIMENSIONS` | Embedding dimensionality | `1536` |
| `CYNAPX_EMBED_SEND_SOURCE` | `1` sends code bodies (up to 1000 chars per symbol) to a **remote** provider (OpenAI-compatible always; Ollama unless its endpoint is `localhost` / `127.x` / `[::1]`). Unset: only names, signatures and docstrings are sent | `1` |
| `CYNAPX_EMBED_ALLOW_HTTP` | `1` allows a plain `http://` endpoint on another host. Unset: such an endpoint is refused (code and the API key would travel unencrypted), embeddings stay off and search uses keywords. `https://` and `http://localhost` / `127.x` / `[::1]` always work | `1` |
| `CYNAPX_EMBED_TIMEOUT_MS` | Timeout per embedding request, for OpenAI-compatible and Ollama providers. Default `30000` (30 s) | `60000` |

**Supported providers:**

| Provider | Transport | Default model | Notes |
|----------|-----------|---------------|-------|
| `openai` | native `fetch` → `/v1/embeddings` | `text-embedding-3-small` (1536) | Compatible with OpenAI, Azure OpenAI, vLLM, LM Studio |
| `ollama` | native `fetch` → `localhost:11434/api/embed` | `nomic-embed-text` (768) | Fully local |
| `jina-sidecar` | Python sidecar | `jina-code-embeddings` (896) | Default under `full`. Runs `scripts/cynapx_embedder.py`, which ships with Cynapx, under `python3` or `python`. Needs `torch` and `transformers` 4.53 or later: `pip install -r scripts/requirements-ml.txt` in the Cynapx folder. The model (`jinaai/jina-code-embeddings-0.5b`, at a pinned revision, last-token pooling with `nl2code` instructions) is downloaded from Hugging Face on the first start. Without Python or these packages search stays keyword-only; the Docker image has Python but not the packages. |
| `null` | — | — | Disables semantic features; default under `frontier` |

**Per project.** The provider is chosen per server process from these variables — set them in each project's MCP server `env` block to use different providers per project.

**Query-time pass-through.** Agents that already compute embeddings with their own model can pass a pre-computed `query_embedding` array to `search_symbols`. The server skips re-embedding and searches directly with the supplied vector — it must come from the same model and method the index was embedded with (the server adds no instruction prefix to it). Supplying a vector enables semantic search even without `semantic: true`.

> **Re-indexing after a provider or model change.** Stored embeddings record the model/method name (`embedding_metadata.model_name`) and dimension. When you switch providers, models, pooling methods, or dimensions, restart the server and Cynapx automatically recreates the vector table on dimension mismatch and re-embeds stale vectors in the background — no `purge_index` required.

### 2.7 Tool Profiles

Cynapx complements AI agents rather than competing with them. It concentrates on what an agent cannot do on its own: cross-session memory (`add_annotation`), symbol history, declared-architecture checks, reverse call relationships (`get_callers`, `analyze_impact`) and deterministic metrics. `CYNAPX_TOOL_PROFILE` selects the toolset for a server process:

| Profile | Tools served | Embeddings without `CYNAPX_EMBED_PROVIDER` | Intended for |
|---------|--------------|--------------------------------------------|--------------|
| `frontier` (default) | 21 | Off | Frontier-class agents (Claude, Codex, …) |
| `full` | 27 | Jina sidecar | Smaller local models |

Under `frontier` these tools are hidden — not removed — and marked † in §4: `find_similar_symbols`, `propose_refactor`, `discover_latent_policies`, `export_graph`, `re_tag_project`, `get_remediation_strategy` (plus the `find-similar` prompt). Their code and tests stay intact.

- Calling a hidden tool returns an error result that explains how to enable it, so a client with a cached tool list is never left guessing.
- `search_symbols` with `semantic: true` or `query_embedding` answers from the keyword index and appends a one-line notice when embeddings are off.
- The operator instructions sent at connect time describe only the tools the profile serves.

The profile is resolved once per process, because MCP clients fetch the tool list at connect time. Set it in the `env` block of the server entry:

```json
{
  "mcpServers": {
    "cynapx": {
      "command": "node",
      "args": ["/absolute/path/to/Cynapx/dist/bootstrap.js", "--path", "."],
      "env": { "CYNAPX_TOOL_PROFILE": "full" }
    }
  }
}
```

Unknown values fall back to `frontier` with a warning on stderr.

---

## 3. Project Lifecycle

```
┌─────────────────────────────────────────────────────────────────┐
│  First time for a project                                       │
│                                                                 │
│  1. initialize_project  →  parse, extract symbols, build graph  │
│  2. backfill_history    →  attach Git commits to symbols        │
│  3. re_tag_project      →  run 5-pass structural tagging        │
│                                                                 │
│  Ongoing (automatic)                                            │
│                                                                 │
│  File watcher  →  incremental re-index on every save           │
│                                                                 │
│  Maintenance                                                    │
│                                                                 │
│  4. check_consistency  →  detect & optionally repair drift      │
│  5. purge_index        →  wipe index, start fresh               │
└─────────────────────────────────────────────────────────────────┘
```

**When to call each step:**

| Step | When |
|------|------|
| `initialize_project` | First time you work with a project, or after `purge_index` |
| `backfill_history` | Fills in the latest commits of files indexed without a history (shown by `get_symbol_details`) |
| `re_tag_project` | After upgrading Cynapx, or after manually editing structural tag rules |
| `check_consistency` | Before a major analysis session; use `repair: true` if drift is detected |
| `purge_index` | When you want a clean slate — e.g., after a major rename or restructuring |

The **file watcher** runs continuously after `initialize_project`. It monitors the project directory for changes and triggers incremental re-indexing automatically. You do not need to call `initialize_project` again on every session start — Cynapx loads the persisted SQLite database from `~/.cynapx/`.

---

## 4. MCP Tool Reference

> **Session startup:** always call `get_setup_context` first to confirm the project is indexed. If `status` is `"INITIALIZATION_REQUIRED"`, run `initialize_project` before any other tool.

---

### 4.1 Setup & Lifecycle

---

#### `get_setup_context`

Check whether the current project is indexed and get a registry overview.

**Parameters:** none

**Returns:**

| Field | Type | Description |
|-------|------|-------------|
| `status` | string | `"ALREADY_INITIALIZED"` or `"INITIALIZATION_REQUIRED"` |
| `current_path` | string | Absolute path Cynapx is pointed at |
| `registered_projects` | array | All projects in the global registry |
| `embeddings` | string | `"enabled"` or `"disabled"` |
| `disk_usage_mb` | number | Total MB used by `~/.cynapx/` |
| `disk_warning` | string | Present only when `disk_usage_mb >= 1024` |

**Example call:**

```
Tool: get_setup_context
(no parameters)
```

**Example output:**

```
Status: ALREADY_INITIALIZED
Current path: /home/user/my-project
Disk usage: 142 MB

Registered projects (3):
  • my-project       /home/user/my-project        nodes: 4821  edges: 18302
  • api-service      /home/user/api-service        nodes: 2104  edges: 7891
  • legacy-monolith  /home/user/legacy-monolith    nodes: 9340  edges: 41200
```

---

#### `get_project_overview`

Return a token-efficient, whole-project briefing — the fastest way for an agent to bootstrap context on an unfamiliar codebase. Summarizes scale, language mix, the busiest modules, and top symbols by `fan_in` without dumping the full graph.

**Parameters:**

| Name | Type | Default | Description |
|------|------|---------|-------------|
| `include_clusters` | boolean | `true` | Include the architectural cluster breakdown in the briefing |

**Returns:** Formatted text briefing — purpose, tech stack, architecture shape, entry points, hotspots, and documentation headers.

**Example call:**

```
Tool: get_project_overview
include_clusters: true
```

**Example output:**

```
Project: my-project  (4,821 symbols · 18,302 edges)
Languages: TypeScript 78% · Python 14% · Go 8%

Most-depended-upon symbols (by fan_in):
  1. Logger.log              fan_in: 142
  2. Database.query          fan_in:  97
  3. UserService.authenticate fan_in: 41

Busiest modules:
  • src/db/database.ts        symbols: 38
  • src/server/api-server.ts  symbols: 31
```

---

#### `initialize_project`

Parse a project and build the SQLite knowledge graph. Safe to call on an already-indexed project — it performs an incremental update rather than a full rebuild.

**Parameters:**

| Name | Type | Default | Description |
|------|------|---------|-------------|
| `mode` | `"current"` \| `"existing"` \| `"custom"` | required | `current` = use the path Cynapx was launched with; `existing` = re-index a project already in the registry; `custom` = specify an arbitrary path |
| `path` | string | — | Absolute path to the project. Required when `mode` is `"custom"` |
| `zero_pollution` | boolean | `true` | When `false`, writes a `.cynapx-config` anchor file to the project root |

**Returns:** Success message with total node and edge counts.

**Example call:**

```
Tool: initialize_project
mode: "custom"
path: "/home/user/my-project"
zero_pollution: true
```

**Example output:**

```
Project initialized: my-project
Path: /home/user/my-project
Nodes indexed: 4,821
Edges built:  18,302
Duration: 8.3s
```

---

#### `purge_index`

Delete the SQLite knowledge graph for the current project. Annotations are kept: they are set aside beside the database (under `~/.cynapx`, never in the project) and restored when the project is initialized again.

> **Warning:** The index itself is not recoverable. Run `initialize_project` again to rebuild it.

**Parameters:**

| Name | Type | Default | Description |
|------|------|---------|-------------|
| `confirm` | boolean | required | Must be `true` — safety gate to prevent accidental deletion |
| `unregister` | boolean | `false` | Also remove the project from `registry.json` |
| `keep_annotations` | boolean | `true` (`false` with `unregister`) | Keep annotations across the purge |

**Example call:**

```
Tool: purge_index
confirm: true
```

**Example output:**

```
Project index purged successfully. Server in PENDING mode. 3 annotation(s) were kept and return when the project is initialized again.
```

---

#### `re_tag_project`

> † **`full` profile only** — hidden under the default `frontier` profile ([§2.7](#27-tool-profiles)).

Re-run the full 5-pass structural tagging algorithm over every indexed node. This re-derives all `layer:*`, `role:*`, `domain:*`, and `trait:*` tags from the current graph topology.

**Parameters:** none

**Returns:** Count of re-tagged nodes.

**Example call:**

```
Tool: re_tag_project
(no parameters)
```

**Example output:**

```
Re-tagging complete.
Nodes re-tagged: 4,821
Pass breakdown:
  Pass 1 (layer inference):   2,341 nodes updated
  Pass 2 (role assignment):   1,204 nodes updated
  Pass 3 (domain grouping):     891 nodes updated
  Pass 4 (trait detection):     312 nodes updated
  Pass 5 (propagation):          73 nodes updated
Duration: 2.1s
```

---

#### `backfill_history`

Walk the Git log for all indexed files and store the latest commits of each file, at most 5. `get_symbol_details` shows them. `get_symbol_history`, `get_recent_changes` and `get_risk_profile` ask git themselves and use them only without a repository.

**Parameters:** none

**Returns:** Count of history entries added.

**Example call:**

```
Tool: backfill_history
(no parameters)
```

**Example output:**

```
Git history backfilled.
Commits scanned: 1,842
Symbol-commit mappings added: 23,409
Churn metrics now available for: 3,201 symbols
Duration: 14.7s
```

---

### 4.2 Symbol Navigation & Semantic Search

---

#### `search_symbols`

Search the knowledge graph for symbols by name or description. Supports exact prefix matching (default), vector similarity search when an embedding provider is configured, and **query-time vector pass-through** for model-agnostic queries.

**Parameters:**

| Name | Type | Default | Description |
|------|------|---------|-------------|
| `query` | string | required | Search term — matched against qualified names and descriptions |
| `symbol_type` | string | — | Filter by type: `file`, `module`, `class`, `interface`, `method`, `function`, `field`, `test`, `package`, `config_key`, `section` |
| `limit` | number | `10` | Maximum number of results to return (clamped to `1`–`200`) |
| `semantic` | boolean | `false` | Enable vector similarity search (requires a configured embedding provider) |
| `query_embedding` | number[] | — | Pre-computed query vector. When supplied, the server skips re-embedding and searches with this vector directly — enables semantic search even without `semantic: true`. See [2.6](#26-model-agnostic-embeddings) |

**Returns:** Array of `{ qname, type, file, signature, docstring_snippet, tags, fan_in, score }`. The `score` field exposes hybrid (RRF) or positional relevance so agents can rank and filter.

**Example call:**

```
Tool: search_symbols
query: "authenticate"
symbol_type: "method"
limit: 5
semantic: false
```

**Example output:**

```
Found 3 results for "authenticate" (type: method):

1. UserService.authenticate
   Type: method | File: src/services/UserService.ts:42
   Tags: layer:service, role:auth, domain:identity

2. OAuthProvider.authenticate
   Type: method | File: src/auth/OAuthProvider.ts:88
   Tags: layer:service, domain:identity

3. BasicAuthMiddleware.authenticate
   Type: method | File: src/middleware/BasicAuth.ts:15
   Tags: layer:api, role:middleware
```

---

#### `find_similar_symbols`

> † **`full` profile only** — hidden under the default `frontier` profile ([§2.7](#27-tool-profiles)).

Find symbols that are **semantically similar** to a given symbol via K-nearest-neighbor search over stored embeddings. Useful for duplicate detection, surfacing repeated patterns, and finding refactoring candidates. The query symbol itself is excluded from results.

**Parameters:**

| Name | Type | Default | Description |
|------|------|---------|-------------|
| `qualified_name` | string | required | The symbol to find neighbors for — must already be indexed and embedded |
| `limit` | number | `10` | Maximum number of similar symbols to return |

**Returns:** Array of `{ qname, type, file, signature, docstring_snippet, tags, fan_in, score }`, sorted by descending similarity. `score` is normalized as `1 / (1 + distance)` (1.0 = identical, → 0 as distance grows).

> Requires a configured embedding provider and embeddings generated at index time. If the symbol has no stored embedding, an empty result is returned.

**Example call:**

```
Tool: find_similar_symbols
qualified_name: "UserService.authenticate"
limit: 5
```

**Example output:**

```
Symbols similar to UserService.authenticate (4):

1. AdminService.authenticate    score: 0.91  src/services/AdminService.ts:51
2. OAuthProvider.authenticate   score: 0.84  src/auth/OAuthProvider.ts:88
3. LegacyAuth.verifyUser        score: 0.77  src/legacy/LegacyAuth.ts:203
4. ApiKeyValidator.validate     score: 0.69  src/auth/ApiKeyValidator.ts:34
```

---

#### `get_symbol_details`

Retrieve the full profile of a symbol: signature, location, structural tags, recent Git commits, complexity metrics, and source code snippet.

**Parameters:**

| Name | Type | Default | Description |
|------|------|---------|-------------|
| `qualified_name` | string | required | Fully qualified symbol name (e.g. `UserService.authenticate`) |
| `include_source` | boolean | `true` | Include the source code snippet (truncated at 100 lines) |
| `summary_only` | boolean | `false` | Return only metrics — skip source and commit history |

**Returns:** Formatted text block.

**Example call:**

```
Tool: get_symbol_details
qualified_name: "UserService.authenticate"
include_source: true
summary_only: false
```

**Example output:**

```
Symbol: UserService.authenticate
Type:   method
File:   src/services/UserService.ts  (line 42)
Tags:   layer:service · role:auth · domain:identity · trait:internal

Metrics:
  LOC:         38
  Cyclomatic:   7
  Fan-in:       4  (callers)
  Fan-out:      6  (callees)

Recent commits (last 3):
  a1b2c3d  2026-04-10  "fix: token expiry edge case in authenticate"
  d4e5f6a  2026-03-28  "refactor: extract TokenValidator from authenticate"
  b7c8d9e  2026-03-01  "feat: add MFA support to authenticate"

Source (lines 42–80):
  async authenticate(credentials: Credentials): Promise<AuthResult> {
    const user = await this.userRepo.findByEmail(credentials.email);
    if (!user) throw new UnauthorizedError('User not found');
    ...
  }
```

---

#### `get_callers`

List the symbols that call a given symbol (one hop of incoming edges). For a method that implements or overrides an interface, trait or base-class method, callers through that declaration are included too, marked with `via`: a call `r.save()` on a `Repo` may run `FileRepo.save`.

**Parameters:**

| Name | Type | Default | Description |
|------|------|---------|-------------|
| `qualified_name` | string | required | The symbol whose callers you want |
| `limit` | number | `100` | Maximum number of callers to return (at most `1000`); a note reports the total when more match |

**Returns:** JSON array of `{ qname, line, via? }`. `line` is the call site; `via` names the interface or base method a dispatch caller calls.

**Example call:**

```
Tool: get_callers
qualified_name: "/repo/src/file-repo.ts#FileRepo.save"
```

**Example output:**

```json
[
  { "qname": "/repo/src/backup.ts#Backup.run", "line": 18 },
  { "qname": "/repo/src/store.ts#persist", "line": 10, "via": "/repo/src/repo.ts#Repo.save" }
]
```

---

#### `get_callees`

List all symbols directly called by a given symbol (one hop of outgoing `calls` edges).

**Parameters:**

| Name | Type | Default | Description |
|------|------|---------|-------------|
| `qualified_name` | string | required | The symbol whose callees you want |
| `limit` | number | `100` | Maximum number of callees to return (at most `1000`); a note reports the total when more match |

**Returns:** JSON array of `{ qname, line }`.

**Example call:**

```
Tool: get_callees
qualified_name: "UserService.authenticate"
```

**Example output:**

```
Callees of UserService.authenticate (6):

1. UserRepository.findByEmail     src/repositories/UserRepository.ts:18
2. PasswordHasher.verify          src/crypto/PasswordHasher.ts:35
3. TokenValidator.validate        src/auth/TokenValidator.ts:12
4. MfaService.check               src/auth/MfaService.ts:44
5. AuditLogger.logAuthAttempt     src/audit/AuditLogger.ts:67
6. EventBus.emit                  src/events/EventBus.ts:22
```

---

#### `get_related_tests`

Find the tests to run after changing a symbol.

**Parameters:**

| Name | Type | Description |
|------|------|-------------|
| `qualified_name` | string | The production symbol to look up |

**Returns:** a JSON object:

| Field | Meaning |
|-------|---------|
| `tests` | Tests linked to the symbol or its file (a `tests` edge: `foo.test.ts` for `foo.ts`) |
| `calling_tests` | Tests that call the symbol themselves, at most 30; `calling_tests_total` says when there are more |
| `indirect_tests` | The nearest 30 tests that reach it through other functions, up to 8 calls away: `through` is what the test calls, `distance` the number of calls. `indirect_tests_total` says when there are more |
| `test_files` | The files of all of them, nearest first |
| `possible_test_files` | Only when there are any: files of tests that call an interface or base method (`through_interface`) on the way. Which implementation runs there is not known |
| `specs` | Titles and assertions of the `it()` / `test()` blocks linked to the symbol |

Calls that the index cannot see (names built at runtime, a function called from a table) are not followed, so an empty answer is not proof that nothing tests the symbol.

**Example call:**

```
Tool: get_related_tests
qualified_name: "c:/app/services/ocr.py#ocrservice._load_model"
```

**Example output:**

```json
{
  "tests": [],
  "calling_tests": [],
  "indirect_tests": [
    {
      "test": "c:/app/tests/test_ocr.py#test_recognize_manga",
      "distance": 2,
      "through": "c:/app/services/ocr.py#ocrservice.recognize"
    }
  ],
  "test_files": ["C:\\app\\tests\\test_ocr.py"],
  "specs": []
}
```

---

### 4.3 Temporal Context & Agent Memory

These tools answer *"what changed recently"* and *"why does this exist"*, and let agents write durable notes back into the knowledge graph so future sessions inherit hard-won context.

---

#### `get_recent_changes`

List recent commits across the codebase and which symbols/files each one changed — answers *"what changed recently?"*. Use it to orient at the start of a session or to scope a review.

Read from git when asked, so it needs a Git repository but not `backfill_history`. Under each file stand the symbols that still have lines the commit wrote; what was deleted or rewritten since is not shown.

**Parameters:**

| Name | Type | Default | Description |
|------|------|---------|-------------|
| `limit` | number | `20` | Maximum number of commits to return (at most `50`) |
| `since_days` | number | — | Only include commits from the last N days |

**Returns:** Recent commits, each with the symbols/files it touched, newest first.

**Example call:**

```
Tool: get_recent_changes
limit: 10
since_days: 7
```

**Example output:**

```
## Recent Changes
Under a file: the symbols that have lines the commit wrote. What was deleted or written again since is not shown.

### [a1b2c3d] "fix: token expiry edge case" — Jane Dev (2026-06-18)
- `c:/app/src/user-service.ts` (file)
  - `#userservice.authenticate` (method)
```

---

#### `get_symbol_history`

Return the latest 10 commits that changed a single symbol with an intent summary, newest first. Answers *"why does this exist / why is it shaped this way?"*

Read from git when asked (`git log -L`): only commits that changed the lines of the symbol, through edits and renames. Without a repository the answer falls back to the commits of the file and says so.

**Parameters:**

| Name | Type | Default | Description |
|------|------|---------|-------------|
| `qualified_name` | string | required | The symbol whose history you want |

**Returns:** The symbol's commit history (commit, date, author, message) with an intent summary, newest first.

**Example call:**

```
Tool: get_symbol_history
qualified_name: "UserService.authenticate"
```

**Example output:**

```
## History: `c:/app/src/user-service.ts#userservice.authenticate`

- **[a1b2c3d]** "fix: token expiry edge case" — Jane Dev (2026-06-18T10:02:11+09:00)
- **[b7c8d9e]** "feat: add MFA support" — Sam Lead (2026-03-01T17:40:03+09:00)

**Intent summary**: 2 commits changed these lines. Most recent change: "fix: token expiry edge case".
```

---

#### `add_annotation`

Persist an agent-authored note onto a symbol. Annotations survive across sessions and models — they are how the knowledge base *learns* from the agents that use it.

**Parameters:**

| Name | Type | Default | Description |
|------|------|---------|-------------|
| `qualified_name` | string | required | The symbol to annotate |
| `kind` | `"decision"` \| `"gotcha"` \| `"todo"` \| `"rationale"` | required | The category of note |
| `body` | string | required | The annotation text |
| `author` | string | `"agent"` | Who authored the note |

**Returns:** Confirmation with the stored annotation ID.

**Example call:**

```
Tool: add_annotation
qualified_name: "UserService.authenticate"
kind: "gotcha"
body: "Token TTL is read from env at call time, not cached — changing AUTH_TTL takes effect immediately."
```

---

#### `get_annotations`

Retrieve agent annotations for a symbol — or the most recent annotations across the whole codebase when no symbol is given.

**Parameters:**

| Name | Type | Default | Description |
|------|------|---------|-------------|
| `qualified_name` | string | — | The symbol whose annotations you want. Omit to list recent annotations across the codebase |
| `kind` | `"decision"` \| `"gotcha"` \| `"todo"` \| `"rationale"` | — | Optional filter by annotation category |
| `limit` | number | `20` | Maximum number of annotations to return (at most `100`) |

**Returns:** Formatted Markdown text listing matching annotations (`kind`, `author`, date, `body`, and `node_qname` when no symbol is specified).

**Example output:**

```
Annotations for UserService.authenticate (2):

[gotcha]    Token TTL is read from env at call time, not cached.
[decision]  MFA enforced here rather than in the controller so CLI clients are covered too.
```

---

### 4.4 Architecture Analysis

---

#### `get_architecture`

Report the project's **declared architecture intent** (from `cynapx.architecture.json`) alongside a **drift report** comparing it against the real graph — which intended layers/dependencies exist, and which actual edges violate the declared design.

**Parameters:** none

**Returns:** Formatted text — declared layers/rules, satisfied intents, and detected drift.

The file is read whenever the tool runs, so an edit needs no restart; one that cannot be read is an error. A layer's `pathPattern` is a regular expression (`^src/api/`) or a glob (`src/api/**`), matched against the path relative to the project root, with `/` on Windows too. A rule's `from` and `to` name layers, or folders where no layer has that name. A rule is `violated`, `healthy`, or `unmatched` when no indexed file belongs to one of its sides, so that nothing was checked.

**Example call:**

```
Tool: get_architecture
(no parameters)
```

**Example output:**

```
Declared architecture (cynapx.architecture.json):
  Layers: api → service → db   (downward-only)

Drift detected (1):
  ✗ db/Database.ts imports service/UserService.ts  (upward dependency)
```

---

#### `check_architecture_violations`

Check the code against the project's **declared** architecture (`cynapx.architecture.json`, see `get_architecture`; the older `arch-rules.json` also counts).

Without a declaration there is nothing to violate, so the tool says that first instead of reporting violations: `{ "declared": false, "status": "NO_DECLARED_ARCHITECTURE", "message": … }` (since 4.10.0). The built-in policies, which infer `layer:*`, `role:*` and `domain:*` from paths and names, still run on request with `include_heuristic: true`; their findings are marked `"heuristic": true` because they are guesses, not violations of a declared rule.

**Parameters:**

| Name | Type | Default | Description |
|------|------|---------|-------------|
| `include_heuristic` | boolean | `false` | With no declared architecture, run the built-in heuristic policies anyway |
| `limit` | number | `50` | Maximum number of violations to return (at most `500`); declared violations come first and a note gives per-policy counts when more match |

**Returns:** `{ declared, violations, customRulesLoaded }` (plus `heuristic`, `note` for a heuristic run; `unmatchedRules` for rules that no indexed file can break; `loadErrors` when one of the two files cannot be read), where `violations` is an array of violation objects.

| Field | Type | Description |
|-------|------|-------------|
| `policyId` | string | Policy or rule ID (e.g. `"custom:<rule>"`, `"layer-hierarchy"`, `"circular-dependency"`, `"domain-isolation"`) |
| `source` | object | Compact node summary `{ qualified_name, symbol_type, file_path, start_line, tags, cyclomatic, loc }` |
| `target` | object | Compact node summary of the target symbol |
| `edge` | object | Dependency edge `{ from_id, to_id, edge_type, dynamic, call_site_line? }` |
| `description` | string | Human-readable violation description |
| `rationale` | string | Optional rationale from the matched declared rule |

**Example call:**

```
Tool: check_architecture_violations
(no parameters)
```

**Example output:**

```
Architecture violations found: 3

[1] layer_violation
    Source: UserRepository.sendWelcomeEmail  (layer:db)
    Target: EmailService.send               (layer:service)
    Message: db layer symbol calls service layer symbol — lower layer must not depend on higher layer

[2] circular_dependency
    Source: OrderService.create             (layer:service)
    Target: OrderService.create             (layer:service)
    Path:   OrderService.create → InventoryService.reserve → OrderService.confirm → OrderService.create
    Message: Circular dependency cycle detected (length 3)

[3] domain_violation
    Source: PaymentGateway.charge           (domain:billing)
    Target: UserService.getProfile          (domain:identity)
    Message: Cross-domain direct call without an anti-corruption layer
```

---

#### `get_remediation_strategy`

> † **`full` profile only** — hidden under the default `frontier` profile ([§2.7](#27-tool-profiles)).

Get a concrete refactoring plan to fix a specific architecture violation.

**Parameters:**

| Name | Type | Description |
|------|------|-------------|
| `violation` | object | A violation object returned by `check_architecture_violations` |

**Returns:** `{ strategy, rationale, steps[] }`

**Example call:**

```
Tool: get_remediation_strategy
violation: {
  "policyId": "layer-hierarchy",
  "source": { "qualified_name": "/repo/src/data/UserRepository.ts#UserRepository.sendWelcomeEmail", "tags": ["layer:data"] },
  "target": { "qualified_name": "/repo/src/api/EmailService.ts#EmailService.send", "tags": ["layer:api"] },
  "description": "Illegal relationship: layer:data -> layer:api"
}
```

**Example output:**

```
Strategy: Extract and invert dependency via domain event

Steps:
  1. Remove the direct call to EmailService.send from UserRepository.sendWelcomeEmail
  2. Emit a UserCreated domain event from UserRepository instead
  3. Create an EmailNotificationHandler in the service layer that subscribes to UserCreated
  4. Register EmailNotificationHandler with the EventBus

Effort: Medium (estimated 2–4 hours)
Risk:   Low — no public API changes; event-driven decoupling is reversible
```

---

#### `discover_latent_policies`

> † **`full` profile only** — hidden under the default `frontier` profile ([§2.7](#27-tool-profiles)).

Analyze the graph to surface implicit architectural conventions — patterns that exist in practice but have never been formally declared.

**Parameters:**

| Name | Type | Default | Description |
|------|------|---------|-------------|
| `threshold` | number | `0.9` | Minimum consistency ratio (0.0–1.0) for a pattern to be reported |
| `min_count` | number | `5` | Minimum occurrences before treating a pattern as a policy |

**Returns:** JSON array of `{ fromTag, toTag, occurrence, probability, description }`.

**Example call:**

```
Tool: discover_latent_policies
threshold: 0.85
min_count: 5
```

**Example output:**

```
Latent policies discovered (2):

[POL-001] confidence: 0.94
  Description: All layer:db symbols that call external systems do so exclusively via
               symbols tagged role:gateway — no direct HTTP calls from db layer.
  Examples:
    • UserRepository → HttpGateway.get (not HttpClient.fetch)
    • OrderRepository → HttpGateway.post
    • ProductRepository → HttpGateway.put
    (+ 8 more)

[POL-002] confidence: 0.88
  Description: Every domain:auth symbol exposes at most one public method.
  Examples:
    • TokenValidator (1 public method: validate)
    • MfaService (1 public method: check)
    • SessionManager (1 public method: refresh)
    (+ 3 more)
```

---

### 4.5 Quality & Risk

---

#### `find_dead_code`

Find functions and methods that nothing in the indexed codebase calls (`fan_in = 0`) and whose name is not referenced anywhere else either, split into confidence tiers.

**Parameters:** none

**Returns:** Summary counts per tier, the full HIGH and MEDIUM lists, the first 30 LOW entries, and counts of what was not analyzed or was set aside.

| Tier | Criteria | Recommended Action |
|------|----------|--------------------|
| **HIGH** | `private` (declared, Rust without `pub`, Go unexported) | Delete or document why it exists |
| **MEDIUM** | Not private, but internal by convention (`_name`, `protected`) | Review in context before deleting |
| **LOW** | Public | May be external API or a registered callback — confirm before deleting |

What is **not** judged, because call fan-in cannot show it unused:

- **Data assets and non-callables** — JSON / YAML keys, Markdown sections, fields, imports, types. The output reports how many were left out.
- **Code called implicitly** — constructors, `__dunder__` methods, `init` / `main`, decorated or annotated definitions (`@app.route`, `@property`, `@Override`), overrides in types that inherit or implement, local functions, and code in test files.
- **Functions referenced by name** — a candidate whose name occurs anywhere in the project besides its definition (a callback, a bare decorator, an alias, a config entry) is set aside and counted, not listed.

> **Note:** Names built at runtime (e.g. `getattr(obj, 'handle_' + kind)`) cannot be seen statically, so verify before deleting.

**Example call:**

```
Tool: find_dead_code
(no parameters)
```

**Example output:**

```
Found 2 functions and methods that nothing calls or names:
- HIGH confidence (private): 0
- MEDIUM confidence (internal by convention, e.g. _name or protected): 1
- LOW confidence (public; may be external API or a registered callback): 1

Analyzed 15 functions and methods | Share without callers: 13.33%
Not analyzed: 31 other symbols (data assets such as JSON/YAML keys and Markdown sections, fields, imports, types) — call fan-in cannot show them unused.
Set aside: 2 more have no callers but their name occurs elsewhere in the project (callbacks, decorators, aliases, config entries, dynamic dispatch).
Excluded as called implicitly: constructors, __dunder__ methods, init/main, decorated or annotated definitions, overrides, local functions, test files. Names built at runtime (e.g. getattr(obj, 'handle_' + kind)) cannot be seen, so verify before deleting.

MEDIUM confidence:
  - /home/user/app/app/palette_parser.py#_unused_helper [function] (/home/user/app/app/palette_parser.py:10)

LOW confidence (1 of 1 shown):
  - /home/user/app/app/palette_parser.py#remove_background_ai_torch [function] (/home/user/app/app/palette_parser.py:14)
```

---

#### `get_hotspots`

Rank the top symbols by a chosen complexity or coupling metric.

**Parameters:**

| Name | Type | Default | Description |
|------|------|---------|-------------|
| `metric` | string | required | One of: `cyclomatic`, `fan_in`, `fan_out`, `loc` |
| `threshold` | number | `0` | Only include symbols with a metric value above this threshold |
| `limit` | number | `20` | Maximum number of symbols to return (at most `200`) |

**Returns:** Top `limit` symbols sorted descending by the chosen metric.

**Example call:**

```
Tool: get_hotspots
metric: "cyclomatic"
threshold: 10
```

**Example output:**

```
Top hotspots by cyclomatic complexity (threshold: 10):

Rank  Symbol                              CC   LOC  Fan-in  File
───────────────────────────────────────────────────────────────────────────
 1    OrderService.processCheckout        34   212     8    src/services/OrderService.ts:88
 2    ReportGenerator.buildSummary        28   178     3    src/reports/ReportGenerator.ts:44
 3    RulesEngine.evaluate                24   156    12    src/rules/RulesEngine.ts:201
 4    MigrationRunner.run                 19   134     1    src/db/MigrationRunner.ts:67
 5    PaymentGateway.charge               17    98     5    src/gateway/PaymentGateway.ts:33
(+ 15 more above threshold 10)
```

---

#### `get_risk_profile`

Calculate a composite risk score for a symbol, combining cyclomatic complexity, Git churn frequency, and structural coupling.

**Parameters:**

| Name | Type | Description |
|------|------|-------------|
| `qualified_name` | string | Symbol to profile |

**Returns:** `{ symbol, score, level, factors[] }` where `level` is `"LOW" | "MEDIUM" | "HIGH" | "CRITICAL"` and each factor has `{ metric, value, impact }`. Churn is the number of commits that changed the lines of the symbol, read from git; without a repository it is that of its file in the index (`counted` says which).

**Example call:**

```
Tool: get_risk_profile
qualified_name: "OrderService.processCheckout"
```

**Example output:**

```json
{
  "symbol": "c:/app/src/order-service.ts#orderservice.processcheckout",
  "score": 0.63,
  "level": "HIGH",
  "factors": [
    { "metric": "Git Churn", "value": 14, "impact": 0.28, "counted": "commits that changed the symbol, at most 20" },
    { "metric": "Complexity", "value": 34, "impact": 0.3 },
    { "metric": "Coupling (Fan-in)", "value": 8, "impact": 0.05 }
  ]
}
```

---

#### `analyze_impact`

BFS traversal of incoming edges to enumerate every symbol that depends (directly or transitively) on a given symbol — the "ripple effect" of a change. From a method that implements or overrides an interface, trait or base-class method, the traversal also follows callers of that declaration, since they may run this code; those results carry `via_dispatch: true`.

**Parameters:**

| Name | Type | Default | Description |
|------|------|---------|-------------|
| `qualified_name` | string | required | The symbol you plan to change |
| `max_depth` | number | `5` | BFS depth limit, at most 20 (higher = broader but slower) |
| `use_cache` | boolean | `true` | Use cached traversal results for repeat queries |
| `limit` | number | `100` | Maximum number of impacted symbols to return (at most `1000`), ordered nearest first then by `fan_in`; a note reports the total when more match |

**Returns:** JSON array of `{ node, distance, impact_path, via_dispatch? }` in BFS order (nearest first). A dispatch step adds no distance.

**Example call:**

```
Tool: analyze_impact
qualified_name: "/repo/src/file-repo.ts#FileRepo.save"
max_depth: 3
```

**Example output:**

```json
[
  { "node": "/repo/src/repo.ts#Repo.save", "distance": 0, "impact_path": "/repo/src/repo.ts#Repo.save -> /repo/src/file-repo.ts#FileRepo.save", "via_dispatch": true },
  { "node": "/repo/src/backup.ts#Backup.run", "distance": 1, "impact_path": "/repo/src/backup.ts#Backup.run -> /repo/src/file-repo.ts#FileRepo.save" },
  { "node": "/repo/src/store.ts#persist", "distance": 1, "impact_path": "/repo/src/store.ts#persist -> /repo/src/repo.ts#Repo.save -> /repo/src/file-repo.ts#FileRepo.save", "via_dispatch": true }
]
```

---

### 4.6 Refactoring & Export

---

#### `propose_refactor`

> † **`full` profile only** — hidden under the default `frontier` profile ([§2.7](#27-tool-profiles)).

Generate a risk-aware, step-by-step refactoring proposal for a symbol, taking its complexity, coupling, and dependent graph into account.

**Parameters:**

| Name | Type | Description |
|------|------|-------------|
| `qualified_name` | string | The symbol to refactor |

**Returns:** Proposal with suggested split points, estimated risk, and ordered steps.

**Example call:**

```
Tool: propose_refactor
qualified_name: "OrderService.processCheckout"
```

**Example output:**

```
Refactoring Proposal: OrderService.processCheckout (CC=34, risk=87)

Suggested split points:
  1. Extract validateCart(cart: Cart): ValidationResult
     — Lines 90–118: 7 independent validation branches
  2. Extract applyDiscounts(cart: Cart, user: User): Cart
     — Lines 119–154: discount logic with no side effects
  3. Extract reserveInventory(items: LineItem[]): Promise<ReservationResult>
     — Lines 155–189: calls InventoryService (can be async/queued)
  4. Extract chargePayment(total: Money, method: PaymentMethod): Promise<Receipt>
     — Lines 190–234: delegates entirely to PaymentGateway

Estimated risk: Medium
  — 8 callers affected; ensure all pass through a facade method
    that delegates to the new sub-methods for a zero-diff refactor

Ordered steps:
  1. Write characterization tests covering processCheckout current behavior (2 tests missing)
  2. Extract validateCart → run tests green
  3. Extract applyDiscounts → run tests green
  4. Extract reserveInventory → run tests green
  5. Extract chargePayment → run tests green
  6. Rename processCheckout → orchestrateCheckout and update 8 callers
```

---

#### `export_graph`

> † **`full` profile only** — hidden under the default `frontier` profile ([§2.7](#27-tool-profiles)).

Export a subgraph (or the full project graph) as `json` (with an embedded Mermaid diagram), `graphml`, or `dot` (Graphviz).

**Parameters:**

| Name | Type | Default | Description |
|------|------|---------|-------------|
| `root_qname` | string | — | Root symbol. Omit to export the full project graph |
| `max_depth` | number | `2` | Hops from root to include |
| `format` | `"json"` \| `"graphml"` \| `"dot"` | `"json"` | Output format |

**Returns:** Formatted graph output (`json` with Mermaid `graph LR` summary, `graphml`, or `dot`).

**Example call:**

```
Tool: export_graph
root_qname: "UserService.authenticate"
max_depth: 2
```

**Example output:**

```
Mermaid diagram:

graph LR
  A["UserService.authenticate\n(method)"]
  B["UserRepository.findByEmail\n(method)"]
  C["PasswordHasher.verify\n(method)"]
  D["TokenValidator.validate\n(method)"]
  E["AuditLogger.logAuthAttempt\n(method)"]
  F["AuthController.login\n(method)"]
  G["SessionMiddleware.validate\n(method)"]
  A --> B
  A --> C
  A --> D
  A --> E
  F --> A
  G --> A

JSON summary:
{
  "nodes": [
    { "qname": "UserService.authenticate", "type": "method", "tags": ["layer:service"] },
    ...
  ],
  "edges": [
    { "from": "UserService.authenticate", "to": "UserRepository.findByEmail", "type": "calls" },
    ...
  ]
}
```

---

#### `check_consistency`

Verify that the knowledge graph reflects the current state of the files on disk and in Git. Detects stale nodes for deleted files, missing symbols from newly added files, and checksum mismatches.

**Parameters:**

| Name | Type | Default | Description |
|------|------|---------|-------------|
| `repair` | boolean | `false` | Automatically repair any detected inconsistencies |
| `force` | boolean | `false` | Force a full re-scan even if file checksums match |

**Returns:** Consistency report listing pass/fail for each check, plus any repaired items.

**Example call:**

```
Tool: check_consistency
repair: true
force: false
```

**Example output:**

```
Consistency check complete.

Checks:
  [PASS] Registry entry matches current path
  [PASS] SQLite schema version: v2
  [WARN] 3 stale nodes found (files deleted from disk)   → repaired
  [WARN] 1 file modified since last index                → repaired (incremental re-index)
  [PASS] Edge referential integrity
  [PASS] Git HEAD matches backfilled history tip

Repaired:
  - Removed 3 stale nodes for deleted files
  - Re-indexed: src/services/NewFeature.ts (modified 2026-04-17)

Graph is now consistent.
```

---

## 5. Admin CLI Reference

The `cynapx-admin` binary (also available as `node /path/to/Cynapx/dist/cli/admin.js`) provides a command-line dashboard for managing all registered projects across your machine.

### `status`

Full dashboard overview of every registered project, including node/edge counts and database sizes.

```bash
cynapx-admin status
```

```
Cynapx Registry — 3 projects

  Project           Path                          Nodes   Edges   DB Size   Last Indexed
  ──────────────────────────────────────────────────────────────────────────────────────
  my-project        /home/user/my-project          4821   18302   48 MB     2026-04-17
  api-service       /home/user/api-service         2104    7891   21 MB     2026-04-16
  legacy-monolith   /home/user/legacy-monolith     9340   41200   98 MB     2026-04-10

Total disk usage: 167 MB  (~/.cynapx/)
```

### `list`

Compact one-line-per-project table (useful for scripting).

```bash
cynapx-admin list
```

```
my-project       /home/user/my-project
api-service      /home/user/api-service
legacy-monolith  /home/user/legacy-monolith
```

### `inspect <name>`

Detailed stats for one project. Accepts project name or project path.

```bash
cynapx-admin inspect my-project
# or
cynapx-admin inspect /home/user/my-project
```

```
Project: my-project
Path:    /home/user/my-project
DB:      ~/.cynapx/a3f9e1d2_v2.db  (48 MB)
Schema:  v2

Nodes:  4,821
  class:      142
  method:    2,104
  function:    891
  field:     1,684

Edges:  18,302
  calls:      9,841
  contains:   6,204
  imports:    1,891
  inherits:     248
  implements:    98
  overrides:     20

Last indexed:  2026-04-17T14:32:11Z
Git HEAD:      a1b2c3d (2026-04-17 "feat: add MFA support")
History:       23,409 symbol-commit mappings
```

### `doctor`

Detect stale or broken registry entries (projects whose paths no longer exist on disk, or whose DB files are missing).

```bash
cynapx-admin doctor
```

```
Registry doctor — scanning 3 entries...

  [OK]   my-project       /home/user/my-project
  [OK]   api-service      /home/user/api-service
  [WARN] legacy-monolith  /home/user/legacy-monolith  — project path not found on disk

1 issue detected. Run `cynapx-admin unregister legacy-monolith` to clean up.
```

### `purge <name>`

Delete the SQLite database files for a project. Without `--yes` it only says what it would delete. The registry entry is kept (use `unregister` to remove it). Annotations are set aside beside the database and return when the project is indexed again; add `--drop-annotations` to delete them too.

```bash
cynapx-admin purge my-project --yes
cynapx-admin purge my-project --yes --drop-annotations
```

```
✓ Purged 1 file(s) for project 'my-project'.
  3 annotation(s) kept; they return when the project is indexed again (--drop-annotations to delete them).
```

### `unregister <name>`

Remove a project from `registry.json`. The database files are kept on disk (use `purge` to delete them).

```bash
cynapx-admin unregister legacy-monolith --yes
```

```
Unregistered: legacy-monolith
Registry entry removed. DB files retained at ~/.cynapx/9f8c3b21_v2.db
```

### `compact`

Run SQLite `VACUUM` on all project databases to reclaim deleted-row space.

```bash
cynapx-admin compact --yes
```

```
Compacting 3 databases...
  my-project:       48 MB → 41 MB  (saved 7 MB)
  api-service:      21 MB → 21 MB  (no change)
  legacy-monolith:  98 MB → 79 MB  (saved 19 MB)

Total reclaimed: 26 MB
```

### `backup <name>`

Create a timestamped backup of a project's database in `~/.cynapx/backups/`.

```bash
cynapx-admin backup my-project
```

```
Backup created:
  Source:  ~/.cynapx/a3f9e1d2_v2.db
  Target:  ~/.cynapx/backups/my-project-2026-04-18T06-43-39/
           ├── meta.json
           └── a3f9e1d2_v2.db

Backup size: 48 MB
```

### `restore <backup-path>`

Restore a project database from a backup directory. The current database is overwritten.

```bash
cynapx-admin restore ~/.cynapx/backups/my-project-2026-04-18T06-43-39 --yes
```

```
Restoring from: ~/.cynapx/backups/my-project-2026-04-18T06-43-39/
  meta.json: project=my-project, backed-up=2026-04-18T06:43:39Z
  Overwriting: ~/.cynapx/a3f9e1d2_v2.db

Restore complete. Re-run initialize_project to sync with any file changes since backup.
```

---

## 6. Real-World Workflows

### 6.1 Understanding an Unfamiliar Codebase

You've just joined a project or need to quickly understand an unfamiliar service. Use Cynapx to build a mental map without reading every file.

**Step 1 — Confirm the project is indexed**

```
Tool: get_setup_context
```

If `status` is `INITIALIZATION_REQUIRED`, run `initialize_project` → `backfill_history` → `re_tag_project` first.

**Step 2 — Search for the entry point or concept you care about**

```
Tool: search_symbols
query: "checkout"
symbol_type: "method"
limit: 10
```

Review the results and pick the most relevant symbol (e.g., `OrderService.processCheckout`).

**Step 3 — Get the full profile of the symbol**

```
Tool: get_symbol_details
qualified_name: "OrderService.processCheckout"
include_source: true
summary_only: false
```

Read the metrics, recent commits, and source snippet to understand what it does and how it has evolved.

**Step 4 — Walk the call graph in both directions**

```
Tool: get_callers
qualified_name: "OrderService.processCheckout"
```

```
Tool: get_callees
qualified_name: "OrderService.processCheckout"
```

This gives you a two-hop picture of the surrounding architecture: what triggers checkout (callers) and what checkout depends on (callees).

**Step 5 — Visualize the subgraph**

```
Tool: export_graph
root_qname: "OrderService.processCheckout"
max_depth: 2
```

Paste the Mermaid output into a renderer (e.g., GitHub, mermaid.live) for a visual diagram. Use the JSON output to build a custom view if needed.

**Outcome:** In under 10 minutes you have the symbol's metrics, its recent change history, its complete two-hop neighborhood, and a visual diagram — without reading a single file end-to-end.

---

### 6.2 Pre-Change Impact Analysis

Before modifying `UserRepository.findByEmail`, you need to know what will break and whether the change is safe.

**Step 1 — Map the ripple effect**

```
Tool: analyze_impact
qualified_name: "UserRepository.findByEmail"
max_depth: 3
use_cache: false
```

The output lists every symbol that transitively depends on `findByEmail`, ordered by distance. This tells you how many call sites you need to update or verify.

**Step 2 — Assess the risk of the symbol itself**

```
Tool: get_risk_profile
qualified_name: "UserRepository.findByEmail"
```

Check `risk_score`, `churn`, and `coupling`. High churn means this symbol is frequently changed and bugs may be lurking; high `fan_in` means many things depend on it.

**Step 3 — Find the tests that cover it**

```
Tool: get_related_tests
qualified_name: "UserRepository.findByEmail"
```

Review the list. If coverage is thin (fewer tests than callers), write characterization tests before making the change.

**Step 4 — If the symbol is complex, get a refactor proposal first**

```
Tool: propose_refactor
qualified_name: "UserRepository.findByEmail"
```

Even if you are not refactoring today, the proposal tells you the natural split points — which is useful context for keeping your change minimal and safe.

**Outcome:** You now know: how many symbols your change affects, how risky the symbol is, whether tests exist to catch regressions, and what a clean change boundary looks like.

---

### 6.3 Technical Debt Sprint

You have a sprint to reduce technical debt. Use Cynapx to identify and prioritize what to fix, then get concrete plans.

**Step 1 — Find the most complex symbols**

```
Tool: get_hotspots
metric: "cyclomatic"
threshold: 10
```

The top 20 results are your primary refactoring candidates. Also run with `metric: "fan_out"` to find symbols with excessive dependencies.

**Step 2 — Find unused code to delete**

```
Tool: find_dead_code
```

Focus on HIGH-tier results first — these are private symbols with `fan_in = 0` and less than 5% false-positive rate. Deleting them immediately reduces maintenance burden.

**Step 3 — Check for architecture violations**

```
Tool: check_architecture_violations
```

Each violation is a structural debt item. Note the `type` and affected symbols.

**Step 4 — Get remediation plans for violations**

For each violation returned in Step 3:

```
Tool: get_remediation_strategy
violation: { <paste violation object from Step 3> }
```

The response includes `effort` and `risk` estimates — use these to prioritize which violations to tackle in this sprint vs. backlog.

**Step 5 — Discover hidden conventions that should be formalized**

```
Tool: discover_latent_policies
threshold: 0.85
min_count: 5
```

Policies with high confidence (> 0.9) are good candidates for Architecture Decision Records (ADRs) or linter rules, preventing the same violations from recurring.

**Outcome:** A prioritized, evidence-based debt backlog with concrete steps and effort estimates for each item.

---

## 7. Storage & Data Management

### Full `~/.cynapx/` Layout

```
~/.cynapx/
├── registry.json                         # All registered project paths + metadata
├── audit.log                             # NDJSON audit trail of all tool calls
├── locks/                                # Per-project process lock files
│   └── a3f9e1d2.lock
├── profiles/                             # Per-project configuration profiles
│   └── a3f9e1d2.profile.json
├── backups/                              # Timestamped backup directories
│   └── my-project-2026-04-18T06-43-39/
│       ├── meta.json                     # Backup metadata (project name, timestamp, source hash)
│       └── a3f9e1d2_v2.db               # Copy of the SQLite database at backup time
└── a3f9e1d2_v2.db                        # SQLite knowledge graph for "my-project"
    (one _v2.db per registered project — filename is a hash of the project's absolute path)
```

**`registry.json` format (excerpt):**

```json
[
  {
    "name": "my-project",
    "path": "/home/user/my-project",
    "db_path": "/home/user/.cynapx/a3f9e1d2_v2.db",
    "last_indexed_at": "2026-04-17T14:32:11Z",
    "last_accessed_at": "2026-04-17T14:32:11Z",
    "node_count": 4821,
    "edge_count": 18302,
    "cynapx_version": "4.11.0",
    "status": "ok"
  }
]
```

**`audit.log` format (NDJSON, one entry per line):**

```json
{"ts":"2026-04-18T06:00:01Z","tool":"analyze_impact","args":{"qualified_name":"UserService.authenticate"},"durationMs":142}
```

### Backup & Restore Workflow

**Create a backup before any risky operation (major refactor, Cynapx upgrade, purge):**

```bash
cynapx-admin backup my-project
```

**List available backups:**

```bash
ls ~/.cynapx/backups/
# my-project-2026-04-18T06-43-39/
# my-project-2026-04-10T09-12-55/
```

**Restore from a backup:**

```bash
cynapx-admin restore ~/.cynapx/backups/my-project-2026-04-18T06-43-39 --yes
```

After restoring, run `check_consistency repair: true` to re-sync with any file changes that occurred after the backup was taken.

### Uninstall Instructions

**Remove data for a single project:**

```bash
# Via MCP tool (while Cynapx is running):
Tool: purge_index
confirm: true
unregister: true

# Or via admin CLI:
cynapx-admin purge my-project --yes
cynapx-admin unregister my-project --yes
```

**Remove all Cynapx data (complete uninstall):**

```bash
rm -rf ~/.cynapx/
```

Then remove the `cynapx` entry from `.mcp.json` and optionally delete the cloned repository:

```bash
rm -rf /path/to/Cynapx
```

---

## 8. Supported Languages

| Language | Extension(s) | Notes |
|----------|-------------|-------|
| TypeScript | `.ts`, `.tsx`, `.mts`, `.cts` | Full type-aware edge extraction via TypeScript Compiler API. Most accurate call/inherits/implements edges. Constructors and accessors are symbols; reading or writing a property with a getter or setter is a call. |
| JavaScript | `.js`, `.jsx`, `.mjs`, `.cjs` | Same parser as TypeScript, with the types it can infer; some dynamic calls stay unresolved. |
| Python | `.py` | Includes inheritance, import, and decorator edges. |
| Go | `.go` | Struct methods, interfaces, goroutine calls. |
| Java | `.java` | Classes, interfaces, constructors, annotations. |
| C | `.c`, `.h` | Functions, structs, enums, macro definitions. |
| C++ | `.cpp`, `.hpp` | Classes, namespaces, templates, operator overloads. |
| C# | `.cs` | Classes, interfaces, properties, extension methods. |
| Kotlin | `.kt` | Classes, interfaces, data classes, extension functions. |
| PHP | `.php` | Functions, classes, traits, methods. |
| Rust | `.rs` | Functions, structs, traits, impls, lifetimes (as annotations). |
| GDScript | `.gd` | Classes, functions (Godot Engine 4.x). |

TypeScript uses the full TypeScript Compiler API rather than Tree-sitter alone; Tree-sitter languages also resolve typed variables, return values, and interface/trait/base-class dispatch for `get_callers` and `analyze_impact`.

---

## 9. Extending Language Support

Cynapx supports adding new languages via the `LanguageProvider` extension point.

### Interface

Implement the `LanguageProvider` interface defined in `src/indexer/types.ts`:

```typescript
interface LanguageProvider {
  // File extensions this provider handles (lower-case, no leading dot, e.g. ['rb', 'rake'])
  extensions: string[];
  languageName: string;

  // Tree-sitter grammar and S-expression query
  getLanguage(): any;
  getQuery(): string;
  mapCaptureToSymbolType(captureName: string): SymbolType;
  getDecisionPoints(): string[];

  // Optional hooks for imports, docstrings, tests, visibility, etc.
  resolveImport?(node: Parser.SyntaxNode, filePath: string, edges: RawCodeEdge[], captureName?: string, absFilePath?: string): void;
}
```

### Installation

1. Implement the interface in TypeScript (or compile to `.js`)
2. Place the compiled `.js` file in `~/.cynapx/plugins/` (`.ts` files there are ignored)
3. Set `CYNAPX_ENABLE_PLUGINS=1` in the server's environment (for example in the `env` block of your MCP client config). Without it, the folder is not loaded and one warning is logged at startup
4. Restart Cynapx — the plugin registry then discovers and loads all providers in that directory

### Example

A fully annotated example for Ruby is provided in the Cynapx repository at [`examples/ruby-language-provider.ts`](./examples/ruby-language-provider.ts).

### Notes

- A custom provider runs in the same process as Cynapx — it has access to the full Node.js API
- Providers are loaded in alphabetical order; built-in providers take precedence for extensions they already handle
- If your provider throws during `parse()`, the file is skipped and an error is recorded in `audit.log`

---

**Cynapx** — maintained by [Feel-o-sofa](https://github.com/Feel-o-sofa)
