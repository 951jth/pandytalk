import * as logger from 'firebase-functions/logger'
import {onDocumentCreated} from 'firebase-functions/v2/firestore'
import {performance} from 'perf_hooks'
import {db, messaging} from '../../core/firebase'
import {
  handleMessageNotification,
  type MessageNotificationDeps,
} from '../../services/messageNotificationService'
import {sendPushToChatMembers} from '../../utils/fcm'
import {claimEventOnce} from '../../utils/idempotency'

// 기존 adapter를 연결하고, 업무 판단은 service에 모읍니다.
const notificationDeps: MessageNotificationDeps = {
  claimEvent: params => claimEventOnce(db, params),
  sendPush: (chatId, message) =>
    sendPushToChatMembers(db, messaging, chatId, message),
}

export const sendNewMessageNotification = onDocumentCreated(
  {
    region: 'asia-northeast3',
    document: 'chats/{chatId}/messages/{messageId}',
  },
  async event => {
    const startTime = performance.now()

    try {
      const message = event.data?.data()
      const chatId = event.params.chatId as string
      const result = await handleMessageNotification({
        eventId: event.id,
        chatId,
        messageId: event.data?.id,
        message,
      }, notificationDeps)

      switch (result.status) {
        case 'missing_message':
          logger.info('⚠️ message or chatId 누락')
          return
        case 'missing_sender':
          return
        case 'skipped':
          logger.info(`ℹ️ 푸시 생략 (skipPush/시스템/AI멘션): ${chatId}`)
          return
        case 'duplicate':
          logger.info(
            `ℹ️ 중복 푸시 이벤트 스킵: chatId=${chatId}, eventKey=${result.eventKey}`,
          )
          return
        case 'sent':
          logger.info('🚀 Push Notification Triggered', {
            chatId,
            total_ms: performance.now() - startTime,
          })
      }
    } catch (e) {
      logger.error('푸시 오류', e as Error)
    }
  },
)
