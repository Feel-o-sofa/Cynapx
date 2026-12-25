# Cynapx Work Log

One entry per agent session, newest first: what changed, what was decided, what is left.
This replaces the diagnostic-vN / phaseN-plan cycle (retired by HANDOVER D5). Routine
drift detection now runs in CI (`.github/workflows/scheduled-maintenance.yml`).

---

## 2026-12-25 — the unused native module is gone

- **`src-native` is removed** with `build:native`, the copy step in `scripts/build-copy.js` and `native.yml` (owner decision, inbox #54). It
  held one function, a line count, that no code loaded, and it was never built in CI (entry below). It is in git before this change.
- With `native.yml` goes the only check that `npm ci` works on macOS.

---

## 2026-12-25 — native builds no longer gate the install

- **The four native builds moved from `ci.yml` to `native.yml`** (owner decision, inbox #51): a missing macOS arm64 runner had cancelled
  one of them and with it the install, though tests and lint had passed. The updater goes by the workflow named `CI`, now four test
  jobs and lint. No workflow that should not gate the install may have that name.
- **The native module has not been built in CI.** `npm run build:native` ends with `napi: not found` on all four platforms, and
  `continue-on-error` shows the job green. Found in the logs of run 51678167772; left as it was, for the owner to decide.
- `gh workflow run native.yml` does not work while the default branch (`release`) lacks the file; a pull request to master runs it.

---

## 2026-12-25 — what a type leaves behind, and answers that overstated

What changed is in `CHANGELOG.md`.

- **TypeScript types leave no edges**, so nothing told the importers of a `type` that it had changed. `aliasMember` puts what an
  alias stands for among `DeltaGraph.members`, and a file waits for `type <name>` of **every** name it imports from the project:
  waiting only for those that are types today differed from a fresh index when a class became a constant. Found by the fuzz kind
  `typescript props`; a new kind of edge should get a kind there first.
- **`analyze_impact` from a function leaves out `defines` and `contains`.** Over them it reached the file and all its importers: 82
  entries on average here, 22 without. Classes, types, constants and files keep the wide answer, because their importers are the
  only sign of a use. The note about importers without a known call must stay: the index does miss uses, and an empty list reads as
  "safe to change". The REST route still gives the wide answer.
- **Entry points are looked up when asked** (`_entry-points.ts`), not stored; the tag `trait:entrypoint` still knows only TypeScript
  file names, and dead code and risk go by that tag.
- **Korean questions**: particles and endings are cut when the query is split, too much rather than too little, since a stem is looked for
  as a part of the text. The rules went through a review by Gemini. A Korean question finds nothing in code written in English; the
  answer says so.
- **Sections and code take turns** after the first section. Tried on 715 questions (commit subjects, docstrings, words of sections) and
  dropped: a word in a long text counting less, which takes sections from 1.00 to 0.32 (mean reciprocal rank).
- **What writes to `nodes` outside a batch must call `graphEngine.invalidateCache()`**: the engine keeps the symbols it was asked for.
- **Where the time goes** in TypeScript after `libReplacement: false`: type checking and reading files, no single large cost.
- **Looked at and left:** elements of a list or dict that a Python *function* returns (`for k in self.children()`; annotated parameters
  and variables work), about 10 calls in the hub; `crate_name::run()` from `main.rs` to `lib.rs`, one edge for each application.
- **When measuring:** a copy without `node_modules` hides differences in TypeScript; a run cut off by one's own `timeout` looks like a
  failure; do not edit the tree that a test run is reading.

---

## 2026-12-25 — every tool run and compared with the guide (phase 78)

- **A folder outside git**: `syncWithGit` refused, only stderr said so, and `initialize_project` reported success. The start now uses
  `ConsistencyChecker.validate` for a project that has no `.git` above it and that git never indexed (`last_indexed_commit` is
  empty). An index made with git whose `.git` is gone is still kept as it is, not replaced from disk.
- **The watcher** tested its dotfile rule on the absolute path, so nothing below `.claude/worktrees` was watched. It now starts with
  `since`, the time the indexing began, and takes the files that are newer. **Left:** chokidar lists a folder before it watches it. A
  file created in between, a few milliseconds at the start, is seen only at the next change in that folder.
- **One TypeScript program for all files of a batch** was tried and dropped. `node_modules` brings in global declarations, which
  change the types of files that do not import them (267 edges differed on `src/`). Split so that the output is equal, it is 8 %
  faster at best. Compare in a tree with `node_modules`, with signatures.
- **The working tree at start** (phase 79): `syncWorkingTree` compares the checksum of every indexed file with the disk (429 files 0.6 s,
  806 files 2 s) and adds tracked files the index lacks. An untracked file is added only if it is newer than `indexed_at`, as the
  watcher would have; older ones were left out on purpose. Only ENOENT removes a file. **Left:** a link to a source file is indexed, but
  an edit of its target is not seen while running. A tracked file that fails to parse is tried again at every start. If a linked
  folder or drive inside the project is missing at the start, its files leave the index until a start that finds it.
- **Calls during a long index** (phase 80): `inTime` in `tool-dispatcher.ts`, 20 s, below the 30 s after which a Terminal gives up.
- **The watcher on Windows** (phase 81): `fs.watch` with `recursive`, no chokidar. A folder that is renamed gives one event for itself, so
  its files are listed; an event without a name means that Windows lost some (its buffer is small: any larger checkout), and the tree
  is searched for files newer than the last search. The same search at the start replaces `since` of the entry above and takes in
  deletions. Linux and macOS still use chokidar, with the limits named here.
- **Idle worker threads end** (phase 82, `whenIdle` in `worker-pool.ts`). The pool hands a task to the thread used last, so the one that
  stays knows the files in work. The first save after 15 idle minutes takes about 4 s longer.
- **What belongs in the index** is git's answer (`sourceFiles` in `consistency-checker.ts`), not a walk with `.gitignore`: worktrees of
  a project are often left out in `.git/info/exclude`. `HealthMonitor` repairs without being asked, so a wrong list there is costly.
  **Left:** `core.excludesFile`, and `info/exclude` when the project is a subfolder of its repository, are known to git but not to the
  watcher.
- **`fs.rmSync` does not wait between its retries** (Node 22.16): `maxRetries: 30, retryDelay: 200` is over after 2 ms. Folders of
  ended processes stay held for seconds on Windows, which looked like a process left behind. Use `removeFolder`.
- **File times lag behind `Date.now()`** by up to 16 ms on Windows Server: compare with a margin (`CLOCK_TICK_MS` in the watcher).
- **Known limit:** names that differ only in case (`_Member`, `_member`) share a symbol, and calls through the one are lost for the
  other: 9 edges in the hub's `hub.py`.
- **The guides' example outputs** were invented, in formats no tool has had. They are now taken from real answers; check them when
  a format changes. `propose_refactor` gives general advice by risk level, and the guide says so now.

---

## 2026-12-25 — search by the words of a question, shorter answers (phases 76, 77)

- **Measured, not guessed**: a commit's subject is the question, a function that still has lines of the commit (`git blame`) is the
  right answer. 433 commits of three projects: top five 37% to 55%, mean reciprocal rank 0.27 to 0.44. The 215 questions made
  from docstrings stay where they were.
- What did it: reading `symbol_name`, signature and docstring of every symbol once (names are stored in lowercase, so the
  full-text index cannot see a word in the middle of one), and weighing a word by how rare it is. About 10 ms per 1,000
  symbols; above 20,000 symbols the full-text index is asked by prefix instead. Only when no name has the whole query.
- **Shorter answers** (phase 77): `jsonLines` for lists; `analyze_impact` has `through`. The REST API keeps its format.
- **`import("./lib.mjs?t=" + Date.now())`** is read as an import of the file: the text given to the compiler is rewritten to the same
  length. PleaseCampYourself_01, spikes/CAM9: 280 to 384 edges, none lost.

---

## 2026-12-25 — Python calls that depend on other classes (phases 72 to 74), React callbacks

What changed is in `CHANGELOG.md`. Found by listing, with Python's `ast`, every call of a method name of the project that has no edge.

- **`linkOpenCalls` looks these calls up after every batch, all of them.** What `self.m()` means in a mixin depends on classes that
  the mixin does not name, and that come and go without it. Each file keeps its open calls (`selfcalls:`, `varcalls:`) and the
  attributes its classes set (`pyattrs:`); the links wanted are compared with those of last time (`selflinks`) and the difference
  is written. So nothing has to be woken, and the order of files cannot matter. A save costs the same as before.
- **One edge to each method that can run**, with `dynamic` = 1: a mixin used by two classes, a factory that returns one of two.
- The nearest class that sets an attribute decides: if it does not say of what class it is, there is no edge. A mixin with a
  library base gets only what the subclass itself defines.
- Two kinds in `sync-fuzz.test.ts` (`python mixins`, `python factories`). They found that imports inside a function were not read
  back from the index (`storedImportsOf`).
- Edges gained: Pixlato 71, LocalTranslator 42 and 7 in its GUI; none lost.
- Left: `self.parent.locale.get()` (an attribute of an attribute); `svc.run` of such a variable handed over as a value; a class and
  a function whose names differ only in case (`_Member`, `_member`) are one symbol.

---

## 2026-12-25 — answers of the tools, tried as an agent on two projects (phases 67 to 71)

What changed is in `CHANGELOG.md`. The tools were run over MCP on LocalTranslator and on the agent hub; what was wrong got fixed.

- **History is asked of git, by line.** The index keeps the last commits of a *file*, and both history tools passed them off
  as those of each symbol. `getLineHistory` (`git log -L`) needs the lines of HEAD, so `committedLines` maps the range on
  disk through `git diff -U0`. `get_recent_changes` uses blame: it shows what still stands of a commit, not what it deleted
  or what was rewritten since, and says so. About 0.5 to 1.5 s per answer; at most 40 files are read. `backfill_history`
  is left for `get_symbol_details` and for projects without a repository. Churn in `get_risk_profile` is counted the same
  way; its scale (20 commits) was written for more than the 5 that the index keeps.
- **`get_related_tests` follows calls upwards**, 8 deep, and names what each test calls. Lists stop at 30 with a total.
- **Dead code**: a class with a base the project does not have leaves a note (`extbase/<qname>` in `unresolved_refs`), and its
  methods are not judged. Exceptions, enums, protocols and data classes are exempt (`NEUTRAL_BASE`), or little would be judged.
- **Search** goes on to symbols with some of the words unless a name of the program has all; full matches stay first.
  Measured with 215 questions made from docstrings: found in the top five 215 times (213 before).
- **Kotlin and PHP imports of functions** go by the package a file declares (`pkg:<file>`). Comparing folders linked
  `kotlin.math.max` to a project's `game.math.max` (found in review).
- **CI**: the install waits for the macOS build too. It was cancelled for want of a runner at 01:39 and held back a tested
  version; whether to split the workflow is with the owner (inbox #51).

---

## 2026-12-25 — TypeScript accessors and constructors (phase 64)

What changed is in `CHANGELOG.md`.

- **`new Foo()` still targets the class**, and `Foo` calls `Foo.constructor`. A direct edge to the constructor would have to
  find inherited ones, and impact analysis of what a constructor calls would stop there for every other way to reach the
  class. Compared on this repository: of 1,535 symbols none lost a dependent. The constructor of a class expression is no
  symbol, since the class is none; its calls belong to what is around it, as before.
- **An accessor use is a `calls` edge**, not `reads`: only calls count for callers, fan-in and dead code.
- **A getter and its setter are one node**, because they have one name. Its lines cover both when they stand next to each
  other, otherwise the getter alone (lines in between belong to other members). An unused setter behind a used getter is
  therefore not reported.
- `overriddenMethods` skips constructors: `new Base()` does not run a subclass's.
- **A file waits for names it uses on a class without having found them** (`awaitedNames`), and for class fields, which may
  become accessors. Parsing takes about 5% more CPU time.
- Left: a read through an interface's property signature has no node to lead to.

**Object creation in the other languages (phase 65).** `new.expr` captures in the queries give a `calls` edge marked
`constructs`, whose target is looked up as a base class is (`resolveCreated`), not as a function of that name. Each class
has one edge to its own constructor, told by the kind of its syntax node: stored names have lost their case, and Java's
`Local.local()` is a method (the gold set found that). The new gold edges were read off the fixtures' source by hand.
Left: C++ `Client c(1);`, `Client{1}` and constructors defined out of line; Go and Rust struct literals; Java `Client::new`.

**Functions used as values, Python properties (phase 66).**

- `dynamic_calls` was in the schema, the triggers and the queries, and nothing wrote it. Now it means: the function is a value
  here (an argument, an element, a default, what is assigned or returned), and whoever gets it may run it. `fan_in` counts
  `calls` only, on purpose. Target: functions and methods, never classes.
- Python goes through the same resolution as calls (`ref.expr` captures), and a bare name must be the file's own or imported
  by name (`key=max`). Any other attribute (`attr.expr`) is looked up only when some property has its name.
- Checked against a list made with Python's `ast` in four projects: 214 of 216 places found, the other two were loop
  variables; 36 of 36 sampled edges were right.
- **Members**: a file waits for each member it uses of a project class (`member/size`), and for the types it uses it on
  (`seen/box`); `tsmem:<file>` keeps a hash of each member's declaration. Two kinds in `sync-fuzz.test.ts` cover this
  (`python values`, `typescript members`). They also showed that `extends` of an imported class had no edge.
- Left: callbacks in Go, Rust, Java, Kotlin, C#; Python methods on a value whose type is not written (loop variables,
  values of a dict).

---

## 2026-12-24 — declared architecture rules (phase 63)

What changed is in `CHANGELOG.md`. It came from bug-hunt tests of 2026-12-22 that had stayed uncommitted in worktrees.

- **`ArchitectureEngine` is the only source of the declaration.** It knows the project path and compares the two files with
  what it last read each time it is asked, so what `get_architecture` shows is what is checked. The `architecture_intent`
  row is only written, to keep the table true; nothing reads it back, since a stale row was one of the bugs.
- **A pattern that is valid both ways is a glob** when it has `{a,b}` or a `*` that does not follow `.`, `)` or `]`, unless
  it holds characters that only a regular expression uses (`layerMatcher`). A backslash is one of those, so a Windows
  path (`src\api`) is not understood; its rule shows as `unmatched`.
- `GraphEngine.traverse(…, 'DFS')` lost nodes within `maxDepth` that it met first on a longer way. No tool uses DFS.

---

## 2026-12-23 — batch C: import aliases, faster updates, Python and JavaScript calls (phases 53 to 57)

What changed is in `CHANGELOG.md`; eight reviews (Gemini) shaped it, and each found blockers.

- **Who a changed re-export concerns is found from the stored imports.** Callers used to record the barrels a name went
  through (`through/`), and every review found a path that was not recorded. Now a script file stores every name it
  exports and where it comes from (`DeltaGraph.exports`, `tsexp:` in `index_metadata`); when what it passes on changes, or a
  name that two files have comes or goes, all files that import it are resolved again, upwards through files that re-export. This wakes too many files at
  times and must never wake too few. `through/` is left for values followed through a file's code (factories, constants).
- **Python packages wake their importers in rounds** (`packageUsers`), since a module that is created or deleted changes
  what an unchanged `__init__.py` exports.
- **`tests/sync-fuzz.test.ts`** compares random edits of random small projects with a fresh index, bookkeeping rows
  included. It failed for 32 of 120 cases on the code that three reviews had seen. `CYNAPX_FUZZ=1-200` runs other seeds.
  Use it before asking for a review of anything that decides what is parsed again.
  An edit in it must change one thing: a large one wakes everybody and hides what is missing.
- **An export line leaves out only function bodies and literal values** (`exportsOf`). Two attempts to note just the parts
  that seemed to matter each missed some; everything else a value is declared with, types included, is written out.
- **No property of an object held by a variable is followed**, unless it is a module or `Object.freeze(...)` (first level
  only): any code may write it. Cost on one project with 489 script files: 30 of 32,027 distinct call edges.
- Measured against an independent checker (Python `ast`): recall 97.6% (LocalTranslator), 100% (Pixlato), 99.2%
  (PleaseCampYourself_01). The 43 sites where the checker named another target are two calls on one line; no wrong edge.
- Left, older than this batch: a function that a plain Python module imports is not found through that module
  (`import x as S; S.f()`).

- Left from the reviews of this batch, each rare or a matter of cost: an exported table of more than 2,000 characters
  that takes a value from `require()` does not count as passing on; a constant hides a type alias of the same name;
  `export type R = X` is recorded as the file's own; re-exports inside a `namespace` are not seen; `new b.Client()`,
  `<b.Card />` and nested destructuring do not wait for a name the module lacks; `resolvedFileOf` uses an internal
  TypeScript call, which `tests/sync-fuzz.test.ts` would show missing after an upgrade.
- **Phase 58, start-up**: worker threads start with the first task or after 3 s; a thread that cannot be created fails
  its task, and the next task tries again.

- **Phase 60, bases**: `inherits` and `implements` targets go through the scope rules of calls (`resolveBase`). Which files
  use a class whose bases changed is known only after storing, so they are noted in the same transaction
  (`pending_type_users`) and stored in a second one; a crash in between leaves the note for the next batch or start.
- **Phase 62, types of Python locals**: `ownNodes` leaves out what a function or class inside binds, `localScope` finds the
  function whose variable a name is. `pythonType` keeps the module a type is written with. On 8 packages of the standard
  library 1 wrong call is gone and 11 are found; the three projects are unchanged.
- **Phase 61, history in one pass**: `GitService.getHistories` reads more than 20 files from one `git log --name-status -M`, fewer
  one by one with the same rules, so an update stores what a full index would. Compared on 4 repositories (about 270
  files): no difference between the two; 2 files differ from `git log --follow`, which had taken a copy for a rename.
  Before a rename only ancestors of the renaming commit count, so nothing comes from a branch beside it; 108 random
  repositories agree. Left: the whole log is held in memory; a repository of 100,000 commits would want a stream.
- **Phase 59, Python module variables**: `pythonModuleVars` keeps a variable only if every binding in the file agrees;
  stored as `pyvars:<file>`. The parser tells which files the caller has the name from (`RawCodeEdge.module_var`), so a
  same-named variable of another imported file is not taken. A variable whose type changes wakes its users like a class
  whose base changes. Not followed: a variable passed on by a plain module (`from b import svc` in `a.py`, then
  `from a import svc`), only by a package's `__init__.py`.

## 2026-12-22 — a day of fixes found by use (phases 42 to 52)

What changed is in `CHANGELOG.md`; this lists decisions and what is left. Work went into integration branches
(`batch/2026-12-22-a`, `-b`), each with one CI run, because every push to master is installed PC-wide and re-indexes.

- **Imports wait for their file.** `DeltaGraph.importWords` goes to `unresolved_refs` as `import/<word>`; TypeScript and
  JavaScript use the whole path (`importPathKey`), since words such as `types` pass the limit of 200 waiting files.
- **Type-only import cycles stay violations** of the built-in cycle rule: they are compile-time dependencies.
- **A typed object literal with a function in it is a `class` node** that implements its type, so interface dispatch and
  `find_dead_code` see its members. Typed plain data is not a symbol.
- **Markdown is not a reference** for `find_dead_code`: documentation describes code, it does not call it.
- **Tools that list everything are limited** (100 results; 50 violations) with a note that gives the full count.
- **The TypeScript parser keeps parsed files for the life of a worker** (phase 50). Memory grows with the number of files
  ever imported; a bound is under measurement.
- Left: annotations on a Markdown heading with a non-ASCII title are found under the old and the new slug, but their
  rows are not rewritten (`rekeyLegacyAnnotations`); Java and Kotlin imports across build modules, Rust `#[path]` and
  `impl` for a type of another file are not resolved; symbols with the same name hide each other in `find_dead_code`.

## 2026-12-21 — the sidecar pools by the last token, with instructions (phase 41)

- Plan, measurements and limits: `agent_docs/phase41-sidecar-pooling-plan.md` (inbox #33).
- **Decision**: the model name stored with a vector names the method (`...@4db2351 last-token nl2code`), and a
  different name makes the vector stale. Changing pooling or instructions later must change that name.
- Right padding is set explicitly, so a vector does not depend on its batch; the stub pads left by default to catch
  its removal.

## 2026-12-18 — the Jina sidecar ships again (phase 38)

- `scripts/cynapx_embedder.py` and `scripts/requirements-ml.txt` are tracked (`.gitignore` exceptions), so git, the npm
  package (no `files` field; checked with `npm pack --dry-run`), the release archive and the Docker image carry them.
  The image has no torch, so it still answers with keywords.
- Protocol: every reply carries the request id (errors too), an empty batch is answered, stdin is UTF-8, a missing
  package is a `{"status":"failed"}` start. Model pinned at revision `4db2351`; the repository holds no code and
  `config.json` no `auto_map` (stock `Qwen2ForCausalLM`), so `trust_remote_code` is gone, not pinned.
- Mean pooling ignores padding (PM decision #318). Tested with stub `torch`/`transformers` modules on `PYTHONPATH`
  (`tests/fixtures/embedder-stub`); no real model was run.
- Follow-up: the model card uses last-token pooling and task prefixes (query vs document). Switching needs a
  comparison on the real model and a query/document flag in the protocol.

## 2026-12-18 — release 4.11.0

- Version 4.11.0 on `ed25fd5` (force-reindex, incremental index integrity, shared embedding provider, Phase 35). The owner pushes tag `v4.11.0`;
  `release.yml` then builds the GitHub Release from the `## [4.11.0]` section. No 4.x tag existed before this one.

## 2026-12-18 — one embedding provider per process (TASK-020)

- `McpServer` creates the provider, every `UpdatePipeline` gets it, and the lifecycle disposes it once. Measured on the
  real server with two projects: three providers before, one after.
- `PythonEmbeddingProvider` has two first-in-first-out queues, searches before index batches; it sets the time limit
  itself (`limitsRequestTime`), because a caller's timer would count the wait. OpenAI and Ollama do not queue and
  keep the manager's timer.
- **Decision**: a start-up that exceeds 30 s fails the waiting requests but does not kill the sidecar, since a first
  start downloads the model. A sidecar that hangs while starting therefore costs each later request 30 s.
- **Known limits**: a search can wait for one running batch (up to 120 s). `ProjectProfile.embedding` is still unused.
  `scripts/cynapx_embedder.py` is git-ignored and not shipped, so a fresh clone falls back to keyword search; whether
  to ship it is open.

---

## 2026-12-17 — `--force` rebuilds the index (TASK-020)

- `--force` did nothing when HEAD had not moved and re-read only changed files otherwise. Full scans (`--force`, a
  version change, a lost or missing watermark) now go through one path: parse every file, then empty and refill the
  index in one transaction (`processBatch` with `replaceAll`).
- **Decisions**: replacing beats clearing first (a crash left an empty index) and scanning over the old rows (rows of
  deleted files stayed). A rebuild that would lose data is *refused*, as a return value, so the server keeps serving
  the old index; an unexpected exception still ends the process. Start-up options apply to the projects given at
  start: `initialize_project` indexes even under `--no-index`, and a promoted Terminal does not apply `--force`.
- Found on the way and fixed: `--no-index` / `--no-watch` were never honoured (commander stores `index` / `watch`);
  non-ASCII file names were skipped by full scans; projects in a subfolder of a repository got wrong paths from
  `git log` / `git diff`; a tracked file missing on disk caused a full scan on every start; the test suite wrote to
  the real `~/.cynapx`.
- **Known limits**: a file that never parses keeps the watermark empty, so every start rebuilds the whole index (its
  name is logged). A project given with `--no-index` can only be indexed later with `check_consistency`
  (`repair: true`) or a restart, since `initialize_project` reports it as already indexed.
- **Open follow-ups**: `--path A B` reads `B` as a command; one-shot commands are rejected by commander ("too many
  arguments"); only the first project of a process is locked.

---

## 2026-12-07 (late night) — 4.10.0: architecture check reports a missing declaration (decision D14)

- Owner decided: with no declared architecture, `check_architecture_violations` reports "no declaration" instead
  of heuristic violations. The heuristic run stays available behind `include_heuristic: true` (no feature removed),
  its findings labelled `heuristic: true`. Declared projects unchanged. Tests 987 → 990.

---

## 2026-12-07 (night) — 4.9.0: real-project check before deployment (HANDOVER §5 item 12)

- Owner asked to test everything testable before real deployment, fix it, and deploy quickly.
- Edge audit on Slim + league/container (PHP), KotlinPoet, MediatR (C#), leveldb (C++): index each, list resolved
  calls with the call-site line, flag lines that do not contain the target name, sample the rest by hand.
  PHP and C# clean. Found: forward declarations as classes, export macros (`class LEVELDB_EXPORT X`), case-insensitive
  matches (`env()`→`Env`, Go `new()`→`New`, 3 Go stdlib FPs removed), nested `SkipList::Iterator` taken for
  `Iterator`, Kotlin ktfmt headers unparsed (28 of 128 files had errors; 11 after). Python/Go stdlib otherwise unchanged.
- C++ fields across header/source and dispatch to out-of-line overrides: leveldb 2,039 → 3,946 resolved calls.
- MCP stdio smoke (`smoke.js`: SDK client, 20 tools in sequence, separate HOME) on all four languages. Found:
  `initialize_project` wrote `.cynapx-config` into the project when `zero_pollution` was omitted (schema default
  not applied); tools failed during `--path` startup indexing; `get_setup_context` threw with no project;
  `get_callers` included the `defines` edge; capitalized qnames not found; C++ dead code all LOW and full of
  constructors/destructors (93 → 6, the one HIGH is code under `#if 0`).
- Tests 972 → 987. Gold set 174/174.

---

## 2026-12-07 (latest) — 4.8.0: Kotlin, C#, PHP, C and C++ measured (HANDOVER §5 item 11)

- Gold sets for five more languages. First measurement 28/63: PHP 1/13 (member and static calls were never
  captured), C++ 1/13 (`.h` parsed as C, out-of-line `Client::run` not tied to its class, namespaces in qnames,
  includes not resolved to files), Kotlin 8/17 (`object` not captured, constructor properties and loops untyped,
  bare calls to top-level functions became `Main.configure`), C# 12/14 (`base.`, `foreach`), C 6/6.
  After: 171/171 across ten languages, no false positives.
- Two precision guards found by tests while building: out-of-line lookup by member path alone matched a
  same-named Python class in another module (now only C/C++ files that include the type's header), and a C
  header with `struct point {` was routed to C++.
- Real-code check, C++ only (none of PHP/Kotlin/C# on disk): node-tree-sitter and better-sqlite3 bindings,
  277 → 539 edges. Sampled additions were all correct; one false positive (`INIT(...)` macro resolved to
  `Init()` through case-insensitive lookup) fixed by skipping all-caps calls in C/C++. The 32 "lost" edges are
  the same edges under their new names.
- C++ qnames changed (namespaces dropped, `Type::m` → `Type.m`); annotations are re-keyed during the
  re-index (`rekeyDroppedScopes`). Found while writing its test: `rekeyLegacyAnnotations` was handed an
  iterator, so a second pass over it saw nothing.
- Commits for this work were refused by the session's permission classifier; the owner was asked.
- Next (HANDOVER §5 item 12): C++ field types across header/source, dispatch to out-of-line methods,
  a real-project check for PHP/Kotlin/C#.

---

## 2026-12-07 (later) — 4.7.0: local collections, element access, TypeVar (HANDOVER §5 item 10)

- Gold set: 12 new edges (incl. Python constructor injection, added after noticing the pattern was missing);
  before 96/108, after 108/108. Against 4.6.1: Go text/template +1 correct (`args[0].String()`), Python email
  unchanged (unannotated), nothing removed.
- Resolution gaps left are long-tail. Proposed next (HANDOVER §5 item 11): gold-set coverage for Kotlin, C#, PHP
  and C/C++, which have never been measured.

---

## 2026-12-07 — 4.6.1: critical cross-spawn advisory

- Session start: `npm audit --omit=dev` showed a critical advisory in `cross-spawn` 7.0.6 (under the MCP SDK),
  published after the 11-30 weekly run (which passed). Shipped alone as a patch before the next feature work.

---

## 2026-11-29 (later) — 4.6.0: generics, unwraps, loops (HANDOVER §5 item 9)

- Gold set: 17 new edges in all five languages; before 83/96, after 96/96.
- The real-code check found nothing at first (stdlib loops iterate fields, not parameters), so loops over the
  caller's own fields were added: Go text/template +7. It also exposed a false positive that predated this work:
  `for _, c := range c.Args { c.Copy() }` was resolved as a recursive call on the receiver. Fixed and added to the
  gold set. The first fix was too broad: it lost 6 correct edges in Go (a local holding a receiver-call result)
  and 1 in Python (`self = str.__new__(cls)`), so shadowing is now limited to Go receiver names. Final, against
  4.5.0: Go +8, −1 (the false positive); Python unchanged.

---

## 2026-11-29 — 4.5.0: impact through interfaces (HANDOVER §5 item 8)

- Session start (4 weeks idle): fresh container, `npm ci`; 2 moderate prod advisories (hono, @hono/node-server).
  The weekly job had run green on `release` every Monday because its gate was `--audit-level=high` → fixed and
  gate lowered to moderate (D12). Issue #21 was still open: `Closes #21` only auto-closes on the default branch
  (`release`); closed by hand.
- Owner approved the dispatch design (D13). Gold set: 5 interface-call cases, one per language (79/79).
  Interface methods are now nodes in Go, Rust and TS; dispatch is added at query time.
- Real code: Go text/template +10 static edges (calls on `parse.Node`), none removed; dispatch probes correct,
  including methods promoted through embedding (`NodeType.Type` → `Node.Type`). The first probe found nothing
  for `ListNode.String`: promoted methods were missing from the method set, and the package-directory match
  swallowed subpackages. Both fixed before commit.

---

## 2026-11-02 (latest) — 4.4.0: return types, fields, Go embedding (HANDOVER §5 item 7)

- Gold set: 20 new edges; before 62/74 **plus a false positive** the new cases exposed (`self.client.configure()`
  matched the imported module `client`; latent since 4.1). After: 74/74, none.
- Cross-check against 4.3.0 on unseen code: stdlib `email` +28, Go `text/template` (copied with a `go.mod` so its
  internal imports resolve) +22, nothing removed. Every one of the 50 additions read and correct — including
  promotion through Go embedding (`Template` embeds `*parse.Tree`) and 3-deep return-type chains.
- Next: interface dispatch needs a design decision first (HANDOVER §5 item 8).

---

## 2026-11-02 (later) — 4.3.0: typed locals, super, inheritance (HANDOVER §5 item 6)

- Gold set first: 18 new edges in new files. Before: 41/54; after: 54/54, still no false positives.
- Cross-check on stdlib `email` vs 4.2.0: +164 edges, 0 removed. A first sample of 20 caught one false
  positive (`parser.Header().append` → an unrelated `header.Header.append`; matching `Type.member` by
  name across same-named types). Fixed by resolving the type first, then the member on it or its bases.
  20 + 20 more sampled after the fix: all correct, including multi-level inheritance across files.
- Found on the way: the Kotlin call query captured method calls' receivers instead of the method.
- `find_dead_code` on `email`: same 13 reported; set-aside 110 → 82 (28 functions gained real callers).
- Remaining gaps recorded as HANDOVER §5 item 7.

---

## 2026-11-02 — advisories again, and why nobody was told

- `npm audit` found 7 new advisories (5 prod, 1 high: body-parser DoS) published since 4.0.0. Fixed by raising
  the override floors; 0/0 again.
- **The weekly maintenance job never ran.** Scheduled workflows fire only from the default branch, and the
  default branch is `release` (still 3.1.0), not `master`. The same cause meant `git clone` installs still got
  3.1.0 with its 12 advisories. Owner decided: merge PR #24, then fast-forward `release` to `master` after
  each merge (HANDOVER gotcha 17). No 4.1.0 tag (owner's call).
- **4.2.0** (same day):
  - #21 `find_dead_code`: only functions and methods, implicit calls excluded, name-reference filter.
    Issue-shaped fixture 36 → 2 (exactly the dead ones); stdlib `email` 0 → 13 (3 getattr dispatch, 10 public API).
    Attaching the reporter's project (Pixlato) to measure directly was refused by the session's
    permission classifier, so the fixture reproduces its shape instead.
  - Found on the way: `processBatch` never stored test specs (only the watcher path did, since 2026-06-17),
    and the tree-sitter parser marked everything `public` with no modifiers. Both fixed.
  - `purge_index` / `cynapx-admin purge` keep annotations (set aside beside the DB, restored on next open).

---

## 2026-10-12 (latest) — 4.1.0: call-edge gold set and resolution (HANDOVER WP-3 item 3)

- **v4.0.0**: merged to master (PR #23, CI green). The tag is **not** pushed: GitHub refuses non-branch
  refs from agent sessions (`only branch updates are permitted`; HANDOVER gotcha 14). Owner creates it.
- **Gold set**: 5 languages, 36 hand-verified call edges, keyed by definition site. Ratchet test +
  `npm run goldset` report. Baseline at start: precision 96%, recall 61%.
- **Root causes found and fixed**, in order of impact:
  1. Tree-sitter named members `file#member`, so a method and a same-named function collapsed into one
     node (and every `fold` method in a file became one node). Now `file#Type.member`.
  2. The pipeline resolved any unmatched name to the first symbol in the DB with that name — the source
     of the Java false positive. Now scoped: caller's file → its imports → its directory → unique.
  3. Qualified calls were dropped: Go `util.Format`, Rust `util::log` (the `:` type-hint split mangled
     it), Java `Util.log` (captured bare). Now resolved via imports (module) or type members.
  4. `self`/`this`/Go receiver calls, and calls through typed parameters, now resolve to the type.
  5. TypeScript: imported identifiers resolved to the import alias in the caller's file.
- **Result**: precision 100%, recall 100% on the gold set. **Cross-check on unseen code** (Python stdlib
  `email`, old vs new resolver, compared by definition site): +153 edges (sample of 25 all correct),
  −16 (every one a collapsed-node artifact now at the right definition, or a wrong guess such as
  `utils.decode_params → _header_value_parser.quote` when utils imports `quote` from `_parseaddr`).
- **Annotations**: keyed by qname, so the rename would orphan them. The automatic re-index (minor
  version change) moves them when unambiguous.
- **Decisions**: D10 precision over recall for ambiguous calls; D11 release as 4.1.0.
- **Open follow-ups** (HANDOVER §5 item 6): assignment-inferred receivers, inherited/`super()` calls,
  Python absolute self-package imports. Also noticed: `purge_index` deletes annotations with the DB, and
  the 4.0.0 upgrade notes recommend it — 4.1.0's automatic re-index avoids that path, but `purge_index`
  itself still discards cross-session memory.

---

## 2026-10-12 (later) — v4.0.0 release blockers found after the PR went up

- The repo's own MCP server still failed to connect after the source-runner fix: a cold
  start took 32.6 s to answer `initialize`, over Claude Code's 30 s connect timeout.
- Root cause: the "No parser found" noise was not harmless. Unparseable tracked files counted
  as batch failures, so `lastIndexedCommit` never advanced and every start re-indexed all
  286 files. Fixed by skipping them; one shared parser factory for workers and main thread
  (the main thread's set lacked `DependencyParser`). Cold start now 1.8 s.
- Also fixed the ordering: the stdio transport now connects before the initial sync, with
  tools gated on readiness, so a first index of a large repo stays inside the timeout.
- CI: native builds had been skipped on master since June; once they ran, `windows-latest`
  (VS 2026 vs node-gyp) and the retired `macos-13` broke them. Runners pinned.

---

## 2026-10-12 — v4.0.0: stabilization and tool profiles (HANDOVER WP-1, WP-2)

- **Shipped on the branch, released as 4.0.0** (PR to master pending owner merge + tag):
  advisories 12 → 0 (prod) and 0 (full tree); tool profiles `frontier` (default, 21 tools,
  embeddings off) / `full` (27); weekly maintenance workflow; tests 882 → 904.
- **Found and fixed beyond the plan**: source-run path broken since 2026-06-15 (root cause of
  the repo's own MCP server failing to connect); stdio server ignored stdin EOF and could be
  orphaned holding the lock; index-time embeddings ignored `CYNAPX_EMBED_*`; unknown tool
  names hung until indexing finished; npm 10.9.x cannot freshly resolve this manifest
  (lockfile regenerated with npm 11 — `npm ci` on npm 10 is fine).
- **Decisions added** (HANDOVER §6): D8 profile is per process, not per project; D9 release
  is 4.0.0, not 3.2.0.
- **Open follow-ups**: ~~the indexer logs "No parser found" for unparseable files (noise,
  harmless)~~ — wrong, see the entry above; `ProjectProfile.embedding` is loaded
  but never read (kept per the no-deletion rule; docs no longer claim it works); the
  scheduled workflow only starts firing once it is on master.
