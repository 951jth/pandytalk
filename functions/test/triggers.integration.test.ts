const assert = require('node:assert/strict')
const Module = require('node:module')
const {test: nodeTest, beforeEach: nodeBeforeEach} = require('node:test')

const {
  createInMemoryFirestore,
  createMockMessaging,
  makeDocSnapshot,
} = require('./helpers/inMemoryFirestore.ts')

// 테스트마다 교체되는 인메모리 인프라 상태
let activeDb: any = null
let activeMessaging: any = null
let enqueuedTasks: Array<{name: string; payload: any; opts: any}> = []
let failNextTaskEnqueue = false
let openAiCalls: any[] = []
let nextOpenAiContent = '팬디봇 백업 응답입니다.'
let nextStreamChunks: string[] = ['안녕', '하세요!']
let verifiedUid: string | null = 'user-stream-1'

const dbProxy = new Proxy(
  {},
  {
    get(_target, prop) {
      return activeDb[prop]
    },
  },
)

const messagingProxy = new Proxy(
  {},
  {
    get(_target, prop) {
      return activeMessaging[prop]
    },
  },
)

// 실제 Firebase 초기화·네트워크 호출 없이 기존 트리거/서비스 모듈을 로드하기 위한 하네스
const originalLoad = Module._load
const realFirestoreModule = originalLoad.call(
  Module,
  'firebase-admin/firestore',
  module,
  false,
)

Module._load = function patchedLoad(
  request: string,
  parent: any,
  isMain: boolean,
) {
  if (request.endsWith('/core/firebase') || request === '../core/firebase' || request === '../../core/firebase') {
    return {
      db: dbProxy,
      messaging: messagingProxy,
    }
  }

  if (request === 'firebase-admin/firestore') {
    return {
      ...realFirestoreModule,
      getFirestore: () => dbProxy,
    }
  }

  if (request === 'firebase-admin/functions') {
    return {
      getFunctions: () => ({
        taskQueue: (name: string) => ({
          enqueue: async (payload: any, opts: any) => {
            if (failNextTaskEnqueue) {
              failNextTaskEnqueue = false
              throw new Error('Cloud Tasks unavailable')
            }
            enqueuedTasks.push({name, payload, opts})
          },
        }),
      }),
    }
  }

  if (request === 'firebase-admin/auth') {
    return {
      getAuth: () => ({
        verifyIdToken: async (token: string) => {
          if (!verifiedUid || token === 'invalid-token') {
            throw new Error('Invalid ID token')
          }
          return {uid: verifiedUid}
        },
      }),
    }
  }

  if (request === 'openai') {
    return {
      OpenAI: class MockOpenAI {
        chat = {
          completions: {
            create: async (params: any) => {
              openAiCalls.push(params)
              if (params?.stream) {
                const chunks = [...nextStreamChunks]
                return {
                  async *[Symbol.asyncIterator]() {
                    for (const content of chunks) {
                      yield {choices: [{delta: {content}}]}
                    }
                  },
                }
              }
              return {
                choices: [
                  {
                    message: {
                      role: 'assistant',
                      content: nextOpenAiContent,
                    },
                  },
                ],
              }
            },
          },
        }
      },
    }
  }

  return originalLoad.call(this, request, parent, isMain)
}

// 하네스 적용 후 기존 서버 모듈 로드 (리팩토링 전 Baseline 동작 검증용)
const {AI_BOT_ID} = require('../src/constants/ai')
const {sendNewMessageNotification} = require('../src/triggers/chats/onNewMessage')
const {onAiMention} = require('../src/triggers/chats/onAiMention')
const {onAiStream} = require('../src/triggers/chats/onAiStream')
const {onAiStreamBackup} = require('../src/triggers/chats/onAiStreamBackup')
const {
  handleAiError,
  updateAiResponse,
} = require('../src/services/aiChatService')
const {onUserGroupIdUpdated} = require('../src/triggers/users/onUserUpdate')
const {onUserApprove} = require('../src/triggers/users/onUserApprove')

nodeBeforeEach(() => {
  enqueuedTasks = []
  failNextTaskEnqueue = false
  openAiCalls = []
  nextOpenAiContent = '팬디봇 백업 응답입니다.'
  nextStreamChunks = ['안녕', '하세요!']
  verifiedUid = 'user-stream-1'
})

