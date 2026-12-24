# 🧠 Cynapx v4.11.0
### High-Performance AI-Native Code Knowledge Engine for AI Agents

**Cynapx** transforms a codebase into a persistent, queryable knowledge graph of symbols and relationships — giving AI agents real structural understanding that survives session boundaries, context resets, and model restarts.

> **v4.0.0** refocuses Cynapx on what AI agents cannot do on their own — cross-session memory, symbol history, declared-architecture checks, reverse call relationships and deterministic metrics. The default `frontier` profile serves 21 tools; `CYNAPX_TOOL_PROFILE=full` keeps all 27 for smaller local models. See [RELEASE_NOTES_v4.0.0.md](./RELEASE_NOTES_v4.0.0.md). **v4.1.0** makes the call graph behind `get_callers` and `analyze_impact` measurably more accurate — see the [CHANGELOG](./CHANGELOG.md#410---2026-10-12). **v4.2.0** makes `find_dead_code` report only what nothing calls or names, and keeps annotations across `purge_index`. **v4.3.0** follows calls through typed local variables, `super` and inheritance; **v4.4.0** through return values, fields and Go embedding. **v4.5.0** makes `get_callers` and `analyze_impact` report callers that reach a method through an interface; **v4.6.0** follows generic bounds, Rust unwraps and loop variables; **v4.7.0** local collections, element access and injected dependencies. **v4.8.0** measures Kotlin, C#, PHP, C and C++ for the first time and resolves their calls as accurately as the other five languages; **v4.9.0** fixes what running the server on real projects in those languages turned up; **v4.10.0** makes `check_architecture_violations` report a missing architecture declaration instead of heuristic violations; **v4.11.0** keeps callers in the index after every save, makes `--force` rebuild the index, and keeps code bodies away from remote embedding providers by default.

---

[🌐 한국어](./README_KR.md) | [📖 User Guide (EN)](./GUIDE_EN.md) | [📖 사용자 가이드 (KR)](./GUIDE_KR.md)

---

## 🤔 The Problem: LLMs Work Blind on Large Codebases

When an AI agent is dropped into a large codebase, it faces a fundamental problem: it can only read files one at a time, has no memory of what it already read, and cannot answer questions like:

- *What calls this function?*
- *Which modules depend on this class?*
- *If I change this interface, what breaks?*
- *Where are the real complexity hotspots — not just the longest files?*

Text search and embedding retrieval help, but they describe **tokens**, not **structure**. Cynapx solves this by building a **persistent SQLite knowledge graph** from Tree-sitter parse results — encoding actual call edges, inheritance chains, import relationships, and containment hierarchies — so agents can query structure directly instead of guessing from text.

---

## ⚖️ Why Not Just Use ___?

| Approach | What it gives you | What it misses |
|---|---|---|
| **grep / text search** | Lines that contain a string | Relationships, callers, transitive impact |
| **Embeddings only** | Semantically similar code | Structural edges — who calls what, cyclomatic complexity, coupling |
| **LSP** | Real-time symbol resolution in an editor | Persistent storage, cross-session memory, batch analysis, AI-friendly output |
| **Cynapx** | Persistent structural graph + AI-native tool API | (You're already here) |

---

## 🌟 Core Principles

| Principle | Description |
|---|---|
| **Relationship-First** | Extracts call, inheritance, implementation, import, containment, and override edges — not just symbol names |
| **Zero-Pollution** | Writes nothing to your project directory; all data lives in `~/.cynapx/` |
| **Confidence-Aware** | Dead code results are stratified into HIGH / MEDIUM / LOW tiers to minimize false positives |
| **AI-Native** | Token-efficient output formatting, operator instruction injection, and smart context pruning for LLM consumption |
| **Model-Agnostic** | Semantic/embedding layer is pluggable — OpenAI, Ollama, Jina sidecar, or your own. Agents can pass pre-computed query vectors so the model issuing a query is the model embedding it |
| **Extensible** | New languages can be added by implementing the `LanguageProvider` interface |

---

## 🚀 Quick Start

### Step 1 — Clone and build

> Cynapx is **GitHub-only** — it is not published to npm.

```bash
git clone https://github.com/Feel-o-sofa/cynapx.git
cd cynapx
npm install
npm run build
# Entry point: dist/bootstrap.js
```

**Prerequisites:** Node.js ≥ 22, Git

### Step 2 — Register with Claude Code

Create or edit `.mcp.json` in your project directory:

```json
{
  "mcpServers": {
    "cynapx": {
      "command": "node",
      "args": ["/absolute/path/to/cynapx/dist/bootstrap.js", "--path", "."]
    }
  }
}
```

Replace `/absolute/path/to/cynapx` with the directory where you cloned the repository. Restart Claude Code after saving.

### Step 3 — Initialize a project

Once connected, call `initialize_project` from within Claude Code:

```
initialize_project  →  mode: "current"             # index the directory cynapx was started in
initialize_project  →  mode: "existing"             # open a project that is indexed already
initialize_project  →  mode: "custom", path: "/your/project"   # index any path on disk
```

After indexing completes, the default `frontier` profile serves 21 tools; `CYNAPX_TOOL_PROFILE=full` serves all 27 (see **Tool Profiles** below). Use `get_setup_context` at any time to check status and disk usage.

---

### One installation for every project, kept up to date

Instead of registering a checkout, you can install Cynapx once for your user account and let it follow `master`:

```bash
node dist/cli/updater.js                                          # from the built checkout; installs into ~/.cynapx/app
claude mcp add --scope user cynapx -- node ~/.cynapx/app/launcher.js   # any MCP client: command node, this one argument
```

The session's folder decides the project, so every project uses the same entry. While a session is open, the launcher looks for a new commit every two minutes. A commit is installed once its CI has passed, in a folder of its own (`npm ci`, build), and only replaces the running version after it has indexed and searched a small test project. Open sessions change over between two requests, without reconnecting. If anything fails, the version you have stays, and `~/.cynapx/app/update.log` says why.

- Set `CYNAPX_AUTO_UPDATE=0` to stop looking for updates.
- `~/.cynapx/app/config.json` can name another repository or branch: `{ "repo": "https://github.com/you/Cynapx", "branch": "release" }`. Whoever can push to that branch can run code on your computer.
- Needs `git` and `npm` on the PATH. Write the full path instead of `~` where the shell does not expand it (PowerShell) and in configuration files.

## 🛠️ MCP Tools — 27 Total (21 in the default profile)

Tools marked † are served only under the `full` profile.

### Setup & Lifecycle

| Tool | Description |
|---|---|
| `get_setup_context` | Check initialization status, `disk_usage_mb`, and registered projects |
| `get_project_overview` | Token-efficient whole-project briefing for agents bootstrapping context |
| `initialize_project` | Index a project into the knowledge graph (`mode`: `"current"` \| `"existing"` \| `"custom"`) |
| `purge_index` | Permanently delete the local index (annotations are kept) — requires `confirm: true` |
| `re_tag_project` † | Re-run structural characteristic tagging without full re-index |
| `backfill_history` | Walk Git commit history and map commits to indexed symbols |

### Symbol Navigation & Search

| Tool | Description |
|---|---|
| `search_symbols` | Keyword search; with embeddings enabled, an optional semantic (vector) mode that also accepts a pre-computed `query_embedding` |
| `find_similar_symbols` † | K-NN semantic similarity over stored embeddings — duplicate detection, pattern discovery, refactoring |
| `get_symbol_details` | Full metrics, structural tags, churn history, and source snippet for a symbol |
| `get_callers` | All symbols that directly call a given symbol |
| `get_callees` | All symbols called by a given symbol |
| `get_related_tests` | The tests to run after changing a symbol: linked to it, calling it, or reaching it through other functions |

### Temporal Context & Agent Memory

| Tool | Description |
|---|---|
| `get_recent_changes` | Recently changed symbols, derived from Git history |
| `get_symbol_history` | Change history and rationale for a single symbol — "why does this exist?" |
| `add_annotation` | Persist an agent note onto a symbol (`decision` \| `gotcha` \| `todo` \| `rationale`) |
| `get_annotations` | Retrieve agent-authored annotations for a symbol |

### Architecture Analysis

| Tool | Description |
|---|---|
| `get_architecture` | Declared architecture intent + drift report against the real graph |
| `check_architecture_violations` | Check the code against the declared architecture; says so when none is declared (`include_heuristic` runs the built-in layer guesses) |
| `get_remediation_strategy` † | Generate a 3-step, prioritized fix plan for a detected violation |
| `discover_latent_policies` † | Surface implicit architectural patterns encoded in the graph |

### Quality & Risk

| Tool | Description |
|---|---|
| `find_dead_code` | Unreachable symbols stratified into HIGH / MEDIUM / LOW confidence tiers |
| `get_hotspots` | Top symbols ranked by `cyclomatic`, `fan_in`, `fan_out`, or `loc` |
| `get_risk_profile` | Composite risk score combining cyclomatic complexity, churn rate, and coupling |
| `analyze_impact` | BFS ripple-effect analysis — which symbols are transitively affected by a change |

### Refactoring & Export

| Tool | Description |
|---|---|
| `propose_refactor` † | Risk-aware refactoring proposal anchored to the symbol's actual graph position |
| `export_graph` † | Structural summary of the knowledge graph in `json` (with embedded Mermaid), `graphml`, or `dot` (Graphviz) format |
| `check_consistency` | Verify graph integrity against disk state and Git HEAD |

---

## 🎚️ Tool Profiles

Cynapx is built to cover what an AI agent cannot do on its own — cross-session memory, symbol history, declared-architecture checks, reverse call relationships and deterministic metrics — rather than compete with what a frontier model already does well. `CYNAPX_TOOL_PROFILE` picks the toolset per server process:

| Profile | Tools | Embeddings by default | Intended for |
|---|---|---|---|
| `frontier` (default) | 21 | Off | Frontier-class agents (Claude, Codex, …) |
| `full` | 27 | Jina sidecar | Smaller local models |

Under `frontier`, the † tools above are hidden, not removed: calling one returns an error explaining how to enable it, and `search_symbols` answers semantic requests from the keyword index with a notice. Set the variable in the `env` block of your MCP server config:

```json
"cynapx": { "command": "node", "args": ["/path/to/Cynapx/dist/bootstrap.js"], "env": { "CYNAPX_TOOL_PROFILE": "full" } }
```

---

## 💻 Admin CLI — `cynapx-admin`

The `cynapx-admin` binary provides operational control over all registered projects and stored data.

| Command | What it does |
|---|---|
| `status` | Dashboard overview of all registered projects (default command) |
| `list` | Compact table of all registered projects with their paths and index state |
| `inspect <name>` | Detailed stats for a single project (by name or path) |
| `doctor` | Detect stale or broken registry entries across all indexes |
| `purge <name>` | Delete the index database files for a project (`-y` to skip prompt, `-f` to force past a live lock) |
| `unregister <name>` | Remove a project from the registry without deleting its DB files |
| `compact` | Run SQLite VACUUM on **all** project databases to reclaim disk space |
| `backup <name>` | Create a timestamped backup of a project database |
| `restore <backup-path>` | Restore a project database from a backup directory |

---

## 🌐 REST API

In addition to the MCP interface, Cynapx can expose its analysis engine over an authenticated HTTP REST API. It is opt-in and not recommended by default — for remote access, prefer the MCP HTTP endpoint (`/mcp`) served by the same flag. Start it by passing `--api` at boot (optionally `--api-port <number>`, default `3000`; `--bind <addr>`, default `127.0.0.1`; `--https` for an ephemeral TLS cert). All `/api/*` routes require a **Bearer token** (constant-time validated) and are protected by per-IP **rate limiting** (global 100 req/min; heavy analysis routes 10 req/min). The token is taken from the `KNOWLEDGE_TOOL_TOKEN` environment variable, or auto-generated and written to `~/.cynapx/api-token` (mode `0600`) when that variable is unset. The full contract is published as an OpenAPI 3.0 spec (`src/server/openapi.ts`), served via Swagger UI at `/api/docs` in non-production environments.

| Route | Description |
|---|---|
| `POST /api/symbol/get` | Full details for a single symbol |
| `POST /api/graph/callers` | Symbols that directly call a given symbol |
| `POST /api/graph/callees` | Symbols called by a given symbol |
| `POST /api/analysis/impact` | BFS ripple-effect impact analysis |
| `POST /api/analysis/hotspots` | Top symbols ranked by a chosen metric |
| `POST /api/analysis/tests` | Tests linked to a production symbol |
| `POST /api/search/symbols` | Keyword / semantic symbol search |
| `POST /api/graph/export` | Export the graph as `mermaid` (default), `graphml`, or `dot` |
| `GET /healthz` | Unauthenticated liveness/readiness probe |

---

## 🔌 Model-Agnostic Embeddings

Cynapx's semantic layer is **pluggable** so it can serve any AI agent model — Claude, ChatGPT Codex, local LLMs, and future models. The embedding provider is selected at runtime. Without `CYNAPX_EMBED_PROVIDER`, embeddings are off under the default `frontier` profile and use the Jina code-embeddings sidecar under `full`.

| Env var | Purpose | Example |
|---|---|---|
| `CYNAPX_EMBED_PROVIDER` | `openai` \| `ollama` \| `jina-sidecar` \| `null` | `openai` |
| `CYNAPX_EMBED_MODEL` | Model name for the chosen provider | `text-embedding-3-small` |
| `CYNAPX_EMBED_API_KEY` | API key (OpenAI-compatible providers) | `sk-...` |
| `CYNAPX_EMBED_ENDPOINT` | Base URL override (Azure / vLLM / LM Studio / self-hosted) | `https://api.openai.com` |
| `CYNAPX_EMBED_DIMENSIONS` | Embedding dimensionality | `1536` |
| `CYNAPX_EMBED_SEND_SOURCE` | `1` sends code bodies (up to 1000 chars per symbol) to a **remote** provider (OpenAI-compatible always; Ollama unless its endpoint is `localhost` / `127.x` / `[::1]`). Unset: only names, signatures and docstrings are sent | `1` |
| `CYNAPX_EMBED_ALLOW_HTTP` | `1` allows a plain `http://` endpoint on another host. Unset: such an endpoint is refused (code and the API key would travel unencrypted), embeddings stay off and search uses keywords. `https://` and `http://localhost` / `127.x` / `[::1]` always work | `1` |
| `CYNAPX_EMBED_TIMEOUT_MS` | Timeout per embedding request, for OpenAI-compatible and Ollama providers. Default `30000` (30 s) | `60000` |

- **OpenAI-compatible** — native `fetch` to `/v1/embeddings`; works with OpenAI, Azure OpenAI, vLLM, and LM Studio.
- **Ollama** — native `fetch` to `localhost:11434/api/embed` (e.g. `nomic-embed-text`).
- **Jina sidecar** — `jina-code-embeddings` (896 dims), the default under the `full` profile. Its script, `scripts/cynapx_embedder.py`, ships with Cynapx and needs Python 3.9+ with `torch` and `transformers` (`pip install -r scripts/requirements-ml.txt`); the model is downloaded on the first start. Without them search stays keyword-only.
- **Per project** — the provider is chosen per server process; set these variables in each project's MCP server `env` block.

Agents can also bypass server-side embedding entirely by passing a pre-computed `query_embedding` to `search_symbols` — it must come from the same model and method the index uses (the server adds nothing to it).

---

## 🌐 Supported Languages

| | | | |
|---|---|---|---|
| TypeScript | JavaScript | Python | Go |
| Java | C | C++ | C# |
| Kotlin | PHP | Rust | GDScript |

> To add a new language, implement the `LanguageProvider` interface. See [GUIDE_EN.md](./GUIDE_EN.md) for the extension point API.

---

## 📂 Storage Layout (`~/.cynapx/`)

Cynapx never writes to your project directory. All persistent data lives under `~/.cynapx/`:

```
~/.cynapx/
├── registry.json          # Maps project paths to their index hashes
├── <hash>_v2.db           # SQLite knowledge graph for each indexed project
├── audit.log              # Append-only log of all index mutations
├── backups/               # Timestamped .db backups created by cynapx-admin backup
├── locks/                 # Per-project write locks (prevent concurrent indexing)
└── profiles/              # Per-project settings for indexing and embeddings
```

The `<hash>` is derived from the canonical absolute path of the indexed project, ensuring each project gets a stable, collision-resistant storage key.

---

## 🛡️ Security

**Path Traversal Guard** — All file access is validated against the registered project root. Attempts to read or index paths outside the registered directory are rejected before they reach the filesystem.

**System Path Guard** — OS-level directories are blocked from registration. This includes `C:\Windows`, `C:\Program Files`, `/usr`, `/bin`, `/etc`, `/lib`, `/sys`, and their subdirectories. The `isSystemPath()` guard prevents accidental indexing of system files regardless of how the path is supplied.

**Zod Input Validation** — Every MCP tool input is validated against a strict Zod schema before processing. Malformed or unexpected inputs are rejected at the boundary with a structured error response.

**Rate Limiting** — Analysis endpoints enforce per-minute rate limits to prevent resource exhaustion during automated agent loops.

**Isolated Storage** — The `~/.cynapx/` directory is the only location Cynapx ever writes to. Project directories are always opened read-only.

---

## 📖 Documentation

- [**User Guide (EN)**](./GUIDE_EN.md) — complete tool reference, agent workflows, and configuration options
- [**사용자 가이드 (KR)**](./GUIDE_KR.md) — 전체 도구 레퍼런스 및 워크플로우 (한국어)

---

**Cynapx** — maintained by [Feel-o-sofa](https://github.com/Feel-o-sofa)
