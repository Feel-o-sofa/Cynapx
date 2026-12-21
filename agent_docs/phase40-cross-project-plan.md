# Phase 40: links to other projects only on evidence

Status: DONE on 2026-12-21 (branch `fix/cross-project-evidence`, reviewed by gemini). Planned in owner inbox #28; the owner chose option 1 in the claude:master session on 2026-12-21. Follows the "Open" item of phase 39.

## Problem
`CrossProjectResolver.resolve` (src/indexer/cross-project-resolver.ts) is the last step for a name the indexer could not resolve inside the project. It looked the bare symbol name up in every other registered project and took the first hit. Counted in the live indexes on 2026-12-21 (shadow nodes / edges into them):

| Index | Shadow nodes | Edges |
|---|---|---|
| ProjectAnalyzer | 54 | 1,561 |
| LocalTranslator | 16 | 125 |
| Pixlato | 6 | 36 |

None of them was a real dependency. Examples: 1,098 vitest `it` calls in ProjectAnalyzer became calls of `spikes/srs-s12/verify_s12.py#it` in PleaseCampYourself_01; `path` became a class in a vendored `three.core.js`. These edges distorted `get_callers`, `analyze_impact` and dead-code results.

There were four defects:
1. A bare name matched across projects with no evidence (`candidates[0]`).
2. The other index's own shadow nodes were candidates too, so names like `remote:A:remote:B:…` appeared.
3. Only a project with exactly the same path was skipped. LocalTranslator linked to its own nested `server` folder as if it were remote.
4. Empty names (`claude.md#`, `…json#`) were probed and matched any node with an empty name.

## Options given to the owner
1. **Chosen.** Link only on an exact qualified name under another project's root, and fix defects 2–4.
2. Turn the feature off by default and let an environment variable turn it on, with the rules of option 1.
3. Remove the feature.

## Change
- `resolve` links only a name that is absolute and canonical (`c:/other/src/util.ts#helper`, or the file itself) and whose file lies under another project's root. It looks that name up with `qualified_name = ?`, which uses the index. Bare and relative names return nothing.
- A project inside this one is not considered: it holds only this project's own files. A project that holds this one can link a file outside this one (a sibling folder). If several roots hold the file, they are tried deepest first until one has the name, so an inner project without an index falls back to the outer one.
- A remote row that is generated, has `remote_project_path`, or is named `remote:…` is never copied.
- A name that ends in `#` is not looked up.
- The `symbol_name` probe and the `LIKE` fallback for old remote schemas are gone. On a remote schema older than v3, whose names may not be lowercase, the exact lookup ignores case. The trust checks of a remote DB (A-3(2)) are unchanged, and a DB that fails them is not opened again within the same batch.
- A remote row that cannot be copied (bad `tags` JSON, a failed local write) is logged at debug level and keeps the remote connection open; only a failed remote lookup closes it (M1).
- `update-pipeline.ts` is unchanged: both call sites (`resolveNodeId`, `resolveCallTarget`) already pass the full name.
- No schema or IPC change (phase 39: mixed versions).

## Tests
- `tests/phase14-2-cross-project.test.ts` is rewritten. The old test "matches a global (no-#) remote symbol" expected defect 1 and now expects the opposite. Each defect has a test that fails on the old code (9 of the first 13 failed on it), plus an end-to-end test that indexes a file calling `it` next to a project that has `it` and stores no remote node. The code review added five tests (holder project, fallback to an outer root, legacy case, rejected DB within a batch, failed copy), each failing on the first version.
- `tests/phase12-6-commit-b.test.ts` (batch connection caching) uses exact remote names.
- Full suite: 84 files, 1,216 tests passed, 3 skipped; `npm run lint` clean.
- Cross-review: gemini, hub #442, approved with two minor findings, both fixed (a file that cannot be opened is not retried within the batch; `beginBatch` closes a batch left open).

## Clean-up of existing indexes
No migration is needed. The change is in `src/indexer`, so on an install with sources (the PC-wide `~/.cynapx/app`, a checkout) the indexer fingerprint changes and each index is rebuilt in full the next time it is opened; `clearIndex` deletes every node, the shadow nodes included. The npm package, release archive and Docker image carry no sources and rebuild only on the next minor or major version, so they keep the old shadow nodes until then.

## Known limits
- Shadow nodes are never removed incrementally, because their `file_path` is a file of the other project. A session started with `--no-index` keeps the old ones until an indexed start.
- Links that have evidence remain: the TypeScript parser names a call, base type or bound method by the absolute file of its declaration (a relative import, tsconfig `paths`, project references), and the Python and C include parsers emit absolute file paths for imports they find on disk (found by gemini in review, sampled in `typescript-parser.ts` getName and `python.ts`, `c-include.ts`).

## Acceptance after merge
After the automatic install, run the count again on the three indexes (shadow nodes whose `qualified_name` starts with `remote:`). Expected: 0 in each.