const createMockHttpPair = (overrides: {
  method?: string
  authorization?: string
  body?: Record<string, any>
}) => {
  const headers: Record<string, string> = {}
  if (overrides.authorization) {
    headers.authorization = overrides.authorization
  }

  const req: any = {
    method: overrides.method ?? 'POST',
    headers,
    body: overrides.body ?? {},
  }

  let statusCode = 200
  let jsonPayload: any = null
  const writtenChunks: string[] = []
  const headersMap: Record<string, any> = {}
  const res: any = {
    writableEnded: false,
    setHeader(k: string, v: any) {
      headersMap[k.toLowerCase()] = v
    },
    getHeader(k: string) {
      return headersMap[k.toLowerCase()]
    },
    on() {},
    status(code: number) {
      statusCode = code
      return res
    },
    json(payload: any) {
      jsonPayload = payload
      res.writableEnded = true
      return res
    },
    write(chunk: string) {
      writtenChunks.push(chunk)
      return true
    },
    end() {
      res.writableEnded = true
      return res
    },
  }

  return {
    req,
    res,
    getStatus: () => statusCode,
    getJson: () => jsonPayload,
    writtenChunks,
  }
}

// 1. sendNewMessageNotification (onNewMessage + fcm)
nodeTest('integration: sendNewMessageNotification sends push to chat members except sender', async () => {
  const {db} = createInMemoryFirestore({
    'chats/room-push-1': {
      type: 'dm',
      members: ['sender-1', 'receiver-1'],
      lastSeq: 5,
    },
    'users/receiver-1': {
      fcmTokens: ['token-r1'],
    },
  })
  const {messaging, sentMessages} = createMockMessaging()
  activeDb = db
  activeMessaging = messaging

  await sendNewMessageNotification.run({
    id: 'evt-msg-1',
    params: {chatId: 'room-push-1', messageId: 'msg-1'},
    data: makeDocSnapshot('msg-1', {
      senderId: 'sender-1',
      senderName: '홍길동',
      text: '안녕하세요',
      type: 'text',
      seq: 5,
      createdAt: 1700000000000,
    }),
  })

  assert.equal(sentMessages.length, 1)
  assert.deepEqual(sentMessages[0].tokens, ['token-r1'])
  assert.equal(sentMessages[0].notification.title, '홍길동')
  assert.equal(sentMessages[0].notification.body, '안녕하세요')
  assert.equal(sentMessages[0].data.chatId, 'room-push-1')
  assert.equal(sentMessages[0].data.lastSeq, '5')
})

nodeTest('integration: sendNewMessageNotification skips push for skipPush, system message, and @팬디 mention', async () => {
  const {db} = createInMemoryFirestore({
    'chats/room-push-2': {
      type: 'dm',
      members: ['sender-2', 'receiver-2'],
    },
    'users/receiver-2': {
      fcmTokens: ['token-r2'],
    },
  })
  const {messaging, sentMessages} = createMockMessaging()
  activeDb = db
  activeMessaging = messaging

  const skipCases = [
    {senderId: 'sender-2', text: '일반', skipPush: true},
    {senderId: 'sender-2', text: '팬디봇이 입력 중입니다...'},
    {senderId: 'sender-2', text: '@팬디 오늘 날씨 알려줘'},
  ]

  for (let i = 0; i < skipCases.length; i++) {
    await sendNewMessageNotification.run({
      id: `evt-skip-${i}`,
      params: {chatId: 'room-push-2', messageId: `msg-skip-${i}`},
      data: makeDocSnapshot(`msg-skip-${i}`, skipCases[i]),
    })
  }

  assert.equal(sentMessages.length, 0)
})

nodeTest('integration: sendNewMessageNotification removes invalid FCM token from user document', async () => {
  const {db, store} = createInMemoryFirestore({
    'chats/room-push-3': {
      type: 'dm',
      members: ['sender-3', 'receiver-invalid-token'],
    },
    'users/receiver-invalid-token': {
      fcmTokens: ['dead-token', 'alive-token'],
    },
  })
  const {messaging} = createMockMessaging(() => ({
    responses: [
      {
        success: false,
        error: {code: 'messaging/registration-token-not-registered'},
      },
      {success: true},
    ],
    successCount: 1,
    failureCount: 1,
  }))
  activeDb = db
  activeMessaging = messaging

  await sendNewMessageNotification.run({
    id: 'evt-invalid-token',
    params: {chatId: 'room-push-3', messageId: 'msg-3'},
    data: makeDocSnapshot('msg-3', {
      senderId: 'sender-3',
      senderName: '테스터',
      text: '토큰 정리 테스트',
      type: 'text',
      seq: 1,
    }),
  })

  assert.deepEqual(store.get('users/receiver-invalid-token')?.fcmTokens, [
    'alive-token',
  ])
})

