const assert = require('node:assert/strict')
const {test: nodeTest} = require('node:test')

const {
  buildIdempotencyDocId,
  claimEventInTransaction,
  claimEventOnce,
  isAlreadyExistsError,
} = require('../src/utils/idempotency')
const {
  buildAiMessageId,
  createFirestoreChatRepository,
} = require('../src/repositories/chatRepository')
const {
  createFirestoreUserRepository,
} = require('../src/repositories/userRepository')
const {createInMemoryFirestore} = require('./helpers/inMemoryFirestore.ts')

nodeTest('buildIdempotencyDocId sanitizes slashes and rejects empty values', () => {
  assert.equal(
    buildIdempotencyDocId('sendNewMessage', 'evt/123:abc'),
    'sendNewMessage_evt_123_abc',
  )
  assert.throws(() => buildIdempotencyDocId('', 'evt1'))
  assert.throws(() => buildIdempotencyDocId('scope', '   '))
})

nodeTest('isAlreadyExistsError detects Firestore ALREADY_EXISTS variants only', () => {
  assert.equal(isAlreadyExistsError({code: 6}), true)
  assert.equal(isAlreadyExistsError({code: 'already-exists'}), true)
  assert.equal(isAlreadyExistsError({code: 'ALREADY_EXISTS'}), true)
  assert.equal(
    isAlreadyExistsError(new Error('6 ALREADY_EXISTS: Document already exists')),
    true,
  )
  assert.equal(isAlreadyExistsError({code: 14, message: 'UNAVAILABLE'}), false)
  assert.equal(isAlreadyExistsError(null), false)
})

nodeTest('claimEventOnce succeeds once and skips duplicate deliveries', async () => {
  const {db, store} = createInMemoryFirestore()

  const first = await claimEventOnce(db, {
    scope: 'sendNewMessageNotification',
    key: 'event-1',
  })
  const second = await claimEventOnce(db, {
    scope: 'sendNewMessageNotification',
    key: 'event-1',
  })

  assert.equal(first, true)
  assert.equal(second, false)
  assert.equal(
    store.has('_functionEvents/sendNewMessageNotification_event-1'),
    true,
  )
})

nodeTest('claimEventOnce rethrows unexpected non-duplicate errors', async () => {
  const failingDb = {
    doc: () => ({
      create: async () => {
        const err: Error & {code?: number} = new Error('UNAVAILABLE')
        err.code = 14
        throw err
      },
    }),
  } as any

  await assert.rejects(
    () => claimEventOnce(failingDb, {scope: 'test', key: 'evt-err'}),
    /UNAVAILABLE/,
  )
})

nodeTest('claimEventInTransaction skips when key already exists', async () => {
  const {db} = createInMemoryFirestore()

  const first = await db.runTransaction(async (tx: any) =>
    claimEventInTransaction(tx, db, {scope: 'txTest', key: 'evt-1'}),
  )
  const second = await db.runTransaction(async (tx: any) =>
    claimEventInTransaction(tx, db, {scope: 'txTest', key: 'evt-1'}),
  )

  assert.equal(first, true)
  assert.equal(second, false)
})

nodeTest('chatRepository.reserveAiMessage creates deterministic message once and avoids duplicate lastSeq increment', async () => {
  const {db, store} = createInMemoryFirestore({
    'chats/room-1': {lastSeq: 10, members: ['u1', 'u2']},
  })
  const chatRepo = createFirestoreChatRepository(db)

  const first = await chatRepo.reserveAiMessage({
    chatId: 'room-1',
    sourceMessageId: 'msg-100',
    prompt: '안녕 팬디',
    mentionerId: 'u1',
  })
  const second = await chatRepo.reserveAiMessage({
    chatId: 'room-1',
    sourceMessageId: 'msg-100',
    prompt: '안녕 팬디',
    mentionerId: 'u1',
  })

  assert.equal(first.created, true)
  assert.equal(first.messageId, buildAiMessageId('msg-100'))
  assert.equal(first.seq, 11)

  assert.equal(second.created, false)
  assert.equal(second.messageId, 'ai_msg-100')
  assert.equal(second.seq, 11)
  assert.equal(store.get('chats/room-1')?.lastSeq, 11)
})

