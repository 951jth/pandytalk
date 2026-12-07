import * as logger from 'firebase-functions/logger'
import {FieldValue, Timestamp} from 'firebase-admin/firestore'
import {AI_BOT_ID, AI_BOT_NAME} from '../constants/ai'
import {db, messaging} from '../core/firebase'
import {
  buildAiInitialMessagePayload,
  createFirestoreChatRepository,
} from '../repositories/chatRepository'
import {sendPushToChatMembers} from '../utils/fcm'

const chatRepository = createFirestoreChatRepository(db)

/**
 * AI의 초기 "입력 중" 메시지 객체를 생성합니다.
 */
export function createAiInitialMessage(params: {
  id: string
  prompt: string
  mentionerId: string
  seq: number
  imageUrl?: string
  imageUrls?: string[]
}) {
  return buildAiInitialMessagePayload(params)
}

/**
 * AI 응답 완료 후 Firestore를 업데이트하고 푸시 알림을 전송합니다.
 * 트랜잭션 내부에서 현재 status를 재검증하여 이미 완료/실패된 메시지의 덮어쓰기와 중복 푸시를 차단합니다.
 */
export async function updateAiResponse(params: {
  chatId: string
  messageId: string
  text: string
  createdAt?: number | Timestamp | FieldValue
}): Promise<{updated: boolean}> {
  const {chatId, messageId, text, createdAt} = params

  try {
    const result = await chatRepository.completeAiMessage({
      chatId,
      messageId,
      text,
      createdAt,
    })

    if (!result.updated) {
      logger.info(
        `ℹ️ [aiChatService] AI response update skipped (${result.reason}): ${messageId}`,
      )
      return {updated: false}
    }

    await sendPushToChatMembers(db, messaging, chatId, {
      id: messageId,
      chatId,
      text,
      type: 'ai_text',
      senderId: AI_BOT_ID,
      senderName: AI_BOT_NAME,
      createdAt: Date.now(),
    })

    logger.info(
      `[aiChatService] Successfully updated AI response: ${messageId}`,
    )
    return {updated: true}
  } catch (err) {
    logger.error(
      `[aiChatService] Failed to update AI response: ${messageId}`,
      err,
    )
    throw err
  }
}

/**
 * AI 응답 생성 중 에러 발생 시 상태를 'failed'로 변경합니다.
 * 이미 'success'로 완료된 메시지는 덮어쓰지 않습니다.
 */
export async function handleAiError(params: {
  chatId: string
  messageId: string
  error?: unknown
}) {
  const {chatId, messageId, error} = params
  logger.error(`[aiChatService] AI Error Handled for ${messageId}:`, error)

  try {
    const updated = await chatRepository.markAiMessageFailed({
      chatId,
      messageId,
      error,
    })
    if (!updated) {
      logger.info(
        `ℹ️ [aiChatService] Skip marking failed (already succeeded or missing): ${messageId}`,
      )
    }
  } catch (err) {
    logger.error('[aiChatService] Critical failure in handleAiError:', err)
  }
}