// 2. onAiMention
nodeTest('integration: onAiMention creates initial AI message, increments lastSeq, and enqueues backup task', async () => {
  const {db, store} = createInMemoryFirestore({
    'chats/room-ai-1': {
      type: 'dm',
      members: ['user-1', 'user-2'],
      lastSeq: 7,
    },
  })
  const {messaging} = createMockMessaging()
  activeDb = db
  activeMessaging = messaging

  await onAiMention.run({
    id: 'evt-ai-1',
    params: {chatId: 'room-ai-1', messageId: 'user-msg-1'},
    data: makeDocSnapshot('user-msg-1', {
      senderId: 'user-1',
      text: '@팬디 점심 메뉴 추천해줘',
      seq: 7,
    }),
  })

  assert.equal(store.get('chats/room-ai-1')?.lastSeq, 8)
  assert.equal(enqueuedTasks.length, 1)
  assert.equal(
    enqueuedTasks[0].name,
    'locations/asia-northeast3/functions/onAiStreamBackup',
  )
  assert.equal(enqueuedTasks[0].payload.chatId, 'room-ai-1')
  assert.equal(enqueuedTasks[0].opts.scheduleDelaySeconds, 30)

  const createdMsgId = enqueuedTasks[0].payload.messageId
  const aiMsg = store.get(`chats/room-ai-1/messages/${createdMsgId}`)
  assert.ok(aiMsg)
  assert.equal(aiMsg.senderId, AI_BOT_ID)
  assert.equal(aiMsg.status, 'streaming')
  assert.equal(aiMsg.prompt, '점심 메뉴 추천해줘')
  assert.equal(aiMsg.seq, 8)
  assert.equal(aiMsg.skipPush, true)
})

nodeTest('integration: onAiMention ignores bot messages, non-mentions, and empty prompts', async () => {
  const {db, store} = createInMemoryFirestore({
    'chats/room-ai-2': {lastSeq: 3, members: ['user-1', 'user-2']},
  })
  const {messaging} = createMockMessaging()
  activeDb = db
  activeMessaging = messaging

  const ignored = [
    {senderId: AI_BOT_ID, text: '@팬디 자기호출'},
    {senderId: 'user-1', text: '일반 메시지'},
    {senderId: 'user-1', text: '@팬디   '},
  ]

  for (let i = 0; i < ignored.length; i++) {
    await onAiMention.run({
      id: `evt-ai-ignore-${i}`,
      params: {chatId: 'room-ai-2', messageId: `m-${i}`},
      data: makeDocSnapshot(`m-${i}`, ignored[i]),
    })
  }

  assert.equal(store.get('chats/room-ai-2')?.lastSeq, 3)
  assert.equal(enqueuedTasks.length, 0)
})

// 3. aiChatService (updateAiResponse & handleAiError)
nodeTest('integration: updateAiResponse saves final AI answer, updates recentMessages, and sends push', async () => {
  const {db, store} = createInMemoryFirestore({
    'chats/room-ai-3': {
      type: 'dm',
      members: ['user-ai-3', 'user-ai-4'],
      recentMessages: [{role: 'user', content: '질문'}],
    },
    'users/user-ai-3': {fcmTokens: ['token-ai-3']},
    'users/user-ai-4': {fcmTokens: ['token-ai-4']},
    'chats/room-ai-3/messages/ai-msg-3': {
      id: 'ai-msg-3',
      status: 'streaming',
      text: '생성 중...',
      createdAt: 1700000001000,
    },
  })
  const {messaging, sentMessages} = createMockMessaging()
  activeDb = db
  activeMessaging = messaging

  await updateAiResponse({
    chatId: 'room-ai-3',
    messageId: 'ai-msg-3',
    text: '김치찌개를 추천합니다.',
  })

  const msg = store.get('chats/room-ai-3/messages/ai-msg-3')
  const room = store.get('chats/room-ai-3')
  assert.equal(msg?.status, 'success')
  assert.equal(msg?.text, '김치찌개를 추천합니다.')
  assert.equal(room?.lastMessage?.text, '김치찌개를 추천합니다.')
  assert.equal(room?.recentMessages.length, 2)
  assert.equal(sentMessages.length, 1)
  assert.deepEqual(sentMessages[0].tokens, ['token-ai-3', 'token-ai-4'])
})

nodeTest('integration: handleAiError marks message as failed with fallback message', async () => {
  const {db, store} = createInMemoryFirestore({
    'chats/room-ai-err/messages/ai-msg-err': {
      id: 'ai-msg-err',
      status: 'streaming',
      text: '생성 중...',
    },
  })
  const {messaging} = createMockMessaging()
  activeDb = db
  activeMessaging = messaging

  await handleAiError({
    chatId: 'room-ai-err',
    messageId: 'ai-msg-err',
    error: new Error('timeout'),
  })

  const msg = store.get('chats/room-ai-err/messages/ai-msg-err')
  assert.equal(msg?.status, 'failed')
  assert.equal(msg?.error, 'timeout')
})

