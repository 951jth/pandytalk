# PandyTalk

React Native로 개발해 [Google Play에 배포한](https://play.google.com/store/apps/details?id=com.cshchatapp) AI 채팅 앱입니다. 관리자 승인 계정이 DM·그룹 채팅에서 AI 비서 `@팬디`를 호출해 실시간 스트리밍 응답을 받을 수 있습니다.

`React Native 0.81 · TypeScript · React Query · SQLite · Firebase (Firestore / Functions / FCM / Cloud Tasks) · SSE`

---

## 1. 개요 및 실행 방법

| 항목 | 내용 |
| :--- | :--- |
| 채팅 로컬 조회 | 개발 환경 5회 측정 기준 Firestore 원격 fetch 평균 **286.74ms** vs warm SQLite 조회 평균 **9.24ms** ([원본](app/features/chat/perpomance.md)) |
| AI 스트리밍 응답 | tool/search 제외 6회 비교: non-stream 완료 **2,511.84ms** vs SSE 첫 chunk **771.17ms** / tool/search 포함 5회: 첫 출력 **12.91초**, 완료 **23.54초** ([원본](docs/research/ai-stream-performance-results.md)) |
| 배포·업데이트 | [Google Play](https://play.google.com/store/apps/details?id=com.cshchatapp) 배포, EAS Update 및 GitHub Actions CI/CD 구성 |

> SQLite 수치는 cache miss 보충·렌더링을 제외한 로컬 조회 시간이며, SSE 수치는 전체 생성 속도가 아닌 첫 텍스트 노출 시점입니다.

### 로컬 실행 & 검증

Node.js `>= 20.19.4`, Yarn, Android SDK/Xcode, Firebase 설정 파일(`google-services.json`, `GoogleService-Info.plist`) 및 Functions Secret이 필요합니다.

```bash
git clone https://github.com/951jth/pandytalk.git
cd pandytalk
yarn install
yarn start          # 실행: yarn android 또는 yarn ios
```

```bash
yarn verify         # 클라이언트: ESLint + TypeScript + Jest
cd functions && npm run lint && npx tsc --noEmit && npm test   # 서버 검증
```

---

## 2. 아키텍처 구조 (Feature-Based Architecture)

```text
[Client]  bootstrap / navigation / layout / store  →  features  →  shared
[Server]  triggers (이벤트·HTTP)  →  services (비즈니스·중복 방지)  →  repositories (Firestore·Tasks)
```

```text
app/
├─ bootstrap/ · navigation/ · layout/ · store/   # 앱 초기화·라우팅·전역 상태
├─ features/
│  ├─ chat/                                      # 핵심 채팅 도메인
│  │  ├─ screens/ · components/ · hooks/         # UI 및 React Query·구독 상태
│  │  ├─ service/ · data/ · policies/            # 정책·변환 / SQLite·Firestore·SSE / 순수 규칙
│  │  └─ types/ · utils/ · test/
│  └─ auth/ · user/ · group/ · notification/ · media/ · admin/
└─ shared/                                       # 공용 UI·인프라·공통 타입

functions/
├─ src/ (triggers/ · services/ · repositories/ · types/ · utils/)
└─ test/                                         # 인메모리 Firestore 기반 단위·통합 테스트
```

---

## 3. 채팅 핵심 흐름

```text
Screen → React Query Hooks → Message Service → SQLite (Local) / Firestore (Remote)
                                                    ↓ (문서 생성)
                                        Firebase Functions (Trigger → Service → Repository)
                                                    ├→ HTTP SSE (실시간 스트리밍)
                                                    ├→ Cloud Tasks (30초 후 백업 생성)
                                                    └→ FCM (푸시 알림)
```

### 3.1 메시지 조회 & 동기화 (SQLite 우선)

```mermaid
flowchart LR
    A[SQLite 조회] --> B{데이터 부족 또는 seq 누락?}
    B -- 아니요 --> F[React Query · UI]
    B -- 예 --> C[Firestore 구간 조회]
    C --> D[SQLite 저장]
    D --> E[SQLite 재조회]
    E --> F
    C -- 실패 --> F
```

- SQLite `(roomId, seq)` 복합 인덱스로 로컬을 먼저 읽고, 부족하거나 빠진 구간만 Firestore에서 보충합니다. ([상세](docs/engineering-log.md#메시지-조회와-동기화))

### 3.2 메시지 전송 & 실패 처리

```mermaid
stateDiagram-v2
    [*] --> pending: 앱에서 ID 선할당 · 화면/SQLite 먼저 표시
    pending --> success: Firestore 트랜잭션 성공 · seq 반영
    pending --> failed: 전송 실패 (pending일 때만 전환)
    failed --> pending: 같은 ID로 재시도 (서버 기등록 시 기존 seq 재사용)
```

- 서버 성공 후 로컬 저장만 실패해도 `failed`로 되돌리지 않으며, 재시도 시 같은 ID를 써서 중복 전송을 막습니다. ([상세](docs/engineering-log.md#전송-상태와-부분-실패))

### 3.3 AI 스트리밍 (`@팬디`) & 백업

```mermaid
flowchart LR
    U["@팬디 메시지"] --> M["onAiMention (고정 ID 예약 · 중복 차단)"]
    M --> S["onAiStream (HTTP SSE 실시간 응답)"]
    M --> B["Cloud Tasks 30초 백업 (미완료 시 대체 생성)"]
    S --> DB[("Firestore 트랜잭션 (상태 재검증 저장 · FCM)")]
    B --> DB
```

- 고정 문서 ID(`ai_${sourceMessageId}`)와 트랜잭션 상태 재검증으로 중복 생성·덮어쓰기·중복 푸시를 막고, 일시 실패 후 다른 경로 완료 시 복구를 허용합니다. ([상세](docs/engineering-log.md#ai-스트리밍과-백업))

---

## 4. 상세 문서 및 개발 워크플로우

### 설계 · 의사결정 · 테스트 문서

| 주제 | 링크 |
| :--- | :--- |
| 엔지니어링 로그 (동기화·전송·AI·한계) | [docs/engineering-log.md](docs/engineering-log.md) · [Notion 로그](https://app.notion.com/p/3a859549cbc080bcb9f6ecbecbd7ae87?p=3a859549cbc080c9bf68c1155e975f7d&pm=c&t=3b759549cbc0802a906e00a9e5da28e6) |
| 인증 게이트 (AuthGate) | [분석 가이드](docs/guides/authgate-analysis-guide.md) · [내부 로직](docs/guides/authgate-internal-logic.md) |
| 푸시 알림 & 토큰 캐싱 | [푸시 캐싱 전략](docs/arch/push-caching-strategy.md) · [푸시 네비게이션](docs/research/push-navigation-logging-guide.md) |
| 기술 선택 & 비용 분석 | [WebSocket vs Firebase](docs/research/websocket-vs-firebase-tradeoffs.md) · [비용 추정](docs/research/firebase-cost-estimation.md) · [Bare vs CNG](docs/research/native-source-strategy-bare-vs-expo-cng.md) |
| 배포 & PR·CI 규칙 | [EAS 가이드](docs/guides/eas_guide.md) · [PR·CI 프로세스](docs/pr-ci-process.md) |
| 테스트 코드 | [클라이언트 Jest](app/features/chat/test) · [서버 node:test](functions/test) |
| 트러블슈팅 회고 | [docs/retrospectives/](docs/retrospectives) |

### 개발 워크플로우 (`.agent/workflows/`)

| 워크플로우 | 다루는 내용 |
| :--- | :--- |
| [architecture.md](.agent/workflows/architecture.md) | Feature-Based Architecture 의존 규칙 및 Service/Data/Hook 분리 기준 |
| [firebase-functions.md](.agent/workflows/firebase-functions.md) | Functions 3계층 구조, 권한·입력 검증, 분산 이벤트 중복 방지 규칙 |
| [code-review.md](.agent/workflows/code-review.md) · [chat-review.md](.agent/workflows/chat-review.md) | 코드·채팅 도메인 리뷰 체크리스트 |
| [eas-update.md](.agent/workflows/eas-update.md) · [release-versioning.md](.agent/workflows/release-versioning.md) | EAS OTA 업데이트 및 네이티브 버전 관리 |
| [pushAndCommit.md](.agent/workflows/pushAndCommit.md) · [retrospective.md](.agent/workflows/retrospective.md) | 커밋·푸시 절차 및 회고 작성 규칙 |
