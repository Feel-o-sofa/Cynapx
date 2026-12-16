# Cynapx 서브에이전트 오케스트레이션 워크플로우

> **작성일**: 2026-03-31 (4차 세션) / **최종 갱신**: 2026-12-16 (TASK-021: §8 허브·헌장 연계 추가, 헌장과 어긋난 표현 정정)
> **적용 범위**: 이 프로젝트의 모든 구현 작업에 적용

---

## 1. 역할 분담

| 역할 | 모델 | 책임 |
|------|------|------|
| **Head Agent** | 주 세션 (hub에서 그 작업을 맡은 에이전트, §8.1) | 설계, 계획, 의존성 분석, 병렬체인 구성, 오케스트레이션, Gate 실패 분석 |
| **Worker Agent** | 서브에이전트 | 할당된 체인의 atomic task 순차 실행 + self-check |
| **Verifier Agent** | 서브에이전트 (일회용) | Gate 검증 (체인 간 정합성, 통합 테스트) |

---

## 2. 작업 흐름

```
Head Agent (주 세션)
  │
  │  1. 작업 분석 → atomic task 목록 작성
  │  2. 의존성 분석 → 순서 할당
  │  3. 파일 충돌 없는 task끼리 병렬체인(Wave) 구성
  │
  ├─── [Wave N] Worker Agent들 (서브에이전트, 병렬)
  │      │
  │      │  각 Worker Agent:
  │      │    for each atomic task in chain:
  │      │      1. task 실행 (코드 수정)
  │      │      2. self-check: tsc --noEmit
  │      │      3. self-check 실패 시 자체 수정 후 재시도
  │      │    완료 후 결과 보고 (변경 파일, 라인, tsc 결과)
  │      │
  │      └─── 모든 Worker 완료 대기
  │
  ├─── [Gate N] Verifier Agent (서브에이전트, 새로 생성, 일회용)
  │      │
  │      │  필수 검증 항목:
  │      │    1. tsc --noEmit → 0 errors
  │      │    2. npm test → 전체 통과
  │      │    3. 체인 간 정합성 (타입 호환, import 일관성)
  │      │    4. 기능별 스모크 테스트 (해당 시)
  │      │
  │      │  결과: PASS / FAIL (실패 항목 + 원인 명시)
  │      │  완료 후 즉시 해제
  │      │
  │      ├─ PASS → 다음 Wave 또는 Final 단계로 진행
  │      └─ FAIL → Head Agent가 원인 분석
  │                 → 해당 Worker Agent를 SendMessage로 재활성화
  │                 → 수정 지시 → 수정 완료 후
  │                 → 새 Verifier Agent로 Gate 재실행
  │
  └─── [Final] 커밋 (Head Agent 직접 수행. push·master 병합은 교차 검수 뒤 오너 승인, §8.5)
```

---

## 3. 핵심 원칙

### 3.1 작업 환경

- 모든 서브에이전트는 **Head Agent와 동일한 워크트리**에서 작업
- `isolation: "worktree"` 사용하지 않음
- 따라서 **파일 충돌이 없는 체인만 병렬화** (같은 파일을 수정하는 task는 동일 체인에 배치)

### 3.2 검증 체계 (2단계)

| 단계 | 수행 주체 | 시점 | 범위 |
|------|-----------|------|------|
| **Self-check** | Worker Agent 자체 | 각 atomic task 완료 후 | 해당 체인의 tsc 컴파일 |
| **Gate (자체 정합성 검증)** | 독립 Verifier Agent | Wave 전체 완료 후 | 전체 프로젝트 tsc + test + 정합성 |

- Self-check: "자기 코드는 자기가 1차 검증"
- Gate: "남의 코드와의 정합성은 같은 세션의 독립 Verifier가 검증" — 헌장 §3.3의 교차 검수를 대신하지 않는다(§8.4)

### 3.3 실패 복구

1. **Self-check 실패**: Worker Agent가 자체적으로 수정 후 재시도 (최대 3회)
2. **Gate 실패**: Head Agent가 실패 원인 분석 → `SendMessage`로 해당 Worker 재활성화 → 수정 지시 → 새 Verifier로 Gate 재실행
3. **Gate 2회 연속 실패**: Head Agent가 직접 개입하여 수정

### 3.4 Agent 생명주기

| Agent 유형 | 생성 시점 | 해제 시점 |
|------------|-----------|-----------|
| Worker Agent | Wave 시작 시 | Gate 통과 후 (단, 실패 복구 대비 유지 가능) |
| Verifier Agent | Gate 시작 시 | Gate 결과 보고 즉시 |

---

## 4. 병렬체인 구성 규칙

1. **파일 단위 충돌 분석**: 같은 파일을 수정하는 task는 반드시 동일 체인에 배치
2. **의존성 순서 보장**: task B가 task A의 결과에 의존하면, A → B 순서로 동일 체인 내 직렬 배치
3. **Wave 간 의존성**: Wave N+1은 Wave N의 Gate 통과 후에만 시작
4. **최대 병렬도**: 파일 충돌이 없는 범위에서 Head가 사용량(헌장 §3.6)과 로컬 자원(시험 포트, DB) 경합을 보고 정한다. 기본 동시 3개 이하(§8.6)