// 4. onAiStreamBackup
nodeTest('integration: onAiStreamBackup generates fallback reply when message is still streaming', async () => {
  const {db, store} = createInMemoryFirestore({
    'chats/room-backup-1': {
      type: 'dm',
      members: ['u-b1', 'u-b2'],
      recentMessages: [],
    },
    'users/u-b1': {fcmTokens: ['tok-b1']},
    'users/u-b2': {fcmTokens: ['tok-b2']},
    'chats/room-backup-1/messages/ai-b1': {
      id: 'ai-b1',
      status: 'streaming',
      prompt: '백업 질문',
      createdAt: 1700000002000,
    },
  })
  const {messaging, sentMessages} = createMockMessaging()
  activeDb = db
  activeMessaging = messaging
  nextOpenAiContent = '백업에서 생성한 답변'

  await onAiStreamBackup.run({
    data: {chatId: 'room-backup-1', messageId: 'ai-b1'},
  })

  assert.equal(openAiCalls.length, 1)
  assert.equal(store.get('chats/room-backup-1/messages/ai-b1')?.status, 'success')
  assert.equal(
    store.get('chats/room-backup-1/messages/ai-b1')?.text,
    '백업에서 생성한 답변',
  )
  assert.equal(sentMessages.length, 1)
})

nodeTest('integration: onAiStreamBackup skips when message is already terminal', async () => {
  const {db} = createInMemoryFirestore({
    'chats/room-backup-2/messages/ai-b2': {
      id: 'ai-b2',
      status: 'success',
      prompt: '이미 완료됨',
    },
  })
  const {messaging, sentMessages} = createMockMessaging()
  activeDb = db
  activeMessaging = messaging

  await onAiStreamBackup.run({
    data: {chatId: 'room-backup-2', messageId: 'ai-b2'},
  })

  assert.equal(openAiCalls.length, 0)
  assert.equal(sentMessages.length, 0)
})

// 5. onUserGroupIdUpdated (onUserUpdate)
nodeTest('integration: onUserGroupIdUpdated moves membership, updates memberCounts, and initializes missing group chat', async () => {
  const {db, store} = createInMemoryFirestore({
    'groups/g-prev': {memberCount: 3},
    'groups/g-next': {memberCount: 1},
    'users/u-move/chats/g-prev': {chatId: 'g-prev'},
  })
  const {messaging} = createMockMessaging()
  activeDb = db
  activeMessaging = messaging

  await onUserGroupIdUpdated.run({
    id: 'evt-user-group-1',
    params: {uid: 'u-move'},
    data: {
      before: makeDocSnapshot('u-move', {groupId: 'g-prev'}),
      after: makeDocSnapshot('u-move', {groupId: 'g-next'}),
    },
  })

  assert.equal(store.get('groups/g-prev')?.memberCount, 2)
  assert.equal(store.get('groups/g-next')?.memberCount, 2)
  assert.equal(store.get('groups/g-prev/members/u-move')?.isActive, false)
  assert.equal(store.get('groups/g-next/members/u-move')?.isActive, true)
  assert.equal(store.has('users/u-move/chats/g-prev'), false)
  assert.equal(store.get('chats/g-next')?.type, 'group')
})

nodeTest('integration: onUserGroupIdUpdated does nothing when groupId is unchanged', async () => {
  const {db, store} = createInMemoryFirestore({
    'groups/g-same': {memberCount: 4},
  })
  const {messaging} = createMockMessaging()
  activeDb = db
  activeMessaging = messaging

  await onUserGroupIdUpdated.run({
    id: 'evt-user-group-same',
    params: {uid: 'u-same'},
    data: {
      before: makeDocSnapshot('u-same', {groupId: 'g-same'}),
      after: makeDocSnapshot('u-same', {groupId: 'g-same'}),
    },
  })

  assert.equal(store.get('groups/g-same')?.memberCount, 4)
})

// 6. onUserApprove
nodeTest('integration: onUserApprove sends approval push only when accountStatus transitions to confirm', async () => {
  const {db} = createInMemoryFirestore()
  const {messaging, sentMessages} = createMockMessaging()
  activeDb = db
  activeMessaging = messaging

  // pending -> confirm (발송)
  await onUserApprove.run({
    id: 'evt-approve-1',
    params: {userId: 'u-approve-1'},
    data: {
      before: makeDocSnapshot('u-approve-1', {
        accountStatus: 'pending',
        fcmTokens: ['tok-approve-1'],
      }),
      after: makeDocSnapshot('u-approve-1', {
        accountStatus: 'confirm',
        fcmTokens: ['tok-approve-1'],
      }),
    },
  })

  // confirm -> confirm (무시)
  await onUserApprove.run({
    id: 'evt-approve-2',
    params: {userId: 'u-approve-1'},
    data: {
      before: makeDocSnapshot('u-approve-1', {
        accountStatus: 'confirm',
        fcmTokens: ['tok-approve-1'],
      }),
      after: makeDocSnapshot('u-approve-1', {
        accountStatus: 'confirm',
        fcmTokens: ['tok-approve-1'],
      }),
    },
  })

  assert.equal(sentMessages.length, 1)
  assert.deepEqual(sentMessages[0].tokens, ['tok-approve-1'])
  assert.equal(sentMessages[0].data.pushType, 'join_approve')
})

