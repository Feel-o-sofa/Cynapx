# 🧠 Cynapx v4.11.0 — 사용자 가이드

> AI-Native 코드 지식 엔진 완전 레퍼런스

---

[🏠 README (EN)](./README.md) | [🏠 홈 (KR)](./README_KR.md) | [📖 User Guide (EN)](./GUIDE_EN.md)

---

## 목차

1. [아키텍처 개요](#1-아키텍처-개요)
2. [설정](#2-설정)
   - [2.1 사전 요구사항](#21-사전-요구사항)
   - [2.2 설치](#22-설치)
   - [2.3 Claude Code 연결](#23-claude-code-연결)
   - [2.4 개발자 워크플로우 (소스 변경 즉시 반영)](#24-개발자-워크플로우-소스-변경-즉시-반영)
   - [2.5 CLI 옵션](#25-cli-옵션)
   - [2.6 모델 비종속 임베딩](#26-모델-비종속-임베딩)
   - [2.7 도구 프로파일](#27-도구-프로파일)
3. [프로젝트 라이프사이클](#3-프로젝트-라이프사이클)
4. [MCP 도구 레퍼런스](#4-mcp-도구-레퍼런스)
   - [4.1 설정 및 라이프사이클](#41-설정-및-라이프사이클)
   - [4.2 심볼 탐색 및 시맨틱 검색](#42-심볼-탐색-및-시맨틱-검색)
   - [4.3 시간적 컨텍스트 및 에이전트 메모리](#43-시간적-컨텍스트-및-에이전트-메모리)
   - [4.4 아키텍처 분석](#44-아키텍처-분석)
   - [4.5 품질 및 위험도](#45-품질-및-위험도)
   - [4.6 리팩토링 및 내보내기](#46-리팩토링-및-내보내기)
5. [Admin CLI 레퍼런스](#5-admin-cli-레퍼런스)
6. [실전 워크플로우](#6-실전-워크플로우)
   - [6.1 낯선 코드베이스 파악하기](#61-낯선-코드베이스-파악하기)
   - [6.2 변경 전 영향 범위 분석](#62-변경-전-영향-범위-분석)
   - [6.3 기술 부채 스프린트](#63-기술-부채-스프린트)
7. [저장소 및 데이터 관리](#7-저장소-및-데이터-관리)
8. [지원 언어](#8-지원-언어)
9. [언어 지원 확장](#9-언어-지원-확장)

---

## 1. 아키텍처 개요

```
분석 대상 프로젝트 (12개 지원 언어 중 하나)
        │
        ▼
┌──────────────────────────────────────────────────────┐
│                   인덱싱 파이프라인                   │
│                                                      │
│  Tree-sitter 파서     →  심볼 추출                   │
│  TypeScript Compiler API  →  타입 인식 엣지 구성     │
│  Git Service          →  커밋 이력 매핑              │
│  구조적 태거          →  5-pass 태그 전파            │
│  임베딩 제공자        →  벡터 임베딩 (플러그형)      │
│   (OpenAI · Ollama · Jina 사이드카 · Null)          │
└──────────────────────────┬───────────────────────────┘
                           │
                           ▼
              SQLite 지식 그래프
              ~/.cynapx/<project-hash>_v2.db 에 저장
              ┌────────────────────────────────────┐
              │  Nodes: 심볼 + 메트릭 + 태그       │
              │  Edges: calls · contains · inherits│
              │         implements · overrides     │
              │         imports                    │
              └────────────────────────────────────┘
                           │
            ┌──────────────┼──────────────┐
            ▼              ▼              ▼
       MCP 서버        REST API      그래프 엔진
       (stdio)         (:3000)    (BFS/DFS/LRU 캐시)
       27개 도구     Swagger UI     영향 분석 순회
```

### 핵심 개념

**노드 — 메트릭을 가진 심볼**

모든 함수, 메서드, 클래스, 필드, 인터페이스, 모듈이 노드입니다. 각 노드는 다음 메트릭을 가집니다:

| 메트릭 | 의미 |
|--------|------|
| `loc` | 코드 라인 수 |
| `cyclomatic` (CC) | McCabe 순환 복잡도 |
| `fan_in` | 호출자 수 (이것에 의존하는 것의 수) |
| `fan_out` | 피호출자 수 (이것이 의존하는 것의 수) |

**엣지 — 타입이 명시된 관계**

| 엣지 타입 | 의미 |
|-----------|------|
| `calls` | 직접 호출 |
| `dynamic_calls` | 동적 / 간접 호출 |
| `contains` | 구조적 포함 (클래스 → 메서드) |
| `defines` | 파일 수준 심볼 정의 |
| `inherits` | 클래스 상속 |
| `implements` | 인터페이스 / 트레이트 구현 |
| `overrides` | 메서드 오버라이드 |
| `depends_on` | 모듈 / 파일 임포트 및 의존성 |
| `reads` / `writes` | 필드·상태 읽기/쓰기 |
| `tests` | 테스트-프로덕션 심볼 연결 |

**구조적 태그**

각 노드는 5-pass 태깅 단계에서 `layer:api`, `layer:db`, `role:repository`, `role:service`, `domain:auth`, `trait:internal` 같은 태그가 붙습니다. 이 태그가 휴리스틱 `check_architecture_violations`와 `discover_latent_policies`의 기반이 됩니다.

**신뢰도 계층**

Dead code 분석(`find_dead_code`)은 `fan_in = 0`이고 텍스트 참조도 없는 함수·메서드를 세 계층으로 나눕니다:

- **HIGH** — `private` 심볼(명시적 private, `pub` 없는 Rust, 비공개 Go). 매우 신뢰할 수 있음. 즉시 조치.
- **MEDIUM** — 관례상 내부 심볼(`_name`, `protected`). 맥락을 확인한 뒤 삭제 검토.
- **LOW** — public 심볼(상위 30개 표시). 외부 API나 콜백일 수 있으므로 확인 후 삭제.

**Zero-Pollution**

Cynapx는 프로젝트 디렉토리에 절대 쓰지 않습니다. 모든 영속 데이터는 `~/.cynapx/`에 저장됩니다. 유일한 예외는 `initialize_project`를 `zero_pollution: false`로 호출할 때인데, 이 경우 프로젝트 루트에 `.cynapx-config` 앵커 파일이 작성됩니다.

---

## 2. 설정

### 2.1 사전 요구사항

| 요구사항 | 버전 | 비고 |
|----------|------|------|
| Node.js | >= 22 | 필수 |
| Git | 최신 버전 | 변경 이력, 최근 변경, churn에 필요 |
| Python | 3.9+ | 선택 — `full` 프로파일의 기본 임베딩 제공자인 Jina 사이드카 실행 (§2.7). `torch`와 `transformers` 4.53 이상 필요 (`pip install -r scripts/requirements-ml.txt`) |

> Cynapx는 **npm에 게시되지 않습니다**. `git clone`으로만 설치합니다.

### 2.2 설치

```bash
# 1. 저장소 클론
git clone https://github.com/Feel-o-sofa/Cynapx.git
cd Cynapx

# 2. 의존성 설치
npm install

# 3. TypeScript를 dist/로 컴파일
npm run build

# 빌드 확인
node dist/bootstrap.js --help
```

컴파일된 진입점은 `dist/bootstrap.js`입니다. Admin CLI 바이너리(`cynapx-admin`)는 빌드 후 `dist/cli/admin.js`에서도 사용 가능합니다.

### 2.3 Claude Code 연결

프로젝트 루트 디렉토리(또는 전역 등록을 위해 `~/.claude/`)에 `.mcp.json`을 생성하거나 편집합니다:

```json
{
  "mcpServers": {
    "cynapx": {
      "command": "node",
      "args": ["/Cynapx를/클론한/절대경로/dist/bootstrap.js", "--path", "."]
    }
  }
}
```

`/Cynapx를/클론한/절대경로`를 실제 클론 경로로 교체합니다.

**명시적 옵션을 사용하는 경우:**

```json
{
  "mcpServers": {
    "cynapx": {
      "command": "node",
      "args": [
        "/Cynapx를/클론한/절대경로/dist/bootstrap.js",
        "--path", "/분석할/프로젝트/절대경로",
        "--api", "--api-port", "3000"
      ]
    }
  }
}
```

`.mcp.json` 저장 후 Claude Code를 재시작합니다. Cynapx가 MCP 도구 패널에 나타나며, 기본 `frontier` 프로파일에서는 21개, `CYNAPX_TOOL_PROFILE=full`에서는 27개 도구 전부가 제공됩니다(§2.7).

### 2.4 개발자 워크플로우 (소스 변경 즉시 반영)

Cynapx 자체를 개발하거나 워크트리에서 패치를 테스트할 때는 `tsx`를 사용하여 빌드 단계를 건너뛰고 소스 변경을 즉시 반영할 수 있습니다:

```json
{
  "mcpServers": {
    "cynapx": {
      "command": "npx",
      "args": ["tsx", "src/bootstrap.ts", "--path", "."],
      "cwd": "/Cynapx의/절대경로"
    },
    "cynapx-dev": {
      "command": "npx",
      "args": ["tsx", "src/bootstrap.ts", "--path", "."],
      "cwd": "/Cynapx의/절대경로/.claude/worktrees/<브랜치명>"
    }
  }
}
```

`cynapx-dev`는 개발 중인 기능 브랜치의 워크트리를 가리킵니다. 워크트리에서 소스를 편집한 후 Claude Code 세션을 재시작하면 — `tsx`가 즉시 트랜스파일하므로 `npm run build`가 필요 없습니다. `cwd`가 머신마다 다르므로 공유 `.mcp.json`이 아니라 로컬 스코프(`claude mcp add --scope local …`)에 등록하세요.

> `ts-node`로는 소스 트리를 실행할 수 없습니다: 임포트가 컴파일 산출물을 위해 `.js` 접미사를 쓰는데, ts-node의 CommonJS 모드는 이를 `.ts`로 되돌려 매핑하지 못합니다. `tsx`(`npm start`, `npm run dev`)를 사용하세요.

### 2.5 CLI 옵션

`node dist/bootstrap.js`(또는 `npx tsx src/bootstrap.ts`)에 전달하는 옵션:

| 옵션 | 기본값 | 설명 |
|------|--------|------|
| `-p, --path <paths...>` | `cwd` | 분석할 프로젝트 경로 (공백으로 구분, 여러 개 가능) |
| `--api` | 꺼짐 | REST API 서버 시작 (기본은 꺼짐 — MCP stdio 전용) |
| `--api-port <number>` | `3000` | REST API 및 Swagger UI 포트 |
| `--bind <address>` | `127.0.0.1` | 바인드 주소. LAN 접근을 위해 `0.0.0.0` 사용 |
| `--https` | 꺼짐 | API 서버에 임시 자체 서명 HTTPS 인증서 활성화 |
| `--no-index` | 인덱싱 켜짐 | 시작 시 초기 인덱스 동기화 건너뛰기. 이전 버전이 만든 인덱스는 경고를 남기고 그대로 둡니다. 나중에 `initialize_project`로 추가한 프로젝트는 인덱싱합니다 |
| `--no-watch` | 감시 켜짐 | 파일 감시기 비활성화 (저장 시 증분 재인덱싱 안 함) |
| `--force` | 꺼짐 | 최신으로 보이는 인덱스도 모든 파일에서 다시 만들기 (아래 설명) |
| `--interactive` | 꺼짐 | MCP stdio 대신 대화형 REPL 모드로 시작 |

**`--force`를 쓸 때:** 파일은 바뀌지 않았는데 인덱스가 잘못된 것으로 보일 때 한 번만 씁니다. 모든 파일을 먼저 파싱한 뒤 인덱스를 한 번에 교체하므로, 중간에 끊겨도 기존 인덱스가 남습니다. MCP 클라이언트 설정에 계속 넣어 두지 마세요. 시작할 때마다 첫 인덱싱만큼 시간이 걸리고, 임베딩도 전부 다시 계산하므로 유료 제공자라면 비용이 듭니다. 어노테이션은 유지됩니다. 시작할 때 `--path`로 준 프로젝트에만 적용되며, 다른 Cynapx 서버가 이미 그 프로젝트를 맡고 있으면 경고를 남기고 무시합니다. git이 파일 목록을 주지 못하면 아무것도 교체하지 않고 기존 인덱스로 계속 서비스합니다. 실행 중인 서버에서는 `check_consistency`를 `repair: true, force: true`로 호출하면 비슷한 일을 합니다. 이 도구는 git 목록 대신 폴더를 읽으므로 추적되지 않는 파일도 넣고, 기록된 커밋과 버전은 바꾸지 않습니다.

**도구 하나만 실행하기:** 서버 옵션 뒤에 도구 이름을 쓰면 그 도구를 한 번 실행하고 끝납니다. 결과는 stdout에, 안내 메시지는 stderr에 나오며, 도구가 실패하면 종료 코드는 1입니다. 도구 인자는 `--이름 값`으로 쓰고, 도구 스키마의 형식에 맞춰 읽습니다(배열은 JSON). 프로젝트를 가리키는 `--path`는 도구 이름 앞뒤 어디에나 쓸 수 있고, 다른 서버 옵션은 도구 이름 앞에 써야 합니다.

```bash
node dist/bootstrap.js --path ./app --no-watch search_symbols --query main --limit 5
node dist/bootstrap.js check_consistency --path ./app --repair --force
```

**인증 (REST 전용):** API Bearer 토큰은 `KNOWLEDGE_TOOL_TOKEN` 환경변수에서 읽습니다. 이 변수가 설정되지 않으면 토큰이 자동 생성되어 `~/.cynapx/api-token` 파일(모드 `0600`)에 기록됩니다 — stdout/stderr로는 출력되지 **않습니다**. REST 요청 시 `Authorization: Bearer <token>`으로 전송합니다. MCP 서버(stdio)는 토큰을 사용하지 않습니다(REST 전용). `GET /healthz`는 항상 인증 없이 접근 가능합니다.

**환경변수:** `CYNAPX_LOG_LEVEL`(`debug`\|`info`\|`warn`\|`error`\|`silent`)로 로그 상세도 조정(로그는 stderr로 출력); `CYNAPX_LOG_PAYLOADS=1`로 마스킹된 요청 페이로드 로깅 활성화; `NODE_ENV=production`이면 `/api/docs`의 Swagger UI 비활성화. 임베딩 제공자 변수는 [§2.6](#26-모델-비종속-임베딩) 참고.

---

### 2.6 모델 비종속 임베딩

Cynapx의 시맨틱 계층(벡터 검색, `find_similar_symbols`, `search_symbols`의 선택적 `semantic: true` 모드)은 **플러그형**입니다. 임베딩 제공자는 런타임에 선택되므로 Cynapx는 벤더 종속 없이 어떤 AI 에이전트 모델이든 — Claude, ChatGPT Codex, 로컬 LLM, 미래 모델 — 지원할 수 있습니다. 제공자를 설정하지 않으면 기본 `frontier` 프로파일에서는 임베딩이 꺼지고, `full`에서는 Jina code-embeddings 사이드카가 사용됩니다(§2.7).

**환경변수를 통한 제공자 선택:**

| 환경변수 | 용도 | 예시 |
|---------|------|------|
| `CYNAPX_EMBED_PROVIDER` | `openai` \| `ollama` \| `jina-sidecar` \| `null` | `openai` |
| `CYNAPX_EMBED_MODEL` | 선택한 제공자의 모델 이름 | `text-embedding-3-small` |
| `CYNAPX_EMBED_API_KEY` | API 키 (OpenAI 호환 제공자) | `sk-...` |
| `CYNAPX_EMBED_ENDPOINT` | 베이스 URL 오버라이드 (Azure / vLLM / LM Studio / 자체 호스팅) | `https://api.openai.com` |
| `CYNAPX_EMBED_DIMENSIONS` | 임베딩 차원 수 | `1536` |
| `CYNAPX_EMBED_SEND_SOURCE` | `1`이면 **원격** 제공자(OpenAI 호환은 항상, Ollama는 엔드포인트가 `localhost`·`127.x`·`[::1]`이 아닐 때)에 코드 본문(심볼당 최대 1000자)을 보냄. 설정하지 않으면 이름, 시그니처, docstring만 보냄 | `1` |
| `CYNAPX_EMBED_ALLOW_HTTP` | `1`이면 다른 호스트의 암호화되지 않은 `http://` 엔드포인트도 허용합니다. 설정하지 않으면 그런 엔드포인트는 거부되고(코드와 API 키가 암호화 없이 전송되므로) 임베딩은 꺼진 채 키워드 검색만 동작합니다. `https://`와 `http://localhost` / `127.x` / `[::1]`은 항상 허용됩니다 | `1` |
| `CYNAPX_EMBED_TIMEOUT_MS` | 임베딩 요청 하나의 제한 시간(ms). OpenAI 호환 제공자와 Ollama에 적용. 기본값 `30000`(30초) | `60000` |

**지원 제공자:**

| 제공자 | 전송 방식 | 기본 모델 | 비고 |
|--------|-----------|-----------|------|
| `openai` | 네이티브 `fetch` → `/v1/embeddings` | `text-embedding-3-small` (1536) | OpenAI, Azure OpenAI, vLLM, LM Studio 호환 |
| `ollama` | 네이티브 `fetch` → `localhost:11434/api/embed` | `nomic-embed-text` (768) | 완전 로컬 |
| `jina-sidecar` | Python 사이드카 | `jina-code-embeddings` (896) | `full`의 기본값. Cynapx에 포함된 `scripts/cynapx_embedder.py`를 `python3` 또는 `python`으로 실행합니다. `torch`와 `transformers` 4.53 이상이 필요하며, Cynapx 폴더에서 `pip install -r scripts/requirements-ml.txt`로 설치합니다. 모델(`jinaai/jina-code-embeddings-0.5b`, 리비전 고정, last-token 풀링 + `nl2code` 지시문)은 처음 시작할 때 Hugging Face에서 내려받습니다. Python이나 이 패키지가 없으면 키워드 검색만 동작합니다. Docker 이미지에는 Python은 있지만 이 패키지는 없습니다. |
| `null` | — | — | 시맨틱 기능 비활성화; `frontier`의 기본값 |

**프로젝트별 설정.** 제공자는 서버 프로세스 단위로 위 변수에서 결정됩니다 — 프로젝트마다 다른 제공자를 쓰려면 각 프로젝트의 MCP 서버 `env` 블록에 지정하세요.

**쿼리 타임 패스스루.** 자체 모델로 이미 임베딩을 계산한 에이전트는 사전 계산된 `query_embedding` 배열을 `search_symbols`에 전달할 수 있습니다. 서버는 재임베딩을 생략하고 제공된 벡터로 직접 검색합니다 — 벡터는 인덱스를 임베딩한 것과 같은 모델·방식으로 생성되어야 합니다(서버가 별도 지시문을 덧붙이지 않음). 벡터를 제공하면 `semantic: true` 없이도 시맨틱 검색이 활성화됩니다.

> **제공자 또는 모델 변경 후 재인덱싱.** 저장된 임베딩에는 모델·방식 이름(`embedding_metadata.model_name`)과 차원이 함께 기록됩니다. 제공자, 모델, 풀링 방식 또는 차원을 바꾼 뒤 서버를 다시 시작하면 차원 불일치 테이블을 자동 재생성하고 오래된 벡터를 백그라운드에서 다시 임베딩합니다 — `purge_index`를 실행할 필요가 없습니다.

### 2.7 도구 프로파일

Cynapx는 AI 에이전트와 경쟁하지 않고 보완합니다. 에이전트가 스스로 할 수 없는 일 — 세션 간 기억(`add_annotation`), 심볼 이력, 선언된 아키텍처 대조, 역방향 호출 관계(`get_callers`, `analyze_impact`), 결정론적 메트릭 — 에 집중합니다. `CYNAPX_TOOL_PROFILE`이 서버 프로세스의 도구 세트를 고릅니다:

| 프로파일 | 제공 도구 | `CYNAPX_EMBED_PROVIDER` 미설정 시 임베딩 | 대상 |
|---------|-----------|------------------------------------------|------|
| `frontier` (기본값) | 21 | 끔 | 프런티어급 에이전트 (Claude, Codex 등) |
| `full` | 27 | Jina 사이드카 | 소형 로컬 모델 |

`frontier`에서는 다음 도구가 제거가 아니라 숨김 처리되며 §4에 †로 표시됩니다: `find_similar_symbols`, `propose_refactor`, `discover_latent_policies`, `export_graph`, `re_tag_project`, `get_remediation_strategy` (및 `find-similar` 프롬프트). 코드와 테스트는 그대로 유지됩니다.

- 숨겨진 도구를 호출하면 활성화 방법을 설명하는 오류 결과를 반환하므로, 도구 목록을 캐시한 클라이언트도 혼란을 겪지 않습니다.
- 임베딩이 꺼진 상태에서 `semantic: true` 또는 `query_embedding`으로 `search_symbols`를 호출하면 키워드 인덱스로 응답하고 한 줄 안내를 덧붙입니다.
- 연결 시 전송되는 운영 지침은 해당 프로파일이 제공하는 도구만 설명합니다.

MCP 클라이언트는 연결 시 도구 목록을 가져오므로 프로파일은 프로세스당 한 번 결정됩니다. 서버 항목의 `env` 블록에 지정하세요:

```json
{
  "mcpServers": {
    "cynapx": {
      "command": "node",
      "args": ["/Cynapx의/절대경로/dist/bootstrap.js", "--path", "."],
      "env": { "CYNAPX_TOOL_PROFILE": "full" }
    }
  }
}
```

알 수 없는 값은 stderr 경고와 함께 `frontier`로 처리됩니다.

---

## 3. 프로젝트 라이프사이클

```
┌─────────────────────────────────────────────────────────────────┐
│  프로젝트 최초 작업 시                                          │
│                                                                 │
│  1. initialize_project  →  파싱, 심볼 추출, 그래프 구성        │
│  2. backfill_history    →  Git 커밋을 심볼에 연결              │
│  3. re_tag_project      →  5-pass 구조적 태깅 실행             │
│                                                                 │
│  지속적 (자동)                                                  │
│                                                                 │
│  파일 감시기  →  저장 시마다 증분 재인덱싱                     │
│                                                                 │
│  유지보수                                                       │
│                                                                 │
│  4. check_consistency  →  드리프트 감지 및 선택적 복구         │
│  5. purge_index        →  인덱스 초기화, 새 시작               │
└─────────────────────────────────────────────────────────────────┘
```

**각 단계를 호출하는 시점:**

| 단계 | 시점 |
|------|------|
| `initialize_project` | 프로젝트 최초 작업 시, 또는 `purge_index` 이후 |
| `backfill_history` | 이력 없이 색인된 파일의 최근 커밋을 채움 (`get_symbol_details`에 표시) |
| `re_tag_project` | Cynapx 업그레이드 후, 또는 구조적 태그 규칙을 수동으로 편집한 후 |
| `check_consistency` | 주요 분석 세션 전. 드리프트가 감지되면 `repair: true` 사용 |
| `purge_index` | 깨끗한 상태를 원할 때 — 예: 대규모 이름 변경이나 구조 개편 후 |

**파일 감시기**는 `initialize_project` 이후 계속 실행됩니다. 프로젝트 디렉토리의 변경을 모니터링하고 자동으로 증분 재인덱싱을 트리거합니다. 매 세션 시작마다 `initialize_project`를 다시 호출할 필요가 없습니다 — Cynapx가 `~/.cynapx/`의 영속 SQLite 데이터베이스를 로드합니다.

---

## 4. MCP 도구 레퍼런스

> **세션 시작 시:** 항상 먼저 `get_setup_context`를 호출하여 프로젝트가 인덱싱되었는지 확인합니다. `status`가 `"INITIALIZATION_REQUIRED"`이면 다른 도구보다 먼저 `initialize_project`를 실행합니다.

---

### 4.1 설정 및 라이프사이클

---

#### `get_setup_context`

현재 프로젝트가 인덱싱되었는지 확인하고 레지스트리 개요를 가져옵니다.

**파라미터:** 없음

**반환값:**

| 필드 | 타입 | 설명 |
|------|------|------|
| `status` | string | `"ALREADY_INITIALIZED"` 또는 `"INITIALIZATION_REQUIRED"` |
| `current_path` | string | Cynapx가 가리키는 절대 경로 |
| `registered_projects` | array | 전역 레지스트리의 모든 프로젝트 |
| `embeddings` | string | `"enabled"` 또는 `"disabled"` |
| `disk_usage_mb` | number | `~/.cynapx/`의 총 사용량(MB) |
| `disk_warning` | string | `disk_usage_mb >= 1024`일 때만 표시 |

**호출 예시:**

```
도구: get_setup_context
(파라미터 없음)
```

**출력 예시:**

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

토큰 효율적인 프로젝트 전체 브리핑을 반환합니다 — 에이전트가 낯선 코드베이스에서 컨텍스트를 가장 빠르게 부트스트랩하는 방법입니다. 목적, 기술 스택, 아키텍처 형태, 엔트리 포인트, 핫스팟, 문서 헤더를 요약합니다.

**파라미터:**

| 이름 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `include_clusters` | boolean | `true` | 브리핑에 아키텍처 클러스터 분해 포함 여부 |

**반환값:** 목적, 기술 스택, 아키텍처 형태, 엔트리 포인트, 핫스팟, 문서 헤더를 담은 텍스트 브리핑.

**예시 출력:**

```
Project: my-project  (4,821 symbols · 18,302 edges)
Languages: TypeScript 78% · Python 14% · Go 8%

Most-depended-upon symbols (by fan_in):
  1. Logger.log              fan_in: 142
  2. Database.query          fan_in:  97
  3. UserService.authenticate fan_in: 41
```

---

#### `initialize_project`

프로젝트를 파싱하고 SQLite 지식 그래프를 구성합니다. 이미 인덱싱된 프로젝트에 호출해도 안전합니다 — 전체 재구성이 아닌 증분 업데이트를 수행합니다.

**파라미터:**

| 이름 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `mode` | `"current"` \| `"existing"` \| `"custom"` | 필수 | `current` = Cynapx가 실행된 경로 사용; `existing` = 레지스트리의 기존 프로젝트 재인덱싱; `custom` = 임의 경로 지정 |
| `path` | string | — | `mode`가 `"custom"`일 때 필수인 절대 경로 |
| `zero_pollution` | boolean | `true` | `false`일 때 프로젝트 루트에 `.cynapx-config` 앵커 파일 작성 |

**반환값:** 총 노드 및 엣지 수가 포함된 성공 메시지.

**호출 예시:**

```
도구: initialize_project
mode: "custom"
path: "/home/user/my-project"
zero_pollution: true
```

**출력 예시:**

```
Project initialized: my-project
Path: /home/user/my-project
Nodes indexed: 4,821
Edges built:  18,302
Duration: 8.3s
```

---

#### `purge_index`

현재 프로젝트의 SQLite 지식 그래프를 삭제합니다. 어노테이션은 유지됩니다 — 데이터베이스 옆(`~/.cynapx` 아래, 프로젝트 안이 아님)에 보관했다가 프로젝트를 다시 초기화하면 복원합니다.

> **경고:** 인덱스 자체는 복구할 수 없습니다. 재구성하려면 `initialize_project`를 다시 실행해야 합니다.

**파라미터:**

| 이름 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `confirm` | boolean | 필수 | 반드시 `true`여야 함 — 우발적 삭제를 방지하는 안전 게이트 |
| `unregister` | boolean | `false` | `registry.json`에서 프로젝트도 제거 |
| `keep_annotations` | boolean | `true` (`unregister` 시 `false`) | 인덱스 삭제(purge) 이후에도 어노테이션 유지 |

**호출 예시:**

```
도구: purge_index
confirm: true
```

**출력 예시:**

```
Project index purged successfully. Server in PENDING mode. 3 annotation(s) were kept and return when the project is initialized again.
```

---

#### `re_tag_project`

> † **`full` 프로파일 전용** — 기본 `frontier` 프로파일에서는 숨겨집니다([§2.7](#27-도구-프로파일)).

인덱싱된 모든 노드에 대해 전체 5-pass 구조적 태깅 알고리즘을 재실행합니다. 현재 그래프 토폴로지로부터 모든 `layer:*`, `role:*`, `domain:*`, `trait:*` 태그를 재도출합니다.

**파라미터:** 없음

**반환값:** 재태깅된 노드 수.

**호출 예시:**

```
도구: re_tag_project
(파라미터 없음)
```

**출력 예시:**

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

인덱싱된 모든 파일의 Git 로그를 순회하고 파일마다 최근 커밋을 최대 5개 저장합니다. `get_symbol_details`가 이를 보여 줍니다. `get_symbol_history`, `get_recent_changes`, `get_risk_profile`은 git에 직접 물어보며, 저장소가 없을 때만 이 기록을 씁니다.

**파라미터:** 없음

**반환값:** 추가된 이력 항목 수.

**호출 예시:**

```
도구: backfill_history
(파라미터 없음)
```

**출력 예시:**

```
Git history backfilled.
Commits scanned: 1,842
Symbol-commit mappings added: 23,409
Churn metrics now available for: 3,201 symbols
Duration: 14.7s
```

---

### 4.2 심볼 탐색 및 시맨틱 검색

---

#### `search_symbols`

이름이나 설명으로 지식 그래프의 심볼을 검색합니다. 기본적으로 정확한 접두사 매칭을 지원하며, 임베딩 제공자가 설정된 경우 벡터 유사도 검색, 그리고 모델 비종속 쿼리를 위한 **쿼리 타임 벡터 패스스루**도 가능합니다.

**파라미터:**

| 이름 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `query` | string | 필수 | 검색어 — 완전한정명과 설명에 대해 매칭 |
| `symbol_type` | string | — | 타입으로 필터: `file`, `module`, `class`, `interface`, `method`, `function`, `field`, `test`, `package`, `config_key`, `section` |
| `limit` | number | `10` | 최대 결과 수 (`1`~`200`으로 제한) |
| `semantic` | boolean | `false` | 벡터 유사도 검색 활성화 (임베딩 제공자 설정 필요) |
| `query_embedding` | number[] | — | 사전 계산된 쿼리 벡터. 제공 시 서버는 재임베딩을 생략하고 이 벡터로 직접 검색 — `semantic: true` 없이도 시맨틱 검색 활성화. [2.6](#26-모델-비종속-임베딩) 참고 |

**반환값:** `{ qname, type, file, signature, docstring_snippet, tags, fan_in, score }` 배열. `score` 필드는 하이브리드(RRF) 또는 위치 기반 관련도를 노출하여 에이전트가 순위·필터링할 수 있게 합니다.

**호출 예시:**

```
도구: search_symbols
query: "authenticate"
symbol_type: "method"
limit: 5
semantic: false
```

**출력 예시:**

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

> † **`full` 프로파일 전용** — 기본 `frontier` 프로파일에서는 숨겨집니다([§2.7](#27-도구-프로파일)).

저장된 임베딩에 대한 K-최근접 이웃(K-NN) 검색으로 주어진 심볼과 **의미적으로 유사한** 심볼을 찾습니다. 중복 탐지, 반복 패턴 발굴, 리팩토링 후보 발견에 유용합니다. 쿼리 심볼 자기 자신은 결과에서 제외됩니다.

**파라미터:**

| 이름 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `qualified_name` | string | 필수 | 이웃을 찾을 심볼 — 이미 인덱싱·임베딩되어 있어야 함 |
| `limit` | number | `10` | 반환할 최대 유사 심볼 수 |

**반환값:** `{ qname, type, file, signature, docstring_snippet, tags, fan_in, score }` 배열, 유사도 내림차순 정렬. `score`는 `1 / (1 + distance)`로 정규화됩니다(1.0 = 동일, 거리가 커질수록 → 0).

> 임베딩 제공자 설정과 인덱스 시점에 생성된 임베딩이 필요합니다. 심볼에 저장된 임베딩이 없으면 빈 결과가 반환됩니다.

**호출 예시:**

```
도구: find_similar_symbols
qualified_name: "UserService.authenticate"
limit: 5
```

**출력 예시:**

```
Symbols similar to UserService.authenticate (4):

1. AdminService.authenticate    score: 0.91  src/services/AdminService.ts:51
2. OAuthProvider.authenticate   score: 0.84  src/auth/OAuthProvider.ts:88
3. LegacyAuth.verifyUser        score: 0.77  src/legacy/LegacyAuth.ts:203
4. ApiKeyValidator.validate     score: 0.69  src/auth/ApiKeyValidator.ts:34
```

---

#### `get_symbol_details`

심볼의 전체 프로필을 조회합니다: 시그니처, 위치, 구조적 태그, 최근 Git 커밋, 복잡도 메트릭, 소스 코드 스니펫.

**파라미터:**

| 이름 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `qualified_name` | string | 필수 | 완전한정명 (예: `UserService.authenticate`) |
| `include_source` | boolean | `true` | 소스 코드 스니펫 포함 (100줄에서 잘림) |
| `summary_only` | boolean | `false` | 메트릭만 반환 — 소스와 커밋 이력 제외 |

**반환값:** 포맷된 텍스트 블록.

**호출 예시:**

```
도구: get_symbol_details
qualified_name: "UserService.authenticate"
include_source: true
summary_only: false
```

**출력 예시:**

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

특정 심볼을 호출하는 심볼을 나열합니다 (들어오는 엣지 1홉). 인터페이스·트레이트·기반 클래스의 메서드를 구현하거나 오버라이드한 메서드라면, 그 선언을 통한 호출자도 `via`로 표시해 함께 보여 줍니다: `Repo` 타입의 `r.save()`는 `FileRepo.save`를 실행할 수 있습니다.

**파라미터:**

| 이름 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `qualified_name` | string | 필수 | 호출자를 찾을 심볼 |
| `limit` | number | `100` | 반환할 최대 호출자 수 (최대 `1000`); 더 있으면 안내 블록으로 전체 개수를 알림 |

**반환값:** `{ qname, line, via? }`의 JSON 배열. `line`은 호출 위치, `via`는 디스패치 호출자가 호출하는 인터페이스·기반 메서드입니다.

**호출 예시:**

```
도구: get_callers
qualified_name: "/repo/src/file-repo.ts#FileRepo.save"
```

**출력 예시:**

```json
[
  { "qname": "/repo/src/backup.ts#Backup.run", "line": 18 },
  { "qname": "/repo/src/store.ts#persist", "line": 10, "via": "/repo/src/repo.ts#Repo.save" }
]
```

---

#### `get_callees`

특정 심볼이 직접 호출하는 모든 심볼을 나열합니다 (나가는 `calls` 엣지 1홉).

**파라미터:**

| 이름 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `qualified_name` | string | 필수 | 피호출자를 찾을 심볼 |
| `limit` | number | `100` | 반환할 최대 피호출자 수 (최대 `1000`); 더 있으면 안내 블록으로 전체 개수를 알림 |

**반환값:** `{ qname, line }`의 JSON 배열.

**호출 예시:**

```
도구: get_callees
qualified_name: "UserService.authenticate"
```

**출력 예시:**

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

심볼을 고친 뒤 돌려야 할 테스트를 찾습니다.

**파라미터:**

| 이름 | 타입 | 설명 |
|------|------|------|
| `qualified_name` | string | 조회할 프로덕션 심볼 |

**반환값:** JSON 객체입니다.

| 필드 | 의미 |
|------|------|
| `tests` | 심볼이나 그 파일에 연결된 테스트 (`tests` 엣지: `foo.ts`의 `foo.test.ts`) |
| `calling_tests` | 심볼을 직접 호출하는 테스트 (최대 30개). 더 있으면 `calling_tests_total`에 전체 수가 나옵니다 |
| `indirect_tests` | 다른 함수를 거쳐 심볼에 닿는 가장 가까운 테스트 30개 (최대 8단계). `through`는 테스트가 호출하는 함수, `distance`는 호출 단계 수입니다. 더 있으면 `indirect_tests_total`에 전체 수가 나옵니다 |
| `test_files` | 위 테스트가 들어 있는 파일, 가까운 순 |
| `possible_test_files` | 있을 때만 나옵니다. 중간에 인터페이스나 상위 클래스의 메서드(`through_interface`)를 부르는 테스트의 파일입니다. 거기서 어떤 구현이 실행되는지는 알 수 없습니다 |
| `specs` | 심볼에 연결된 `it()` / `test()` 블록의 제목과 검증문 |

인덱스가 볼 수 없는 호출(실행 중에 만든 이름, 표에서 꺼내 부르는 함수)은 따라가지 않으므로, 답이 비어 있다고 해서 테스트가 없다는 증거는 아닙니다.

**호출 예시:**

```
도구: get_related_tests
qualified_name: "c:/app/services/ocr.py#ocrservice._load_model"
```

**출력 예시:**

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

### 4.3 시간적 컨텍스트 및 에이전트 메모리

이 도구들은 *"최근 무엇이 바뀌었나"* 와 *"왜 이것이 존재하나"* 에 답하고, 에이전트가 어렵게 얻은 컨텍스트를 지식 그래프에 영속적으로 기록하여 이후 세션이 이를 물려받도록 합니다.

---

#### `get_recent_changes`

코드베이스 전반의 최근 커밋과 각 커밋이 변경한 심볼/파일을 나열합니다 — *"최근 무엇이 바뀌었나?"* 에 답합니다. 세션 시작 시 방향을 잡거나 리뷰 범위를 설정할 때 사용합니다.

물을 때마다 Git에서 직접 읽으므로 Git 저장소만 있으면 되고 `backfill_history`는 필요 없습니다. 파일 아래에는 그 커밋이 쓴 줄이 지금도 남아 있는 심볼이 나오며, 그 뒤에 지워지거나 다시 쓰인 것은 나오지 않습니다.

**파라미터:**

| 이름 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `limit` | number | `20` | 반환할 최대 커밋 수 (최대 `50`) |
| `since_days` | number | — | 최근 N일 이내의 커밋만 포함 |

**반환값:** 각 커밋과 해당 커밋이 건드린 심볼/파일, 최신순.

**출력 예시:**

```
## Recent Changes
Under a file: the symbols that have lines the commit wrote. What was deleted or written again since is not shown.

### [a1b2c3d] "fix: token expiry edge case" — Jane Dev (2026-06-18)
- `c:/app/src/user-service.ts` (file)
  - `#userservice.authenticate` (method)
```

---

#### `get_symbol_history`

단일 심볼을 바꾼 최근 커밋 10개를 최신순으로 의도 요약과 함께 반환합니다. *"왜 이 코드가 존재하는가 / 왜 이런 형태인가?"* 에 답합니다.

물을 때마다 Git에서 직접 읽습니다(`git log -L`). 심볼의 줄을 바꾼 커밋만, 수정과 이름 변경을 따라가며 찾습니다. 저장소가 없으면 파일의 커밋을 대신 보여 주고 그렇다고 알립니다.

**파라미터:**

| 이름 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `qualified_name` | string | 필수 | 이력을 조회할 심볼 |

**반환값:** 심볼의 커밋 이력(commit, date, author, message)과 의도 요약, 최신순.

**출력 예시:**

```
## History: `c:/app/src/user-service.ts#userservice.authenticate`

- **[a1b2c3d]** "fix: token expiry edge case" — Jane Dev (2026-06-18T10:02:11+09:00)
- **[b7c8d9e]** "feat: add MFA support" — Sam Lead (2026-03-01T17:40:03+09:00)

**Intent summary**: 2 commits changed these lines. Most recent change: "fix: token expiry edge case".
```

---

#### `add_annotation`

에이전트가 작성한 노트를 심볼에 영속화합니다. 어노테이션은 세션과 모델을 넘어 유지됩니다 — 지식 베이스가 사용하는 에이전트의 맥락을 축적하는 방식입니다.

**파라미터:**

| 이름 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `qualified_name` | string | 필수 | 어노테이션을 달 심볼 |
| `kind` | `"decision"` \| `"gotcha"` \| `"todo"` \| `"rationale"` | 필수 | 노트의 범주 |
| `body` | string | 필수 | 어노테이션 본문 |
| `author` | string | `"agent"` | 노트 작성자 |

**반환값:** 저장된 어노테이션 ID를 포함한 확인 메시지.

**호출 예시:**

```
도구: add_annotation
qualified_name: "UserService.authenticate"
kind: "gotcha"
body: "토큰 TTL은 호출 시점에 env에서 읽으며 캐시되지 않음 — AUTH_TTL 변경은 즉시 반영됨."
```

---

#### `get_annotations`

심볼에 대한 에이전트 어노테이션을 조회합니다 — 심볼을 지정하지 않으면 코드베이스 전반의 최근 어노테이션을 반환합니다.

**파라미터:**

| 이름 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `qualified_name` | string | — | 어노테이션을 조회할 심볼. 생략 시 코드베이스 전반의 최근 어노테이션 나열 |
| `kind` | `"decision"` \| `"gotcha"` \| `"todo"` \| `"rationale"` | — | 어노테이션 범주로 선택적 필터 |
| `limit` | number | `20` | 반환할 최대 어노테이션 수 (최대 `100`) |

**반환값:** 일치하는 어노테이션(`kind`, `author`, 날짜, `body`, 심볼 미지정 시 `node_qname`)을 정리한 Markdown 텍스트.

**출력 예시:**

```
Annotations for UserService.authenticate (2):

[gotcha]    토큰 TTL은 호출 시점에 env에서 읽으며 캐시되지 않음.
[decision]  CLI 클라이언트까지 커버하기 위해 컨트롤러가 아닌 여기서 MFA를 강제함.
```

---

### 4.4 아키텍처 분석

---

#### `get_architecture`

프로젝트의 **선언된 아키텍처 의도**(`cynapx.architecture.json`)와, 이를 실제 그래프와 대조하는 **드리프트 리포트**를 함께 보고합니다 — 어떤 의도된 레이어/의존성이 존재하는지, 그리고 어떤 실제 엣지가 선언된 설계를 위반하는지.

**파라미터:** 없음

**반환값:** 선언된 레이어/규칙, 충족된 의도, 탐지된 드리프트를 담은 텍스트.

파일은 도구를 실행할 때마다 읽으므로 수정한 뒤 재시작할 필요가 없으며, 읽을 수 없는 파일은 오류로 알립니다. 레이어의 `pathPattern`은 정규식(`^src/api/`) 또는 glob(`src/api/**`)이며, 프로젝트 루트 기준 상대 경로와 대조합니다(Windows에서도 구분자는 `/`). 규칙의 `from`과 `to`는 레이어 이름이고, 그 이름의 레이어가 없으면 폴더 이름으로 봅니다. 규칙 상태는 `violated`, `healthy`, `unmatched` 중 하나입니다(`unmatched`는 한쪽이라도 해당하는 인덱싱된 파일이 없어 검사하지 못했음을 뜻합니다).

**출력 예시:**

```
Declared architecture (cynapx.architecture.json):
  Layers: api → service → db   (하향만 허용)

Drift detected (1):
  ✗ db/Database.ts imports service/UserService.ts  (상향 의존성)
```

---

#### `check_architecture_violations`

코드를 프로젝트에 **선언된** 아키텍처(`cynapx.architecture.json` — 형식은 `get_architecture` 참조. 구형 `arch-rules.json`도 인정)와 대조합니다.

선언이 없으면 어길 규칙도 없으므로, 위반을 보고하는 대신 그 사실을 먼저 알립니다: `{ "declared": false, "status": "NO_DECLARED_ARCHITECTURE", "message": … }` (4.10.0부터). 경로·이름에서 `layer:*`, `role:*`, `domain:*`를 추정하는 내장 정책은 `include_heuristic: true`로 요청하면 그대로 실행되며, 그 결과에는 선언된 규칙 위반이 아닌 추정이라는 뜻으로 `"heuristic": true`가 붙습니다.

**파라미터:**

| 이름 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `include_heuristic` | boolean | `false` | 선언된 아키텍처가 없어도 내장 휴리스틱 정책을 실행 |
| `limit` | number | `50` | 반환할 최대 위반 수 (최대 `500`); 선언 규칙 위반이 먼저 나오며, 더 있으면 안내 블록으로 정책별 개수를 알림 |

**반환값:** `{ declared, violations, customRulesLoaded }` (휴리스틱 실행 시 `heuristic`, `note` 추가. 해당하는 인덱싱된 파일이 없어 검사할 수 없는 규칙은 `unmatchedRules`, 선언 파일 중 읽을 수 없는 것이 있으면 `loadErrors` 추가). `violations`는 위반 객체 배열.

| 필드 | 타입 | 설명 |
|------|------|------|
| `policyId` | string | 정책 또는 규칙 ID (예: `"custom:<규칙>"`, `"layer-hierarchy"`, `"circular-dependency"`, `"domain-isolation"`) |
| `source` | object | 위반 심볼 요약 `{ qualified_name, symbol_type, file_path, start_line, tags, cyclomatic, loc }` |
| `target` | object | 위반 대상 심볼 요약 |
| `edge` | object | 의존성 엣지 `{ from_id, to_id, edge_type, dynamic, call_site_line? }` |
| `description` | string | 사람이 읽을 수 있는 위반 설명 |
| `rationale` | string | 일치한 선언 규칙의 근거(선언된 경우) |

**호출 예시:**

```
도구: check_architecture_violations
(파라미터 없음)
```

**출력 예시:**

```
Architecture violations found: 3

[1] layer_violation
    Source: UserRepository.sendWelcomeEmail  (layer:db)
    Target: EmailService.send               (layer:service)
    Message: db 레이어 심볼이 service 레이어 심볼을 호출 — 하위 레이어는 상위 레이어에 의존하면 안 됨

[2] circular_dependency
    Source: OrderService.create             (layer:service)
    Path:   OrderService.create → InventoryService.reserve → OrderService.confirm → OrderService.create
    Message: 순환 의존성 사이클 감지 (길이 3)

[3] domain_violation
    Source: PaymentGateway.charge           (domain:billing)
    Target: UserService.getProfile          (domain:identity)
    Message: 안티-커럽션 레이어(ACL) 없이 도메인 간 직접 호출
```

---

#### `get_remediation_strategy`

> † **`full` 프로파일 전용** — 기본 `frontier` 프로파일에서는 숨겨집니다([§2.7](#27-도구-프로파일)).

특정 아키텍처 위반을 해결하기 위한 구체적인 리팩토링 계획을 가져옵니다.

**파라미터:**

| 이름 | 타입 | 설명 |
|------|------|------|
| `violation` | object | `check_architecture_violations`가 반환한 위반 객체 |

**반환값:** `{ strategy, rationale, steps[] }`

**호출 예시:**

```
도구: get_remediation_strategy
violation: {
  "policyId": "layer-hierarchy",
  "source": { "qualified_name": "/repo/src/data/UserRepository.ts#UserRepository.sendWelcomeEmail", "tags": ["layer:data"] },
  "target": { "qualified_name": "/repo/src/api/EmailService.ts#EmailService.send", "tags": ["layer:api"] },
  "description": "Illegal relationship: layer:data -> layer:api"
}
```

**출력 예시:**

```
Strategy: 도메인 이벤트를 통한 의존성 추출 및 역전

Steps:
  1. UserRepository.sendWelcomeEmail에서 EmailService.send 직접 호출 제거
  2. 대신 UserRepository에서 UserCreated 도메인 이벤트 발행
  3. service 레이어에 UserCreated를 구독하는 EmailNotificationHandler 생성
  4. EventBus에 EmailNotificationHandler 등록

Effort: Medium (예상 2~4시간)
Risk:   Low — 공개 API 변경 없음; 이벤트 기반 분리는 되돌릴 수 있음
```

---

#### `discover_latent_policies`

> † **`full` 프로파일 전용** — 기본 `frontier` 프로파일에서는 숨겨집니다([§2.7](#27-도구-프로파일)).

그래프를 분석하여 암묵적 아키텍처 관례를 발굴합니다 — 실제로는 존재하지만 공식적으로 선언된 적 없는 패턴.

**파라미터:**

| 이름 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `threshold` | number | `0.9` | 패턴을 보고하기 위한 최소 일관성 비율 (0.0~1.0) |
| `min_count` | number | `5` | 정책으로 간주하기 위한 최소 발생 횟수 |

**반환값:** `{ fromTag, toTag, occurrence, probability, description }`의 JSON 배열.

**호출 예시:**

```
도구: discover_latent_policies
threshold: 0.85
min_count: 5
```

**출력 예시:**

```
Latent policies discovered (2):

[POL-001] confidence: 0.94
  Description: layer:db 심볼이 외부 시스템을 호출할 때는 반드시 role:gateway로
               태깅된 심볼을 통해서만 호출 — db 레이어에서 직접 HTTP 호출 없음.
  Examples:
    • UserRepository → HttpGateway.get
    • OrderRepository → HttpGateway.post
    (+ 8개 더)

[POL-002] confidence: 0.88
  Description: domain:auth 심볼은 최대 1개의 public 메서드만 노출.
  Examples:
    • TokenValidator (public 메서드 1개: validate)
    • MfaService (public 메서드 1개: check)
    (+ 3개 더)
```

---

### 4.5 품질 및 위험도

---

#### `find_dead_code`

인덱싱된 코드베이스에서 아무도 호출하지 않고(`fan_in = 0`) 다른 곳에서 이름조차 참조되지 않는 함수·메서드를 신뢰도 계층으로 분류하여 찾습니다.

**파라미터:** 없음

**반환값:** 계층별 요약 수, HIGH·MEDIUM 전체 목록, LOW는 처음 30개, 그리고 분석 제외·보류된 수.

| 계층 | 기준 | 권장 조치 |
|------|------|-----------|
| **HIGH** | `private` (선언, `pub` 없는 Rust, 비공개 Go 이름) | 삭제하거나 존재 이유 문서화 |
| **MEDIUM** | private은 아니지만 관례상 내부용 (`_name`, `protected`) | 컨텍스트와 함께 검토 후 삭제 |
| **LOW** | public | 외부 API이거나 등록된 콜백일 수 있음 — 삭제 전 확인 |

호출 fan-in으로는 미사용을 판단할 수 없어 **판정하지 않는** 것:

- **데이터 자산과 호출 불가 심볼** — JSON / YAML 키, Markdown 섹션, 필드, 임포트, 타입. 제외된 수를 출력에 표시합니다.
- **암묵적으로 호출되는 코드** — 생성자, `__dunder__` 메서드, `init` / `main`, 데코레이터·어노테이션이 붙은 정의(`@app.route`, `@property`, `@Override`), 상속·구현하는 타입의 오버라이드, 지역 함수, 테스트 파일의 코드.
- **이름으로 참조되는 함수** — 정의 외에 프로젝트 어딘가에 이름이 나오는 후보(콜백, 괄호 없는 데코레이터, 별칭, 설정 항목)는 목록에서 빼고 수만 표시합니다.

> **참고:** 런타임에 조립되는 이름(예: `getattr(obj, 'handle_' + kind)`)은 정적으로 보이지 않으므로 삭제 전 확인하세요.

**호출 예시:**

```
도구: find_dead_code
(파라미터 없음)
```

**출력 예시:**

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

선택한 복잡도 또는 커플링 메트릭으로 상위 심볼을 순위 매깁니다.

**파라미터:**

| 이름 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `metric` | string | 필수 | `cyclomatic`, `fan_in`, `fan_out`, `loc` 중 하나 |
| `threshold` | number | `0` | 이 임계값 이상의 심볼만 포함 |
| `limit` | number | `20` | 반환할 최대 심볼 수 (최대 `200`) |

**반환값:** 선택한 메트릭 기준 내림차순으로 정렬된 상위 `limit`개 심볼.

**호출 예시:**

```
도구: get_hotspots
metric: "cyclomatic"
threshold: 10
```

**출력 예시:**

```
Top hotspots by cyclomatic complexity (threshold: 10):

Rank  Symbol                              CC   LOC  Fan-in  File
───────────────────────────────────────────────────────────────────────────
 1    OrderService.processCheckout        34   212     8    src/services/OrderService.ts:88
 2    ReportGenerator.buildSummary        28   178     3    src/reports/ReportGenerator.ts:44
 3    RulesEngine.evaluate                24   156    12    src/rules/RulesEngine.ts:201
 4    MigrationRunner.run                 19   134     1    src/db/MigrationRunner.ts:67
 5    PaymentGateway.charge               17    98     5    src/gateway/PaymentGateway.ts:33
(+ 임계값 10 초과 15개 더)
```

---

#### `get_risk_profile`

심볼의 복합 위험 점수를 계산합니다. 순환 복잡도, Git churn 빈도, 구조적 커플링을 결합합니다.

**파라미터:**

| 이름 | 타입 | 설명 |
|------|------|------|
| `qualified_name` | string | 프로파일링할 심볼 |

**반환값:** `{ symbol, score, level, factors[] }` (`level`은 `"LOW" | "MEDIUM" | "HIGH" | "CRITICAL"`, 각 factor는 `{ metric, value, impact }`). Churn은 그 심볼의 줄을 바꾼 커밋 수로, git에서 직접 읽습니다. 저장소가 없으면 색인에 있는 파일의 커밋 수를 쓰며, 어느 쪽인지는 `counted`에 나옵니다.

**호출 예시:**

```
도구: get_risk_profile
qualified_name: "OrderService.processCheckout"
```

**출력 예시:**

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

들어오는 엣지를 BFS로 순회하여 특정 심볼에 직접 또는 전이적으로 의존하는 모든 심볼을 열거합니다 — 변경 시의 "파급 효과". 인터페이스·트레이트·기반 클래스의 메서드를 구현하거나 오버라이드한 메서드에서는 그 선언의 호출자도 따라갑니다(이 코드를 실행할 수 있으므로). 그런 결과에는 `via_dispatch: true`가 붙습니다.

**파라미터:**

| 이름 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `qualified_name` | string | 필수 | 변경을 계획 중인 심볼 |
| `max_depth` | number | `5` | BFS 깊이 제한, 최대 20 (높을수록 더 넓지만 느림) |
| `use_cache` | boolean | `true` | 반복 쿼리에 캐시된 순회 결과 사용 |
| `limit` | number | `100` | 반환할 최대 영향 심볼 수 (최대 `1000`), 가까운 거리·높은 `fan_in` 순; 더 있으면 안내 블록으로 전체 개수를 알림 |

**반환값:** BFS 순서(가까운 것부터)의 `{ node, distance, impact_path, via_dispatch? }` JSON 배열. 디스패치 단계는 거리를 늘리지 않습니다.

**호출 예시:**

```
도구: analyze_impact
qualified_name: "/repo/src/file-repo.ts#FileRepo.save"
max_depth: 3
```

**출력 예시:**

```json
[
  { "node": "/repo/src/repo.ts#Repo.save", "distance": 0, "impact_path": "/repo/src/repo.ts#Repo.save -> /repo/src/file-repo.ts#FileRepo.save", "via_dispatch": true },
  { "node": "/repo/src/backup.ts#Backup.run", "distance": 1, "impact_path": "/repo/src/backup.ts#Backup.run -> /repo/src/file-repo.ts#FileRepo.save" },
  { "node": "/repo/src/store.ts#persist", "distance": 1, "impact_path": "/repo/src/store.ts#persist -> /repo/src/repo.ts#Repo.save -> /repo/src/file-repo.ts#FileRepo.save", "via_dispatch": true }
]
```

---

### 4.6 리팩토링 및 내보내기

---

#### `propose_refactor`

> † **`full` 프로파일 전용** — 기본 `frontier` 프로파일에서는 숨겨집니다([§2.7](#27-도구-프로파일)).

심볼의 복잡도, 커플링, 의존 그래프를 고려하여 위험도 인식 단계별 리팩토링 제안을 생성합니다.

**파라미터:**

| 이름 | 타입 | 설명 |
|------|------|------|
| `qualified_name` | string | 리팩토링할 심볼 |

**반환값:** 제안된 분리 지점, 예상 위험도, 순서화된 단계가 포함된 제안.

**호출 예시:**

```
도구: propose_refactor
qualified_name: "OrderService.processCheckout"
```

**출력 예시:**

```
Refactoring Proposal: OrderService.processCheckout (CC=34, risk=87)

Suggested split points:
  1. Extract validateCart(cart: Cart): ValidationResult
     — Lines 90–118: 독립적인 7개 검증 분기
  2. Extract applyDiscounts(cart: Cart, user: User): Cart
     — Lines 119–154: 부작용 없는 할인 로직
  3. Extract reserveInventory(items: LineItem[]): Promise<ReservationResult>
     — Lines 155–189: InventoryService 호출 (비동기/큐 처리 가능)
  4. Extract chargePayment(total: Money, method: PaymentMethod): Promise<Receipt>
     — Lines 190–234: PaymentGateway에 전적으로 위임

Estimated risk: Medium
  — 8개의 호출자가 영향받음; 새 서브메서드로 위임하는
    파사드 메서드로 호출부 변경 없는 리팩토링 보장

Ordered steps:
  1. processCheckout 현재 동작을 커버하는 동작 보존(characterization) 테스트 작성 (2개 누락)
  2. validateCart 추출 → 테스트 통과 확인
  3. applyDiscounts 추출 → 테스트 통과 확인
  4. reserveInventory 추출 → 테스트 통과 확인
  5. chargePayment 추출 → 테스트 통과 확인
  6. processCheckout → orchestrateCheckout 이름 변경 및 8개 호출자 업데이트
```

---

#### `export_graph`

> † **`full` 프로파일 전용** — 기본 `frontier` 프로파일에서는 숨겨집니다([§2.7](#27-도구-프로파일)).

서브그래프(또는 전체 프로젝트 그래프)를 `json`(Mermaid 다이어그램 포함), `graphml`, 또는 `dot`(Graphviz) 형식으로 내보냅니다.

**파라미터:**

| 이름 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `root_qname` | string | — | 루트 심볼. 전체 프로젝트 그래프를 내보내려면 생략 |
| `max_depth` | number | `2` | 루트에서 포함할 홉 수 |
| `format` | `"json"` \| `"graphml"` \| `"dot"` | `"json"` | 출력 형식 |

**반환값:** 선택한 형식의 그래프 출력(`json`의 경우 Mermaid `graph LR` 요약 포함, `graphml`, `dot`).

**호출 예시:**

```
도구: export_graph
root_qname: "UserService.authenticate"
max_depth: 2
```

**출력 예시:**

```
Mermaid diagram:

graph LR
  A["UserService.authenticate\n(method)"]
  B["UserRepository.findByEmail\n(method)"]
  C["PasswordHasher.verify\n(method)"]
  D["AuthController.login\n(method)"]
  A --> B
  A --> C
  D --> A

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

지식 그래프가 디스크의 현재 파일 상태와 Git을 반영하는지 검증합니다. 삭제된 파일의 오래된 노드, 새로 추가된 파일의 누락 심볼, 체크섬 불일치를 감지합니다.

**파라미터:**

| 이름 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `repair` | boolean | `false` | 감지된 불일치를 자동으로 복구 |
| `force` | boolean | `false` | 파일 체크섬이 일치해도 전체 재스캔 강제 |

**반환값:** 각 검사의 통과/실패와 복구된 항목이 나열된 일관성 보고서.

**호출 예시:**

```
도구: check_consistency
repair: true
force: false
```

**출력 예시:**

```
Consistency check complete.

Checks:
  [PASS] Registry entry matches current path
  [PASS] SQLite schema version: v2
  [WARN] 3개의 오래된 노드 발견 (디스크에서 삭제된 파일)   → 복구됨
  [WARN] 마지막 인덱싱 이후 수정된 파일 1개              → 복구됨 (증분 재인덱싱)
  [PASS] Edge referential integrity
  [PASS] Git HEAD matches backfilled history tip

Repaired:
  - 삭제된 파일의 오래된 노드 3개 제거
  - 재인덱싱: src/services/NewFeature.ts (2026-04-17 수정됨)

Graph is now consistent.
```

---

## 5. Admin CLI 레퍼런스

`cynapx-admin` 바이너리(`node /Cynapx/경로/dist/cli/admin.js`로도 사용 가능)는 머신의 모든 등록된 프로젝트를 관리하는 커맨드라인 대시보드를 제공합니다.

### `status`

등록된 모든 프로젝트의 전체 대시보드 개요 (노드/엣지 수, DB 크기 포함).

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

프로젝트당 한 줄의 컴팩트 표 (스크립팅에 유용).

```bash
cynapx-admin list
```

```
my-project       /home/user/my-project
api-service      /home/user/api-service
legacy-monolith  /home/user/legacy-monolith
```

### `inspect <name>`

단일 프로젝트의 상세 통계. 프로젝트 이름 또는 경로를 인수로 사용합니다.

```bash
cynapx-admin inspect my-project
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

Last indexed:  2026-04-17T14:32:11Z
Git HEAD:      a1b2c3d (2026-04-17 "feat: add MFA support")
History:       23,409 symbol-commit mappings
```

### `doctor`

오래된 또는 손상된 레지스트리 항목을 탐지합니다 (디스크에 더 이상 존재하지 않는 경로나 누락된 DB 파일).

```bash
cynapx-admin doctor
```

```
Registry doctor — scanning 3 entries...

  [OK]   my-project       /home/user/my-project
  [OK]   api-service      /home/user/api-service
  [WARN] legacy-monolith  /home/user/legacy-monolith  — 디스크에서 프로젝트 경로를 찾을 수 없음

1 issue detected. 정리하려면 `cynapx-admin unregister legacy-monolith` 실행.
```

### `purge <name>`

프로젝트의 SQLite DB 파일을 삭제합니다. `--yes` 없이 실행하면 무엇을 삭제할지만 알려줍니다. 레지스트리 항목은 유지됩니다(제거하려면 `unregister`). 어노테이션은 DB 옆에 보관했다가 프로젝트를 다시 인덱싱하면 복원합니다. 함께 삭제하려면 `--drop-annotations`를 추가하세요.

```bash
cynapx-admin purge my-project --yes
cynapx-admin purge my-project --yes --drop-annotations
```

```
✓ Purged 1 file(s) for project 'my-project'.
  3 annotation(s) kept; they return when the project is indexed again (--drop-annotations to delete them).
```

### `unregister <name>`

`registry.json`에서 프로젝트를 제거합니다. DB 파일은 디스크에 유지됩니다 (삭제하려면 `purge` 사용).

```bash
cynapx-admin unregister legacy-monolith --yes
```

```
Unregistered: legacy-monolith
Registry entry removed. DB files retained at ~/.cynapx/9f8c3b21_v2.db
```

### `compact`

모든 프로젝트 DB에 SQLite `VACUUM`을 실행하여 삭제된 행의 공간을 회수합니다.

```bash
cynapx-admin compact --yes
```

```
Compacting 3 databases...
  my-project:       48 MB → 41 MB  (7 MB 절약)
  api-service:      21 MB → 21 MB  (변화 없음)
  legacy-monolith:  98 MB → 79 MB  (19 MB 절약)

Total reclaimed: 26 MB
```

### `backup <name>`

프로젝트 DB의 타임스탬프 백업을 `~/.cynapx/backups/`에 생성합니다.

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

백업 디렉토리에서 프로젝트 DB를 복원합니다. 현재 DB를 덮어씁니다.

```bash
cynapx-admin restore ~/.cynapx/backups/my-project-2026-04-18T06-43-39 --yes
```

```
Restoring from: ~/.cynapx/backups/my-project-2026-04-18T06-43-39/
  meta.json: project=my-project, backed-up=2026-04-18T06:43:39Z
  Overwriting: ~/.cynapx/a3f9e1d2_v2.db

Restore complete. 백업 이후 변경된 파일과 동기화하려면 initialize_project를 다시 실행하세요.
```

---

## 6. 실전 워크플로우

### 6.1 낯선 코드베이스 파악하기

새 프로젝트에 합류했거나 낯선 서비스를 빠르게 파악해야 합니다. 파일을 처음부터 끝까지 읽지 않고 Cynapx로 멘탈 맵을 구성합니다.

**1단계 — 프로젝트가 인덱싱되었는지 확인**

```
도구: get_setup_context
```

`status`가 `INITIALIZATION_REQUIRED`이면 `initialize_project` → `backfill_history` → `re_tag_project`를 먼저 실행합니다.

**2단계 — 관심 있는 진입점이나 개념 검색**

```
도구: search_symbols
query: "checkout"
symbol_type: "method"
limit: 10
```

결과를 검토하고 가장 관련성 높은 심볼을 선택합니다 (예: `OrderService.processCheckout`).

**3단계 — 심볼의 전체 프로필 조회**

```
도구: get_symbol_details
qualified_name: "OrderService.processCheckout"
include_source: true
summary_only: false
```

메트릭, 최근 커밋, 소스 스니펫을 읽어 무엇을 하는지, 어떻게 발전해왔는지 파악합니다.

**4단계 — 양방향으로 호출 그래프 탐색**

```
도구: get_callers
qualified_name: "OrderService.processCheckout"
```

```
도구: get_callees
qualified_name: "OrderService.processCheckout"
```

이를 통해 주변 아키텍처의 2홉 그림을 얻습니다: 체크아웃을 트리거하는 것(호출자)과 체크아웃이 의존하는 것(피호출자).

**5단계 — 서브그래프 시각화**

```
도구: export_graph
root_qname: "OrderService.processCheckout"
max_depth: 2
```

Mermaid 출력을 렌더러(예: GitHub, mermaid.live)에 붙여넣어 시각적 다이어그램을 얻습니다.

**결과:** 10분 이내에 심볼의 메트릭, 최근 변경 이력, 완전한 2홉 이웃, 시각적 다이어그램을 — 파일을 하나도 처음부터 끝까지 읽지 않고도 — 확보할 수 있습니다.

---

### 6.2 변경 전 영향 범위 분석

`UserRepository.findByEmail`을 수정하기 전에, 무엇이 깨지는지와 변경이 안전한지 알아야 합니다.

**1단계 — 파급 효과 매핑**

```
도구: analyze_impact
qualified_name: "UserRepository.findByEmail"
max_depth: 3
use_cache: false
```

출력은 `findByEmail`에 전이적으로 의존하는 모든 심볼을 거리 순으로 나열합니다. 업데이트하거나 검증해야 할 호출 사이트가 얼마나 많은지 알 수 있습니다.

**2단계 — 심볼 자체의 위험도 평가**

```
도구: get_risk_profile
qualified_name: "UserRepository.findByEmail"
```

`risk_score`, `churn`, `coupling`을 확인합니다. 높은 churn은 이 심볼이 자주 변경되어 버그가 숨어 있을 수 있음을 의미하고, 높은 `fan_in`은 많은 것이 의존함을 의미합니다.

**3단계 — 커버하는 테스트 찾기**

```
도구: get_related_tests
qualified_name: "UserRepository.findByEmail"
```

목록을 검토합니다. 커버리지가 얇으면(호출자보다 테스트가 적으면) 변경 전에 동작 보존(characterization) 테스트를 작성합니다.

**4단계 — 심볼이 복잡하면 리팩토링 제안을 먼저 확인**

```
도구: propose_refactor
qualified_name: "UserRepository.findByEmail"
```

오늘 리팩토링하지 않더라도, 제안은 자연스러운 분리 지점을 알려줍니다 — 변경을 최소하고 안전하게 유지하는 데 유용한 컨텍스트입니다.

**결과:** 변경이 영향을 미치는 심볼 수, 심볼의 위험도, 회귀를 잡을 테스트 존재 여부, 깔끔한 변경 경계를 알게 됩니다.

---

### 6.3 기술 부채 스프린트

기술 부채를 줄이기 위한 스프린트가 있습니다. Cynapx로 무엇을 수정할지 파악하고 우선순위를 정한 후 구체적인 계획을 받습니다.

**1단계 — 가장 복잡한 심볼 찾기**

```
도구: get_hotspots
metric: "cyclomatic"
threshold: 10
```

상위 20개 결과가 주요 리팩토링 후보입니다. `metric: "fan_out"`으로도 실행하여 과도한 의존성을 가진 심볼을 찾습니다.

**2단계 — 삭제할 미사용 코드 찾기**

```
도구: find_dead_code
```

HIGH 계층 결과에 먼저 집중합니다 — `fan_in = 0`인 private 심볼로 5% 미만의 오탐률. 즉시 삭제하면 유지보수 부담이 줄어듭니다.

**3단계 — 아키텍처 위반 확인**

```
도구: check_architecture_violations
```

각 위반은 구조적 부채 항목입니다. `type`과 영향받는 심볼을 기록합니다.

**4단계 — 위반별 수정 계획 수립**

3단계에서 반환된 각 위반에 대해:

```
도구: get_remediation_strategy
violation: { <3단계의 위반 객체 붙여넣기> }
```

응답에는 `effort`와 `risk` 추정치가 포함되어 있습니다 — 이를 바탕으로 이번 스프린트에서 처리할 위반과 백로그로 넘길 위반의 우선순위를 정합니다.

**5단계 — 형식화해야 할 숨겨진 관례 발견**

```
도구: discover_latent_policies
threshold: 0.85
min_count: 5
```

높은 신뢰도(> 0.9)의 정책은 Architecture Decision Records(ADR)나 린터 규칙으로 만들기 좋은 후보입니다 — 동일한 위반이 반복되는 것을 방지합니다.

**결과:** 각 항목에 구체적인 단계와 작업량 추정치가 담긴, 증거 기반의 우선순위화된 기술 부채 백로그를 얻습니다.

---

## 7. 저장소 및 데이터 관리

### 전체 `~/.cynapx/` 구조

```
~/.cynapx/
├── registry.json                         # 등록된 모든 프로젝트 경로 + 메타데이터
├── audit.log                             # 모든 도구 호출의 NDJSON 감사 추적
├── locks/                                # 프로젝트별 프로세스 잠금 파일
│   └── a3f9e1d2.lock
├── profiles/                             # 프로젝트별 설정 프로파일
│   └── a3f9e1d2.profile.json
├── backups/                              # 타임스탬프 백업 디렉토리
│   └── my-project-2026-04-18T06-43-39/
│       ├── meta.json                     # 백업 메타데이터 (프로젝트명, 타임스탬프, 소스 해시)
│       └── a3f9e1d2_v2.db               # 백업 시점의 SQLite DB 복사본
└── a3f9e1d2_v2.db                        # "my-project"의 SQLite 지식 그래프
    (등록된 프로젝트당 하나의 _v2.db — 파일명은 프로젝트 절대 경로의 해시)
```

**`registry.json` 형식 (발췌):**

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

**`audit.log` 형식 (NDJSON, 한 줄에 하나의 항목):**

```json
{"ts":"2026-04-18T06:00:01Z","tool":"analyze_impact","args":{"qualified_name":"UserService.authenticate"},"durationMs":142}
```

### 백업 및 복원 워크플로우

**위험한 작업(대규모 리팩토링, Cynapx 업그레이드, purge) 전에 백업 생성:**

```bash
cynapx-admin backup my-project
```

**사용 가능한 백업 목록 확인:**

```bash
ls ~/.cynapx/backups/
# my-project-2026-04-18T06-43-39/
# my-project-2026-04-10T09-12-55/
```

**백업에서 복원:**

```bash
cynapx-admin restore ~/.cynapx/backups/my-project-2026-04-18T06-43-39 --yes
```

복원 후, 백업 이후에 발생한 파일 변경과 동기화하려면 `check_consistency repair: true`를 실행합니다.

### 제거 방법

**단일 프로젝트 데이터 제거:**

```bash
# MCP 도구를 통해 (Cynapx 실행 중일 때):
도구: purge_index
confirm: true
unregister: true

# 또는 Admin CLI를 통해:
cynapx-admin purge my-project --yes
cynapx-admin unregister my-project --yes
```

**모든 Cynapx 데이터 제거 (완전 제거):**

```bash
rm -rf ~/.cynapx/
```

그런 다음 `.mcp.json`에서 `cynapx` 항목을 제거하고 선택적으로 클론된 저장소를 삭제합니다:

```bash
rm -rf /Cynapx/경로
```

---

## 8. 지원 언어

| 언어 | 확장자 | 비고 |
|------|--------|------|
| TypeScript | `.ts`, `.tsx`, `.mts`, `.cts` | TypeScript Compiler API를 통한 완전한 타입 인식 엣지 추출. 가장 정확한 calls/inherits/implements 엣지. 생성자와 접근자도 심볼이며, getter나 setter가 있는 속성을 읽거나 쓰면 호출로 기록됩니다. |
| JavaScript | `.js`, `.jsx`, `.mjs`, `.cjs` | TypeScript와 같은 파서를 쓰며 추론 가능한 타입을 활용함; 일부 동적 호출은 해석 불가. |
| Python | `.py` | 상속, 임포트, 데코레이터 엣지 포함. |
| Go | `.go` | 구조체 메서드, 인터페이스, 고루틴 호출. |
| Java | `.java` | 클래스, 인터페이스, 생성자, 어노테이션. |
| C | `.c`, `.h` | 함수, 구조체, 열거형, 매크로 정의. |
| C++ | `.cpp`, `.hpp` | 클래스, 네임스페이스, 템플릿, 연산자 오버로드. |
| C# | `.cs` | 클래스, 인터페이스, 프로퍼티, 확장 메서드. |
| Kotlin | `.kt` | 클래스, 인터페이스, 데이터 클래스, 확장 함수. |
| PHP | `.php` | 함수, 클래스, 트레이트, 메서드. |
| Rust | `.rs` | 함수, 구조체, 트레이트, 구현, 라이프타임(어노테이션). |
| GDScript | `.gd` | 클래스, 함수 (Godot Engine 4.x). |

TypeScript는 Tree-sitter만이 아닌 전체 TypeScript 컴파일러 API를 사용합니다. Tree-sitter 언어도 타입이 지정된 변수, 반환값, 그리고 `get_callers`·`analyze_impact`에서의 인터페이스·트레이트·기반 클래스 디스패치를 해소합니다.

---

## 9. 언어 지원 확장

Cynapx는 `LanguageProvider` 확장 포인트를 통해 새 언어 추가를 지원합니다.

### 인터페이스

`src/indexer/types.ts`에 정의된 `LanguageProvider` 인터페이스를 구현합니다:

```typescript
interface LanguageProvider {
  // 이 제공자가 처리하는 파일 확장자 (소문자, 앞의 점 제외, 예: ['rb', 'rake'])
  extensions: string[];
  languageName: string;

  // Tree-sitter 문법과 S-expression 쿼리
  getLanguage(): any;
  getQuery(): string;
  mapCaptureToSymbolType(captureName: string): SymbolType;
  getDecisionPoints(): string[];

  // 선택사항: 임포트, docstring, 테스트, 가시성 등 훅
  resolveImport?(node: Parser.SyntaxNode, filePath: string, edges: RawCodeEdge[], captureName?: string, absFilePath?: string): void;
}
```

### 설치

1. TypeScript(또는 `.js`로 컴파일)로 인터페이스 구현
2. 컴파일된 `.js` 파일을 `~/.cynapx/plugins/`에 배치 (그 폴더의 `.ts` 파일은 무시됨)
3. 서버 환경에 `CYNAPX_ENABLE_PLUGINS=1` 설정 (예: MCP 클라이언트 설정의 `env` 블록). 설정하지 않으면 폴더를 로드하지 않고 시작할 때 경고를 한 줄 남김
4. Cynapx 재시작 — 플러그인 레지스트리가 해당 디렉토리의 제공자를 발견하고 로드

### 참고사항

- 커스텀 제공자는 Cynapx와 같은 프로세스에서 실행 — 전체 Node.js API에 접근 가능
- 제공자는 알파벳 순으로 로드됨. 내장 제공자는 이미 처리하는 확장자에 우선권을 가짐
- 제공자가 `parse()` 중에 예외를 던지면 해당 파일은 건너뛰고 오류가 `audit.log`에 기록됨

---

**Cynapx** — [Feel-o-sofa](https://github.com/Feel-o-sofa)가 개발·유지보수