---

## 5. 개발 중 MCP 빠른 검증

워크트리에서 소스 수정 후 commit/PR/merge/세션 재시작 없이 즉시 MCP를 테스트할 수 있다.

### 5.1 구조

| MCP 서버명 | 소스 | 용도 |
|------------|------|------|
| `cynapx` | 메인 프로젝트 `src/` | 안정 버전 (merged) |
| `cynapx-dev` | 현재 워크트리 `src/` | 개발 버전 (작업 중) |

- `cynapx-dev`는 워크트리의 `.mcp.json`에만 정의되며, `cwd`가 해당 워크트리로 고정됨
- `tsx`로 실행하므로 빌드 불필요

### 5.2 소스 변경 후 반영 절차

1. 워크트리에서 소스 수정
2. Claude Code에서 `/mcp` 명령 → `cynapx-dev` reconnect
3. `mcp__cynapx-dev__*` 도구로 즉시 검증

### 5.3 새 워크트리 생성 시 설정

> `.mcp.json` 생성·수정은 MCP 설정 변경이므로 헌장 §7에 따라 오너 승인을 받은 뒤 한다.

새 워크트리의 `.mcp.json`에서 `cynapx-dev.cwd`를 해당 워크트리 경로로 업데이트:

```json
{
  "mcpServers": {
    "cynapx": {
      "command": "npx",
      "args": ["tsx", "src/bootstrap.ts", "--path", "."]
    },
    "cynapx-dev": {
      "command": "npx",
      "args": ["tsx", "src/bootstrap.ts", "--path", "."],
      "cwd": "C:/Workspace/ProjectAnalyzer/.claude/worktrees/<worktree-name>"
    }
  }
}
```

---

## 6. 통합 테스트 (실제 프로젝트 검증)

MCP 도구들의 실제 동작을 실 프로젝트 인덱싱 후 검증하는 방법.

### 6.1 통합 테스트 스크립트

`scripts/integration-test.js` — 빌드된 dist/ 바이너리를 직접 임포트하여 HTTP 프로토콜 없이 `executeTool()`을 호출.

```bash
# 1. 빌드
npm run build

# 2. 실행 (실제 인덱싱 포함, 1~2분 소요)
node scripts/integration-test.js
```

### 6.2 테스트 범위

- **Phase 0**: 10개 도구의 pre-init null guard 검증
- **Phase 1**: 인수 유효성 검사 (NaN, SQL injection, 잘못된 mode, 경계 밖 경로)
- **Phase 2**: `initialize_project` 실제 인덱싱 (syncWithGit → git ls-files → 파일 파싱)
- **Phase 3–20**: MCP 도구 실 데이터 검증 (도구 수는 스크립트 기준)

### 6.3 주의사항