// 7. onAiStream (HTTP SSE)
nodeTest('integration: onAiStream streams chunks, persists final answer, and sends push', async () => {
  const {db, store} = createInMemoryFirestore({
    'chats/room-sse-1': {
      type: 'dm',
      members: ['user-stream-1', 'user-stream-2'],
      recentMessages: [],
    },
    'users/user-stream-1': {fcmTokens: ['tok-s1']},
    'users/user-stream-2': {fcmTokens: ['tok-s2']},
    'chats/room-sse-1/messages/ai-sse-1': {
      id: 'ai-sse-1',
      senderId: AI_BOT_ID,
      mentionerId: 'user-stream-1',
      status: 'streaming',
      prompt: '스트리밍 질문',
      createdAt: 1700000003000,
    },
  })
  const {messaging, sentMessages} = createMockMessaging()
  activeDb = db
  activeMessaging = messaging
  verifiedUid = 'user-stream-1'
  nextStreamChunks = ['안녕하세요 ', '팬디봇입니다.']

  const {req, res, writtenChunks} = createMockHttpPair({
    authorization: 'Bearer valid-token',
    body: {chatId: 'room-sse-1', messageId: 'ai-sse-1'},
  })

  await onAiStream(req, res)

  assert.equal(
    writtenChunks.some((c: string) => c.includes('안녕하세요 ')),
    true,
  )
  assert.equal(
    writtenChunks.some((c: string) => c.includes('[DONE]')),
    true,
  )
  assert.equal(
    store.get('chats/room-sse-1/messages/ai-sse-1')?.status,
    'success',
  )
  assert.equal(
    store.get('chats/room-sse-1/messages/ai-sse-1')?.text,
    '안녕하세요 팬디봇입니다.',
  )
  assert.equal(sentMessages.length, 1)
})

nodeTest('integration: onAiStream rejects non-mentioner and already completed messages without calling OpenAI', async () => {
  const {db} = createInMemoryFirestore({
    'chats/room-sse-2': {
      type: 'dm',
      members: ['user-stream-1', 'user-stream-2'],
    },
    'chats/room-sse-2/messages/ai-sse-2': {
      id: 'ai-sse-2',
      senderId: AI_BOT_ID,
      mentionerId: 'user-stream-1',
      status: 'streaming',
      prompt: '권한 테스트',
    },
    'chats/room-sse-2/messages/ai-sse-done': {
      id: 'ai-sse-done',
      senderId: AI_BOT_ID,
      mentionerId: 'user-stream-1',
      status: 'success',
      prompt: '완료된 메시지',
    },
  })
  const {messaging} = createMockMessaging()
  activeDb = db
  activeMessaging = messaging

  // 다른 유저가 호출
  verifiedUid = 'user-stream-2'
  const pair1 = createMockHttpPair({
    authorization: 'Bearer valid-token',
    body: {chatId: 'room-sse-2', messageId: 'ai-sse-2'},
  })
  await onAiStream(pair1.req, pair1.res)
  assert.equal(
    pair1.writtenChunks.some((c: string) => c.includes('질문자만')),
    true,
  )

  // 이미 success인 메시지 호출
  verifiedUid = 'user-stream-1'
  const pair2 = createMockHttpPair({
    authorization: 'Bearer valid-token',
    body: {chatId: 'room-sse-2', messageId: 'ai-sse-done'},
  })
  await onAiStream(pair2.req, pair2.res)
  assert.equal(
    pair2.writtenChunks.some((c: string) => c.includes('already completed')),
    true,
  )

  assert.equal(openAiCalls.length, 0)
})

// 8. Phase 1 멱등성(At-least-once delivery & 경합) 통합 테스트
nodeTest('integration(idempotency): sendNewMessageNotification sends push only once for duplicate event.id', async () => {
  const {db} = createInMemoryFirestore({
    'chats/room-push-dup': {
      type: 'dm',
      members: ['sender-dup', 'receiver-dup'],
      lastSeq: 1,
    },
    'users/receiver-dup': {
      fcmTokens: ['token-dup-1'],
    },
  })
  const {messaging, sentMessages} = createMockMessaging()
  activeDb = db
  activeMessaging = messaging

  const event = {
    id: 'evt-push-dup-1',
    params: {chatId: 'room-push-dup', messageId: 'msg-dup-1'},
    data: makeDocSnapshot('msg-dup-1', {
      senderId: 'sender-dup',
      senderName: '테스터',
      text: '중복 전송 테스트',
      type: 'text',
      seq: 1,
      createdAt: 1700000010000,
    }),
  }

  await sendNewMessageNotification.run(event)
  await sendNewMessageNotification.run(event)

  assert.equal(sentMessages.length, 1)
})

