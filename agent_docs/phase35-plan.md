# Phase 35 작업 기록 — 묶음 0(Windows CI·플랫폼 중립 시험) + S(안전 기본값), 4.10.0 기준

> **작성**: 2026-12-16 / **기준 커밋**: `master` = `45944c3` (코드는 `716fea2` Cynapx 4.10.0과 같고, 그 위는 `agent_docs/workflow.md` 커밋뿐)
> **근거**: TASK-020 계획서 v3.1(`C:\Workspace\.collab\results\TASK-020\plan-0S-v3.md`, gemini 검토 #157 반영, 2026-12-16 오너 승인). 이전 계획 v2(`plan-0S.md`)와 v3.0.0 기준 구현 `feature/phase34-windows-ci-safe-defaults`(`265f997`, 참고용으로 남김).
> **브랜치**: `feature/phase35-windows-ci-safe-defaults`. 구현 `claude:plan`, 검수 `gemini`.
> **상태**: 구현 완료, 검수 대기. master 병합과 `git push`(CI 실행)는 오너가 따로 승인한다.
> 4.10.0에 `agent_docs/phase34-plan.md`(diagnostic-v31 대응)가 이미 있어 번호를 35로 올렸다.

---

## 1. 목표

1. Windows에서 시험 전체가 초록이 되고, 시험이 `C:\etc`·`C:\usr` 같은 디렉터리를 만들지 않는다.
2. CI가 Windows에서도 돈다.
3. 안전하지 않은 기본값을 고친다: S-1, S-2, S-3(타임아웃 + 코드 본문 반출 게이트), S-4, S-7.

v2에 있던 `zero_pollution` 기본값, PENDING `get_setup_context` 예외, tree-sitter 대소문자, test_specs 운영 경로, 인덱싱 제공자 고정은 4.10.0에서 이미 해결되어 빠졌다.

## 2. 베이스라인 (`716fea2` = `45944c3` 코드, Windows 로컬)

- `npx vitest run --exclude tests/initialize-project.test.ts`: 65파일 중 5파일 실패, **7 failed** / 967 passed, 오류 2건.
  - 커밋 2가 고칠 것: `phase12-6-commit-b`, `test-specs` 2건, `security` POSIX 대소문자.
  - 커밋 3이 고칠 것: `phase13-8` O-4(TS 파서 캐시 키).
  - 4.10.0에서 새로 생긴 것: `stdio-lifecycle` 2건과 Uncaught 2건. `node_modules/.bin/tsx`를 shell 없이 spawn해서 Windows에서 ENOENT.
- 원문: `C:\Workspace\.collab\results\TASK-020\claude-plan\baseline-4100.txt`(reverify-4100에서 측정한 것과 같은 코드·같은 lockfile).

## 3. 커밋

| # | 커밋 | 원본 | 내용 |
|---|---|---|---|
| 1 | `9626be1` | `c09e15e`(충돌) | **S-2** `initialize_project`는 모든 fs 쓰기와 `mountProject` 전에 시스템 경로를 검사한다. `isSystemPath`는 파일시스템 루트를 막고, Windows 시스템 디렉터리를 모든 드라이브에서 막으며, POSIX 접두사는 win32가 아닐 때만 적용한다. zero_pollution 부분과 그 중복 시험은 뺐다(4.10.0 `a71cb1c`에 있음). |
| 2 | `9d927f5` | `ca302de` | 플랫폼 가정 시험 4건, `.gitattributes`(`*.snap text eol=lf`). 추가: `stdio-lifecycle`은 tsx CLI를 `process.execPath`로 실행하고, spawn한 서버에 임시 `HOME`/`USERPROFILE`을 준다. |
| 3 | `c21a1d7` | `591be49` | `TypeScriptParser` 스크립트 캐시 키 정규화(Windows에서 바뀐 파일 재파싱). |
| 4 | `a714e28` | `e9b9f29` | CI `build-and-test`: `os: [ubuntu-latest, windows-latest]` × Node `[22, 24]`. 4.10.0의 `build-native`는 그대로. |
| 5 | `f8c7b89` | `148e5de`(충돌) | **S-7** `get_setup_context`의 `status`는 활성 컨텍스트 유무로 정한다. 4.10.0의 try/catch는 그대로 둔다. |
| 6 | `ad5e4d4` | `a0b3794` | **S-4** `admin restore`는 중앙 저장소 직계의 `<32 hex>_v2.db`만 허용, `admin unregister`는 `removeFromRegistry()`. |
| 7 | `4a0f084` | `bff68f5`(충돌) | **S-1(동작 변경)** `~/.cynapx/plugins`는 `CYNAPX_ENABLE_PLUGINS=1`일 때만, `.js`만. `CONTRIBUTING.md`, `GUIDE_EN.md`, `GUIDE_KR.md` 문구도 고쳤다. |
| 8 | `b786c6e` | `13c5ede` | **S-3 타임아웃** 모든 임베딩 `fetch`에 `AbortSignal.timeout`(기본 30초, `CYNAPX_EMBED_TIMEOUT_MS`, 상한 2^31−1). |
| 9 | `531b2ae` | 신규 | **S-3 반출 게이트(동작 변경)** 원격 제공자에는 `CYNAPX_EMBED_SEND_SOURCE=1` 없이는 코드 본문을 보내지 않는다. 본문은 프로젝트 실경로 안에서만 읽는다. |
| 10 | (이 커밋) | `faa8323`, `265f997` | 이 문서와 CHANGELOG `[Unreleased]`. |

시험 파일 이름은 `phase35-*`로 옮겼다(`phase35-restore-target`, `phase35-plugin-optin`, `phase35-embed-timeout`, `phase35-embed-egress`).

## 4. 설계 결정

- **S-2 계약**: 검사 실패는 `addToRegistry`와 같은 메시지 `Refusing to register system path as a project: …`로 throw한다. 드라이브 루트이면 `(file-system root)`를 붙인다. `current`/`existing`에서는 home·cwd 경계 검사 **뒤**에 둔다. 그래서 경계 밖 경로는 지금처럼 `isError` 결과가 된다. 환경 변수 `SystemRoot`, `windir`, `ProgramFiles`, `ProgramFiles(x86)`, `ProgramW6432`, `ProgramData`도 보되, 값이 드라이브 루트이면 무시한다.
- **S-7**: 4.10.0은 `getContext()` 예외를 이미 잡지만, `status`는 여전히 `getIsInitialized()`로 정했다. 그 값은 PENDING에서도 true이므로(bootstrap이 호스트를 먼저 준비 상태로 표시) 컨텍스트가 있을 때만 `ALREADY_INITIALIZED`로 바꿨다. v2 구현의 `workspaceManager.getActiveContext()` 경로는 쓰지 않았다(계획: "status 판정과 시험만").
- **S-3 반출 게이트**:
  - `EmbeddingProvider.isRemote?`: OpenAI 호환은 항상 true(엔드포인트가 localhost여도), Ollama는 `isLoopbackEndpoint(endpoint)`의 반대, 값이 없으면 로컬(jina 사이드카, null).
  - `isLoopbackEndpoint`는 `new URL(...).hostname`만 본다. WHATWG URL이 `127.1`, `0x7f.1`, `[0:0::1]`을 정규화하므로 원문 비교를 하지 않는다. `localhost`/`localhost.`(대소문자 무시), `^127\.\d+\.\d+\.\d+$`, `[::1]`만 로컬이다. 파싱 실패, `0.0.0.0`, `[::]`, `127.0.0.1.evil.example`, 스킴 없는 `localhost:11434`는 원격이다.
  - `CYNAPX_EMBED_SEND_SOURCE`는 스니펫마다 읽는다. 정확히 `'1'`만 옵트인이다.
  - `EmbeddingManager`는 5번째 인자로 `projectPath`를 받고 생성할 때 `realpathSync`를 한 번 한다. 본문을 읽을 때 파일도 `realpathSync`해서 `isPathInside`로 확인한다. 원격 제공자는 프로젝트 경로가 없거나 풀리지 않으면 본문을 받지 않는다. 로컬 제공자는 프로젝트 경로가 없을 때 예전처럼 경계 없이 읽는다(기존 `embedding-snippet` 시험이 이를 고정한다).
  - 원격이고 옵트인이 없으면 생성할 때 경고를 한 줄 남긴다(Logger는 stderr만 쓴다).
- **stdio-lifecycle 시험**: `.bin/tsx`는 Windows에서 `.cmd`라 shell 없이 spawn할 수 없다. `process.execPath`로 `node_modules/tsx/dist/cli.mjs`를 실행하면 shell이 필요 없고, 신호와 stdin EOF가 서버 프로세스에 바로 간다. Windows에서 이 시험이 실제로 돌기 시작하면서 개발자의 실제 `~/.cynapx/registry.json`에 임시 프로젝트를 등록하는 것을 발견해, spawn 환경에 임시 HOME/USERPROFILE을 넣었다.

## 5. 검증 (Windows 11, Node 22.16.0, 로컬, HEAD `531b2ae`)

원문 경로는 `C:\Workspace\.collab\results\TASK-020\claude-plan\` 아래 `phase35-*.txt`다.
- Gate 1 `npx tsc --noEmit`, `npm run lint`: 통과(`phase35-gate1-tsc.txt`, `phase35-lint.txt`).
- Gate 2 `npx vitest run`(제외 없음): **70파일, 1062 passed / 3 skipped / 0 failed**(`phase35-gate2-vitest.txt`). 건너뛴 3건은 POSIX 전용이다. 반출 게이트의 junction 시험은 Windows에서 실제로 돌았다(skip 아님).
- Gate 3 `npm run build` 후 `node scripts/integration-test.js`(임시 `HOME`/`USERPROFILE`): **76/76, 0 FAIL**, 경고 1건(Docker 데몬 없음 → `DOCKER_SMOKE` SKIP). 실제 레지스트리는 실행 전후 md5가 같았다(`phase35-gate3-*.txt`, `phase35-gate-env.txt`).
- 실행 전후 `git status --short`가 같다(빈 출력). `C:\etc`, `C:\usr`는 생기지 않았다.
- 참고: 이 worktree는 `.gitattributes`가 없던 `45944c3`에서 `core.autocrlf=true`로 만들어져 `parser.test.ts.snap`이 처음 한 번 "수정됨"으로 보였다. 바이트는 HEAD blob과 같았고 `git add`로 색인 정보만 갱신했다. 새 checkout에서는 생기지 않는다.

## 6. 미검증과 알려진 한계

- **Linux/macOS, Windows × Node 24 미검증**: push 승인 전에는 실행 수단이 없다. push 뒤 CI로 확인한다.
- **CI 미실행**: 커밋 4의 워크플로는 push 뒤에 돈다.
- **실제 레지스트리를 건드리는 기존 시험(범위 밖)**: `tests/phase14-5-progress.test.ts`의 `initialize_project` 두 경우가 `process.cwd()`를 실제 HOME의 레지스트리에 등록한다(4.10.0부터 있던 동작, 모든 OS). 후속 작업으로 남긴다.
- **통합 시험 Phase 미추가**: 반출 게이트는 원격 제공자를 설정해야만 동작이 갈려, `scripts/integration-test.js`에 Phase를 더하지 않았다(workflow §6.4와 다름). 단위 시험이 판정 행렬을 덮는다. 추가 여부는 PM이 정한다.
- `CYNAPX_EMBED_TIMEOUT_MS`는 README·GUIDE의 환경 변수 표에 아직 없다(커밋 8은 코드만).
- https 강제, 제공자 단일화(`profile.embedding`), 사이드카 중복은 묶음 B, 교차 프로젝트 오탐은 묶음 C, S-5(API 서버)와 `paths.ts` 대소문자 정책 통일은 다음 묶음 후보다.

## 7. 후속: 첫 master CI의 Windows 실패 2건 (2026-12-17)

CI run 49919616190(`9f60882`)에서 windows Node 22와 24가 서로 다른 이유로 실패했다. 브랜치 `fix/phase35-windows-ci-followup`.

- **B. Node 24 job, 시험 13건: 제품 버그.** `UpdatePipeline.resolveNodeId`가 qname의 첫 `:` 앞을 타입 힌트(`class:Base`)로 떼면서 `c:/proj/a.py#f`의 드라이브까지 떼었다. 남은 `/proj/a.py#f`에는 `toCanonical`이 `process.cwd()`의 드라이브를 붙인다. 그래서 cwd와 프로젝트의 드라이브가 같을 때만 우연히 맞았고, 다르면 모든 엣지가 조용히 버려졌다. CI는 저장소가 `D:`, 임시 폴더가 `C:`다.
  - Node 24와 8.3 단축 이름은 원인이 아니다. Node 22.16.0에서 임시 폴더만 `D:`로 옮기면 CI와 같은 13건이 실패한다.
  - 수정: 절대 경로로 시작하는 qname에서는 힌트를 떼지 않는다. `toCanonical`의 드라이브 보정은 영향 범위가 넓어 그대로 두었다.
  - `tests/cross-drive-edges.test.ts`는 stub 파서와 cwd에 없는 드라이브를 써서 임시 폴더 위치와 무관하게 버그를 잡는다(수정 전 2/2 실패 확인).
  - 이미 엣지 없이 만들어진 인덱스는 major/minor 버전이 바뀔 때만 자동으로 다시 만들어진다. 패치 릴리스로 내면 `check_consistency`(`repair: true, force: true`)를 한 번 불러야 한다(엣지를 지운 인덱스에서 복구 확인). `--force`는 `syncWithGit`이 HEAD가 같으면 바로 돌아오므로 아무것도 다시 만들지 않는다. 이것은 4.10.0부터 있던 별도 결함이며 이번 범위 밖이다.
- **A. Node 22 job, `npm ci`**: Node 22의 npm에 든 node-gyp 11.5.0이 Visual Studio 2026을 찾지 못한다. prebuild가 없는 `tree-sitter-kotlin`을 컴파일하지 못해 실패했다. `build-native`와 같이 `windows-2022`로 고정했다(그 job은 run 49713476253 등에서 Node 22 `npm ci`를 통과했다). Node 24 job도 같은 이미지로 옮겨진다.
- **검증**(Windows 11, Node 22.16.0): `tsc --noEmit` 통과. 전체 시험은 임시 폴더가 같은 드라이브일 때와 다른 드라이브일 때 모두 71파일, 1064 passed / 3 skipped / 0 failed. 통합 시험 76/76(Docker는 SKIP). 원문은 `C:\Workspace\.collab\results\TASK-020\claude-plan\ci-fix-*.txt`.
- **미검증**: A의 수정과 Node 24는 push 뒤 CI에서만 확인된다.
