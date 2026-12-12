# PandyTalk

React Native로 개발해 [Google Play에 배포한](https://play.google.com/store/apps/details?id=com.cshchatapp) AI 채팅 앱입니다. 관리자 승인을 받은 사용자가 DM·그룹 채팅에서 AI 비서 `@팬디`를 호출해 실시간 스트리밍 응답을 받을 수 있습니다.

`React Native 0.81 · TypeScript · React Query · SQLite · Firebase (Firestore / Functions / FCM / Cloud Tasks) · SSE`

> 면접에서 설계 의도와 핵심 트레이드오프를 빠르게 확인할 수 있도록 **실행 안내 → 아키텍처 구조 → 채팅 핵심 흐름 → 상세 문서·워크플로우 링크** 순으로 요약했습니다.

---

## 1. 간단한 안내 & 실행 방법

### 핵심 관찰 성과

| 문제 | 설계 선택과 관찰 결과 |
| :--- | :--- |
| 채팅 메시지 원격 조회 대기 | 개발 환경 각 5회 측정: Firestore 원격 fetch 평균 **286.74ms**, warm SQLite local query 평균 **9.24ms** |
| AI 답변 첫 노출 대기 | tool/search preflight 제외 6회 비교: non-stream 완료 **2,511.84ms**, SSE 첫 content chunk **771.17ms** (tool/search 포함 실제 5회: 첫 화면 출력 평균 **12.91초**, 완료 **23.54초**) |
| 실제 배포·업데이트 운영 | [Google Play 배포](https://play.google.com/store/apps/details?id=com.cshchatapp), EAS Update 수신 코드 및 `main` push 기반 GitHub Actions OTA 발행 파이프라인 구성 |

- 위 시간 비교는 작은 표본에서 서로 다른 경로·시점을 관찰한 결과이며, SQLite 수치에는 cache miss의 원격 보충·화면 렌더링이 제외됩니다. SSE 수치는 전체 생성 속도 향상이 아니라 첫 콘텐츠 노출 시점 단축입니다. ([SQLite 원본](app/features/chat/perpomance.md) · [AI 스트리밍 원본](docs/research/ai-stream-performance-results.md))

### 기술 스택

| 영역 | 기술 |
| :--- | :--- |
| Client | React Native 0.81, React 19, TypeScript, Expo 54 Bare Workflow |
| State · Local DB | TanStack React Query, Redux Toolkit, SQLite (`react-native-sqlite-storage`) |
| Backend · AI | Firebase Auth, Firestore, Cloud Functions (v2), Cloud Tasks, OpenAI |
| Realtime · Push | HTTP SSE, Firestore 실시간 구독, FCM |
| Delivery · CI | EAS Build / Update, GitHub Actions, Firebase Analytics / Crashlytics |

### 로컬 실행 및 검증

**사전 준비:** Node.js `>= 20.19.4`, Yarn, Android SDK 또는 Xcode, Firebase 프로젝트 설정 파일(`android/app/google-services.json`, `ios/GoogleService-Info.plist`), Functions Secret(`OPENAI_API_SECRET`, `SERPER_API_SECRET` 등)

```bash
git clone https://github.com/951jth/pandytalk.git
cd pandytalk
yarn install

# 앱 실행
yarn start
yarn android   # 또는 yarn ios
```

```bash
# 클라이언트 정적 검사·테스트 (ESLint + TypeScript + Jest)
yarn verify

# 서버 검증 (functions/)
cd functions
npm run lint
npx tsc --noEmit
npm test       # node:test + 인메모리 Firestore 하네스 기반 단위·통합 테스트
```

---

## 2. 아키텍처 구조 요약 (Feature-Based Architecture)

유지보수성과 도메인 응집도를 위해 클라이언트는 **Feature-Based Architecture**, 서버(`functions/`)는 **3계층 분리(Trigger → Service → Repository)**를 적용했습니다.

### 의존 방향

```text
[Client]
bootstrap / navigation / layout / store   ← 앱 조립 계층
                    ↓
                 features                 ← 도메인 기능 계층 (UI · Hook · Service · Data · Policy)
                    ↓
                  shared                  ← 기능을 모르는 공통 UI · 인프라 · 유틸 · 계약 타입

[Server - Firebase Functions]
triggers (이벤트·HTTP 파싱/인증) → services (비즈니스 규칙/멱등성) → repositories (Firestore/Tasks 접근)
```

- `shared`는 어떤 `feature`도 참조하지 않으며, 다른 `feature`의 `data/` 계층 직접 접근을 금지합니다.
- `Screen`/`Hook`은 SDK를 직접 호출하지 않고 `Service`를 경유하며, `Service`가 정책·검증·도메인 변환을 담당합니다.
- 서버는 `Repository` 인터페이스를 주입해 Firebase 에뮬레이터 없이도 트리거·멱등성 로직을 테스트할 수 있습니다.

### 폴더 구조

```text
app/
├─ bootstrap/          # 앱 부트스트랩 (AuthGate, SQLite 스키마 보장, 루트 초기화)
├─ navigation/         # 스택/탭 네비게이션 및 라우트 타입
├─ layout/             # 공통 화면 레이아웃
├─ store/              # Redux 전역 상태 (인증/유저 등)
├─ features/           # 도메인 단위 모듈
│  ├─ chat/            # 핵심 채팅 도메인
│  │  ├─ screens/      # 라우트 진입 화면
│  │  ├─ components/   # 채팅 전용 UI
│  │  ├─ hooks/        # React Query · 구독 · 화면 상태 조합
│  │  ├─ service/      # 조회·동기화·전송 정책 및 도메인 변환
│  │  ├─ data/         # SQLite(Local) · Firestore/SSE(Remote) 입출력
│  │  ├─ policies/     # AI 응답 표시·만료 등 순수 도메인 판단
│  │  ├─ types/ · utils/ · test/
│  ├─ auth/ · user/ · group/ · notification/ · media/ · admin/
└─ shared/             # 공용 UI, Firebase/SQLite 인프라, 공통 채팅 타입 계약 등

functions/
├─ src/
│  ├─ triggers/        # Firestore / HTTP SSE / Cloud Tasks 진입점
│  ├─ services/        # AI 멘션·응답·그룹 비즈니스 오케스트레이션
│  ├─ repositories/    # Firestore 트랜잭션, Cloud Tasks 캡슐화
│  ├─ types/ · utils/  # 서버 채팅 타입 계약, FCM 캐시 발송, 멱등성 유틸
└─ test/               # 인메모리 Firestore 기반 단위·통합·멱등성 테스트
```

---

## 3. 핵심 로직: 채팅 아키텍처 흐름

```text
Screen → React Query Hooks → Message Service → SQLite (Local) / Firestore (Remote)
                                                    ↓ (Document Created)
                                        Firebase Functions (Trigger → Service → Repository)
                                                    ├→ HTTP SSE (실시간 청크 스트리밍)
                                                    ├→ Cloud Tasks (30초 후 백업 생성)
                                                    └→ FCM (멤버 푸시 알림)
```

### 3.1 Local-First 메시지 조회 & 동기화

SQLite를 조회 시작점으로 두고, 부족하거나 불연속 구간이 있을 때만 Firestore로 보충합니다. `messages` 테이블에 `(roomId, seq)` 복합 인덱스(v6 순차 마이그레이션)를 적용해 채팅방별 페이징과 최대 `seq` 조회를 최적화했습니다.

```mermaid
flowchart LR
    A[SQLite 조회] --> B{페이지 부족 또는 seq gap?}
    B -- 아니요 --> F[React Query 캐시 · UI]
    B -- 예 --> C[Firestore 구간 조회]
    C --> D[SQLite upsert]
    D --> E[SQLite 재조회]
    E --> F
    C -- 실패 --> F
```

- **단일 반환 경로:** 원격 보충 데이터도 SQLite에 먼저 반영한 뒤 재조회해 로컬과 UI 정합성을 맞춥니다.
- **실시간 구독 & 동기화:** 로컬 최대 `seq` 이후 변경만 구독해 SQLite 저장 후 캐시에 병합하며, 로컬 저장 실패 시에도 현재 화면 전달은 유지합니다.
- **알려진 한계:** `firstSeq - lastSeq !== length - 1` 검사는 삭제된 메시지와 실제 누락을 구분하지 않으며, 100개 초과 gap에서는 최신 50개를 우선 확보합니다. ([상세 로그](docs/engineering-log.md#메시지-조회와-동기화))

### 3.2 Reliable 메시지 전송 & 부분 실패 처리

클라이언트에서 메시지 ID를 선할당해 낙관적 UI(`pending`)와 서버 수신 결과를 동일 항목으로 병합합니다. Firestore 트랜잭션으로 채팅방 `lastSeq`와 메시지를 함께 기록합니다.

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> success: Firestore 트랜잭션 성공 · seq 반영
    pending --> failed: 원격 전송 실패 (pending 상태일 때만 전환)
    failed --> pending: 동일 ID 재시도 (서버 기등록 시 기존 seq 재사용)
```

- **상태 역행 방지:** 원격 전송이 성공한 뒤 SQLite 갱신만 실패해도 전송을 실패로 되돌리지 않으며, 실패 갱신은 여전히 `pending`인 항목에만 적용합니다.
- **중복 전송 완화:** 재시도 시 동일 메시지 ID 존재 여부를 트랜잭션에서 확인해 이미 저장된 메시지는 기존 `seq`를 재사용합니다. ([상세 로그](docs/engineering-log.md#전송-상태와-부분-실패))

### 3.3 AI Streaming(`@팬디`) & 백업·멱등성 처리

```text
@팬디 메시지 생성 → onAiMention (결정적 ID: ai_${sourceMessageId} 예약 + Cloud Tasks 30초 백업 등록)
                        ├→ 클라이언트: 인증된 HTTP SSE 연결(onAiStream) → 첫 chunk부터 점진 표시
                        └→ 서버 백업: onAiStreamBackup → 미완료 상태 확인 후 대체 답변 생성
```

- **중복 실행 방어 (At-least-once 대응):** `onAiMention`은 결정적 문서 ID + 트랜잭션 존재 검사로 중복 메시지 생성과 `lastSeq` 중복 증가를 막고, 푸시·그룹 변경 트리거는 `_functionEvents` 이벤트 키 선점으로 중복 부수 효과를 차단합니다.
- **경합 제어 및 실패 복구:** `completeAiMessage` 트랜잭션 내부에서 현재 `status`를 재검증해 이미 `success`인 응답의 덮어쓰기와 중복 푸시를 막고, 일시 `failed` 이후 다른 경로가 완료되면 `success`로 복구합니다.

---

## 4. 나머지 기능·설계 문서 & Agent Workflows

면접·코드 리뷰 시 참고할 수 있도록 주요 기능 문서, 기술 의사결정 기록, 개발/검증 워크플로우를 정리해 두었습니다.

### 기능 설계 · 테스트 · 트러블슈팅 문서

| 주제 | 설명 | 링크 |
| :--- | :--- | :--- |
| 엔지니어링 로그 | 채팅 동기화·부분 실패·AI 스트리밍 설계 판단과 한계 요약 | [docs/engineering-log.md](docs/engineering-log.md) · [Notion 로그](https://app.notion.com/p/3a859549cbc080bcb9f6ecbecbd7ae87?p=3a859549cbc080c9bf68c1155e975f7d&pm=c&t=3b759549cbc0802a906e00a9e5da28e6) |
| 인증 게이트 (AuthGate) | 로그인·프로필·관리자 승인 상태별 라우팅 가드 분석 | [분석 가이드](docs/guides/authgate-analysis-guide.md) · [내부 로직](docs/guides/authgate-internal-logic.md) |
| 푸시 알림 & 캐싱 | FCM 토큰 LRU 캐싱 전략 및 푸시 딥링크 네비게이션 | [푸시 캐싱 전략](docs/arch/push-caching-strategy.md) · [푸시 네비게이션](docs/research/push-navigation-logging-guide.md) |
| 기술 선택 & 비용 분석 | WebSocket vs Firebase 트레이드오프, 비용 추정, Bare vs CNG | [WebSocket vs Firebase](docs/research/websocket-vs-firebase-tradeoffs.md) · [비용 추정](docs/research/firebase-cost-estimation.md) · [네이티브 전략](docs/research/native-source-strategy-bare-vs-expo-cng.md) |
| 배포 & PR/CI 프로세스 | EAS Build/Update 운영 가이드 및 Feature 브랜치 PR·CI 기준 | [EAS 가이드](docs/guides/eas_guide.md) · [PR·CI 프로세스](docs/pr-ci-process.md) |
| 테스트 코드 | 클라 Jest(조회·동기화·전송·구독) 및 서버 `node:test`(트리거·멱등성) | [클라이언트 테스트](app/features/chat/test) · [서버 테스트](functions/test) |
| 회고 아카이브 | SQLite 스키마 마이그레이션, ProGuard 크래시, Expo 54 업그레이드 등 | [docs/retrospectives/](docs/retrospectives) |

### 개발 규칙 & Agent Workflows (`.agent/workflows/`)

| 워크플로우 | 다루는 규칙 |
| :--- | :--- |
| [architecture.md](.agent/workflows/architecture.md) | Feature-Based Architecture 의존 방향, Service/Remote·Local 계층 분리, Screen/Hook 책임 |
| [firebase-functions.md](.agent/workflows/firebase-functions.md) | Functions 3계층 구조, 권한·입력 검증, 분산 이벤트 멱등성 우선순위, 서버 검증 기준 |
| [code-review.md](.agent/workflows/code-review.md) · [chat-review.md](.agent/workflows/chat-review.md) | PR 코드 리뷰 절차, 미검증 보고 원칙, 채팅 도메인 특화 점검 항목 |
| [eas-update.md](.agent/workflows/eas-update.md) · [release-versioning.md](.agent/workflows/release-versioning.md) | EAS OTA 업데이트 조건, 네이티브 변경 시 버전/런타임 버전 관리 |
| [pushAndCommit.md](.agent/workflows/pushAndCommit.md) · [retrospective.md](.agent/workflows/retrospective.md) | Conventional Commits·안전한 커밋/푸시 절차 및 작업 회고록 작성 규칙 |