nodeTest('chatRepository.completeAiMessage updates streaming message once and blocks terminal overwrite', async () => {
  const {db, store} = createInMemoryFirestore({
    'chats/room-1': {lastSeq: 11, recentMessages: []},
    'chats/room-1/messages/ai_msg-100': {
      id: 'ai_msg-100',
      status: 'streaming',
      text: '생성 중...',
      createdAt: 1000,
    },
  })
  const chatRepo = createFirestoreChatRepository(db)

  const first = await chatRepo.completeAiMessage({
    chatId: 'room-1',
    messageId: 'ai_msg-100',
    text: '첫 번째 답변',
  })
  const second = await chatRepo.completeAiMessage({
    chatId: 'room-1',
    messageId: 'ai_msg-100',
    text: '백업 덮어쓰기 답변',
  })

  assert.deepEqual(first, {updated: true})
  assert.deepEqual(second, {
    updated: false,
    reason: 'already_succeeded',
    existingStatus: 'success',
  })
  assert.equal(
    store.get('chats/room-1/messages/ai_msg-100')?.text,
    '첫 번째 답변',
  )
  assert.equal(store.get('chats/room-1')?.recentMessages.length, 1)
})

nodeTest('chatRepository.completeAiMessage allows recovery from failed to success and clears error field', async () => {
  const {db, store} = createInMemoryFirestore({
    'chats/room-rec': {lastSeq: 5, recentMessages: []},
    'chats/room-rec/messages/ai_msg-rec': {
      id: 'ai_msg-rec',
      status: 'failed',
      text: '오류 메시지',
      error: 'backup transient failure',
      createdAt: 1000,
    },
  })
  const chatRepo = createFirestoreChatRepository(db)

  const recovered = await chatRepo.completeAiMessage({
    chatId: 'room-rec',
    messageId: 'ai_msg-rec',
    text: '주 SSE 복구 답변',
  })
  const duplicate = await chatRepo.completeAiMessage({
    chatId: 'room-rec',
    messageId: 'ai_msg-rec',
    text: '뒤늦은 중복 답변',
  })

  assert.deepEqual(recovered, {updated: true})
  assert.deepEqual(duplicate, {
    updated: false,
    reason: 'already_succeeded',
    existingStatus: 'success',
  })
  const msg = store.get('chats/room-rec/messages/ai_msg-rec')
  assert.equal(msg?.status, 'success')
  assert.equal(msg?.text, '주 SSE 복구 답변')
  assert.equal('error' in (msg || {}), false)
})

nodeTest('chatRepository.markAiMessageFailed does not overwrite terminal (success/failed) message', async () => {
  const {db, store} = createInMemoryFirestore({
    'chats/room-1/messages/ai_msg-200': {
      id: 'ai_msg-200',
      status: 'success',
      text: '완료된 답변',
    },
    'chats/room-1/messages/ai_msg-201': {
      id: 'ai_msg-201',
      status: 'failed',
      error: 'original error',
    },
  })
  const chatRepo = createFirestoreChatRepository(db)

  const updatedSuccess = await chatRepo.markAiMessageFailed({
    chatId: 'room-1',
    messageId: 'ai_msg-200',
    error: new Error('late failure'),
  })
  const updatedFailed = await chatRepo.markAiMessageFailed({
    chatId: 'room-1',
    messageId: 'ai_msg-201',
    error: new Error('secondary error'),
  })

  assert.equal(updatedSuccess, false)
  assert.equal(updatedFailed, false)
  assert.equal(store.get('chats/room-1/messages/ai_msg-200')?.status, 'success')
  assert.equal(
    store.get('chats/room-1/messages/ai_msg-201')?.error,
    'original error',
  )
})

nodeTest('userRepository.applyUserGroupChange updates memberCount once per eventId', async () => {
  const {db, store} = createInMemoryFirestore({
    'groups/g-old': {memberCount: 5},
    'groups/g-new': {memberCount: 2},
    'users/u1/chats/g-old': {chatId: 'g-old'},
  })
  const userRepo = createFirestoreUserRepository(db)

  const first = await userRepo.applyUserGroupChange({
    eventId: 'evt-group-1',
    uid: 'u1',
    prevGroupId: 'g-old',
    nextGroupId: 'g-new',
  })
  const second = await userRepo.applyUserGroupChange({
    eventId: 'evt-group-1',
    uid: 'u1',
    prevGroupId: 'g-old',
    nextGroupId: 'g-new',
  })

  assert.deepEqual(first, {applied: true})
  assert.deepEqual(second, {applied: false})
  assert.equal(store.get('groups/g-old')?.memberCount, 4)
  assert.equal(store.get('groups/g-new')?.memberCount, 3)
  assert.equal(store.has('users/u1/chats/g-old'), false)
})