nodeTest('integration(idempotency): onAiMention creates deterministic ai message and increments lastSeq only once on duplicate delivery', async () => {
  const {db, store} = createInMemoryFirestore({
    'chats/room-ai-dup': {
      type: 'dm',
      members: ['user-dup-1', 'user-dup-2'],
      lastSeq: 20,
    },
  })
  const {messaging} = createMockMessaging()
  activeDb = db
  activeMessaging = messaging

  const event = {
    id: 'evt-ai-dup-1',
    params: {chatId: 'room-ai-dup', messageId: 'msg-mention-dup'},
    data: makeDocSnapshot('msg-mention-dup', {
      senderId: 'user-dup-1',
      text: '@팬디 중복 테스트',
      seq: 20,
    }),
  }

  await onAiMention.run(event)
  await onAiMention.run(event)

  assert.equal(store.get('chats/room-ai-dup')?.lastSeq, 21)
  assert.equal(enqueuedTasks.length, 1)
  assert.equal(enqueuedTasks[0].payload.messageId, 'ai_msg-mention-dup')
  assert.ok(store.get('chats/room-ai-dup/messages/ai_msg-mention-dup'))
})

nodeTest('integration(idempotency): updateAiResponse blocks overwrite and duplicate push when called twice', async () => {
  const {db, store} = createInMemoryFirestore({
    'chats/room-ai-race': {
      type: 'dm',
      members: ['u-race-1', 'u-race-2'],
      recentMessages: [],
    },
    'users/u-race-1': {fcmTokens: ['tok-race-1']},
    'users/u-race-2': {fcmTokens: ['tok-race-2']},
    'chats/room-ai-race/messages/ai_race-1': {
      id: 'ai_race-1',
      status: 'streaming',
      text: '생성 중...',
      createdAt: 1700000020000,
    },
  })
  const {messaging, sentMessages} = createMockMessaging()
  activeDb = db
  activeMessaging = messaging

  const first = await updateAiResponse({
    chatId: 'room-ai-race',
    messageId: 'ai_race-1',
    text: '스트림 최종 응답',
  })
  const second = await updateAiResponse({
    chatId: 'room-ai-race',
    messageId: 'ai_race-1',
    text: '백업 덮어쓰기 응답',
  })

  assert.deepEqual(first, {updated: true})
  assert.deepEqual(second, {updated: false})
  assert.equal(
    store.get('chats/room-ai-race/messages/ai_race-1')?.text,
    '스트림 최종 응답',
  )
  assert.equal(store.get('chats/room-ai-race')?.recentMessages.length, 1)
  assert.equal(sentMessages.length, 1)
})

// 9. Phase 2 멱등성(유저/그룹 트리거) 통합 테스트
nodeTest('integration(idempotency): onUserGroupIdUpdated adjusts memberCount only once for duplicate event.id', async () => {
  const {db, store} = createInMemoryFirestore({
    'groups/g-dup-old': {memberCount: 10},
    'groups/g-dup-new': {memberCount: 3},
    'users/u-dup-move/chats/g-dup-old': {chatId: 'g-dup-old'},
  })
  const {messaging} = createMockMessaging()
  activeDb = db
  activeMessaging = messaging

  const event = {
    id: 'evt-user-group-dup-1',
    params: {uid: 'u-dup-move'},
    data: {
      before: makeDocSnapshot('u-dup-move', {groupId: 'g-dup-old'}),
      after: makeDocSnapshot('u-dup-move', {groupId: 'g-dup-new'}),
    },
  }

  await onUserGroupIdUpdated.run(event)
  await onUserGroupIdUpdated.run(event)

  assert.equal(store.get('groups/g-dup-old')?.memberCount, 9)
  assert.equal(store.get('groups/g-dup-new')?.memberCount, 4)
})

nodeTest('integration(idempotency): onUserApprove sends approval push only once for duplicate event.id', async () => {
  const {db} = createInMemoryFirestore()
  const {messaging, sentMessages} = createMockMessaging()
  activeDb = db
  activeMessaging = messaging

  const event = {
    id: 'evt-approve-dup-1',
    params: {userId: 'u-approve-dup'},
    data: {
      before: makeDocSnapshot('u-approve-dup', {
        accountStatus: 'pending',
        fcmTokens: ['tok-approve-dup'],
      }),
      after: makeDocSnapshot('u-approve-dup', {
        accountStatus: 'confirm',
        fcmTokens: ['tok-approve-dup'],
      }),
    },
  }

  await onUserApprove.run(event)
  await onUserApprove.run(event)

  assert.equal(sentMessages.length, 1)
})

