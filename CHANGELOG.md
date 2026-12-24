# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **One installation for every project that keeps itself up to date.** `node dist/cli/updater.js` installs Cynapx into `~/.cynapx/app`; MCP clients register `~/.cynapx/app/launcher.js`. New commits on `master` are installed once their CI has passed and they have passed a test run, and open sessions change over without reconnecting. See the README.
- An index is rebuilt when the indexer's sources or parsers changed, not only when the version did. **Every existing index is rebuilt once after this update** (not for the release archive, npm package and Docker image, which carry no sources and still go by the version).
- **The Jina embedding sidecar ships with Cynapx again.** `scripts/cynapx_embedder.py` and `scripts/requirements-ml.txt` are in the repository, the npm package, the release archive and the Docker image. Before, a fresh install under the `full` profile had no sidecar and searched by keyword only. The sidecar needs Python 3.9 or later with `torch` and `transformers` 4.53 or later (`pip install -r scripts/requirements-ml.txt`); the Docker image has Python but not these packages, so it still searches by keyword.

### Changed
- **Semantic search with the Jina sidecar finds code better.** The sidecar now embeds the way the model was trained: by the last token, with one instruction for search text and another for code (MRR 0.911 → 0.944 on 80 description-code pairs of this repository). Vectors made another way are embedded again by themselves, as are vectors of another OpenAI or Ollama model with the same dimension, which used to stay. Only the `full` profile or `CYNAPX_EMBED_PROVIDER` turn embeddings on. A `query_embedding` passed to `search_symbols` must come from the index's model and method.