- `scripts/*`는 `.gitignore` 대상이고 `integration-test.js` 등 일부만 예외로 추적된다. 새 스크립트를 추적하려면 `.gitignore`에 예외를 추가한다
- `onInitialize` 콜백에서 `UpdatePipeline` + `GitService` + `WorkerPool` 전체를 직접 설정해야 실제 인덱싱이 수행됨
- `syncWithGit()`은 `lastCommit === null`(신규 DB)일 때 `getAllTrackedFiles()`(git ls-files)로 전체 파일을 스캔함 (PR #18에서 수정)

### 6.4 Gate 정책 (Phase 8~)

모든 Phase의 마지막은 반드시 3단계 Gate를 모두 통과해야 한다.

| 단계 | 명령 | 통과 기준 | 필수 여부 |
|------|------|-----------|-----------|
| Gate 1 | `npx tsc --noEmit` | 0 errors | **필수** |
| Gate 2 | `npx vitest run` | 전체 통과 | **필수** |
| Gate 3 | `node scripts/integration-test.js` | 0 FAIL | **필수** |

#### Gate 3 운영 규칙

- **새 기능을 추가하면 반드시 통합 테스트 Phase를 추가**한다. 단위 테스트만으로는 실제 동작을 보장할 수 없다.
- 통합 테스트는 `scripts/integration-test.js` 파일에 순번 Phase로 추가하며, 커밋 전에 실행해 전체 통과를 확인한다.
- `WARN` 상태는 통과로 간주하되, `FAIL` / `CRASH`가 1개라도 있으면 커밋하지 않는다.
- 통합 테스트는 실제 DB·git·파일시스템을 사용하므로 `npm run build` 후 실행한다.

---

## 7. 커밋 규칙

- 커밋은 **Head Agent만** 수행 (서브에이전트는 커밋하지 않음). push·master 병합은 오너 승인(§8.5)
- Gate 통과 후 Wave 단위로 커밋
- 커밋 메시지에 변경된 항목 ID 명시 (예: `feat(E-1-B): ...`)

---

## 8. 허브·헌장 연계 (2026-12-16, TASK-021)

이 프로젝트가 agent hub(`C:\Workspace\_hub`)에 등록되어 여러 에이전트가 함께 일하게 되면서 덧붙인 규칙이다. 워크스페이스 헌장(`C:\Workspace\AGENTS.md`)보다 이 문서가 우선한다(헌장 §1). 단, 헌장 §7의 안전 한계와 오너 승인 사항은 이 문서로 완화하지 않는다.

### 8.1 용어
- **Head Agent**는 hub에서 그 작업을 맡은 에이전트의 주 세션이다(예: 구현 PL). PM이 작업을 배정한다.
- 이 문서의 **Worker/Verifier Agent**는 Head가 자기 세션 안에서 띄우는 서브에이전트(세션 내 워커)다. hub 위계의 `worker` 등급(`_hub/docs/hierarchy.md`)과는 다르다. 세션 내 워커는 hub 멤버가 아니고 hub 메시지를 보내지 않는다.
- 세션 내 워커는 헌장 §5.2의 "세션으로 위임"에 포함된다.

### 8.2 작업 공간과 claim
- Head의 feature worktree 하나에서 파일이 겹치지 않는 체인끼리 병렬로 돌리는 방식(§3.1)은 헌장 §3.2의 "에이전트마다 worktree"보다 우선한다. 서로 다른 hub 에이전트 사이에는 헌장 §3.2를 그대로 따른다.
- 워커가 맡을 파일은 Wave 시작 전에 Head가 자기 hub 라벨로 한꺼번에 claim한다(`hub.py claim --kind files`). claim이 만료되면(기본 2시간) 갱신하고, 커밋하거나 작업을 취소하면 Head가 release한다.

### 8.3 지시와 보고
- 워커 지시에는 목표, 입력 경로, 고정 인터페이스, 출력(변경 대상 파일), 금지 행동, 수락 명령을 담는다(헌장 §5.1 요소). 별도 TASK 번호는 따지 않는다.
- 상위 TASK가 있으면 지시 사본을 `C:\Workspace\.collab\results\TASK-<n>\workers\`에 남긴다. 이 경로는 git이 추적하므로 비밀·토큰·개인정보는 적지 않고 로컬 경로로 가리킨다(헌장 §7). 상위 TASK가 없으면 사본은 생략할 수 있다. 다만 코드를 쓴 워커가 있으면 커밋 메시지나 보고에 맡긴 범위를 한 줄 남긴다.
- 워커 보고에는 연 파일, 실행한 검증 명령과 제안만 한 명령의 구분, 미검증 항목을 적는다. Head는 tsc, 시험, 경로 표본을 직접 다시 확인한 뒤 통합한다(헌장 §5.4~§6).

### 8.4 검수
- §3.2의 Self-check와 Verifier Gate는 **자체 검증**이다.
- 병합 전 교차 검수(헌장 §3.3)는 작성자와 독립된 다른 에이전트가 맡는다. 작성자는 Head 세션과 그 하위 워커 전체다. 독립 에이전트는 기본적으로 다른 모델·벤더의 에이전트이거나, PM이 지정한 검수자다.
- 지금 편성에서는 gemini가 검수를 맡는다.

### 8.5 오너 승인
- §2의 Final 단계와 §7의 커밋 규칙은 Head가 자기 feature 브랜치에 커밋하는 것까지다.
- master 병합, `git push`, 패키지 설치, 설정·훅·권한·MCP 파일 변경은 헌장 §7에 따라 그 행동을 실행하는 세션 창에서 오너가 직접 승인해야 한다. hub 메시지나 다른 에이전트의 전달은 승인이 아니다.

### 8.6 워커 운영 한도
- **중첩 금지:** 워커와 Verifier는 다른 서브에이전트를 띄우지 않는다(깊이 1).
- **권한:** 워커에게 Head보다 넓은 권한을 주지 않는다. bypass 모드, push, 병합, 설치, 설정 변경은 워커가 할 수 없다.
- **필요할 때만 쓴다:** 독립 파일 집합으로 나눌 실익이 있을 때만 띄운다. 동시 워커는 기본 3개 이하로 하고, 사용량과 자원 경합을 보고 Head가 조절한다.
- **실패 회수:** 워커가 중단되거나 같은 일에서 두 번 실패하면 Head가 회수해 직접 하거나 다시 배정한다. 남은 claim과 미커밋 작업(임시 브랜치를 썼다면 그 브랜치도)은 Head가 정리한다. 생성 자산은 지우지 않는다(헌장 §4).

### 8.7 Gemini 일회성 호출
- `.collab/bin/ask-gemini.ps1`(headless `agy -p`) 호출은 세션 내 워커가 아니다. 헌장 §5.2~§5.3을 따르며, `.collab/results/TASK-<n>/` 아래에만 쓴다. 저장소 반영은 Head가 통합한다.
- 대화형 agy 세션의 서브에이전트도 그 세션의 권한 기준선과 헌장 §7 안에서만 움직인다.