nodeTest('integration(regression): onAiMention backup enqueue failure keeps streaming status so onAiStream can still complete', async () => {
  const {db, store} = createInMemoryFirestore({
    'chats/room-task-fail': {
      type: 'dm',
      members: ['user-stream-1', 'user-stream-2'],
      lastSeq: 1,
      recentMessages: [],
    },
    'users/user-stream-1': {fcmTokens: ['tok-tf-1']},
    'users/user-stream-2': {fcmTokens: ['tok-tf-2']},
  })
  const {messaging, sentMessages} = createMockMessaging()
  activeDb = db
  activeMessaging = messaging
  failNextTaskEnqueue = true

  await onAiMention.run({
    id: 'evt-task-fail-1',
    params: {chatId: 'room-task-fail', messageId: 'msg-tf-1'},
    data: makeDocSnapshot('msg-tf-1', {
      senderId: 'user-stream-1',
      text: '@팬디 백업 실패 복구 테스트',
      seq: 1,
    }),
  })

  // 백업 태스크 예약이 실패해도 주 경로(streaming)를 failed로 덮어쓰지 않아야 함
  assert.equal(
    store.get('chats/room-task-fail/messages/ai_msg-tf-1')?.status,
    'streaming',
  )

  const res = await updateAiResponse({
    chatId: 'room-task-fail',
    messageId: 'ai_msg-tf-1',
    text: '주 SSE 경로 정상 완료',
  })

  assert.deepEqual(res, {updated: true})
  assert.equal(
    store.get('chats/room-task-fail/messages/ai_msg-tf-1')?.status,
    'success',
  )
  assert.equal(sentMessages.length, 1)
})

nodeTest('integration(regression): failed status from one path does not block subsequent success recovery from another path', async () => {
  const {db, store} = createInMemoryFirestore({
    'chats/room-recover': {
      type: 'dm',
      members: ['u-rec-1', 'u-rec-2'],
      recentMessages: [],
    },
    'users/u-rec-1': {fcmTokens: ['tok-rec-1']},
    'users/u-rec-2': {fcmTokens: ['tok-rec-2']},
    'chats/room-recover/messages/ai_recover-1': {
      id: 'ai_recover-1',
      status: 'streaming',
      text: '생성 중...',
      createdAt: 1700000030000,
    },
  })
  const {messaging, sentMessages} = createMockMessaging()
  activeDb = db
  activeMessaging = messaging

  // 한 경로(예: 백업)가 먼저 실패해 failed 마킹
  await handleAiError({
    chatId: 'room-recover',
    messageId: 'ai_recover-1',
    error: new Error('backup failed'),
  })
  assert.equal(
    store.get('chats/room-recover/messages/ai_recover-1')?.status,
    'failed',
  )

  // 진행 중이던 다른 경로(예: 주 SSE)가 정상 완료 -> 복구 성공 + 푸시 1회
  const first = await updateAiResponse({
    chatId: 'room-recover',
    messageId: 'ai_recover-1',
    text: '정상 복구된 답변',
  })
  // 복구 이후 중복 성공 호출 -> 차단
  const second = await updateAiResponse({
    chatId: 'room-recover',
    messageId: 'ai_recover-1',
    text: '중복 덮어쓰기 답변',
  })

  assert.deepEqual(first, {updated: true})
  assert.deepEqual(second, {updated: false})
  const msg = store.get('chats/room-recover/messages/ai_recover-1')
  assert.equal(msg?.status, 'success')
  assert.equal(msg?.text, '정상 복구된 답변')
  assert.equal('error' in (msg || {}), false)
  assert.equal(sentMessages.length, 1)
})


// 리팩토링 전 src에서 먼저 실행하는 메시지 알림 계약입니다.
nodeTest('contract: message trigger registration remains unchanged', () => {
  const endpoint = sendNewMessageNotification.__endpoint
  assert.equal(endpoint.platform, 'gcfv2')
  assert.deepEqual(endpoint.region, ['asia-northeast3'])
  assert.equal(endpoint.eventTrigger.eventType, 'google.cloud.firestore.document.v1.created')
  assert.equal(endpoint.eventTrigger.eventFilterPathPatterns.document, 'chats/{chatId}/messages/{messageId}')
})