### Fixed
- **Python types are read as current code writes them.** A call through `x: Client | None`, `Optional["Client"]`, `Union[Client, None]`, a function that returns `Client | None`, an annotated local or class field, a walrus, a comprehension, or the values of a `dict[str, Client]` had no edge. Neither had any through a class with a leading underscore (`super().run()` of a `_Base`, `x: _Base`) or a module variable written like a constant (`CACHE.get()`). A loop variable, or a name given a new value, has the type it has at that place. In four annotated libraries (httpx, httpcore, starlette, rich) 141 more calls are found and none is lost.
- **After an edit the index is the one a full index would give, in Go, Java, Kotlin, C#, PHP, Rust and C++ too.** A call that had been resolved stayed where it was when a nearer definition appeared, when a second one made the name ambiguous, or when that one went away again. A `go.mod` that is added, removed or names another module now counts for the imports of the files below it, as do the PSR-4 folders of a `composer.json`. In random edits of small projects 40 of 280 differed from a fresh index; now none does.
- **An external package is not a symbol of your project that has its name.** `import "log"`, `use serde::Serialize` or a dependency in `package.json` could become a dependency on any function, class or configuration key called `log`, `Serialize` or `typescript`, even one of another indexed project.
- **Indexing languages other than TypeScript is much faster**: C++ 37 s to 14 s (132 files), C# 40 s to 18-25 s (242 files), Java from over 110 s to 17-26 s (271 files), on a busy PC. The queries of a language were compiled again for every file, and each Java or Kotlin import tried to open files that do not exist. An edit of a class with overloaded methods no longer reads its callers again when nothing they see changed.
- **REST API matches MCP tools and OpenAPI.** Endpoints return `503 NOT_INITIALIZED` instead of `500` when no project is loaded, `/api/graph/callers` and `/api/graph/callees` follow call edges only (`calls`/`dynamic_calls`), `/api/analysis/impact` follows interface/base dispatch and excludes self, `/api/analysis/hotspots` accepts `limit`, `/api/graph/export` supports `mermaid`/`graphml`/`dot`, and large `max_depth`/`limit` values are clamped to 20/200.
- **The Jina sidecar embeds faster and says why it cannot start.** A request is run in small groups of similar length, so short texts are no longer padded to the longest one: 50 texts took 47 s instead of 119 s on a busy CPU, close to the 120 s limit before, with the same search quality. When `torch` or `transformers` is missing, the reason is logged and search uses keywords at once; before, the reason was dropped and the start was tried four times.
- **Tool answers that misled an agent.** `get_callees` lists calls only (it also listed what a symbol contains, defines or inherits). `add_annotation`, `get_annotations` and the specs of `get_related_tests` accept a name in the spelling on disk, as the other tools do. `get_risk_profile` and `propose_refactor` report an unknown symbol as an error, not as `null`. `analyze_impact` and `propose_refactor` no longer count the symbol itself. `analyze_impact` refuses a `max_depth` that is not a number. `get_hotspots` takes a `limit` and says when more match; `get_symbol_details` says when annotations or specs are cut. `get_recent_changes` no longer asks for `backfill_history` when only `since_days` was too short.
- **Declared architecture rules are checked as declared.** A rule names layers, but only folders of that name were looked at: with a layer `data` at `src/persistence/`, a violation was not found and the rule was called healthy. `from` and `to` now stand for the files of the layer's `pathPattern` (a regular expression or a glob, against the path relative to the project root), and for a folder only where no layer has that name. `cynapx.architecture.json` and `arch-rules.json` are read whenever they are asked for, so an edit counts without a restart and a deleted file no longer leaves its rules behind. Of two rules with one name, the one in `cynapx.architecture.json` counts, not the older file's. Inheritance, implemented interfaces, dynamic calls and reads or writes of data count as dependencies too. A file that cannot be read is reported as such, and a rule that no indexed file can break is `unmatched`, not healthy.
- **TypeScript and JavaScript: getters, setters and constructors are symbols.** What one calls belonged to its class. Now `Foo.constructor` and `Foo.size` own the calls in their body, and reading or writing `foo.size` (also `foo['size']` and `{ size } = foo`) is a call of it, so `get_callers`, `analyze_impact` and `find_dead_code` see it. A getter and its setter are one symbol. `get_callers` of a constructor lists who does `new Foo()`, marked `via` the class. A read through an interface that declares a plain property does not lead to the getter behind it.
- **`get_symbol_history` and `get_recent_changes` tell which symbols a commit changed.** Both gave every symbol of a file all commits of that file. They now ask git about the lines, need no `backfill_history`, and see new commits at once.
- **A folder outside git is indexed**, from the files on disk. It used to be "successfully initialized" with an empty index. `initialize_project` now says how many files, symbols and relationships the index has, or that it is empty.
- **The file watcher works in more places.** A project below a dotted folder, such as a worktree in `.claude/worktrees`, was never watched. A link back to a parent folder ended all watching without an error; linked folders are no longer followed. A file written while the first indexing runs is taken in when that ends.
- **What changed without a commit while no server ran is taken in at the next start**: files edited, added or deleted. Only commits were looked at, so an index opened on a working tree with changes was out of date until each file was saved again.
- **A server gives memory back when it is idle.** After an index its four worker threads kept the TypeScript programs of the project for as long as it ran, more than 1 GB. A minute without work ends all but one, 15 minutes that one too: 1,670 MB, 520 MB, 110 MB for 220 files. Threads now start as they are needed.
- **Windows: the file watcher uses one handle for the project** in place of one for each file. Setting it up held the server for 10 s after each start in a project of 3,000 files, now 0.4 s, and folders of the project can be deleted while a server runs.
- **A call during a long indexing is answered after 20 seconds**, saying that the project is still being indexed. It was held until the index was done, 100 s in a project of 1,700 files after each update, and a session served by another one got a bare timeout after 30 s. `CYNAPX_READY_WAIT_MS` changes the time.
- `search_symbols` without an active project is an error. The empty list it gave reads as "no such symbol".
- **`check_consistency` looks at the files that git has**, and at documents and settings too. It searched the disk and took whole copies of a project in `.claude/worktrees` for missing files: 101,066 in one project, 189 s, and `repair` would have indexed them. Now 4 s. Its lists name at most 100 files each. What `.git/info/exclude` leaves out is left out by the watcher as well, and dotted folders such as `.venv` by the index of a folder outside git.
- `check_consistency` with `repair`, which the server also runs by itself when its counts disagree, no longer empties the index while the project's drive or folder is out of reach.
- `get_hotspots` leaves out data files (a generated JSON schema was the top hotspot by `loc`); `find_similar_symbols` takes a name as it is written on disk; `get_remediation_strategy` refuses an object that is no violation in place of advice about "undefined".
- The example outputs in the guides are those the tools really give. Most had never matched.
- **Shorter answers.** Lists (`search_symbols`, `get_callers`, `get_callees`, `analyze_impact`, `get_hotspots`, `find_similar_symbols`) have one entry on each line, and signatures are on one line. `analyze_impact` gives `through`, the symbols between the two ends, in place of `impact_path`, which repeated both ends in every entry.
- **`search_symbols` answers questions better**: the words are looked for inside names and in signatures and docstrings, without endings (`annotations`, `renamed`), and a rare word counts for more than a common one. With 433 commit messages as questions, a function that the commit wrote is in the top five for 55% (37% before).
- `search_symbols` goes on to symbols with some of the words when only a test, a file or a description has all of them: "send message to agent" found one test and not `send`.
- **`get_risk_profile` counts the commits that changed the symbol**, up to 20. It counted those the index keeps of the file, at most 5 of the 20 that count in full, so no symbol could reach `CRITICAL`.
- `find_dead_code` no longer lists methods of a class with a base from a library (`do_GET` of a `BaseHTTPRequestHandler`), nor code in test files.
- **Python: `self.m()` in a mixin leads to the class that inherits it**, when neither the mixin nor its bases have `m`; so does `self.db.save()` when a base, or the class that inherits a mixin, sets `self.db`.
- **Python: `svc = make()` has the classes that `make` creates in its `return`s**, without an annotation. If there are several, a call `svc.run()` leads to the method of each.
- Python: after an update, a class imported inside a function was not found for a file that had not changed itself.
- **`get_related_tests` finds the tests that reach a symbol through other functions** (`indirect_tests`, with the function the test calls) and lists the files to run (`test_files`). Tests that only get there through an interface or base method are apart (`possible_test_files`). For a private helper the answer used to be empty.
- TypeScript and JavaScript: `run!()`, `(run as Run)()`, `run.call(x)`, `run.apply(x)`, a tagged template and a decorator without arguments are calls.
- **TypeScript and JavaScript: a class that extends or implements something from another file is linked to it.** With `import { Repo } from './repo'`, `class FileRepo implements Repo` had no edge at all, so callers through the interface were missing from `get_callers` and `analyze_impact`.
- **A function used as a value is linked to where it is handed over**, in TypeScript, JavaScript and Python: `setTimeout(tick)`, `onClick={save}`, `{ run: handler }`, `command=self.apply`, `Thread(target=run)`. Nothing seemed to use such a function. `get_callers` and `get_callees` mark these entries `as_value`; they do not count as calls in `fan_in`, metrics or `find_dead_code`.
- Parsing Python takes about a fifth less time (34 files of one project: 16.7 s to 13.7 s of CPU), with more found. TypeScript takes about an eighth more.
- Parsing languages other than TypeScript takes less time again, with the same result: 34 Python files 11.7 s to 6.2 s, Go, Java, C# and C++ 20 to 29% less. Complexity is counted by one search in the syntax tree, and the parent of a node is looked up once.
- Indexing TypeScript and JavaScript takes about a fifth less time: the compiler no longer searches the disk, for each file, for packages that replace its own library files.
- `get_symbol_details` of a class, file or function that is too long to show lists what it defines, with lines and signatures. Before, one saw the first 50 lines, in a class its fields.
- `backfill_history` and `re_tag_project` take effect at once. Symbols asked for before kept their old history and tags until the next file change.
- `search_symbols` advises English words when a Korean question finds no code.
- `search_symbols` lets sections of documents and code take turns after the first section. Before, long sections could fill the whole answer.
- `search_symbols` takes the particles and common endings off the words of a Korean question: `서버를 종료하는 곳` finds what is described as `서버 종료`, and `run.py를` finds `run.py`.
- `check_consistency` reads the commits of all files in one pass: it started a `git log` for each file, which took over two minutes in a project of 331 files.
- `analyze_impact` of a function or method lists what uses it, no longer everything that imports its file: `getDirSizeMB`, called in one place, had 211 impacted symbols. A note names the importing files without a known call, and an empty list says that it is no proof.
- `get_related_tests` names a function once, with the tests that come in through it, in place of once for each test: about half the size. `indirect_tests` has entries of `through`, `distance` and `tests`.
- `get_project_overview` finds where a project starts: what `package.json` and `pyproject.toml` declare, the script of a web page, `main` functions, FastAPI and similar applications or the function that makes one, the roots of a Next.js application, a C# `Program.cs` without a `Main`, Python files with a `__main__` guard. Before, only TypeScript files named `main`, `bootstrap` or `index` counted. The tech stack leaves out what tests use as samples.
- `get_setup_context`: the disk use and its warning count indexes and backups, not the installed versions, which `cynapx-admin compact` cannot shrink. It also answers sooner.
- TypeScript: `onChange(x)` in a component that takes `({ onChange }: Props)`, or after `const { onChange } = props`, leads to `Props.onChange`, as `props.onChange(x)` does.
- TypeScript: a file that imports a `type` is resolved again when that type is added, changed or removed. After such an edit calls could be missing until the next full index.
- TypeScript: a member of an interface or `type` that is written as a property, `getContext: () => Context`, is a method as `getContext(): Context` is. `deps.getContext()` led nowhere.
- JavaScript and TypeScript: `await import("./lib.mjs?t=" + Date.now())`, which loads a module anew, is an import of that file, and what is taken from it is linked.
- **Kotlin and PHP: a function imported by name is the one that is called.** With `import p.help` or `use function P\help`, `help()` was linked to a `help` in the caller's own folder when there was one, and `import p.help as h` or `use function P\help as h` was not followed at all.
- **React: `const save = useCallback(() => ..., [])` is a function like any other.** It could not be found, its calls counted for the component, and `onClick={save}` led nowhere. The same goes for `useEffectEvent`, `debounce`, `throttle` and `once`.
- **Python: reading or writing a `@property` or `cached_property` is a call of it.**
- **TypeScript and JavaScript: a member that comes, goes or changes its type moves the edges of files that use it**, also through a base class.
- **Creating an object is a call, and leads to its constructor.** `new Client()` in Java, C#, PHP and C++ gave no edge, so nothing seemed to use the class. In Python and the others impact analysis of what a constructor calls stopped at the constructor; now it goes on to whoever creates the class. This includes `super(...)`, C# `new()` and `: base(...)`, and PHP `new self`. Not yet: C++ objects without `new` (`Client c(1);`) and C++ constructors defined outside their class.
- A C# method that returns a class (`Client Make()`) no longer adds a second symbol named after that class.
- **TypeScript and JavaScript: a member added to a class reaches the files that already used it.** A call of a method the class did not have yet stayed without an edge until the calling file changed.
- `get_annotations` and `get_recent_changes` refuse a `limit` that is not a positive integer, as the other tools do; `0` used to return one entry.
- A dependency cycle made or removed by an edit shows at once in `check_architecture_violations`; it could take a minute.
- A search for `%` or `_` looks for that character instead of returning every symbol.
- **TypeScript and JavaScript: files and functions that were missing from the graph.** `.tsx`, `.jsx`, `.mts`, `.cts`, `.mjs` and `.cjs` files are indexed and watched. A function held by a variable, a class property or a module-level object (`const run = () => ...`), an anonymous default export, and in plain JavaScript one assigned to `exports`, a prototype or `this`, is a symbol that owns the calls in its body; those calls used to belong to the file. `new Client()` and `<Card />` count as calls.
- **TypeScript and JavaScript: symbols no longer share a name by accident.** A name is now the path of the declarations around it: `outer.helper`, `Namespace.init`, `api.get`, `Client` for `export default class Client`. Before, two nested functions, namespace members or object methods of one name in a file were stored as one symbol with the edges of both, and a call through a parameter could reach a function that happened to have its name. Annotations on renamed symbols move along when the new name is unambiguous.
- The file watcher no longer writes to an index that was closed: changes that arrived while `purge_index` or a shutdown was under way were still processed afterwards.
- `cynapx-admin restore` reports a damaged `backup-meta.json` instead of ending with a stack trace.
- One-shot commands print only the result on stdout; notes and errors go to stderr, so the output can be piped to `jq`.
- **Other languages: types and names that were missing or merged.** Java enums and records, C# structs, enums and records, and PHP enums are symbols that own their methods. Rust methods of `impl<T> Repo<T>` belong to `Repo`, and an `impl` block no longer overwrites the lines and visibility of its struct. Python functions nested in a function are named `outer.inner`. Methods of anonymous Java and Kotlin classes no longer take the name of a method of the class around them. Calls through a Go `&Stack[int]{}` resolve, and Go imports are no longer symbols.
- Renaming a file only in case (`util.py` to `Util.py`) on Windows or macOS no longer leaves its old edges beside the new ones.
- Turning embeddings on, or changing their provider or model, takes effect at the next start. Before, vectors were made or renewed only once a file changed. Two refreshes no longer run at the same time and embed the same symbols twice.
- Imports are no longer stored as symbols (`<stdio.h>`, `unknown_use_declaration_4`) in Java, C#, Kotlin, C, C++, Rust and GDScript either, and each is one dependency of its file instead of two.
- **Keyword search finds what an agent types.** `calculate checksum`, `calculate_checksum`, `executeTool()`, `src\\utils\\paths.ts`, words of a docstring, a small typo and question words around a name used to give nothing or the wrong symbol. On 38 queries written for this repository the right symbol came first 34 times instead of 15. No re-index is needed. A damaged database is reported as an error instead of an empty result.
- The updater's log no longer repeats an error's output and is kept under 256 KiB.
- **Imports between files of a project are dependencies** in TypeScript, JavaScript, Rust, Java, Kotlin and PHP too, as they were in Python, Go and C. Architecture checks now see cycles between such files, including those made only of type imports.
- A call through a module (`import * as b`, `b.run()`) that is written before `run` exists gets its edge when `run` is added, and an import of a script without `import` or `export` is a dependency.
- A file imported before it exists is linked when it appears, in every language. New files of a Go package no longer wait for a server restart.
- **Indexing TypeScript and JavaScript is about 3.5 times faster** (this repository: 69 s to 19 s with four workers), with the same result.
- **Long answers are cut, and say so.** `get_callers`, `get_callees` and `analyze_impact` return at most 100 results and `check_architecture_violations` 50 unless `limit` asks for more; a note gives the full count. The nearest symbols and the declared rules come first.
- **`find_dead_code` can be trusted more.** On this repository and one Python/React project 8 of its 19 findings were really unused; now all 10 are. CI jobs, default exports, functions called only from files without a parser, and members of a typed object literal are no longer reported, and a mention in Markdown no longer hides dead code. The answer says what it did not judge.
- `get_related_tests` also lists the tests that call a symbol directly, as `calling_tests`.
- `get_recent_changes` lists at most 20 symbols a commit, and an architecture violation names its two symbols without their history: a small repository's answer was 131 KB.
- **A full index reads the git history in one pass** instead of one `git log` per file: about 2 s instead of a process for each of 2,724 files. A copied file no longer gets the history of its original; a renamed one keeps its own.
- **Python: a local variable has the type its own function gives it.** The same name in a function or class inside another one no longer counts, and a function inside sees the variables around it. A type written with its module (`concurrent.futures.Future`) is looked for in that module only, not in any imported file with a class of that name.
- **Python calls through a module variable are found.** `ocr_service = OCRService()` in one file and `ocr_service.recognize()` in another: the call leads to `OCRService.recognize`. The type comes from the constructor, an annotation or the return annotation of the called function; a variable that is also bound to something else gets none, and the name must be imported from that file. 24 more calls in a FastAPI project, 17 in eight packages of the standard library, none lost.
- **A class inherits from the class it names, not from any symbol of that name.** `class QueueEmpty(Exception)` was linked to a function `exception` of another file, and of two classes of one name either was taken. A base is now looked up like a call: in the file, its imports, its package. In eight packages of the Python standard library 29 such false links are gone and 87 bases written through a module (`events.AbstractServer`) are found. When a base changes, calls through the class in unchanged files follow.
- "Symbol not found" offers up to five candidates.
- **`get_project_overview` describes the project, not its tests and logs.** It shows the directory layout, starts the documentation with the README, names the file of each section and leaves test helpers out of the most-referenced symbols. Layers that are only inferred from folder names say so.
- **Inferred layers come from the innermost folder inside the project.** Everything below a top-level `server/` or `api/` counted as `layer:api`, as did a project inside a folder of that name. Test files have no layer. `get_callees` on a file says where to look instead of returning nothing.
- A Python docstring is preferred over a comment line above the function; headings in Korean and other scripts have a name in the index.
- **TypeScript import aliases resolve** (`@/components/x`): `paths` and `baseUrl` of the nearest `tsconfig.json` or `jsconfig.json`, with `extends` and references, and workspace packages linked inside the repository. Aliases written only in a bundler's config are not read.
- Changing the module resolution settings of a `tsconfig.json` (or of one it extends) resolves the imports of the files under it again; other options do not. Annotations on a heading with accents or other non-ASCII letters move to its new name when that is unambiguous.
- A server answers its first request about a fifth sooner (2.0 s to 1.6 s on one PC): the HTTP API and the YAML reader are loaded when they are needed, and the worker threads start with the first file to parse, or after three seconds.
- Closing a server right after it started no longer ends it with a crash (exit code 134, or 0xC0000409 on Windows): a worker thread was cut off while it loaded the parsers.
- **Saving a file updates the index about 4 times faster** once its history is known (one Python project: 454 ms to 101 ms): the file's git history is read again only when HEAD moves. A full index reads the project registry once per batch instead of once per unresolved name, which had taken a third of the time there.
- **Python call graphs are nearly complete.** Calls through a module alias (`import x as A`), modules found over `sys.path` and names re-exported by a package were missing: three real projects went from 82 to 100% of the calls that can be proved to 98 to 100%. A call of a local name no longer points to a same-named function of an unrelated script.
- **JavaScript and TypeScript calls through a returned or imported value are found**: names destructured from `await import()`, constants that a factory returned, functions of a returned object. On 468 plain `.mjs` files more than 99% of the calls that can be resolved are, from 97.2%. A value that depends on a condition gets no edge, and neither does a property of an object held by a variable (`hooks.run()`), since other code may have written it, unless the object is a module or frozen.
- When a file only passes a function on (a re-export or a factory) and starts to pass on another one, its callers' edges move with it, through any number of files, and in Python also when a module behind a package is created or deleted.
- Packages declared in `setup.py` and `setup.cfg`, extras included, are no longer taken for files of the project that have the same name.
- **No more false links to other registered projects.** A name that could not be resolved in the project was looked up by its bare name in every other registered project, and the first match was taken. Vitest's `it`, for example, became calls of a Python function in an unrelated project, and `get_callers`, `analyze_impact` and dead-code results counted them. A link to another project now needs the exact qualified name of a file or symbol under that project's root. A project nested in another is not treated as remote. An install with sources rebuilds existing indexes once, which removes the old links; the npm package, release archive and Docker image do so with the next minor version.
- **The server starts again on an index built by Cynapx 2.x or earlier.** Since v3.0.0 it ended with `no such column: symbol_name`, so a project indexed back then could not be opened at all until its index was deleted.
- **Sessions opened in different projects no longer get each other's project.** Sessions started in folders that were not registered yet shared one server: the second one reported the first one's folder, initialized it instead of its own and searched its code. Each session now works on its own project from the start.
- **A session gets answers about its own project when another session's process hosts it.** A process that had added a second project with `initialize_project` answered that project's other sessions from its own first project.
- `initialize_project` reports an error when the project to add is open in another session, where it used to report success although the project could not be used.
- A folder inside two registered projects belongs to the inner one; before, the one registered first won.
- **Jina sidecar: a text's vector no longer depends on the other texts in its batch.** The mean pooling counted padding tokens. **An index built with an older local copy of the script keeps its old vectors until they are computed again, for example with `--force`.**
- **Jina sidecar: usable on a CPU with transformers 5.** That version loads the model as bfloat16, which is very slow on CPUs without instructions for it: 8 code snippets took 100 seconds, so a batch of 50 could not finish within the 120-second limit. On a CPU the model now runs as float32 (50 snippets in about 40 seconds on the same machine). GPUs are unchanged.
- Jina sidecar: every reply carries its request id, errors included, so a late answer is never taken for the next request; an empty batch gets an answer instead of none; input is read as UTF-8 whatever the system code page (Windows used the ANSI code page for a pipe); a missing `torch` or `transformers` is reported as a failed start instead of a traceback.

