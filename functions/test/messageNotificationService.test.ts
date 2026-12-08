import assert from 'node:assert/strict'
import {test} from 'node:test'
import {
  handleMessageNotification,
  type MessageNotificationDeps,
  type MessageNotificationInput,
} from '../src/services/messageNotificationService'

const input: MessageNotificationInput = {
  eventId: 'event-1',
  chatId: 'room-1',
  messageId: 'message-1',
  message: {senderId: 'sender-1'},
}

const noEffects: MessageNotificationDeps = {
  claimEvent: async () => {throw new Error('선점하면 안 되는 경로')},
  sendPush: async () => {throw new Error('발송하면 안 되는 경로')},
}

for (const [name, override, expected] of [
  ['missing snapshot', {message: undefined}, 'missing_message'],
  ['missing chat', {chatId: undefined}, 'missing_message'],
  ['missing sender', {message: {}}, 'missing_sender'],
  ['skipPush', {message: {senderId: 's', skipPush: true}}, 'skipped'],
  ['system text', {message: {senderId: 's', text: '팬디봇이 입력 중입니다...'}}, 'skipped'],
  ['mention', {message: {senderId: 's', text: '질문 @팬디'}}, 'skipped'],
] as const) {
  test(`notification: ${name} has no side effects`, async () => {
    assert.deepEqual(await handleMessageNotification({...input, ...override}, noEffects), {status: expected})
  })
}

test('notification: claim precedes send and payload defaults retain undefined fields', async () => {
  const calls: unknown[] = []
  const result = await handleMessageNotification(input, {
    claimEvent: async key => {calls.push(key); return true},
    sendPush: async (chatId, payload) => {calls.push({chatId, payload})},
  })
  assert.deepEqual(result, {status: 'sent'})
  assert.deepEqual(calls, [
    {scope: 'sendNewMessageNotification', key: 'event-1'},
    {chatId: 'room-1', payload: {
      id: 'message-1', chatId: 'room-1', text: '', type: '', senderId: 'sender-1',
      senderName: '', senderPicURL: '', imageUrl: '', createdAt: undefined, seq: undefined,
    }},
  ])
})

test('notification: duplicate event never calls push and returns the fallback key', async () => {
  const result = await handleMessageNotification({...input, eventId: undefined}, {
    ...noEffects,
    claimEvent: async key => {
      assert.deepEqual(key, {scope: 'sendNewMessageNotification', key: 'room-1_message-1'})
      return false
    },
  })
  assert.deepEqual(result, {status: 'duplicate', eventKey: 'room-1_message-1'})
})

test('notification: claim failure propagates without sending', async () => {
  const failure = new Error('Firestore unavailable')
  await assert.rejects(handleMessageNotification(input, {
    ...noEffects, claimEvent: async () => {throw failure},
  }), error => error === failure)
})

test('notification: push adapter failure propagates to the trigger error boundary', async () => {
  const failure = new Error('push unavailable')
  await assert.rejects(handleMessageNotification(input, {
    claimEvent: async () => true,
    sendPush: async () => {throw failure},
  }), error => error === failure)
})

test('notification: source loader uses src and unexpected network access is blocked', () => {
  assert.equal(require.resolve('../src/services/messageNotificationService').endsWith('.ts'), true)
  assert.equal(Object.keys(require.cache).some(filename => /[\\/]functions[\\/]lib[\\/]/.test(filename)), false)
  assert.throws(() => require('node:net').connect(443, 'example.com'), /실제 네트워크 접근/)
})
