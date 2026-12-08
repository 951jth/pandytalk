# Firebase Cloud Functions 계층 분리 및 멱등성 리팩토링 플랜

> 이전 멱등성 작업 기록입니다. main 병합 이후의 동작 보존 작업과 실제 실행 결과는 [후속 계획](firebase-functions-behavior-preserving-refactor-plan.md)을 확인합니다. 현재 코드는 진행 중인 경로의 failed → success 복구를 허용합니다.

- **브랜치:** `feature/functions-layer-idempotency` (기준: `main`)
- **관련 워크플로우:** [.agent/workflows/firebase-functions.md](../../.agent/workflows/firebase-functions.md), [.agent/workflows/code-review.md](../../.agent/workflows/code-review.md), [docs/pr-ci-process.md](../pr-ci-process.md)

---

## 1. 배경 및 목표

1. **At-least-once delivery 대응:** 현재 `functions/src/`의 Firestore 트리거(`onAiMention`, `sendNewMessageNotification`, `onUserGroupIdUpdated`, `onUserApprove`)에 중복 실행(`event.id` 등) 방어가 없어, 이벤트 재전달 시 AI 메시지 중복 생성·`lastSeq` 중복 증가·`memberCount` 중복 증감·FCM 푸시 중복 발송 위험이 있습니다.
2. **동시 실행 경합 방지:** `onAiStream`과 `onAiStreamBackup`이 사전 조회(`get`)만으로 상태를 판단하고 최종 쓰기 트랜잭션에서 상태를 재검증하지 않아, 덮어쓰기 및 푸시 중복 발송 가능성이 있습니다.
3. **계층 분리 및 테스트 안전망 구축:** `Trigger → Service → Repository` 구조로 분리해 Firestore/FCM/Cloud Tasks 의존성을 인터페이스화하고, 에뮬레이터 없이도 빠르게 실행되는 단위 테스트를 확보합니다.

---

## 2. 아키텍처 및 멱등성 전략

### 계층 책임
- **Trigger (`functions/src/triggers/`):** 이벤트/HTTP 요청 파싱, 인증·입력 검증, Service 호출, 최종 로깅/응답.
- **Service (`functions/src/services/`):** 비즈니스 로직, 상태 전이 판단, 멱등성 오케스트레이션 (Repository 주입).
- **Repository (`functions/src/repositories/`):** Firestore CRUD/트랜잭션, FCM, Cloud Tasks 인프라 접근 캡슐화.

### 멱등성 3가지 패턴
| 패턴 | 적용 방식 | 대상 |
| :--- | :--- | :--- |
| **A. 결정적 문서 ID** | 원본 `messageId` 기반 고정 ID(`ai_${messageId}`) + 트랜잭션 내 `tx.get` 존재 확인 | `onAiMention` |
| **B. 이벤트 키 선점** | `_functionEvents/{fn}_{eventId}` 원자적 `create()` 또는 동일 트랜잭션 체크 + TTL용 `expiresAt`(7일) | `onUserGroupIdUpdated`, `sendNewMessageNotification`, `onUserApprove` |
| **C. 상태 전이 가드** | 최종 저장 트랜잭션 내부에서 `status` 재검증(`streaming`일 때만 갱신 및 푸시) | `aiChatService.updateAiResponse` (`onAiStream` / `onAiStreamBackup`) |

---

## 3. 단계별 실행 계획

### Step 0. 워크플로우 및 플랜 정비 (완료 대상)
- [x] `.agent/workflows/firebase-functions.md`에 3계층 분리 및 멱등성 패턴 기준 반영
- [x] `docs/plans/firebase-functions-refactor-plan.md` 작성

### Step 1. 피처 브랜치 생성 (완료 대상)
- [x] 최신 `main`에서 `feature/functions-layer-idempotency` 분기

### Step 2. 기반 레이어 및 단위 테스트 작성
- **신규 구현**
  - `functions/src/utils/idempotency.ts` — `claimEventOnce`, 트랜잭션용 멱등성 키 검사/기록 헬퍼
  - `functions/src/repositories/chatRepository.ts` — 채팅방/메시지 트랜잭션, AI 초기 메시지 예약·응답 완료 저장
  - `functions/src/repositories/taskRepository.ts` — `onAiStreamBackup` Cloud Task 예약 추상화
  - `functions/src/repositories/userRepository.ts` — 유저/그룹 멤버십 트랜잭션 추상화
- **기반 단위 테스트 (`functions/test/idempotency.test.ts`)** — `node --experimental-strip-types --test` 기반 (에뮬레이터 불필요)
  - `claimEventOnce`, `claimEventInTransaction`, `chatRepository`, `userRepository` 멱등성·경합·오류 전파 검증