nodeTest('contract: ignored messages do not claim an event or send push', async () => {
  const {db, store} = createInMemoryFirestore()
  activeDb = db
  const {messaging, sentMessages} = createMockMessaging()
  activeMessaging = messaging
  const messages = [undefined, {}, {senderId: 'u', skipPush: true},
    {senderId: 'u', text: '팬디봇이 입력 중입니다...'},
    {senderId: 'u', text: '@팬디 질문'}]
  for (let i = 0; i < messages.length; i++) {
    await sendNewMessageNotification.run({
      id: 'ignored-' + i,
      params: {chatId: 'contract-ignored', messageId: 'm-' + i},
      data: messages[i] ? makeDocSnapshot('m-' + i, messages[i]) : undefined,
    })
  }
  assert.equal(store.size, 0)
  assert.equal(sentMessages.length, 0)
})

nodeTest('contract: group photo notification preserves complete data and platform payloads', async () => {
  const {db} = createInMemoryFirestore({
    'chats/contract-group': {type: 'group', name: '우리 방', image: 'room.jpg',
      members: ['contract-sender', 'contract-receiver'], lastSeq: 99},
    'users/contract-receiver': {fcmTokens: ['contract-token']},
  })
  activeDb = db
  const {messaging, sentMessages} = createMockMessaging()
  activeMessaging = messaging
  await sendNewMessageNotification.run({
    id: 'contract-photo-event',
    params: {chatId: 'contract-group', messageId: 'ignored-param-id'},
    data: makeDocSnapshot('contract-photo', {
      senderId: 'contract-sender', senderName: '보낸 사람', senderPicURL: 'profile.jpg',
      text: '설명', imageUrl: 'photo.jpg', type: 'image', createdAt: 1700000000000, seq: 7,
    }),
  })
  assert.equal(sentMessages.length, 1)
  assert.deepEqual(sentMessages[0], {
    tokens: ['contract-token'],
    notification: {title: '우리 방', body: '보낸 사람\n사진을 보냈습니다.', imageUrl: 'photo.jpg'},
    android: {notification: {tag: 'chat_contract-group'}, priority: 'high'},
    apns: {headers: {'apns-priority': '10'}, payload: {aps: {
      alert: {title: '우리 방', body: '보낸 사람\n사진을 보냈습니다.'},
      sound: 'default', 'thread-id': 'chat_contract-group',
    }}},
    data: {
      id: 'contract-photo', chatId: 'contract-group', text: '설명', type: 'image',
      senderId: 'contract-sender', senderName: '보낸 사람', senderPicURL: 'profile.jpg',
      imageUrl: 'photo.jpg', createdAt: '1700000000000', pushType: 'chat', chatType: 'group',
      roomName: '우리 방', roomImage: 'room.jpg', lastSeq: '7',
    },
  })
})

nodeTest('contract: missing event.id uses snapshot id and suppresses duplicate delivery', async () => {
  const {db, store} = createInMemoryFirestore({
    'chats/contract-fallback': {type: 'dm', members: ['fallback-sender', 'fallback-receiver'], lastSeq: 8},
    'users/fallback-receiver': {fcmTokens: ['fallback-token']},
  })
  activeDb = db
  const {messaging, sentMessages} = createMockMessaging()
  activeMessaging = messaging
  const event = {params: {chatId: 'contract-fallback', messageId: 'different-id'},
    data: makeDocSnapshot('snapshot-id', {senderId: 'fallback-sender', createdAt: 123})}
  await sendNewMessageNotification.run(event)
  await sendNewMessageNotification.run(event)
  assert.equal(sentMessages.length, 1)
  assert.equal(sentMessages[0].data.id, 'snapshot-id')
  assert.equal(sentMessages[0].data.text, '')
  assert.equal(sentMessages[0].notification.title, '새 메시지')
  assert.equal(sentMessages[0].notification.body, '내용 없음')
  assert.equal(sentMessages[0].data.lastSeq, '8')
  assert.equal(store.has('_functionEvents/sendNewMessageNotification_contract-fallback_snapshot-id'), true)
})

nodeTest('contract: claimed event remains claimed after FCM transport failure', async () => {
  const {db, store} = createInMemoryFirestore({
    'chats/contract-fcm-fail': {type: 'dm', members: ['failure-sender', 'failure-receiver']},
    'users/failure-receiver': {fcmTokens: ['failure-token']},
  })
  activeDb = db
  let attempts = 0
  activeMessaging = {sendEachForMulticast: async () => {attempts++; throw new Error('FCM unavailable')}}
  const event = {id: 'contract-fcm-fail', params: {chatId: 'contract-fcm-fail', messageId: 'm'},
    data: makeDocSnapshot('m', {senderId: 'failure-sender', text: '실패 테스트', createdAt: 123})}
  await sendNewMessageNotification.run(event)
  await sendNewMessageNotification.run(event)
  assert.equal(attempts, 1)
  assert.equal(store.has('_functionEvents/sendNewMessageNotification_contract-fcm-fail'), true)
})
