# Cynapx 인수인계서 — 차기 에이전트 세션 실행 지침

> **작성**: 2026-10-12, Fable 5 세션 (진단 보고서 후속)
> **수신**: 이 리포지토리에서 작업할 차기 AI 에이전트 (Opus 5.5 상정)
> **성격**: 이 문서 하나로 외부 도움 없이 작업을 완수할 수 있도록 쓴 실행 지침서다.
> 모호한 부분이 있으면 §7의 위임 경계에 따라 스스로 판단하되, 판단 근거를 커밋 메시지나 WORKLOG에 남겨라.

> **진행 상태 (2026-10-12 갱신)**: WP-1(안정화)·WP-2(도구 프로파일)는 v4.0.0으로 master에 머지됐다
> (PR #23). **v4.0.0 태그는 아직 없다** — 에이전트 세션은 태그 푸시가 거부되므로(§8 함정 14) 오너가 만든다.
> WP-3의 엣지 정밀도 골드셋은 4.1.0으로 완료(§5 항목 3) — master 대상 PR이 오너 머지를 기다린다.
> 다음 세션은 §5 항목 11(측정 범위 확장)부터 시작하라. (2026-11-02: 4.1.0 머지, `release` fast-forward,
> 4.2.0 작업 — #21 dead code, 배치 경로 test spec, 퍼지 시 어노테이션 보존. 태그는 오너 결정으로 생략.)
> 세션 기록은 `agent_docs/WORKLOG.md`, 이번 세션에 추가된 결정은 §6의 D8·D9를 보라.
> 아래 §0의 기대값과 §2의 스냅숏은 **착수 당시(v3.1.0) 기준**이며 역사적 기록으로 남겨 둔다.

---

## 0. 시작 절차 (세션 첫 10분)

```bash
# 1) 작업 브랜치 확보 — 이 문서 자체가 이 브랜치에 있다
git fetch origin claude/cynapx-status-goals-15uoop
git checkout claude/cynapx-status-goals-15uoop

# 2) 의존성 설치 + 베이스라인 확인 (아래 수치와 다르면 멈추고 원인 파악 먼저)
npm ci
npx vitest run        # 기대값: 882/882 (58파일) 통과
npx tsc --noEmit      # 기대값: 무출력(그린)
npm audit --omit=dev  # 기대값(WP-1 전): 12 vulnerabilities — 이걸 고치는 게 첫 작업이다
```

- 기준 커밋: `beaa8c8` (2026-07-16). master는 `c524ade`(v3.1.0, 2026-06-22)에서 동결.
- 이 브랜치는 master 대비 **12커밋 앞 / 0커밋 뒤** — 리베이스 불필요, 충돌 없음(2026-10-12 확인).
- 전면 진단의 상세 근거는 오너가 보관한 진단 보고서(2026-10-12)와 `agent_docs/diagnostic-v31.md`, `docs/availability-verification.md`에 있다. 이 문서는 그 결론의 실행본이다.

---

## 1. 대전제 — 오너가 확정한 개발 방향 (모든 판단의 상위 기준)

1. **정체성**: Cynapx는 "발전하는 AI 상황에서도 계속 의미 있을, **에이전트 약점 보완 도구**"다.
   에이전트가 스스로 못 하는 것 — ① 세션 간 구조화된 기억(annotations), ② 심볼 단위 시간 축(history),
   ③ 선언된 아키텍처 의도와의 기계적 대조, ④ 대규모 역방향 관계(callers/impact), ⑤ 결정론적 메트릭 —
   에 투자하고, 에이전트가 이미 잘하는 것(코드 탐색·독해·유사도 판단)과 경쟁하지 않는다.
2. **폐기 금지, 비활성화 원칙**: 이미 개발된 기능(시맨틱 검색, 임베딩 계층, find_similar_symbols,
   propose_refactor 등)은 **삭제하지 않는다**. 소형 로컬 모델에게는 여전히 유용하므로 코드와 테스트를 보존하되,
   대형 LLM 에이전트가 기본 사용자인 지금은 **기본 비활성화**하여 도구 복잡도를 낮춘다. (§4 WP-2)
3. **그 외 결정은 위임**: 위 두 가지에 상충하지 않는 범위에서 실행 에이전트가 판단한다. §6의 결정 로그를
   기본값으로 삼고, 뒤집을 때는 근거를 기록한다.

---

## 2. 현재 상태 스냅숏 (2026-10-12 실측)

| 항목 | 값 |
| --- | --- |
| 테스트 / 타입체크 | 882/882, tsc 그린 (코드는 건강) |
| prod 취약점 | **12건** (critical 3 / high 4 / moderate 5) — §3 WP-1에서 전량 해소 |
| MCP SDK | 핀 `^1.29.0` (설치 1.29.0), npm latest **1.32.1**. 1.29.0은 OAuth 취약 대역(1.12–1.30.1)에 포함 |
| MCP 스펙 | **2026-07-28 개정판 출시됨**: 기본 stateless, HTTP 표면 표준화, MRTR. TS SDK v2는 미출시(1.x가 latest) |
| express | 4.22.2 (within-pin 4.22.3 존재). Express 5 마이그레이션은 **보류** (§6 D3) |
| 주요 메이저 보류 | TypeScript 7, better-sqlite3 13, commander 15, vitest 5, js-yaml 5 — 전부 보류 (§6 D4) |
| 코드 규모 | src 16,284 LOC / tests 15,169 LOC / 도구 27종 / 언어 13종 |

취약점 상세 (prod, `npm audit --omit=dev --json` 기준):

| 패키지 | 심각도 | 해소 경로 |
| --- | --- | --- |
| simple-git 3.36.0 | critical ×2 | **메이저 업그레이드 `^4.0.2`** — 유일한 메이저 작업 |
| proxy-addr (express 전이) | critical | `npm update` 후 잔존 시 package.json `overrides`로 고정 |
| @modelcontextprotocol/sdk 1.29.0 | high | 핀을 `^1.32.1`로 상향 |
| js-yaml 4.3.0 | high | within-pin (4.3.2+) — **실도달 경로 있음**(인덱서가 프로젝트 YAML 직접 파싱) |
| ip-address, fast-uri | high | 전이 — `npm update` + audit 재확인 |
| qs, body-parser, hono, @hono/node-server | moderate | qs/body-parser는 express 전이, hono 계열은 **MCP SDK 전이**(`npm ls hono`로 확인됨) — SDK 상향으로 해소 예상 |

---

## 3. WP-1 — 안정화 (최우선, 1세션 분량)

**목적**: ① 미머지 12커밋(보안·가용성 수정 포함)을 릴리스로 전달, ② CVE 12건 → 0, ③ 유지보수를 에이전트 세션 의존에서 CI로 이관.

### WP-1a. 의존성 수리 (머지 전에 이 브랜치에서 수행)

```bash
npm update                                  # within-pin 일괄 정렬
# package.json 편집: "@modelcontextprotocol/sdk": "^1.32.1", "simple-git": "^4.0.2"
npm install
npm audit --omit=dev && npm audit           # 목표: 둘 다 0
npx vitest run && npx tsc --noEmit && npm run build
```

- **simple-git 3→4**: 사용처는 `src/indexer/git-service.ts`(가 거의 전부다). 4.x 체인지로그에서 비호환
  변경을 확인하고, 깨지면 호출부를 수정하라. git-service는 vitest 게이트가 있으니 테스트가 안전망이다.
- **MCP SDK 1.29→1.32**: 마이너지만 서버/트랜스포트 API 사용처(`src/server/mcp-server.ts`,
  `src/server/api-server.ts`의 StreamableHTTP 세션 경로)를 컴파일·테스트로 검증하라. 1.32는 여전히 1.x
  스펙 호환이다. **v2 전환은 이번 범위가 아니다** (§5 WP-3).
- audit가 0이 안 되면: 남은 항목이 전이 의존성인지 `npm ls <pkg>`로 확인하고, 리포에 이미 전례가 있는
  `package.json`의 `overrides` 블록(70행 부근)에 패치 버전을 고정하라.
- 커밋 분리: `chore(deps): ...`(within-pin+overrides) / `feat(deps)!: simple-git 4`(비호환 가능성 명시) /
  `chore(deps): mcp sdk ^1.32.1` 식으로 논리 단위를 나눠라.

### WP-1b. CI 주기 점검 이관

새 워크플로 `.github/workflows/scheduled-maintenance.yml`을 추가하라 (주 1회 cron + 수동 트리거):
`npm ci` → `npm audit --omit=dev --audit-level=high`로 실패 게이트 → `npm outdated || true` 로그 →
`npx vitest run`. 목적은 "동결 상태에서도 경보가 울리는 것"이다.

- ⚠️ **`.github/workflows/cynapx-autonomous.yml`은 절대 건드리지 마라.** 이 파일은 리포 규약상 에이전트
  작업 범위 밖이다(과거 phase-plan들에 명문화). 새 파일만 추가하라.
- 기존 `ci.yml`(Node 22/24 매트릭스)은 그대로 둔다.

### WP-1c. v3.2.0 릴리스

1. `CHANGELOG.md`의 `[Unreleased]` → `[3.2.0] - <날짜>`로 확정하고 WP-1a 의존성 작업을 추가 기재.
2. `package.json` version `3.1.0` → `3.2.0`. 기존 스타일대로 `RELEASE_NOTES_v3.2.0.md` 작성
   (v3.1.0 노트가 템플릿: 요약 → 변경 → 보안 → 업그레이드 노트. AV-1/AV-2 가용성 수정과 CVE 해소가 헤드라인).
3. `chore(release): 3.2.0` 커밋 후 **master로의 머지는 PR을 만들어 오너 승인을 받아라.**
   오너가 세션 중 "직접 머지해도 좋다"고 말한 경우에만 직접 머지 + `v3.2.0` 태그를 수행한다.

**WP-1 완료 기준**: audit 0/0, vitest 전수 그린(개수는 882에서 늘었어도 됨), build 그린, PR 생성(또는 머지),
CI 신규 워크플로가 수동 트리거로 1회 성공.

---

## 4. WP-2 — 도구 프로파일 시스템 (핵심 신규 작업)

**목적**: 오너 지시 "폐기하지 말고 비활성화"의 구현. 대형 LLM용 기본 프로파일에서 도구 노출을 줄이고,
소형 로컬 모델용으로 전체를 보존한다.

### 설계 (확정)

- 환경변수 `CYNAPX_TOOL_PROFILE` = `frontier`(**기본값**) | `full`.
  ~~프로젝트 설정(`.cynapx-config` → ProjectProfile)에 `tool_profile` 필드로 프로젝트별 오버라이드 허용~~
  → **D8로 대체**: ProjectProfile은 `.cynapx-config`가 아니라 `~/.cynapx/profiles/{hash}.json`에 있고,
  전례로 든 `ProjectProfile.embedding`은 어떤 코드도 읽지 않는 죽은 설정이었다. 프로파일은 프로세스 단위로
  결정되며, 프로젝트별 선택은 각 MCP 서버 설정의 `env` 블록으로 한다.
- **frontier에서 숨기는 도구 6종** (코드·테스트는 전부 보존):
  `find_similar_symbols`, `propose_refactor`, `discover_latent_policies`, `export_graph`,
  `re_tag_project`, `get_remediation_strategy`
  → 근거: 처방·유사도·발굴 계열은 대형 에이전트의 자체 추론이 더 정확하다(진단 보고서 4장 판정).
  나머지 21종이 frontier에 노출된다.
- **임베딩 기본 off (frontier)**: `CYNAPX_EMBED_PROVIDER` 미설정 시 frontier에서는
  `NullEmbeddingProvider`를 기본으로 한다(현행 기본은 Python 사이드카 — `full`에서는 현행 유지).
  `search_symbols`의 `semantic:true`/`query_embedding`은 임베딩 비활성 시 **키워드 폴백으로 동작하고
  결과에 폴백 사실을 한 줄 명시**한다. 파라미터 자체를 없애지 마라(후방 호환 + full 공유 스키마).
- REST API(`--api`)는 이미 opt-in 플래그다 — 변경 불필요. 문서에만 "기본 비권장, MCP HTTP 사용" 명시.

### 구현 지점 (탐색 힌트 — 행 번호는 믿지 말고 grep으로 확인)

- 도구 등록/디스패치: `src/server/tool-dispatcher.ts`, `src/server/mcp-server.ts` (`grep -rn "find_similar_symbols" src/`로 등록 지점 전부 찾기 — MCP tools 목록과 REST 핸들러 양쪽에 있을 수 있다)
- 접속 시 주입되는 지침: `buildCynapxInstructions()` — **프로파일별로 도구 목록 문구가 달라져야 한다**
- 임베딩 기본값: `src/indexer/embedding-providers/index.ts`의 `createEmbeddingProviderFromEnv()`
- 문서 동기화: `AGENTS.md`의 "Tool map (27 tools)" 표, `README.md`/`README_KR.md`/`GUIDE_EN.md`/`GUIDE_KR.md`

### 테스트 (필수 게이트)

- 프로파일별 노출 도구 목록 스냅숏 테스트 (frontier=21종, full=27종; 숨김 6종이 frontier 디스패치에서
  "unknown tool"이 아니라 **명시적 비활성 안내**로 응답하는지까지 — 과거 세션 대화에서 로컬 모델이 혼란하지 않도록)
- 임베딩 off 상태에서 `semantic:true` → 키워드 폴백 + 안내 문구 게이트
- 기존 882개 테스트는 `full` 환경을 가정하는 것이 있을 수 있다 — 테스트 셋업에서 `CYNAPX_TOOL_PROFILE=full`
  고정이 필요한 파일이 나오면 그렇게 처리하고 이유를 주석으로 남겨라.

**WP-2 완료 기준**: 기본 실행에서 노출 도구 21종, `CYNAPX_TOOL_PROFILE=full`로 27종 복원, 삭제된 코드 0,
전체 게이트 그린, 4개 가이드 문서 + AGENTS.md + in-protocol instructions 일치.

---

## 5. WP-3 — 후속 (WP-1·2 완료 후, 분량 남으면)

1. ✅ **유지보수 프로토콜 교체** (2026-10-12 완료): diagnostic-vN/phaseN-plan 사이클은 은퇴했다 (§6 D5).
   diagnostic-v32를 쓰지 말 것. 세션 기록은 `agent_docs/WORKLOG.md`에 누적한다.
2. **MCP TS SDK v2 감시**: 주간 CI 워크플로가 자동 감시한다(경고 주석). 세션 시작 시에도 `npm view @modelcontextprotocol/sdk dist-tags` 1회.
   2.x dist-tag가 출현하면 → 별도 마이그레이션 페이즈(stateless 전환 + 그때 도구 통합 21→~14 동시 수행, §6 D6).
3. ✅ **엣지 정밀도 골드셋** (2026-10-12 완료, 4.1.0): `tests/fixtures/goldset/<언어>/` 픽스처 + `gold.json` 정답,
   `npm run goldset`이 언어별 정밀/재현과 오탐·누락 목록을 출력한다. `tests/goldset.test.ts`는 래칫이다 —
   `baseline.json` 대비 TP는 오르기만, FP는 내리기만 해야 한다. 정밀 96→100%, 재현 61→100% (36/36).
   골드셋은 작고 내가 만든 것이라 과적합 위험이 있다 — 실코드(stdlib `email`) 교차 검증 결과는 WORKLOG 참조.
4. ✅ `agent_docs/vision-arc-status.md`의 "향후 후보" 절 갱신 (2026-10-12 완료).
5. ✅ **"No parser found" 처리** (2026-10-12 완료): 무해한 소음이 아니었다 — 파싱 불가 파일이 배치 실패로 집계되어
   워터마크가 영영 전진하지 않았고, 매 시작마다 전체 재인덱싱이 일어났다. 이제 건너뛴다 (WORKLOG 참조).
6. ✅ **호출 해소 후속** (2026-11-02 완료, 4.3.0): 대입으로 타입이 정해지는 수신자, `super`·상속 메서드,
   Python 자기 패키지 절대 임포트. 골드셋 54/54. 해소 로직: 파서(`localTypes`, `baseTypeNames`, `parameterTypes`)와
   파이프라인(`resolveCallTarget` → `typeInScope` → `resolveInherited`).
7. ✅ **남은 해소 갭 1차** (2026-11-02 완료, 4.4.0): 반환 타입·체인 호출, 속성·필드 타입, Go 임베딩. 골드셋 74/74.
   반환 타입 경로: 파서가 `callee()` 마커를 남기고(`valueType`), 파이프라인 `resolveOnCallResult`가 내부 호출을
   해소한 뒤 그 반환 타입(`returnTypeName`)에서 멤버를 찾는다. 속성·필드: 파서 `memberTypes`.
8. ✅ **인터페이스 호출** (2026-11-29 완료, 4.5.0, 결정 D13): 호출 엣지는 정적 대상(인터페이스 메서드)에 걸고,
   구현체 쪽은 질의 시점에 디스패치로 보완한다 — `GraphEngine.overriddenMethods`, `get_callers`의 `via`,
   `analyze_impact`의 `via_dispatch`. Go는 암묵적 인터페이스라 메서드 집합(임베딩 승격·패키지 내 다른 파일 포함)으로 판정.
9. ✅ **제네릭·언랩·루프** (2026-11-29 완료, 4.6.0): 타입 파라미터 바운드, Rust `?`/`.unwrap()`, 루프 변수의 원소 타입
   (파라미터와 자기 타입 필드). 골드셋 96/96. 같은 작업에서 Go 수신자를 가리는 루프 변수 오탐을 찾아 고쳤다.
10. ✅ **지역 컬렉션·원소 접근·TypeVar·Kotlin/C# 바운드** (2026-12-07 완료, 4.7.0). 골드셋 108/108.
    Python 생성자 주입(`self.repo = repo`)도 포함. 해소 규칙의 남은 갭은 이제 롱테일이다.
11. ✅ **측정 범위 확장** (2026-12-07 완료, 4.8.0): Kotlin·C#·PHP·C·C++ 골드셋 추가. 첫 측정 28/63
    (PHP 1/13, C++ 1/13, Kotlin 8/17, C# 12/14, C 6/6) → 63/63, 10개 언어 171/171. PHP는 메서드 호출 자체를
    캡처하지 않았고, C++은 `.h`를 C로 파싱했으며 클래스 밖 정의(`Client::run`)를 클래스에 묶지 못했다.
    실코드(node-tree-sitter·better-sqlite3 C++ 바인딩) 대조에서 매크로 오탐 1건을 찾아 고쳤다.
12. ✅ **실전 배치 전 점검** (2026-12-07 완료, 4.9.0): 실프로젝트 5개(Slim·league/container·KotlinPoet·MediatR·
    leveldb)로 오탐 감사와 MCP stdio 종단 스모크를 돌렸다. 4.8.0 시점의 C++ 갭 두 개(헤더/소스 간 필드 타입,
    클래스 밖 정의로의 디스패치)를 해소했고, 서버 버그 4건
    (zero_pollution 기본값 무시로 프로젝트에 파일을 씀, `--path` 인덱싱 중 도구 실패, get_callers에 defines 엣지,
    대소문자 qname)을 고쳤다. 재현 도구: 스크래치의 `audit.ts`(엣지 감사)·`smoke.js`(MCP 클라이언트) — 다음
    세션엔 없으니 필요하면 WORKLOG 설명대로 다시 만든다.
13. **다음 후보** (기대 효용 순):
    - 오너의 실제 프로젝트에 배치해 쓰면서 나오는 문제를 받는다(가장 큰 남은 불확실성).
    - ~~아키텍처 기본 정책~~ → 4.10.0에서 처리 (결정 D14).
    - 오버로드는 qname 하나로 합쳐진다(C#·Kotlin·C++ 자기 호출 루프로 보임).
    - 롱테일 해소 갭: Kotlin `companion object` 멤버, C# `partial` 클래스, PHP `use function` 임포트.

---

## 6. 결정 로그 (위임 범위에서 Fable이 확정 — 뒤집으려면 근거 기록)

| # | 결정 | 근거 |
| --- | --- | --- |
| D1 | 기능 폐기 금지 → 프로파일 비활성화 | 오너 지시 (소형 로컬 모델용 보존) |
| D2 | 기본 프로파일 = frontier, full은 opt-in | 현재 주 사용자가 대형 LLM 에이전트 |
| D3 | Express 5 마이그레이션 보류 | REST 표면이 비중심화됨 — 투자 가치 낮음. 4.x within-pin + overrides로 CVE만 관리 |
| D4 | TypeScript 7 등 메이저 일괄 보류 | 회귀 위험 > 이득. simple-git 4만 예외(critical CVE 강제) |
| D5 | diagnostic/phase 문서 사이클 은퇴 | 단일 장애 지점(에이전트 세션 지속)이 3개월 동결로 실증됨 → CI 경보로 대체 |
| D6 | 도구 통합(21→14) 보류 | 스키마 비호환 작업이므로 SDK v2 전환(어차피 비호환 시점)과 묶는 게 싸다 |
| D7 | simple-git 4 메이저는 WP-1 포함 | critical 2건이 강제 |
| D8 | 도구 프로파일은 **프로세스 단위** (프로젝트별 오버라이드 없음) | MCP 클라이언트는 연결 시 도구 목록을 한 번 가져오므로 활성 프로젝트를 따라갈 수 없다. 프로젝트별 선택은 이미 클라이언트 설정의 `env` 블록으로 가능하다 (2026-10-12) |
| D9 | 릴리스 버전은 3.2.0이 아니라 **4.0.0** | WP-2가 기본 도구 표면(공개 API)을 줄였다 — 3.1.0 클라이언트가 숨김 도구를 호출하면 깨진다. env 한 줄로 복원 가능하지만 비호환 자체는 사실이다 (2026-10-12) |
| D10 | 호출 해소는 **정밀 우선**: 범위 안에 후보가 없는 모호한 이름은 해소하지 않는다 | callers/impact가 틀린 엣지를 내면 에이전트가 그것을 믿고 행동한다. 누락은 에이전트가 grep으로 메울 수 있지만 오탐은 알아챌 수 없다 (2026-10-12) |
| D11 | 4.1.0은 **마이너** 버전 | tree-sitter 멤버 qname이 `file#Type.member`로 바뀌었다. 마이너 변경은 첫 기동 시 자동 전체 재인덱싱을 트리거하고(`workspace-manager.ts`), 어노테이션은 이관된다 (2026-10-12) |
| D12 | 주간 점검의 운영 의존성 감사 기준을 **high → moderate**로 | high 기준에서 moderate 2건(hono 미들웨어 우회 등)이 3주간 조용히 통과했다. 매번 moderate까지 고쳐 왔으므로 경보 기준을 실제 대응 기준에 맞춘다. 실패는 이슈 하나로 중복 제거되어 소음이 쌓이지 않는다 (2026-11-29) |
| D13 | 인터페이스 호출은 **정적 엣지 + 질의 시점 디스패치** | 모든 구현체에 추측 엣지를 걸면 그래프가 틀린다(D10 정밀 우선). 아무 것도 안 하면 `analyze_impact`가 구현체의 호출자를 빠뜨린다 — 영향 분석에서는 과소보고가 더 위험하다. 그래서 엣지는 인터페이스 메서드에, 구현체의 호출자는 도구가 `via`/`via_dispatch`로 구분해 보탠다 (오너 승인 2026-11-29) |
| D14 | 선언된 아키텍처가 없으면 `check_architecture_violations`는 **위반 대신 "선언 없음"**을 알린다. 휴리스틱 정책은 `include_heuristic: true`로만 실행(기능 삭제 아님) | 선언이 없으면 어길 규칙이 없다. 경로·이름으로 추정한 계층의 "위반"(leveldb의 `util → data`)을 에이전트가 실제 위반으로 믿고 행동할 수 있다(D10과 같은 이유) (오너 승인 2026-12-07) |

---

## 7. 위임 경계 — 스스로 결정해도 되는 것 / 안 되는 것

- **자유 재량**: 버그 수정, 테스트 추가, within-pin 업데이트, 문서 정비, WP 명세 내 구현 세부, 커밋 분할.
- **근거 기록 후 재량**: §6 결정 뒤집기, WP 범위의 소폭 조정(예: frontier 목록 ±2종).
- **오너 승인 필요**: master 머지·릴리스 태그, 기능 삭제(원칙적 금지), 새 외부 서비스/의존성 대형 추가,
  아키텍처 재설계(파서 스택 통합 등), npm 퍼블리시.

## 8. 함정 목록 (이전 세션들이 치른 수업료 — 읽고 시작하라)

1. `toCanonical()`은 **전부 소문자화**한다. qname을 키로 쓰는 맵/비교는 반드시 소문자 정규화 — 과거
   대문자 심볼의 호출 해소가 조용히 전멸했던 원인(P8-2 수정, `dcd82ca`).
2. tree-sitter 쿼리의 `@call.name` 캡처는 패턴에 따라 **바깥 노드 전체**에 붙는다(Go/C#은 셀렉터 전체
   텍스트가 잡힘). 파서를 만질 땐 추측 말고 `tests/intra-file-calls.test.ts`를 먼저 읽어라.
3. REST 레이트리미터(`globalLimiter`)는 **모듈 싱글턴 + IP 키**다. 버스트를 쏘는 테스트는 반드시 전용
   파일로 격리하라 (`tests/api-server-ratelimit-healthz.test.ts`가 전례이자 이유 설명을 담고 있다).
4. `.gitignore`가 `scripts/*`를 통째로 막고 allowlist(`!scripts/...`)로 푼다. scripts에 파일을 추가하면
   allowlist 줄도 추가해야 커밋된다.
5. 서버를 실기동 테스트하려면 대상 프로젝트 루트에 앵커 파일 `.cynapx-config`(내용 `{}`면 충분)가
   필요하고, `KNOWLEDGE_TOOL_TOKEN` env를 줘야 한다. `/tmp`는 시스템 경로 차단 목록에 **없다**(사용 가능).
6. stdio MCP 모드에서 stdout은 프로토콜 전용이다. `console.log` 금지 — bootstrap이 리다이렉트하지만
   새 코드가 우회 출력을 만들면 프로토콜이 깨진다. 로깅은 `Logger`(stderr)로.
7. tree-sitter-c-sharp는 **0.23.1 고정**이다. 0.23.5는 `ERR_REQUIRE_ASYNC_MODULE`로 실패 이력
   (diagnostic-v30 T-6). 올리려면 실빌드 검증 먼저.
8. Kotlin KDoc은 `multiline_comment` 노드 타입이다. docstring sibling 타입 목록은
   `extractTreeSitterDocstring()`에 하드코딩되어 있다.
9. 커밋 메시지·코드·PR에 **모델 식별자를 넣지 마라**(세션 어트리뷰션 라인은 하네스 규약을 따른다).
10. **소스 실행은 `tsx`**: 소스 임포트가 `.js` 접미사를 쓰므로 ts-node(CJS)로는 실행 불가. 소스 모드 워커는
    `tsx/cjs` 부트스트랩으로 띄운다(`worker-pool.ts`) — Node 22에서 tsx ESM 훅은 `.ts` 진입 워커에 적용되지 않는다.
11. **lockfile 갱신은 npm 11로**: npm 10.9.x는 이 매니페스트의 신규 해소에서 arborist가 크래시한다
    (`#loadPeerSet` 'edgesOut' of null, vite/vitest peer 그래프). `npx -y npm@11 install --package-lock-only`.
    결과 lockfile은 npm 10의 `npm ci`로 정상 설치된다.
12. **서버를 띄운 테스트는 정리까지**: `npm start`/`npx` 래퍼 PID를 kill해도 tsx 자식은 남는다.
    `ps`로 `tsx/dist/preflight` 프로세스를 찾아 정리하라 — `pkill -f <경로>`는 셸 자신을 죽일 수 있다.
13. 모든 작업 후 전수 게이트: `npx vitest run` + `npx tsc --noEmit` + `npm run build` +
    `npm audit --omit=dev`. 이 리포는 테스트가 두터워서(소스와 1:1 규모) 게이트를 믿어도 된다.

14. **에이전트 세션은 태그를 푸시할 수 없다**: GitHub가 `refs/heads/*` 이외의 ref를 거부한다
    (`only branch updates are permitted`). master를 포함한 브랜치 푸시는 된다. 릴리스 태그는 오너가 만든다 —
    GitHub 웹의 Releases → "Draft a new release"에서 새 태그를 만들거나, 로컬에서 `git tag -a vX.Y.Z <sha>` 후 푸시.
15. **tree-sitter 멤버 qname은 `file#Type.member`** (4.1.0부터, Go 메서드는 수신자 타입). 수정자(qualifier) 대소문자가
    해소 규칙이다: 대문자로 시작하면 타입(`Util.log`), 소문자면 모듈(`util.Format`). qname이 소문자화되므로
    이 단서 없이는 변수 `logger`가 타입 `Logger`와 매치된다. 해소 로직은 파서(`tree-sitter-parser.ts`: 파일 내부,
    `self`/수신자, 파라미터 타입)와 파이프라인(`update-pipeline.ts` `resolveCallTarget()`: 파일 간) 두 곳이다.
16. **해소를 바꾸면 `npm run goldset`부터**: 개선했으면 같은 커밋에서 `tests/fixtures/goldset/baseline.json`을 올려라.
    골드셋 심볼은 정의 위치(`file:line`)로 키가 잡혀 있어 qname 체계가 바뀌어도 정답이 유지된다.
17. **기본 브랜치는 `master`가 아니라 `release`다** (안정 채널). `git clone` 설치와 스케줄 워크플로는 기본 브랜치를
    따른다 — `release`가 3.1.0에 머문 3주간 신규 설치는 취약 버전을 받았고 주간 점검은 한 번도 돌지 않았다.
    master 머지 후 `release`를 master로 **fast-forward**하라(오너 승인 2026-11-02, 브랜치 푸시라 세션에서 가능):
    `git push origin origin/master:refs/heads/release`. 강제 푸시는 금지 — fast-forward가 안 되면 멈추고 보고하라.
18. **`.gitignore`의 `*test_*`·`*temp_*`·`*verify_*` 패턴**은 파일을 조용히 커밋에서 뺀다. `tests/fixtures/**`는
    예외 처리했지만, 다른 곳에 그런 이름의 파일을 추가하면 `git status`에 안 보인다 — 로컬 그린·CI 레드의 원인이 된다
    (4.2.0 PR에서 실제로 발생). 새 파일을 추가한 커밋 후엔 `git ls-files <dir>`로 확인하라.
19. **C/C++ 이름 규칙 (4.8.0)**: 네임스페이스는 이름을 한정하지 않고(`TRANSPARENT_SCOPES`), 클래스 밖 정의
    `Client::run`은 `cpp.ts`의 `outOfLineOwner`가 붙인 `Client.run`이다(소문자 스코프는 네임스페이스로 본다).
    `.h`는 `isCppHeader`가 내용을 보고 C++/C를 고른다 — C `struct x {`를 C++ 표지로 넣었다가 테스트에 잡혔다.
    `findNodesBySymbolName`은 대소문자를 무시하므로 C/C++의 전부 대문자 호출(매크로)은 버린다.
20. **JSON 스키마의 `default`는 서버가 적용하지 않는다**: 인자가 빠지면 `undefined`다. `if (!args.x)`로 쓰면
    기본값 `true`가 `false`처럼 동작한다(4.9.0 이전 zero_pollution이 이래서 프로젝트에 파일을 썼다).
    불리언 기본값은 `args.x === false` / `args.x !== false`로 비교하라.
21. **소스 전처리는 오프셋과 줄 수를 바꾸면 안 된다** (`preprocessSource`): 같은 길이로 치환만 한다. 줄을 합치면
    그 뒤 모든 심볼의 `start_line`이 밀린다 — Kotlin 생성자 줄 합치기에서 실제로 겪었다(줄바꿈을 괄호 안으로 옮김).
