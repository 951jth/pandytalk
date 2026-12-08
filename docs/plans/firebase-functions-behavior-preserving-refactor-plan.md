# Firebase Functions 동작 보존 리팩토링 및 야간 자동화 계획

작성일: 2026-12-07 / 실행 갱신: 2026-12-08 / 프로젝트: pandytalk

- 기준: fetch 후 `main` = `origin/main` = `b1aef8860f79ed4831fa04e0bea639244d85582f` (PR #7 병합).
- 새 브랜치: `feature/functions-behavior-preserving-refactor` — 위 main에서 생성·전환 완료.
- 현재 실행 범위는 P0 검증 기반 + P1 일반 메시지 알림 분리다. 사용자가 허용한 현재 브랜치에만 검증 후 커밋·push한다. React Native 구현, 빌드, merge, 배포는 제외한다.
- 기존 계획 `docs/plans/firebase-functions-refactor-plan.md`는 이전 멱등성 작업의 기록으로 유지한다. 후속 구조 개선과 자동화의 기준은 이 문서다.

## 현재 main 조사 결과

1. `aiMentionService`, `chatRepository`, `taskRepository`, `userRepository`, `utils/idempotency`가 이미 존재한다. 결정적 AI 메시지 ID, 이벤트 키, 완료 저장의 트랜잭션 가드도 이미 구현됐다. 기존 계획의 기반 레이어를 다시 만들지 않는다.
2. 실제 완료 정책은 `success`만 덮어쓰기를 차단한다. 이미 진행 중인 다른 경로는 `failed → success` 복구가 가능하며, 이를 확인하는 테스트가 있다. 새 SSE 시작은 `streaming`에만 허용되고, 백업 진입은 `success`/`failed`를 생략한다. 진입 조건과 최종 완료 조건을 혼동하지 않는다.
3. 기존 계획의 “streaming에서만 완료 저장” 및 aiChatService의 실패 상태 덮어쓰기 차단 주석은 현재 구현과 다르다. “구버전 100% 호환”도 실행 검증의 대체 근거로 사용하지 않는다.
4. `functions/package.json`의 `test`는 `npm run build`를 선행하며, 모든 기존 서버 테스트가 `../lib/`를 읽는다. 현재 테스트를 그대로 실행하면 빌드 금지와 충돌하며, 기존 lib만 읽으면 수정한 src가 검증되지 않을 수 있다.
5. 기존 `triggers.integration.test.ts`는 실제 트리거/서비스를 호출하지만 인메모리 DB·FCM·OpenAI를 사용하는 계약/통합 테스트다. 운영 E2E나 Firestore 동시성 검증으로 취급하지 않는다.
6. 인메모리 Firestore는 read-before-write와 원자적 롤백을 흉내 내지만 실제 잠금·충돌 감지·트랜잭션 재시도는 구현하지 않는다. 중복 이벤트 순차 실행 통과만으로 경합 안전성을 입증할 수 없다.
7. CI `.github/workflows/cd-update.yml`은 루트 앱 lint/typecheck/Jest를 실행한다. Functions 전용 lint/typecheck/test는 호출하지 않는다.

## 1. 기존 룰에서 보강할 사항

### AGENTS.md와 워크플로우의 역할

루트 AGENTS.md는 라우팅을 유지한다. 서버 동작 보존 기준은 `.agent/workflows/firebase-functions.md`, 야간 실행 절차는 새 `.agent/workflows/functions-nightly-refactor.md`에 둔다. AGENTS.md에는 새 워크플로우 링크 한 줄만 추가한다. 아래 기준은 이번 실행에서 관련 워크플로우에 반영했다.

### 서버 규칙 추가안

- 구조 분리 PR과 동작 수정 PR을 분리한다. 권한 강화, 재시도 정책, 멱등성 키/TTL, 문서 ID, AI 모델·프롬프트, 캐시 정책, 스케줄 변경은 구조 개선에 섞지 않는다.
- export 이름, 함수 세대·트리거 종류, region, document 경로, secrets, CORS, Task 이름·지연·재시도 설정, HTTP/SSE 프로토콜을 보존한다. 기존 export를 삭제하거나 동일 이벤트를 처리하는 새 export를 추가하지 않는다.
- 현재 main에서 통과한 동작 테스트를 먼저 확보한다. 기대값 변경·skip·삭제로 리팩토링 실패를 숨기지 않는다. 버그로 의심되는 동작도 먼저 기록하고 별도 수정 작업으로 분리한다.
- `failed → success` 복구, 성공 후 역행 차단, 백업 예약 실패 시 streaming 유지, 부분 응답 저장 규칙을 보존한다.
- 서비스는 필요한 인터페이스만 주입받고, Firestore·FCM·Task·AI/검색 SDK 조합은 adapter/repository로 분리한다. 이미 작은 trigger에는 형식적인 service를 추가하지 않는다.
- Firestore 트랜잭션 콜백에는 외부 API·FCM·Task enqueue를 넣지 않는다. 재실행될 수 있는 콜백과 커밋 이후 부수 효과를 구분한다.
- “이벤트 선점”만으로 외부 푸시가 정확히 한 번 전달되거나 재시도 시 복구된다고 표현하지 않는다. 선점 후 실패와 DB 저장 후 푸시 실패를 테스트로 기록한다. outbox·lease 도입은 별도 동작 변경이다.
- 기존 catch/return/throw 정책을 구조 분리 과정에서 바꾸지 않는다. 기존 에러 삼키기는 후속 결함 후보로 기록한다. 새 코드가 불필요하게 오류를 삼키는 것은 금지한다.
- 실제 운영 Firestore/Auth/Storage, FCM, Cloud Tasks, OpenAI, 검색 API를 검증에 사용하지 않는다. 테스트용 가짜 자격 증명과 mock을 사용하고 예상하지 못한 네트워크 접근은 즉시 실패시킨다.
- 테스트는 최신 src를 실행해야 한다. lib에 의존하는 검증을 리팩토링 합격 근거로 사용하지 않는다. build를 포함하는 간접 스크립트도 실행 금지다.

### 야간 실행 규칙 추가안

- 사전 합의한 작업 ID 하나와 허용 파일 범위 안에서만 작업한다. 완료 후 다음 단계로 자동 확장하지 않는다.
- 기준 SHA·현재 HEAD·작업 브랜치·시작 전 status를 기록한다. main 또는 사용자 변경이 있는 checkout에서 구현하지 않는다.
- 예약용 별도 worktree를 준비하고 그 안에 의존성·검증 환경이 존재하는지 낮에 확인한다. 이 채팅의 산출물 폴더를 프로젝트로 오인하지 않는다.
- 최대 60분, 수정→검증 최대 3회로 제한한다. 같은 실패 반복·권한/환경 실패·동작 변경 필요·검증 기반 부재 시 중단하고 남은 변경을 보고한다. 샌드박스 오류는 동일 복합 명령을 반복하지 않는다.
- 강제 reset/clean, 사용자 변경 삭제, lockfile 갱신, 새 의존성 설치, 빌드, 커밋, push, merge, 배포는 이 자동화에서 수행하지 않는다.
- 마지막에 변경 파일·diff 규모·실행 명령·종료 코드·테스트 개수·기존 실패/새 실패·미검증·잔여 diff·반영 방법을 보고한다. 미완료 결과는 승인 대기와 구분한다.

## 2. 자동화와 검증 범위

### 예약 전에 낮에 끝낼 준비 작업 — P0

P0는 야간 구조 변경의 선행 조건이다. 이 단계가 완료되지 않으면 첫 예약은 P0만 수행하고 종료한다.

1. 빌드 없는 서버 테스트 경로를 만든다. 제안: 기존 TypeScript의 `transpileModule`을 사용하는 테스트 전용 CJS 로더를 `functions/test/helpers/registerTypescript.cjs`에 두고 src의 extensionless import를 해석한다. lib 파일 출력은 하지 않는다. 런타임 변환은 타입 검사를 대신하지 않는다.
2. 기존 세 테스트의 `../lib/...` import를 `../src/...`로 전환한다. 기존 mock 적용 순서를 유지하고 Firebase 초기화·외부 접근이 발생하지 않는지 확인한다. 로더 호환성 실패 시 우회 빌드를 하지 않고 중단한다.
3. `test:source`, `typecheck`, `typecheck:test` 등 검증 스크립트를 분리한다. 모든 테스트와 헬퍼를 포함한 noEmit 전용 tsconfig를 마련한다. 현재 aiService 테스트 한 파일만 검사하는 구성은 대체한다. 테스트별 모듈 격리/타입 충돌도 정리한다.
4. lint 대상을 `src`·`test`·테스트 로더/스크립트로 명시하고 lib/node_modules를 제외한다. 생성된 JS를 포맷팅해 실패를 없애지 않는다. 새 lint 범위에서 발견되는 기존 위반은 별도 목록으로 남긴다.
5. src의 고유 상수 등을 테스트 프로세스에서 확인하고, 임시 복사본에서 계약 하나를 의도적으로 어겼을 때 테스트가 실패하는지 확인한다. 오래된 lib를 참조하지 않는다는 증거를 남긴다.
6. main의 소스를 바꾸지 않은 채 새 검증 도구로 기존 테스트 통과와 계약 fixture를 확보한다. 이후 리팩토링에서 동일 fixture를 사용한다.
7. Functions 전용 CI job을 추가하는 변경을 별도로 준비한다. 서버 lockfile 기반 설치 후 lint, src/test noEmit, test:source를 각각 실행하고 기존 필수 종합 검사에 결과를 연결한다. 앱 검사 이름과 EAS 배포 조건은 보존한다. 실패·취소·skip을 성공으로 취급하지 않는다.

P0 허용 범위: functions/package.json, functions/.eslintrc.js, 테스트 전용 tsconfig/로더, functions/test/**, 워크플로우·계획 문서, CI 파일. 프로덕션 src 변경은 금지한다. 의존성 추가 없이 기존 도구를 우선 사용한다.

### 매 실행 자동 검사

| 검사 | 합격 조건 | 한계/실패 시 행동 |
| --- | --- | --- |
| Git·범위 검사 | 승인한 SHA/브랜치, 사전 준비된 깨끗한 worktree, 허용 파일만 변경 | mismatch·사용자 변경이면 중단; 자동 stash/reset 금지 |
| 함수 등록 계약 | export 및 실제 옵션/trigger 메타데이터가 기준과 동일 | 문자열 검색만으로 통과 처리 금지; 신규 외부 호출 차단 상태로 등록 옵션 검사 |
| 서버 lint | P0에서 정한 소스/테스트 범위에 새 오류 없음, 최종 합의한 필수 lint 통과 | 생성 lib 오류와 소스 오류를 구분 |
| 타입 검사 | src와 모든 테스트 noEmit 통과 | 테스트 런타임 변환 성공만으로 대체 불가 |
| 동작 계약·서비스 테스트 | 기존 baseline + 해당 작업의 실패/경계 시나리오 통과 | expected 변경·skip으로 우회 금지 |
| 앱 호환 테스트 | 관련 AI/알림/그룹 소비자 테스트 통과 | 서버 mock 테스트만으로 UX 보장 불가 |
| diff 검사 | `git diff --check`, 허용 범위·export·옵션·스키마 변경 없음 | diff 크기는 검토 보조 지표, 테스트 대체 불가 |
| CI | 최신 작업 SHA의 Functions 검사와 앱 필수 검사 통과 | 로컬 성공과 CI 성공, 이전 커밋 성공을 혼동하지 않음 |

### 별도 준비가 필요한 검사

- 실제 Firestore 트랜잭션 경합/재시도와 trigger 연쇄는 폐쇄된 demo 프로젝트의 에뮬레이터에서 검증한다. 별도 emulator 설정과 테스트 전용 데이터 경로를 준비한다. 현재 firebase.json은 이를 위한 준비 완료 근거가 아니다.
- 빌드 없는 src 테스트가 먼저 완료돼야 한다. Functions 에뮬레이터가 package main인 lib/index.js 실행을 요구하는 경우, 자동 빌드로 우회하지 않는다. Firestore 에뮬레이터에 src handler/repository를 직접 연결하는 방식 또는 별도 승인한 빌드 검증으로 분리한다.
- FCM 실기기 수신·알림 탭 이동, 실제 Cloud Tasks 실행, OpenAI 응답 품질, 배포 설정·IAM·TTL·Security Rules의 운영 상태는 mock으로 증명하지 못한다. staging/실기기 확인 항목으로 남긴다.
- 실제 서버에 배포하지 않는 동안 운영 로직은 그대로 실행된다. main 병합도 Functions 배포와 구분한다. 런타임 배포·롤백은 사용자가 별도 승인한 후 수행한다.

## 3. 기존 서버 로직과 UX 보존을 위한 테스트 설계

### 테스트 방식

- 내부 함수 호출 횟수만 맞추는 테스트보다 입력에 대한 HTTP/SSE 출력, 저장된 문서, 외부 작업 요청 내용을 검증한다.
- 시간·자동 ID·SDK sentinel은 명시적으로 정규화하고, 핵심 문서 ID/seq/상태/문구/프로토콜 필드는 정확히 비교한다.
- 서비스 단위 테스트 + 실제 src trigger/adapter 계약 테스트를 함께 유지한다. 양쪽이 같은 잘못된 fixture를 공유하지 않도록 기존 main 관찰값을 고정한다.
- 병렬 테스트는 Promise.all만 쓰지 않는다. 제어 가능한 promise/barrier로 완료 순서를 뒤집고 저장 전/후 실패를 주입한다. 인메모리 경쟁 테스트와 실제 Firestore 에뮬레이터 결과를 구분해 보고한다.
- mock 캐시와 Module._load, fetch, fake clock을 테스트마다 복구한다. FCM 전역 캐시가 다른 fixture를 오염시키지 않게 팩토리/명시적 reset 경계를 설계한다.

### 시나리오와 검증 대상

| 대상 | 반드시 고정할 동작 및 추가 시나리오 | 앱/UX 영향 |
| --- | --- | --- |
| onAiMention / handleAiMention / reserveAiMessage | 봇·비멘션·빈 질문 무시, 텍스트/단일·복수 이미지, 결정적 ID·lastSeq 1회 증가, 초기 payload/만료값/skipPush, 백업 30초 예약, 중복 이벤트, 채팅방 없음, enqueue 실패 후 streaming 유지 | 생성 중 표시, 메시지 중복/순서, 질문자 식별 |
| sendNewMessageNotification / FCM | 발신자 제외, DM/그룹 제목·본문, 사진/빈 본문, skipPush/멘션/특정 시스템 문구, 토큰 없음·방 없음·멤버 변경, event.id 중복/대체 키, 캐시 hit/miss, 만료 토큰만 제거, 전체/부분 발송 실패 | 수신 대상·알림 문구·알림 탭 이동·lastSeq |
| onUserApprove | 상태 불변/confirm 외 전이 생략, confirm 진입, 토큰 없음·중복 이벤트, FCM 실패, 현재 payload의 join_approve | 승인 안내와 승인 후 이동 |
| aiChatService / completeAiMessage / markAiMessageFailed | streaming→success, 진행 중 경로의 failed→success 및 error 삭제, success 덮어쓰기·실패 역행 차단, 기존 createdAt/seq 유지, recentMessages 최근 10개, 문서 없음, 저장 실패, 저장 성공 후 푸시 실패 | 오류 후 성공 복구, 메시지·채팅 목록 표시 |
| onAiStream HTTP/SSE | 405/401 JSON, 인증 후 오류는 SSE, messageId와 legacy id, DB 원본 prompt/images 사용, 비참여자·다른 질문자 거절, 성공/실패 상태의 신규 스트림 거절, text chunk 및 [DONE], 종료 순서, 일부 텍스트 후 에러/close 저장, 빈 응답 실패 | 글자 스트리밍·오류·재접속·대기 UI |
| onAiStreamBackup | 문서 없음, success/failed 생략, prompt·이미지 조합, 현재 빈 history 유지, 빈 응답/API 실패, 완료·실패 처리, maxAttempts=1, 진행 중 SSE와 양방향 완료 순서 | 30초 백업, 답변 교체/중복 방지 |
| aiService / 검색 | 모델·시스템 프롬프트·이미지 우선순위/제한 보존, tool call 유무, 여러 도구 순서와 tool_call_id, 검색 실패 fallback, 스트림 전 비스트림 요청 유지 | 응답 맥락·품질·체감 지연 |
| onUserGroupIdUpdated / userRepository | 가입·이동·탈퇴·동일 그룹 생략, 중복 이벤트와 대체 키, 활성 멤버·역할·joinedAt/leftAt, memberCount ±1, 기존/신규 기본 채팅방, 원자적 실패 | 소속·채팅 목록·인원수 |
| 그룹 3종 / syncGroupToChat | owner/admin 중복 제거·역할, 초기 문서/merge, 활성 멤버 조회, name/image/photoURL fallback, 메타 변경 생략, 반복·역순·이동 연쇄 | 방 이름·사진·접근 멤버·그룹 표시 인원 |

기존 실패 의미도 기록한다. 예를 들어 이벤트 선점 이후 FCM 실패 시 재전달이 생략되는 동작, 백업 Task enqueue 실패 후 별도 재예약이 없는 동작을 구조 PR에서 몰래 고치지 않는다. 신뢰성 개선은 별도 정책과 테스트를 승인받는다.

### 앱 계약과 수동 UX 확인

- 서버 export/endpoint와 `app/shared/constants/ai.ts`, `functions.ts`의 URL 유지.
- `app/features/chat/data/aiRemote.ts`의 POST/Bearer/{chatId,messageId}, {text}/{error}/[DONE] 파싱 계약 테스트를 보강한다.
- 기존 `AiStreamingText.test.tsx`, `aiResponsePolicy.test.ts`, `useRevalidateExpiredAiMessage.test.ts`, `messageDetail.test.ts`를 유지한다. 만료 후 재조회, 질문자만 SSE, success 상태 역행 차단을 확인한다.
- 기존 알림 파서/FCM 서비스 테스트를 확인하고 chat/join_approve/admin_inquiry fixture 소비를 검증한다. 앱 구현을 바꿔 서버 변경에 맞추는 우회는 금지한다.
- 배포 전 staging에서 계정 A/B로 일반·사진·그룹 메시지, AI 질문자/관찰자, 화면 이탈/재진입, 만료 재조회, 백업 완료, 승인 알림, 그룹 이동 후 목록·인원수와 알림 탭 이동을 확인한다. 실기기 검증이 없으면 UX 확인 완료로 표시하지 않는다.

## 4. 함수별 작업 범위와 실행 순서

각 단계는 별도 리뷰 단위다. P0 이후 P1부터 하나씩 진행하며, 앞 단계의 아침 검토가 끝나기 전에 다음 야간 작업을 시작하지 않는다. 현재 브랜치는 준비/첫 단계용이고, 후속 단계는 병합된 최신 main에서 별도 브랜치를 만든다.

| 단계 | 대상 함수/파일 | 구조 변경 목표 | 경계·완료 조건 |
| --- | --- | --- | --- |
| P0 준비 | test 3종·helpers, package scripts/tsconfig/lint, CI, 문서 | src 직접 검증, 현재 동작 fixture, 서버 CI | 운영 src 변경 없음; baseline·noEmit·서버 검사 확립 |
| P1 첫 야간 | sendNewMessageNotification, onNewMessage.ts | 메시지 알림 service와 필요한 push port 도입; trigger는 입력/서비스 연결 | fcm.ts 구현·캐시·payload·선점 위치·오류 정책 유지; 기존/추가 푸시 계약 통과 |
| P2 | onUserApprove | 승인 조건/payload를 service로 분리하고 이벤트 저장·FCM port 주입 | P1 공통부는 실제 중복만 공유; 승인 조건·catch 정책 유지 |
| P3 | sendPushToChatMembers, removeFcmTokenFromUser | 알림 payload 순수 함수 + 수신자/토큰 repository + FCM adapter 분리 | 캐시 TTL/최대값, 조회 대상, 토큰 삭제 조건/실패 의미 보존; P1/P2/AI 회귀 전체 통과 |
| P4 | updateAiResponse, handleAiError, chatRepository | 완료/실패 orchestration의 의존성 주입 및 기존 팩토리 조립 | 트랜잭션 쓰기·복구 정책 유지; 시나리오/경합 검증 후 진행 |
| P5 | onAiStreamBackup | 백업 service, 메시지 조회/AI port 분리 | retry/지연/secrets와 빈 history 보존; SSE와의 경합 테스트 |
| P6 | onAiStream | HTTP 인증·SSE adapter와 생성 orchestration 분리 | 가장 위험한 단계; 이벤트 순서/부분 저장/close 정책 고정, P4/P5·앱 UX 테스트 필수 |
| P7 | getPandibotMessages, getAiResponseStream, getAiResponse, 검색 함수 | 프롬프트 구성·도구 orchestration·SDK/검색 adapter 분리 | 모델/프롬프트/이미지 제한·호출 횟수·fallback 변경 금지 |
| P8 | onUserGroupIdUpdated, applyUserGroupChange | 필요한 서비스 경계만 도입, repository transaction 책임 정리 | 현재 trigger가 이미 작으므로 실익 없으면 테스트 보강만 하고 종료 |
| P9 | onGroupCreate, onGroupMembersUpdate, onGroupMetaUpdate, syncGroupToChat | 그룹 초기화·동기화 service/repository 분리 | 먼저 기존 동작 baseline 추가; 멱등성 완전 보장 가정 금지; trigger 연쇄 확인 |

### 이번 예약에서 제외할 함수

- `adminDeleteUser`, `onAuthUserDeleted` 및 삭제 helpers: Auth/Firestore/Storage 삭제와 그룹 카운터에 걸친 파괴적 경로이므로 별도 플랜·복구 정책·안전한 fixture가 필요하다.
- `cleanupInactiveUsers`: 별도 presence 작업으로 분리한다. 현재 실제 스케줄은 60분이며 주석의 30분을 근거로 바꾸지 않는다. 임계 시간/배치 분할 개선도 별도 작업이다.
- `onInquiryReceived`: 외부 웹훅 계약·관리자 푸시·문의 저장 실패 의미가 달라 별도 플랜으로 분리한다. P3 공통 FCM 변경 시 기존 계약 회귀 확인은 수행한다.
- 테스트용 export `setupTestDummyData`, `testDbPerformanceCompare`, `sendDummyMessages`, `testAiStreamBenchmark`: 이번 구조 변경에서 제외하며 배포 export 유지 여부만 검사한다. 실행하지 않는다.
- 앱 UI·SQLite 스키마·캐시 정책, Security Rules·TTL 설정, 함수 세대 전환, 런타임/SDK/의존성 업그레이드, 스키마 마이그레이션, outbox·재시도 보강은 제외한다.

## 첫 예약용 프롬프트 초안 — P1 전용

사전 준비된 pandytalk 전용 worktree에서 이 문서와 AGENTS.md 및 Firebase/Git/리뷰 워크플로우를 읽는다. 이번 작업 ID는 P1이며 sendNewMessageNotification의 동작 보존 계층 분리만 수행한다.

시작 전 기록된 기준 SHA와 HEAD, 브랜치, 깨끗한 작업 상태, P0 완료 증거와 빌드 없는 검증 명령을 확인한다. P0가 완료되지 않았거나 검증이 실패하면 서버 소스를 수정하지 말고 중단한다. main을 갱신하거나 기존 사용자 변경을 이동/삭제하지 않는다.

onNewMessage.ts의 입력 처리·서비스 연결을 남기고 처리 흐름을 주입 가능한 서비스로 추출한다. 기존 claimEventOnce와 sendPushToChatMembers를 production 조립부에서 연결한다. 허용 경로는 onNewMessage.ts, 새 messageNotificationService 및 필요한 작은 타입/조립 모듈, 관련 서버 테스트, 작업 기록 문서다. fcm.ts, user/AI/group trigger, package/lockfile, CI, 앱 구현은 변경하지 않는다. 필요한 범위가 이를 넘으면 이유를 보고하고 중단한다.

기존 선점 키·생략 조건·payload·문구·오류 정책·export·등록 옵션을 보존한다. 수정 전후 동일 계약 테스트와 P0에서 확정한 서버 전체 test:source, src/test noEmit, lint, git diff --check를 실행한다. 테스트 기대값을 변경하거나 기존 검증을 생략해서 통과시키지 않는다. 실제 외부 서비스 호출, 빌드, 커밋, push, merge, 배포를 수행하지 않는다.

최대 60분, 수정·검증 최대 3회다. 환경/권한 실패나 동작 정책 결정이 필요하면 중단한다. 완료 뒤 P2를 시작하지 않는다. 마지막에 기준/최종 HEAD, 변경 파일·목적·diff, 검증 명령/종료 코드/테스트 수, 기존 실패와 새 실패, 미검증·수동 UX 확인, 완료/미완료와 아침 검토 지점을 보고한다.

## 아침 승인 및 운영 반영

1. 보고서의 기준 SHA와 검토 중인 diff가 같은지 확인한다. 범위 초과·검증 실패·미완료면 반영하지 않는다.
2. 관련 계약 테스트·최신 서버 CI·앱 필수 CI를 확인하고, 실제 UX 미확인 항목을 확인한다.
3. 로컬 반영 또는 PR 준비를 사용자에게 요청받아 진행한다. 커밋·push는 별도 요청/확인 규칙을 유지한다. 자동 PR 생성·자동 merge를 이번 예약의 완료 조건으로 삼지 않는다.
4. Functions 배포와 서버용 빌드는 별도 요청으로 실행한다. 승인 전 운영에는 새 코드를 적용하지 않는다. 운영에 구/신 trigger를 동시에 배포해 부수 효과를 비교하는 방식은 사용하지 않는다.
5. 배포 전 기준 서버 버전/소스·설정과 롤백 절차를 확보한다. 스키마/ID 변경을 금지해 구버전 소스로 복구 가능성을 유지하되, 이미 발생한 DB/FCM 부수 효과까지 되돌아간다고 보장하지 않는다. 오류율·AI 성공/실패/지연·푸시·그룹 수 불일치를 관찰한다.

## 2026-12-07 사전 조사 기록 (실행 전 기준)

- `git fetch origin`: 성공. main과 origin/main 비교 결과 `0 0`.
- 새 브랜치 생성·전환 완료. 시작 시 추적/미추적 변경 없음.
- Functions `..\\node_modules\\.bin\\tsc.cmd --noEmit -p tsconfig.json`: 통과. src 타입 검사이며 서버 테스트 타입 검사는 포함하지 않는다.
- Functions `npm run lint`: 실패, 1,862 errors / 19 warnings. 생성된 lib/**/*.js가 검사 대상에 포함되어 많은 quote/semi 오류가 발생한다. 전체 실패를 단순히 무시하지 않고 P0에서 검사 범위를 바로잡고 소스/테스트 위반을 다시 판별한다.
- 서버 `npm test`: 미실행. 내부 빌드 및 lib 의존 때문에 현재 지침과 충돌한다. 서버 테스트 통과·동시성·운영 UX 보존을 아직 주장하지 않는다.
- 앱 AI/UX 대상 Jest: `jest --runInBand --watch=false --runTestsByPath app/features/chat/test/AiStreamingText.test.tsx app/features/chat/test/aiResponsePolicy.test.ts app/features/chat/test/useRevalidateExpiredAiMessage.test.ts app/features/chat/test/messageDetail.test.ts` 실행. 4개 suite / 27개 테스트 통과. 실패 재조회 시나리오의 의도된 network error 경고가 출력됐다. 서버 통합/실기기 테스트 결과는 아니다.
- 서버/앱 소스·기존 테스트·설정 변경 없음. 실제 에뮬레이터·외부 서비스·빌드·배포 실행 없음.

## 예약 전에 확정할 사항

- P0 완료 후 첫 실행을 P1으로 지정한다. P0가 미완료면 구조 리팩토링 예약은 시작하지 않는다.
- 실행 날짜·시각(Asia/Seoul), PC/app 유지, 별도 worktree 위치, 검증용 의존성 준비와 접근 권한을 확인한다.
- 최초 예약 실행은 절전/연결 종료로 작업하지 못했다. 2026-12-08 사용자 요청으로 동일 브랜치에서 즉시 실행한다.


## 2026-12-08 실행 결과 — P0/P1

### 구현

- npm test/test:source는 최신 src를 테스트 전용 메모리 TypeScript 로더로 실행한다. lib 출력과 빌드 선행은 제거했다. 테스트 자동 검색은 Windows/Linux에서 동일하게 동작한다.
- src와 모든 TS 테스트/헬퍼의 noEmit 검사를 분리했다. 기존 테스트의 검증 기대값은 유지하고 fetch 대역 정리 시 네트워크 차단 함수를 복원한다.
- lint를 src/test로 한정했다. 기존 로그의 보간 없는 템플릿 문자열 5곳(메시지 알림·문의·벤치마크 2곳·토큰 삭제 오류)을 값이 같은 따옴표 문자열로만 정리했다. 기존 warning 18개는 유지한다.
- 서버 Lint/Typecheck/Unit Tests CI matrix를 추가하고 기존 종합 필수 검사가 앱과 서버 모두 성공해야 통과하도록 연결했다. workflow 트리거, 앱 검사 job, EAS Update job은 변경 전과 동일함을 YAML 파싱 후 비교했다.
- handleMessageNotification을 의존성 주입 서비스로 분리하고 trigger는 입력 전달·기존 로깅·오류 경계를 유지한다. 기존 claimEventOnce와 sendPushToChatMembers를 그대로 연결한다. Repository·FCM 비즈니스 로직은 변경하지 않았다.
- 앱 구현은 그대로 두고 푸시 parser/navigate 데이터 계약 테스트만 추가했다. P2 승인 알림, P3 공통 FCM 구조, AI·그룹 리팩토링은 다음 단계다.

### 검증 및 리뷰

- 프로덕션 구조 변경 전: 기존 src 테스트 42개 통과. 추가 계약을 포함한 baseline 47개 통과.
- 구조 변경 후: npm test 실행, 58개 통과/실패 0/skip 0. 그룹 사진 알림 전체 payload, event.id 대체 키, 무시 조건, 선점 후 FCM 실패, 등록 옵션, 서비스 오류 전파를 포함한다.
- npm run typecheck 및 npm run typecheck:test 통과.
- npm run lint: error 0, 기존 warning 18. 린트 규칙 완화/검증 제외로 우회하지 않았다.
- 앱 관련 Jest 5개 suite/30개 테스트 통과. 기존 27개와 신규 push parser 계약 3개다.
- 앱 tsc --noEmit 통과. 앱 lint 결과는 최종 보고에 기록한다.
- 자체 리뷰 1차: *.json ignore로 테스트 tsconfig가 빠지는 CI 결함을 발견, 해당 파일만 예외로 추가했다. 새 등록 계약 테스트의 SDK 필드 오타는 리팩토링 전 실제 SDK 정의와 대조해 수정했다.
- 자체 리뷰 2차: 서비스와 trigger의 선점/생략/오류 경계 및 기존 호출부 payload 소비를 대조했다. 유효한 미해결 회귀 지적은 발견하지 못했다. 이 결과가 결함 부재를 보장하지는 않는다.

### 미검증·운영 경계

- 확인된 staging 계정/데이터·에뮬레이터 설정이 없어 실제 API, FCM/Cloud Tasks, OpenAI, 실기기 호출은 하지 않았다. 실제 src handler와 repository에 mock을 연결한 계약 검증 결과다.
- Firestore 실제 충돌·재시도, 운영 IAM/TTL/Rules, 실기기 알림 탭 이동은 미검증이다.
- 현재 브랜치 push만으로 이 workflow는 자동 실행되지 않는다. main 대상 PR 또는 workflow_dispatch의 해당 SHA 검사를 별도로 확인해야 한다. 로컬 통과를 원격 CI 통과로 표시하지 않는다.
- 의존성/lockfile, 함수 export/등록 경로/region, UI/네이티브, AI 모델/프롬프트, retry/TTL, 문서 ID·스키마 변경과 빌드·배포는 없다.
