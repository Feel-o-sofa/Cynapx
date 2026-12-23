# Phase 39: one Cynapx for every project on the PC, updated automatically

Status: DONE on 2026-12-20 (master `cab3f2f`). Requested in hub owner message #368, approved in #380 (inbox #16): channel **master**, and everything under "What needs the owner". Reviewed by gemini. The sections after "Result" are the plan as it was approved.

## Result
- Installed in `~/.cynapx/app`, following GitHub `master`. Registered with Claude Code (user scope), Codex, Gemini CLI and agy. Since 2026-12-23 also in ProjectAnalyzer: its own `.mcp.json`, which ran the source with tsx and hid the user's registration, is gone (owner's decision; a session had lost the server to the 30 s connection limit).
- Verified on this PC: an update from GitHub after its CI passed, into an open session, without a failed call; calls from Claude Code and agy in Pixlato; Pixlato and LocalTranslator through the launcher. Codex lists the server, but a call needs the user's approval in an interactive session. Gemini CLI was not tried (its sign-in is refused, charter section 2).

Different from the plan:
- **Channel master.** The version is the same between releases, so an index records a fingerprint of the indexer and is rebuilt when that changes.
- **A session may join a Host of another version.** A Terminal does not open the index itself, and the swap ends the mix soon. An older session can still open it, if it takes over as Host before it is swapped, and a newer Terminal can offer a tool its older Host does not know. **Schema and IPC changes therefore have to stay backwards-compatible.** A version check would have left sessions without an index meanwhile.
- **Open sessions are swapped (stage 2) from the start.** It needed a safe handover between Hosts: a closing Host finishes what it has started, and the rest is sent again.
- Checks every two minutes, not five.

Found on the way and fixed: indexes of Cynapx 2.x or earlier ended the server (`symbol_name`); `registry.json` could not be replaced on Windows while another process read it; calls sent together with the first `initialize_project` found nothing.

Open:
- CI once ended with 0xC0000409 in `tests/stdio-lifecycle.test.ts` (windows-2022, Node 22). The same commit passed when run again, and 460 local attempts did not show it. The cause is not known. A failed CI delays updates until it is run again or the next commit passes.
- Cross-project resolution adds wrong `remote:` symbols to other projects (seen in LocalTranslator). It matters more now that every project is indexed.
- Whoever can push to `master` can run code on this PC; the branch is not protected.

## Goal
1. Every project on this PC can use Cynapx from every agent without per-project setup.
2. When Cynapx is updated through git, the PC picks the update up by itself.

## Where we are (checked 2026-12-20)
| Client | Cynapx today |
|---|---|
| Claude Code | only in ProjectAnalyzer (`.mcp.json`, runs the source with tsx) |
| Codex | `~/.codex/config.toml` -> `C:/Workspace/ProjectAnalyzer/dist/bootstrap.js` |
| Gemini CLI | `~/.gemini/settings.json` -> `cynapx`, an npm link to `C:\Workspace\ProjectAnalyzer` |
| agy | none (`.collab/capabilities.md`; its `mcp_config.json` files are empty) |
| Claude desktop app | not checked; the config path in older notes no longer exists |

- Codex and Gemini run the development checkout. Windows locks native files while a server runs, so `npm ci` and the build there can fail.
- **Two unregistered projects opened at once are mixed up (reproduced on e11c9d6, isolated home folder).** Servers that start without a registered project share one lock (`bootstrap.ts`, `lockBasePath = getCentralStorageDir()`). The second session becomes a Terminal of the first: in project Y, `get_setup_context` reports X, `initialize_project` with `mode: current` initialises X, and searches return X's code.
- The lock file and the IPC handshake carry no version. An updated session joins an older Host and gets the older behaviour until that Host ends.
- An existing index is rebuilt only when major.minor of the version changes, so commits between releases never rebuild one.

## Design
1. **Project isolation (needed first).** A server without a registered project does not share a Host; it takes its own project's lock at `initialize_project` and becomes a Terminal if another server already hosts that project.
2. **Version in the lock and the handshake.** A session never joins a Host of another version; what it does instead (wait, or ask the old Host to hand over) is settled in the implementation review, with a test for a schema migration.
3. **Separate install folder** `~/.cynapx/app/`: one folder per version, plus a pointer to the current one. The development checkout is no longer used by other projects. The previous version stays for rollback.
4. **Launcher** `~/.cynapx/app/launcher.js`, the only path the clients register. It starts the current version at once and never waits for the network.
5. **Updater.** While any session is open, one launcher at a time asks GitHub for a new version every 5 minutes. It installs into a new folder (`npm ci`, build), starts it once as a check, and only then moves the pointer. A failure keeps the current version and is logged.
6. **Running sessions.** Stage 1: an update takes effect in the next session. Stage 2: the launcher stays between client and server and swaps the server between two requests, so open sessions update too. Stage 2 ships only if it is proven with each client.

## Channel
- **release (recommended):** tags `v*`, only when the Release workflow succeeded. Indexes are rebuilt when needed, because the version changes.
- master: faster, but needs the index rebuild keyed on the commit, and must skip commits whose CI did not pass. The CI run of e11c9d6 ended as a failure only because GitHub had no macOS arm64 runner, so such a commit would be held back.

## What needs the owner (charter section 7)
- Writing `~/.cynapx/app/` and deleting old versions there.
- Standing approval for `npm ci` on every update, for the dependencies in the release's `package-lock.json`.
- MCP registration: `claude mcp add --scope user` (`~/.claude.json`), `~/.codex/config.toml`, `~/.gemini/settings.json`, `agy mcp add`.

## Order of work
1. Isolation and version check, with tests (repository only).
2. Launcher and updater, stage 1, with tests against an isolated home folder (repository only).
3. Release; install; register the clients; test each client from a second project (for example Pixlato).
4. Stage 2.

Each step: own worktree, review by another agent, merge.

## Not yet known
- Whether `npm ci` of the release archive works in a fresh folder on this PC (the archive has no Windows native addon; whether the server needs it is to be checked).
- Which entry wins in ProjectAnalyzer when both the project and the user scope define `cynapx`.
- Whether each client accepts a server that is swapped while it runs.