### Step 2.5. 리팩토링 전 기존 서버 로직 회귀 방지 통합 테스트 (Baseline)
- **신규 구현**
  - `functions/test/helpers/inMemoryFirestore.ts` — 공용 인메모리 Firestore / FCM / Snapshot 목 헬퍼
  - `functions/test/triggers.integration.test.ts` — **리팩토링 전 현재 코드 그대로** 6개 트리거/서비스의 E2E 흐름 검증
    1. `sendNewMessageNotification` (일반 푸시 발송, `skipPush`/시스템/멘션 생략, 만료 토큰 정리)
    2. `onAiMention` (초기 AI 메시지 생성, `lastSeq` 증가, 30초 백업 태스크 예약, 무시 조건)
    3. `aiChatService` (`updateAiResponse` 저장/푸시, `handleAiError` 실패 마킹)
    4. `onAiStreamBackup` (`streaming` 시 OpenAI 백업 생성/푸시, terminal 상태 스킵)
    5. `onUserGroupIdUpdated` (그룹 이동 시 멤버십·`memberCount` 증감·기본 채팅방 생성, 동일 그룹 무시)
    6. `onUserApprove` (`pending → confirm` 전이 시 승인 푸시 발송, 동일 상태 무시)
- **목적:** 리팩토링 전 Baseline 통과를 먼저 확보한 뒤, Step 3~4 리팩토링 후에도 동일 테스트가 깨지지 않음을 보장하고 멱등성 중복 실행 케이스를 추가합니다.

### Step 3. Phase 1 — 채팅/AI 경로 리팩토링 및 멱등성 적용
- `functions/src/triggers/chats/onAiMention.ts` → `aiMentionService.ts` + `chatRepository.ts` + `taskRepository.ts` 분리 및 결정적 ID 적용
- `functions/src/services/aiChatService.ts`, `onAiStream.ts`, `onAiStreamBackup.ts` → 트랜잭션 내 `status` 재검증 적용
- `functions/src/triggers/chats/onNewMessage.ts` → `event.id` 기반 멱등성 선점 적용

### Step 4. Phase 2 — 유저/그룹 이벤트 멱등성 적용
- `functions/src/triggers/users/onUserUpdate.ts` (`onUserGroupIdUpdated`) → 단일 트랜잭션 내 `event.id` 멱등성 체크 + `memberCount` 보호
- `functions/src/triggers/users/onUserApprove.ts` → `event.id` 기반 멱등성 선점 적용

> **클라이언트 호환성:** 앱(`app/`)은 메시지 `id`를 일반 문자열로만 사용하므로 `ai_${messageId}` 도입 시 클라이언트 수정이 필요 없으며 구버전 앱과 100% 호환됩니다.
> **수정 제외(이미 멱등적):** `onGroupCreate`, `onGroupMembersUpdate`, `onGroupMetaUpdate`.

---

## 4. 코드 리뷰 체크포인트

| 게이트 | 시점 | 리뷰 대상 | 핵심 점검 항목 |
| :--- | :--- | :--- | :--- |
| **리뷰 1 (로컬)** | Step 2 기반 레이어 + `idempotency.test.ts` 완료 직후 | `idempotency.ts`, Repository 인터페이스, 테스트 | 추상화 경계 적정성, 에러 전파/TTL 설계 확정 |
| **리뷰 2 (로컬)** | Step 3 (Phase 1 채팅/AI) + 테스트 완료 직후 | `onAiMention`, `aiChatService`, `onAiStream`, `onAiStreamBackup`, `onNewMessage` | `lastSeq` 정합성, 스트림↔백업 경합, 구버전 호환성 |
| **리뷰 3 (로컬)** | Step 4 (Phase 2 유저) + 전체 검증 완료 직후 | `onUserUpdate`, `onUserApprove` + 전체 `lint` / `tsc --noEmit` / `test` | 트랜잭션 Read/Write 순서, `memberCount` 멱등성, 회귀 점검 |
| **리뷰 4 (PR)** | `main` 대상 PR 생성 후 | 전체 PR diff + GitHub Actions CI + Codex 리뷰 | `docs/pr-ci-process.md` 절차 준수, 지적 사항 검증 및 반영 후 사용자 직접 병합 |

---

## 5. 검증 및 운영 배포 체크리스트

- [ ] `functions/`에서 `npm run lint` 통과
- [ ] `functions/`에서 `npx tsc --noEmit` 통과
- [ ] `functions/`에서 `npm test` 통과 (`functions/package.json`의 테스트 대상 글롭 확인 포함)
- [ ] Firestore 콘솔에서 `_functionEvents` 컬렉션의 `expiresAt` 필드 **TTL 정책** 활성화
- [ ] Firestore Security Rules에서 `_functionEvents` 컬렉션 클라이언트 읽기/쓰기 차단 확인
- [ ] 병합 후 `firebase deploy --only functions`로 서버 배포 (EAS Update 대상 아님)