### Security
- Jina sidecar: the model is pinned to one revision and loaded without `trust_remote_code`, so a change to the model's repository cannot change what runs.

### Changed
- **Plain `http://` embedding endpoints on another host are refused.** With `CYNAPX_EMBED_PROVIDER=openai` or `ollama` and an endpoint such as `http://192.168.0.10:11434`, code and the API key travelled unencrypted. Such an endpoint now leaves embeddings off (search uses keywords) and logs why at start-up. `https://` and `http://localhost` / `127.x` / `[::1]` work as before; `CYNAPX_EMBED_ALLOW_HTTP=1` allows plain HTTP on a trusted network. **If you use Ollama on another machine or in another container over `http://`, set this variable or embeddings stop with this release.**
- **`GET /healthz` no longer reports the project path.** The route needs no token, so anyone who could reach the port saw where the project lives on disk. `status`, `version`, `indexed`, `uptime` and `timestamp` are unchanged.

## [4.11.0] - 2026-12-18

An index that stays correct after every save, a `--force` that rebuilds, one embedding sidecar per process, Windows CI and safe defaults (TASK-020). See [agent_docs/phase35-plan.md](./agent_docs/phase35-plan.md) and [agent_docs/phase36-plan.md](./agent_docs/phase36-plan.md).

### Changed (behaviour changes)
- **Code bodies are no longer sent to remote embedding providers by default** (S-3) — with `CYNAPX_EMBED_PROVIDER=openai` (any endpoint, including a local one) or an Ollama endpoint that is not `localhost` / `127.x` / `[::1]`, index-time snippets carry the symbol name, type, signature, tags and docstring but not the code body. Set `CYNAPX_EMBED_SEND_SOURCE=1` (exactly `1`) to send bodies again. Bodies are read only from files whose real path is inside the project, so symlinks pointing out of it are not followed. The jina sidecar and loopback Ollama are unchanged. One warning is logged at startup when a remote provider runs without the opt-in. **Remote-provider users who re-embed get vectors without code bodies, so semantic search results can change.**
- **User language plugins are opt-in** (S-1) — `~/.cynapx/plugins` is loaded only when the server runs with `CYNAPX_ENABLE_PLUGINS=1`. Only `.js` files are loaded (`.ts` is ignored). With the variable unset and the folder present, one warning is logged at startup. **If you use plugins, set `CYNAPX_ENABLE_PLUGINS=1`.**
- **File-system roots and Windows system directories cannot be registered** (S-2) — `/`, `C:\`, any drive root, and `Windows` / `Program Files` / `Program Files (x86)` / `ProgramData` on every drive (plus `%SystemRoot%`, `%ProgramFiles%`, …) are refused. POSIX system prefixes such as `/etc` now apply only on non-Windows hosts.
- **`get_setup_context` reports `ALREADY_INITIALIZED` only when a project is active** (S-7) — while the server is PENDING it now reports `INITIALIZATION_REQUIRED`, where it used to report `ALREADY_INITIALIZED`.
- **`--no-index` and `--no-watch` now do what they say.** Both were accepted and ignored: the server indexed and watched anyway. **If your MCP client configuration already contains one of them, start-up indexing or the file watcher stops with this release; remove the option to keep it.** `initialize_project` still indexes the project it adds.
- **`--force` rebuilds the index** (see Fixed). It takes as long as a first index and computes every embedding again, so use it once and do not leave it in a client configuration.

### Fixed
- **Every save made the index lose callers.** Storing a changed file deleted its symbols together with the edges other files had to them, and only parsing those files again brought them back. After an edit to `util.py`, `get_callers`, `analyze_impact` and dead-code results missed its callers in every file that had not changed. Re-saving 60 files of this repository lost 145 of 2,356 edges; now none. Edges to symbols that still exist are kept. When a symbol is renamed, moved, deleted or changes kind, the files that referred to it are resolved again.
- **A function added after its caller was saved got no edge.** Files now wait for names they could not resolve and are resolved again when a symbol of that name is added (at most 200 files per name; beyond that a warning is logged). Existing indexes get this after the rebuild that this version triggers.
- **50 or more uncommitted changes at once were dropped** by the file watcher, for example after a find-and-replace or a formatter run. It asked git for the changes, and git only knew of commits.
- TypeScript: a call into an imported file could resolve to what that file used to contain, when another worker had parsed the new version or the file had been created or deleted since.
- **`--path A B` and running a single tool from the command line work.** `--path A B` took `B` for a tool name and exited; `cynapx get_setup_context` was refused as "too many arguments". Server options go first, then the tool, then its arguments: `cynapx --path ./app search_symbols --query main --limit 5`. Mistakes are explained, and stdout carries only the result.
- The OpenAPI page showed version 1.0.0, described `GET /mcp` as open although it needs a token or an open session, and did not list `/healthz`. The interactive shell lists every tool of the active profile instead of a fixed 20, and `.semantic` accepts quotes and backslashes.
- **The server started one Python embedding sidecar per project and one more for searches**, and never stopped those of the projects itself. There is now one for the whole process. Searches go before waiting index batches, a request's time limit starts when it runs, and a sidecar that stops answering is replaced.
- The documentation called the Jina sidecar bundled; its script is in neither the repository nor the npm package.
- **`--force` did not rebuild anything when HEAD had not moved**, and otherwise only re-read the changed files. It now parses every file and replaces the index in one transaction: an interrupted or failed rebuild leaves the old index. It applies to the projects given at start, and is ignored with a warning next to `--no-index` or when another server owns the project.
- **An update could leave a project with an empty index.** After a major or minor version change the old index was deleted before the new scan; if git could not list the files, the project stayed empty and was marked as up to date. The old index now stays until the new one replaces it, and the server says why when it cannot rebuild.
- **Files with non-ASCII names (`한글.py`) were skipped by a full scan** without a message, because git prints such names quoted.
- A project in a subfolder of a git repository: changed files were looked up relative to the repository instead of the project, so updates after a commit were missed.
- A full scan after a lost commit (rebase, force-push) kept the rows of files deleted since; it now replaces the index.
- A tracked file deleted but not committed made every start index the whole repository again.
- `initialize_project` checks for system paths before creating the directory, writing the anchor file or mounting the project (S-2); previously a refused path could still be created on disk.
- `cynapx-admin restore` refuses a backup whose `backup-meta.json` points outside the central storage directory (S-4); `cynapx-admin unregister` updates the registry atomically (S-4).
- OpenAI and Ollama embedding requests time out after 30 s (`CYNAPX_EMBED_TIMEOUT_MS` to change); a timed-out semantic search falls back to keyword results (S-3).
- The TypeScript parser re-parses a changed file on Windows (script cache keys normalized).
- **Windows: a project on another drive than the server's working directory got no edges.** Symbols were indexed, but no calls, imports or inheritance, so callers, impact and dead-code results were empty or wrong. An index built that way stays incomplete until it is rebuilt: a major or minor version change rebuilds it on first start, otherwise start once with `--force`, or call `check_consistency` with `repair: true, force: true`.

### Quality
- CI `build-and-test` runs on `ubuntu-latest` and `windows-2022` (Node 22 and 24).
- Platform-dependent tests fixed for Windows; `*.snap` pinned to LF via `.gitattributes`. The stdio lifecycle test runs tsx through `node` (no `.cmd` shim) and gives the spawned server a temporary home.
- The test suite runs with a temporary home and no longer writes to the developer's `~/.cynapx`. Start-up options, version changes and projects without git are tested on the real server process.
- CI on `ed25fd5` (`ubuntu-latest` and `windows-2022`, Node 22 and 24): 1162 passed and 3 skipped on Windows, 1159 passed and 6 skipped on Ubuntu (POSIX-only and platform tests), 0 failed across 81 files; `tsc --noEmit` clean in CI; integration test 76/76 locally on Windows.

## [4.10.0] - 2026-12-07

### Changed
- **`check_architecture_violations` reports a missing declaration instead of heuristic violations.** A project with no `cynapx.architecture.json` (or `arch-rules.json`) declares no rules to violate, yet the built-in policies, which guess layers from paths and names, reported "violations" such as `util → data` on leveldb. Now the tool answers `{ "declared": false, "status": "NO_DECLARED_ARCHITECTURE", … }` with how to declare one. The heuristic check is kept: `include_heuristic: true` runs it, and its findings are marked `"heuristic": true`. Projects with a declaration are checked as before. No re-index is needed for this change, but the minor version bump triggers one

## [4.9.0] - 2026-12-07

**Tested on real projects before deployment.** The MCP server was run end to end over stdio on Slim and league/container (PHP), KotlinPoet, MediatR (C#) and leveldb (C++), and their call graphs were audited for false positives. **The index rebuilds automatically on first start.**

### Fixed
- **`initialize_project` wrote `.cynapx-config` into the project** whenever `zero_pollution` was omitted, although its documented default is `true`. It now writes only for an explicit `false`
- **Tools failed with "Project not initialized" while a project given with `--path` was still indexing**, when the working directory was elsewhere. They now wait for it. `get_setup_context` answers at once, also before any project is registered (it threw then)
- **`get_callers` listed the file's `defines` edge as a caller**; it lists calls only
- **A qname written with the path as on disk** (with capitals) is found
- **False call edges** found in the audit: C++ forward declarations (`class Options;`) were indexed as classes; `class LEVELDB_EXPORT Iterator {` was read as a function; names are matched without case, so `env()` reached `class Env` and Go's built-in `new()` reached `func New`; a nested `SkipList<K>::Iterator` was taken for the top-level `Iterator`; Kotlin class headers the grammar could not read produced calls
- **`find_dead_code`** no longer reports destructors, operators or constructors named after their class

### Added
- **C/C++ field types across header and source**: `repo_->save()` in a method defined in `.cc` resolves through the field declared in the included header. Quoted includes are found through ancestor directories and their `include/`, as in leveldb's `"db/db_impl.h"`
- **Dispatch to C++ out-of-line overrides**: `get_callers` / `analyze_impact` on `DBImpl::Write` report callers of `DB::Write`
- **C/C++ visibility**: `static` functions, anonymous namespaces and `public:` / `protected:` / `private:` sections, so `find_dead_code` can rank them
- **Kotlin classes formatted by ktfmt** (`class CodeBlock⏎private constructor(...)`), `..<` and binary literals parse; KotlinPoet went from 1,908 to 4,134 resolved calls

## [4.8.0] - 2026-12-07

**Five more languages measured.** Kotlin, C#, PHP, C and C++ now have gold sets, as Go, Java, Python, Rust and TypeScript already did. On first measurement they found 28 of 63 calls: PHP 1/13, C++ 1/13, Kotlin 8/17, C# 12/14, C 6/6. All 63 are found now (171/171 across ten languages, no false positives). A check on real C++ code (the node-tree-sitter and better-sqlite3 bindings) found one false positive, from macros, which is fixed. **The index rebuilds automatically on first start.**

### Added
- **PHP method calls** — `$c->run()`, `$c?->run()`, `Util::format()`, `self::`, `static::` and `parent::` calls were not captured at all. Receivers are typed from parameters, typed properties, constructor-promoted properties, `$this->x = new X()` and `$x = new X()`
- **C# `base.Setup()`** resolves on the base class, and `foreach (var c in cs)` takes the element type
- **Kotlin `object` declarations** own their members (`Util.format`). `val`/`var` constructor parameters and `for (c in cs)` variables are typed. A bare call that is not a member of the caller's class resolves to a top-level function or class (`configure()`, `Client()`) and never to another class's member
- **C++ headers** — a `.h` file written in C++ (classes, namespaces, templates, `virtual`, `::`, C++ standard includes) is parsed as C++; a C header stays C. `#include "x.h"` resolves to the header file
- **C++ out-of-line definitions** — `void Client::run() {}` is the member `Client.run`, and a call on a `Client` declared in a header reaches it through the file that includes the header. Pure virtual declarations are call targets. Parameters, locals, `new`, pointers (`r->save()`) and range-for variables are typed. A free function behind an included `util.h` is found in `util.cpp`

### Changed
- **C++ namespaces no longer qualify symbol names**: `util.cpp#gold.format` is now `util.cpp#format`, since a namespace is open and its members are called unqualified; `client.cpp#gold.client::run` is now `client.cpp#client.run`. Annotations move to the new names during the re-index. Kotlin `object` members gain their object's name (`util.kt#format` → `util.kt#util.format`); their annotations move as the 4.1.0 rename's did
- **Kotlin classes with several supertypes** were indexed once per supertype; now once

### Fixed
- **C/C++ all-caps macro calls** (`INIT(x)`) were resolved to a same-named function ignoring case. They are skipped

## [4.7.0] - 2026-12-07

**Collections, element access and injected dependencies.** The gold set gained 12 cases, and all are found now (108/108, no false positives). Against 4.6.1, Go `text/template` gained 1 correct edge and Python `email` is unchanged; nothing was removed. **The index rebuilds automatically on first start.**

### Added
- **Local collections** — loops over locals declared with a collection type take the element type, as loops over parameters and fields already did: `items: list[Repo] = []`, `cs := []*Client{}`, `make([]Repo, n)`, `let cs: Vec<Client>`, `List<Repo> rs`, and `for c in &cs`
- **Element access** — `xs[0].m()`, `m["k"].m()` (a map's value type) and Java-style getters (`get`, `getFirst`, `peek`, `poll`, `pop`, `first`, `last`, …) on a collection parameter, local or own field. `Map.get` and `Optional.get` are not taken for elements
- **Python `TypeVar(bound=...)`** — a parameter typed with a module-level bounded TypeVar is typed by the bound
- **Kotlin and C# generic bounds** — `<R : Repo>` and `where R : IRepo`, as Rust, Java and Go bounds already were
- **Constructor injection in Python** — `self.repo = repo` in `__init__(self, repo: Repo)` types `self.repo`

## [4.6.1] - 2026-12-07

### Security
- **Critical advisory cleared** — `cross-spawn` <7.1.1 (command and argument injection on Windows when spawning batch files or commands that are not a plain program path), pulled in by the MCP SDK. Pinned to 7.1.2 through an override; 0 advisories in production and the full tree. No re-index needed

## [4.6.0] - 2026-11-29

**Generics, unwraps and loops.** The gold set gained 17 cases in all five languages, and all are found now (96/96, no false positives). One of them exposed a false positive in 4.5.0, now fixed. Against 4.5.0, Go `text/template` gained 8 correct edges and lost only that false positive; Python `email` is unchanged. **The index rebuilds automatically on first start.**

### Added
- **Calls through a type parameter** resolve through its bound: Rust `<R: Repo>` and `where R: Repo`, Java `<R extends Repo>`, Go `[R Repo]`
- **Rust `?` and `.unwrap()`** (also `.expect()`, `.unwrap_or*()`) on a call result take the value inside `Result<T, E>` / `Option<T>`; `Box` / `Rc` / `Arc` are transparent
- **Loop variables are typed by what they iterate** — a parameter or a field of the caller's own type of a collection type: `list[T]`, `Sequence[T]`, `List<T>`, `Vec<T>`, `&[T]`, `[]*T`, a Go map's values, and Java's declared `for (T x : xs)`

### Fixed
- **A Go loop variable that shadows the receiver** — `for _, c := range c.Args { c.Copy() }` was resolved as a recursive call on the receiver instead of `Node.Copy`

## [4.5.0] - 2026-11-29

**Impact through interfaces.** Before this release, `get_callers` and `analyze_impact` on `FileRepo.save` did not report `persist(r: Repo)`, which calls `r.save()` and may run that code. Under-reporting is the costly error for impact analysis, but guessed edges to every implementation would make the graph wrong. So calls keep their static target, the interface method, and both tools add dispatch when asked. **The index rebuilds automatically on first start.**

### Added
- **Dispatch-aware `get_callers` and `analyze_impact`** — for a method that implements or overrides an interface, trait or base-class method, callers of that declaration are reported too: marked `via` by `get_callers`, and `via_dispatch` by `analyze_impact`, at no extra distance. The whole hierarchy is followed. In Go, where interfaces are implicit, a type implements an interface when its method set covers it, counting methods promoted through embedding and methods declared anywhere in the package
- **Interface methods are indexed** — Go interface methods, Rust trait method signatures and TypeScript interface method signatures are now nodes, so calls through an interface resolve to them. Rust `impl Trait for Type` records an `implements` edge, and `&dyn Trait` / `impl Trait` parameters type their receiver

### Fixed
- **`analyze_impact` advertised `max_depth` default 3**; it uses 5 (at most 20). The guides' `get_callers` / `analyze_impact` examples now show the real JSON output

### Security
- **2 moderate advisories → 0** — `hono` (middleware bypasses, `css` helper HTML injection, form validation skip) and `@hono/node-server` (backslash path separator, a crash on `ECONNRESET` during WebSocket upgrade), under the MCP SDK
- **The weekly maintenance job alarms on moderate advisories**, not only high: it had run green for three weeks while these two were open

## [4.4.0] - 2026-11-02

**Calls through return values, fields and Go embedding.** The gold set gained 20 cases for the gaps 4.3.0 listed. They are all found now (74/74, no false positives). One of the new cases exposed a latent false positive, now fixed. Against 4.3.0, unseen code gained call edges and lost none: Python stdlib `email` +28 and Go `text/template` +22. All 50 additions were checked by hand. **The index rebuilds automatically on first start.**

### Added
- **Receivers typed by a function's return type, and chained calls** — `c := NewClient()`, `c = make_client()`, `make().configure()`, `NewIdentifier(x).SetTree(t).SetPos(p)`. Return types are now captured for Go, Rust and Java (Python already was), including `Self`, `(*T, error)` and `Optional[T]`
- **Receivers typed by attributes and fields** — `self.x = Client()` (Python), field declarations (Java, C#), struct fields (Go, Rust), properties (Kotlin). In Java, C# and Kotlin a bare field name means `this.field`
- **Go struct embedding** — methods promoted from an embedded type resolve like inherited ones
- **Construction through any class name** — `_Formatter()` and other names that don't start with a capital now type their result

### Fixed
- **An attribute named like a module** — `self.client.configure()` resolved to the free function `configure` in an imported module `client`. An attribute of unknown type is no longer treated as a module

### Known gaps
- Calls through an interface to its implementations (one call, several targets), generic type parameters, and `Result` / `Option` unwrapping stay unresolved

## [4.3.0] - 2026-11-02

**Calls through local variables, `super` and inheritance.** The call-edge gold set gained 18 cases for what 4.1.0 left unresolved. They are now all found (54/54, no false positives). On Python's stdlib `email` package, which the gold set was not built from, 164 call edges were added and none removed relative to 4.2.0; 40 sampled additions checked correct. **The index rebuilds automatically on first start.**

### Added
- **Receivers typed by assignment** — `c = Client()` (Python), `Client c = new Client()` / `var c = new Client()` (Java, C#), `c := &pkg.T{}` (Go), `let c: T` / `T::new()` (Rust), `val c = Client()` (Kotlin). A variable assigned two different types is left untyped
- **`super` and inherited calls** — `super().m()` / `super.m()` resolve to the base class's method, and `self.m()` or a bare Java call to a member the class only inherits resolves through `inherits` / `implements`, across files and levels
- **Python absolute imports of the project's own package** (`from pkg.util import x`, `import pkg.util`) resolve to the project's files instead of an external `pypi:pkg` dependency

### Fixed
- **Same-named types** — a type-qualified call now finds the type the caller sees first, then the member on it or its bases. Matching by name alone could pick a same-named member of an unrelated class that happened to share the type's name
- **Kotlin method calls** were recorded as calls to the receiver's name (`c` in `c.configure()`) instead of the method

### Known gaps
- Types inferred from a function's return value (`c := client.New()`), attributes typed in another method (`self.x = Client()`), chained calls, Go struct embedding, and calls through an interface to its implementations stay unresolved

## [4.2.0] - 2026-11-02

**Dead-code findings you can act on, and memory that survives a purge.** `find_dead_code` judged JSON keys, locale strings and Markdown sections by call fan-in and reported 486 symbols on a project with one dead function (#21). It now judges only functions and methods, and only those whose name is referenced nowhere. On a fixture shaped like that project it reports exactly the two dead functions (36 before). `purge_index` no longer deletes annotations. **The index rebuilds automatically on first start** to pick up visibility, modifiers and test specs.

### Fixed
- **`find_dead_code` over-reported data assets (#21)** — only functions and methods are candidates now. Data assets, fields, imports and types are counted as not analyzed. Code called implicitly is excluded: constructors, `__dunder__`, `init` / `main`, decorated or annotated definitions, overrides, local functions and test files. A candidate whose name occurs elsewhere (a callback, bare decorator, alias or config entry) is set aside and counted. The MEDIUM tier no longer repeats LOW, and LOW is listed (up to 30)
- **Dead Python, Go, Rust and Java functions could not be reported** — every tree-sitter symbol was `public`, and public functions were excluded. Stdlib `email`: 0 → 13, of which 3 are `getattr` dispatch (the report warns it cannot see those) and 10 are public API
- **Test specs reached the index only through the file watcher** — the initial index and git sync dropped them (since 2026-06-17), so `get_related_tests` missed most of them
- **`purge_index` deleted annotations** — they are now kept beside the database (under `~/.cynapx`) and restored on the next `initialize_project`. Use `keep_annotations: false` to delete them; `cynapx-admin purge` takes `--drop-annotations`
- **Private methods lost `trait:internal`** after 4.1.0's `Type.member` names

### Added
- **Visibility and modifiers for tree-sitter languages** — read from Java / Kotlin modifiers and annotations, C# attributes, Rust / PHP visibility modifiers and Python decorators. Go exports by capitalization, and Rust is private without `pub`
- **Bare Python decorators are call edges** (`@name` calls `name`), so `get_callers` and `analyze_impact` see them

## [4.1.0] - 2026-10-12

**Call-graph accuracy.** `get_callers`, `get_callees` and `analyze_impact` are only as good as call resolution, which is now measured: a polyglot gold set (`tests/fixtures/goldset/`, `npm run goldset`) scores call edges against hand-verified truth in Go, Java, Python, Rust and TypeScript, and a test fails if any language regresses. Precision went from 96% to 100% and recall from 61% to 100% on that set — a small set, so read it as a regression guard more than a guarantee. On an unseen codebase (Python's stdlib `email` package), 153 call edges were added and the 16 that disappeared were all misattributed or wrong. **The index rebuilds automatically on first start** (the minor version changed), and annotations are carried over.

### Changed
- **Tree-sitter members are qualified by their type** — `file#Type.member` instead of `file#member` (Go methods take their receiver's type), matching the TypeScript parser. A method and a same-named free function in one file used to collapse into one node and share its callers. Use the new names in `get_symbol_details`, `add_annotation` and other tools that take a qualified name
- **Ambiguous calls are left unresolved instead of guessed** — a call whose name matches several symbols, none in scope, used to bind to whichever the database returned first

### Fixed
- **Calls through `self` / `this` / a Go receiver** resolve to the caller's own type; Python attribute calls (`self.configure()`) are captured at all
- **Calls through a typed parameter** (`c *client.Client`, `Client c`, `c: Client`, `c: &Client`) resolve to that type's method
- **Module-qualified calls** (`util.Format` in Go, `util::log` in Rust, `util.f()` through a module import) resolve against the caller's imports; Rust `::` paths were previously mangled and dropped
- **Type-qualified calls** (`Util.log`, `Client::new`, `Base.method(self)`) resolve to the type's member
- **TypeScript calls to imported functions** were attributed to the caller's own file and dropped or bound to a same-named local
- **Method calls no longer bind to unrelated same-named functions** elsewhere in the project (e.g. `logger.log()` to `Util.log`)
- **Annotations on renamed members are kept** — the re-index moves them from `file#member` to `file#Type.member` when exactly one member claims the old name

### Security
- **Advisories: 7 → 0** published since 4.0.0 (production 5 → 0, including 1 high): `body-parser` 1.x/2.x DoS via trailing bytes after a compressed body (high), `@hono/node-server` static-path double decoding (now 2.x, which the MCP SDK supports), `fast-uri` (4), `qs`, and `@vitest/mocker` (dev). The 4.0.0 override floors are raised to the fixed releases; MCP SDK 1.32.2

### Known gaps
- Receivers whose type is only inferable from an assignment (`c := client.New()`, `c = Client()`), inherited methods and `super()` calls stay unresolved
- Python absolute imports of the project's own package (`from email.utils import x`) are treated as external, so they do not scope resolution

## [4.0.0] - 2026-10-12

Cynapx is refocused as a layer that **complements** frontier AI agents instead of competing with them: a new default `frontier` tool profile serves the 21 tools that cover what an agent cannot do on its own, and keeps embeddings off. Nothing was removed — `CYNAPX_TOOL_PROFILE=full` restores all 27 tools and the embedding sidecar for smaller local models. The release also clears every known advisory (12 → 0), repairs the source-run path and the stdio shutdown lifecycle, and ships the P8 polyglot follow-ups and availability fixes. **No schema change.** A re-index is recommended to pick up new docstrings, test specs and corrected call edges. See [RELEASE_NOTES_v4.0.0.md](./RELEASE_NOTES_v4.0.0.md).

### Breaking
- **Default tool profile is `frontier` (21 of 27 tools)** — `find_similar_symbols`, `propose_refactor`, `discover_latent_policies`, `export_graph`, `re_tag_project`, `get_remediation_strategy` and the `find-similar` prompt are hidden by default. Set `CYNAPX_TOOL_PROFILE=full` to restore them; calling a hidden tool returns an error that says so
- **Embeddings are off by default** — without `CYNAPX_EMBED_PROVIDER`, the `frontier` profile uses no embedding provider (no Python sidecar). `search_symbols` answers `semantic: true` / `query_embedding` requests from the keyword index and appends a notice. `full` keeps the Jina sidecar default
- **Source runner is `tsx`** — `npm start`, `npm run dev`, `npm run admin`, `.mcp.json` and `.claude/launch.json` use `tsx`; `ts-node` and `ts-node-dev` were removed (the built `dist/` entry point is unchanged)

### Added
- **Tool profiles** (`CYNAPX_TOOL_PROFILE=frontier|full`) — profile-aware tool list, prompt list and operator instructions; hidden tools keep their code and tests
- **Weekly scheduled maintenance workflow** — prod audit gate, full-tree audit and outdated reports, MCP TypeScript SDK v2 watch, type check and tests; a failed scheduled run opens one deduplicated issue
- **stdio lifecycle e2e gate** — drives the server through the real source runner: initialize, JSON-only stdout, clean exit on stdin EOF
- **C# test-spec extraction** — xUnit `[Fact]`/`[Theory]`, NUnit `[Test]`/`[TestCase]`/`[TestCaseSource]`, and MSTest `[TestMethod]`/`[DataTestMethod]` methods (including qualified attributes like `[Xunit.Fact]`) with their `Assert.*` assertions are captured as `test_specs`
- **Go module import resolution** — imports under the nearest `go.mod`'s module path now resolve to the package's actual `.go` files (cached go.mod/package-dir lookups), producing real file-to-file `depends_on` edges; external imports keep the `package:` form
- **Best-effort `targetQname` for tree-sitter test specs** — test specs now link to the production symbol/file they exercise, so `get_related_tests` / `get_symbol_details` can surface them: Go `foo_test.go` + `TestAdd` → `foo.go#add` (symbol-level, subtests inherit); Rust same-file `#[test]` → its own file qname; Python/Java/Kotlin/C#/C++/PHP → file-level target via naming conventions (`test_x.py`, `XTest.java` with `src/test → src/main` mapping, `x_test.cpp`, …); unresolvable targets simply never match a lookup
- **Kotlin test-spec extraction** — `@Test`-annotated functions (JUnit and `kotlin.test`, including fully qualified annotations) with their `assert*` assertions are captured as `test_specs`
- **PHP test-spec extraction** — PHPUnit `test*` methods and `#[Test]`-attribute methods inside test classes (`*Test` / extends `TestCase`), with `$this->assert*`, `self::assert*`, and `expect*` assertions
- **C++ test-spec extraction** — GoogleTest `TEST` / `TEST_F` / `TEST_P` / `TYPED_TEST` blocks captured as `Suite.Name` specs with their `EXPECT_*` / `ASSERT_*` assertions
- **Availability verification report and probe** — `docs/availability-verification.md` (99.9% uptime feasibility assessment: resilience inventory, 90s soak + fault-injection measurements, SIGKILL MTTR 0.7–2.7s, SLO arithmetic, operational preconditions) plus the reusable `scripts/availability-probe.mjs` soak/fault-injection harness
- **Kotlin and PHP docstring normalizers** — KDoc and PHPDoc block markers (and `//` / `#` line-comment markers) are stripped so stored docstrings are clean semantic text

### Fixed
- **Incremental indexing works again; startups no longer re-index everything** — tracked files no parser handles (`LICENSE`, `Dockerfile`, `.gitignore`, …) were counted as parse failures, which held `lastIndexedCommit` back forever, so every start re-indexed the whole repository (~30 s for 286 files). They are now skipped. Workers and the main thread share one parser set (`createDefaultParser()`); the main thread's set had lacked `DependencyParser`
- **MCP `initialize` is answered before the initial index sync** — a first index, or a start after many commits, delayed it past the client's 30 s connect timeout (32.6 s measured on this repository). Tools still wait for the index before answering. Cold start is now ~2 s
- **The server now exits when the MCP client closes stdin** — it ignored stdin EOF and outlived every client; when the client's follow-up SIGTERM only reached the `npx`/`tsx` wrapper, the orphan kept the singleton lock and IPC host
- **Source-run path repaired** — `npm start`, `npm run dev`, `npm run admin`, every `.claude/launch.json` entry and the repository's `.mcp.json` server crashed at startup since 2026-06-15 (`.js`-suffixed imports that `ts-node` could not resolve), which is why the repository's own Cynapx MCP server failed to connect. Source-mode index workers now load through a `tsx/cjs` bootstrap
- **Index-time embeddings honour `CYNAPX_EMBED_*`** — the indexer always started the Python sidecar regardless of configuration, so `=null` still spawned it and `=openai` searched vectors from a different model; query and index time now share one provider resolver
- **Unknown tool names and hidden prompts answer immediately** — they previously waited for project readiness first and hung until indexing finished
- **`.mcp.json` no longer ships a machine-specific `cynapx-dev` entry** — its `cwd` pointed at a Windows path to an ephemeral worktree; per-machine entries belong in local scope
- **`/healthz` is exempt from the global rate limiter (AV-1)** — the liveness probe shared the per-IP 100 req/min budget with API traffic, so sustained legitimate load starved it into 429 and the Docker HEALTHCHECK would mark a healthy container unhealthy (restart loop). Reproduced empirically, fixed with a limiter `skip`, and gated. See `docs/availability-verification.md`
- **Client faults no longer surface as 5xx (AV-2)** — malformed JSON and >1MB bodies rejected by the body parser fell through to the catch-all 500 handler, poisoning 5xx-based availability SLIs; the error handler now honours the parser's 4xx status (400/413). Verified by fault injection (30/30 correct), gated
- **Kotlin KDoc capture** — KDoc blocks are emitted as `multiline_comment` nodes by the Kotlin grammar and were previously dropped entirely; they are now stored as the symbol's docstring
- **Intra-file call resolution was case-sensitive against lowercased keys** — resolution silently failed for any symbol containing an uppercase letter (most Go/C#/Java/Rust names); lookups are now case-normalized, so e.g. a Go `Configure()` call resolves to the same-file `func Configure`
- **Receiver-qualified calls no longer resolve to same-named free functions** — a method call through a receiver (Java `obj.configure()`, Kotlin navigation calls, member-access fallback paths) previously could be statically resolved to an unrelated same-file free function; such calls now keep their bare name and stay `dynamic`

### Security
- **12 prod advisories → 0, and the full tree including dev is at 0** — `simple-git` ^4.0.2 (2 critical), `@modelcontextprotocol/sdk` ^1.32.1 (high, outside the OAuth advisory band), `js-yaml` ^4.3.2 (high, reachable: the indexer parses repository YAML), `express` ^4.22.3, and override floors for `proxy-addr` (critical), `fast-uri`, `ip-address`, `qs`, `hono`, `@hono/node-server` and per-major `body-parser`; dev: `vitest`/`vite`/`postcss` refreshed and `ts-node-dev` (unmaintained since 2022) replaced
- **Lockfile regenerated with npm 11** — npm 10.9.x crashes on any fresh resolve of this manifest (arborist `#loadPeerSet`), so the lockfile could no longer be refreshed; `npm ci` under npm 10 installs the result cleanly

## [3.1.0] - 2026-06-22

A post-release refinement of the v3.0.0 Vision Arc: documentation corrected against source, the in-protocol agent guidance refreshed with new prompts and a repo playbook, and a security-hygiene fix to the Docker smoke script. **No breaking changes, no schema change, no re-index required.** See [RELEASE_NOTES_v3.1.0.md](./RELEASE_NOTES_v3.1.0.md).

### Added
- **Three new MCP prompts** (additive, backward-compatible) — `onboard-codebase` (guided first-contact workflow for an unfamiliar repo), `find-similar` (drives the semantic `find_similar_symbols` K-NN flow), and `trace-history` (walks temporal context via `get_recent_changes` / `get_symbol_history`)
- **Repo-root `AGENTS.md`** — concise playbook codifying conventions and the development protocol for agents working on the Cynapx repository itself

### Changed
- **Version bump to 3.1.0** — additive, backward-compatible agent-facing capability refresh (new MCP prompts) warrants a minor bump
- **Rewritten in-protocol operator manual** — `buildCynapxInstructions()` emits a clearer, version-stamped operator manual in the MCP `initialize` response, reaching any connecting model automatically
- **Refreshed `refactor-safety` prompt** — updated to the current toolset and reasoning flow
- **Documentation accuracy** — README/README_KR/GUIDE_EN/GUIDE_KR corrected against actual source for MCP tool params, CLI flags, REST endpoints/auth, and admin/ops behavior; `get_recent_changes` example made commit-keyed to match its description

### Security
- **No literal API token in the Docker smoke script** — `scripts/docker-smoke.sh` now generates `KNOWLEDGE_TOOL_TOKEN` per run (env override, else `openssl rand -hex 16`, with a non-`openssl` fallback) instead of hardcoding `smoke-test-token`; no literal token value remains in source. No behavioral change to the smoke test.

## [3.0.0] - 2026-06-20

The **Vision Arc (P1–P9)** release — making Cynapx a true AI-driven knowledge base with model-agnostic semantic search and polyglot cross-language enrichment. See [RELEASE_NOTES_v3.0.0.md](./RELEASE_NOTES_v3.0.0.md) for the full narrative.

### Added
- **Model-agnostic embedding providers** (P9-0) — pluggable factory (`createEmbeddingProviderFromEnv()`) selecting OpenAI-compatible, Ollama, Jina sidecar, or Null providers at runtime via `CYNAPX_EMBED_*` env vars or per-project `ProjectProfile.embedding`
- **`find_similar_symbols` tool** (P9-3) — K-NN semantic similarity over stored embeddings via `VectorRepository.getEmbedding()`, score normalized as `1 / (1 + distance)`
- **Query-time embedding pass-through** (P9-2) — `search_symbols` accepts a pre-computed `query_embedding`, keeping queries in the agent's own model space; enables semantic search even without `semantic: true`
- **Rich structured search output** (P9-5) — results now return `{ qname, type, file, signature, docstring_snippet, tags, fan_in, score }`
- **Confidence scoring** (P9-4) — `mergeResultsRRF` exposes RRF/positional relevance scores on every result
- **Code body in embedding snippets** (P9-1) — `createSnippet()` includes the on-disk source body (start/end line slice, 1000-char cap) for sharper semantic discrimination
- **`get_project_overview` tool** (P3) — token-efficient whole-project briefing
- **`get_recent_changes` / `get_symbol_history` tools** (P4) — temporal context from Git history
- **`add_annotation` / `get_annotations` tools** (P5) — agent write-back of `decision` / `gotcha` / `todo` / `rationale` notes
- **`get_architecture` tool** (P6) — architecture intent model from `cynapx.architecture.json` with drift detection
- **Docstring/intent capture** (P1) and meaningful embedding snippets (P2)
- **Polyglot test-spec extraction** (P8-1) — pytest/unittest (Python), `func Test*`/`t.Run` (Go), `#[test]` (Rust), `@Test` (Java) via `LanguageDescriptor.extractTestSpecs` hook
- **Cross-file local import resolution** (P8-3) — Python relative imports and Rust `mod foo;` resolve to real file nodes
- **Per-language docstring normalization** (P8-4) — Rust (`///`/`//!`), C# (XML tags), Go (`//`), GDScript (`##`) via `normalizeDocstring` hook
- **Intra-file call resolution** (P8-2) — `calls` edges resolve to same-file FQNs

### Changed
- **Version bump to 3.0.0** — major version reflecting the completed Vision Arc and the new model-agnostic semantic layer
- `mcp-server.ts` replaced hardcoded `PythonEmbeddingProvider` with `createEmbeddingProviderFromEnv()`
- MCP tool count grew from 20 to **27**
- `LanguageDescriptor` gained three optional hooks (`resolveImport`, `normalizeDocstring`, `extractTestSpecs`); `resolveImport` extended with optional `absFilePath` parameter (backward-compatible)

### Quality
- 839/839 tests passing across 57 files; `tsc --noEmit` clean; `npm audit --omit=dev` 0 vulnerabilities

## [2.0.0] - 2026-04-18

### Added
- **Strategy Pattern for sync pipeline** — `SyncStrategy` interface with `FullScanStrategy` and `IncrementalSyncStrategy` extracted from `UpdatePipeline.syncWithGit`, reducing cyclomatic complexity from 18 to 3 and enabling independent unit testing
- **Disk usage monitoring** — `get_setup_context` now returns `disk_usage_mb` and a `disk_warning` when central storage exceeds 1 GB threshold (`DISK_THRESHOLD_MB`)
- **Backup / Restore CLI** — `cynapx-admin backup` and `cynapx-admin restore` commands for point-in-time snapshots of the project DB to `~/.cynapx/backups/`
- **System path guard** — `isSystemPath()` helper in `src/utils/paths.ts` blocks registration and traversal of OS-level directories (Windows: `C:\Windows`, `C:\Program Files`; Unix/macOS: `/usr`, `/bin`, `/etc`, `/System`, etc.)
- **Sub-agent orchestration workflow** — `agent_docs/workflow.md` specifying Wave/Gate patterns, mandatory integration tests for every new feature, and 3-tier Gate policy
- **Integration test suite** — `scripts/integration-test.js` covering 65 assertions across Phases 0–23, including real DB/git/filesystem validation
- **Unit tests for sync strategies** — `tests/sync-strategies.test.ts` with 5 vitest tests covering FullScanStrategy and IncrementalSyncStrategy edge cases
- `cynapx-dev` MCP entry for worktree rapid iteration

### Changed
- **Version bump to 2.0.0** — major version reflecting the accumulated architectural improvements since v1.0.x
- **`find_dead_code`** — results now split into HIGH / MEDIUM / LOW confidence tiers (E-1-B)
- **`mapHistoryToProject`** — raw `BEGIN/COMMIT` SQL replaced with `db.transaction()()` (better-sqlite3 native transactions)
- **`processBatch` and `applyDelta`** — deduplicated `fan_in`/`fan_out` recomputation into private `recomputeFanMetrics()` method
- Improvement plan consolidated with current completion status

### Fixed
- `findProjectAnchor` now short-circuits on system paths, preventing accidental indexing of OS directories
- `addToRegistry` throws `Error` instead of silently registering system paths
- Dead code detection accuracy root cause (E-1 through E-6)
- Cross-platform `build:copy` script; CI Node.js version matrix updated
- Critical security vulnerabilities resolved; test infrastructure established

## [1.0.6] - 2026-03-29

### Added
- H-1 through H-4, M-1, M-3, M-4 stability and security improvements

## [1.0.5] - 2026-02-15

### Added
- Phase 14: MCP Protocol Perfection and roadmap cleanup
- Phase 13: Precision Tagging and Advanced Violation Filtering
- Phase 12: Decision Support and Policy Evolution (Tasks 37-39)
- Phase 11: Architectural Reasoning and one-shot CLI
- Phase 10: Cross-project symbol resolution and graph finalization
  - Boundaryless Edge Discovery via Shadow Nodes (Task 31)
  - Structural Characteristic Tagging (Task 32)
  - Structural role propagation via inheritance (Task 32 Enhancement)
  - Historical Evidence Mapping (Task 33)
- Dynamic plugin loading and native module detection refinement
- Rust-native hybrid core and dynamic plugin system
- Migration to MCP Streamable HTTP standard
- Purely ephemeral HTTPS and request logging middleware
- Localized and standardized README and guides (EN/KR)

### Changed
- Repository optimized and distribution artifacts removed (GitHub-based installation)
- MIT license adopted

### Fixed
- tree-sitter v0.25.0 enforced across all sub-dependencies via overrides
- Low-severity vulnerability in `qs` package (`npm audit fix`)
- Missing `chokidar` type definitions added

## [1.0.2] - 2026-02-14

### Added
- AI-native token optimization and graph caching (release v1.0.2)

## [1.0.1] - 2026-02-14

### Added
- Build process refinements for asset inclusion

## [1.0.0] - 2026-02-15

### Added
- Initial official release with AI-native architecture reasoning and MCP perfection
- Phase 8: Multilingual Expansion — Python, JavaScript/TypeScript, Go, Rust, PHP, Java, Kotlin, C#
  - LanguageProvider architecture and Lazy Loading (Task 23.5)
  - Semantic Code Clustering and consistency logic improvements (Task 24)
  - Task 25 Wave 2: Java, Kotlin, C# relation extraction
  - Wave 3: PHP language support; inheritance extraction across all languages
  - Refactored relation extraction and standardized language registry naming
- Phase 7: Performance Optimization and AI Accessibility
  - SecurityProvider and Project Registry enhancements
  - LifecycleManager and structured error reporting
  - Rich content responses for `get_symbol_details` and `export_graph`
  - `graph://hotspots` resource and `/refactor-safety` prompt
  - Dynamic call analysis and `graph://ledger` MCP resource
  - Conservation of call edges via DB triggers and global ledger verification
  - FTS5 prefix matching and advanced symbol filtering
  - Task 22.5: AI accessibility enhancements and system integrity
  - Force re-indexing option added to consistency checker
- Phase 6: Consistency checking and Git-aware pipeline
- Comprehensive agent rules and Cynapx Development Protocol for AI agents
- Interactive project initialization and advanced index purging
- MCP server analysis tools and project README

### Fixed
- MCP discovery timeout (server starts early with improved protocol compliance)
- UNIQUE constraint failure during Git sync (stale data cleared for added files)

## [0.1.0] - 2026-02-10

### Added
- Phase 5 and 6: Git-based reliability, large change optimization, and visualization
- Phase 4: Project renamed to Cynapx; isolated per-project storage implemented
- Phase 3: Parallel indexing and MCP server implementation
- Phase 2: Dependency indexing and path-based impact analysis
- Core indexing logic enhancements and `.gitignore` updates
- Initial commit: Code Knowledge Tool core implementation

[3.1.0]: https://github.com/Feel-o-sofa/cynapx/compare/v3.0.0...v3.1.0
[3.0.0]: https://github.com/Feel-o-sofa/cynapx/compare/v2.0.0...v3.0.0
[2.0.0]: https://github.com/Feel-o-sofa/cynapx/compare/v1.0.6...v2.0.0
[1.0.6]: https://github.com/Feel-o-sofa/cynapx/compare/v1.0.5...v1.0.6
[1.0.5]: https://github.com/Feel-o-sofa/cynapx/compare/v1.0.2...v1.0.5
[1.0.2]: https://github.com/Feel-o-sofa/cynapx/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/Feel-o-sofa/cynapx/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/Feel-o-sofa/cynapx/compare/v0.1.0...v1.0.0
[0.1.0]: https://github.com/Feel-o-sofa/cynapx/releases/tag/v0.1.0
