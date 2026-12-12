import {FieldValue, Firestore, Timestamp} from 'firebase-admin/firestore'
import {
  AI_BOT_ID,
  AI_BOT_NAME,
  AI_RESPONSE_EXPIRATION_MS,
} from '../constants/ai'
import type {AiRecentMessage, ChatMessageStatus} from '../types/chat'
import {toAiRecentMessages, toErrorMessage} from '../utils/aiUtils'

export interface ReserveAiMessageParams {
  chatId: string
  sourceMessageId: string
  prompt: string
  mentionerId: string
  fallbackSeq?: number
  imageUrl?: string | null
  imageUrls?: string[]
}

export interface ReserveAiMessageResult {
  created: boolean
  messageId: string
  seq: number
}

export interface CompleteAiMessageParams {
  chatId: string
  messageId: string
  text: string
  createdAt?: number | Timestamp | FieldValue
}

export interface CompleteAiMessageResult {
  updated: boolean
  reason?: 'not_found' | 'already_succeeded'
  existingStatus?: ChatMessageStatus
}

export interface MarkAiMessageFailedParams {
  chatId: string
  messageId: string
  error?: unknown
}

export interface ChatRepository {
  reserveAiMessage(
    params: ReserveAiMessageParams,
  ): Promise<ReserveAiMessageResult>
  completeAiMessage(
    params: CompleteAiMessageParams,
  ): Promise<CompleteAiMessageResult>
  markAiMessageFailed(params: MarkAiMessageFailedParams): Promise<boolean>
}

export const buildAiMessageId = (sourceMessageId: string): string => {
  const trimmed = sourceMessageId.trim()
  if (!trimmed) {
    throw new Error('[chatRepository] sourceMessageId must be non-empty')
  }
  const safeId = trimmed.replace(/[^a-zA-Z0-9_-]/g, '_')
  return `ai_${safeId}`
}

export const buildAiInitialMessagePayload = (params: {
  id: string
  prompt: string
  mentionerId: string
  seq: number
  imageUrl?: string | null
  imageUrls?: string[]
}) => {
  const aiResponseExpiresAt = Timestamp.fromMillis(
    Timestamp.now().toMillis() + AI_RESPONSE_EXPIRATION_MS,
  )

  return {
    id: params.id,
    text: '팬디봇이 답변을 생성 중입니다...',
    prompt: params.prompt,
    mentionerId: params.mentionerId,
    imageUrl: params.imageUrl ?? null,
    imageUrls: params.imageUrls || [],
    type: 'ai_text' as const,
    senderId: AI_BOT_ID,
    senderName: AI_BOT_NAME,
    seq: params.seq,
    createdAt: FieldValue.serverTimestamp(),
    status: 'streaming' as const,
    aiResponseExpiresAt,
    skipPush: true,
  }
}

export const createFirestoreChatRepository = (
  db: Pick<Firestore, 'doc' | 'runTransaction'>,
): ChatRepository => ({
  async reserveAiMessage(
    params: ReserveAiMessageParams,
  ): Promise<ReserveAiMessageResult> {
    const aiMessageId = buildAiMessageId(params.sourceMessageId)
    const roomRef = db.doc(`chats/${params.chatId}`)
    const aiMessageRef = db.doc(`chats/${params.chatId}/messages/${aiMessageId}`)

    return db.runTransaction(async tx => {
      const [roomSnap, existingAiSnap] = await Promise.all([
        tx.get(roomRef),
        tx.get(aiMessageRef),
      ])

      if (!roomSnap.exists) {
        throw new Error('채팅방이 존재하지 않습니다.')
      }

      if (existingAiSnap.exists) {
        const existingData = existingAiSnap.data()
        return {
          created: false,
          messageId: aiMessageId,
          seq: Number(existingData?.seq ?? 0),
        }
      }

      const roomData = roomSnap.data()
      const newSeq =
        Number(roomData?.lastSeq || params.fallbackSeq || 0) + 1

      const initialMessage = buildAiInitialMessagePayload({
        id: aiMessageId,
        prompt: params.prompt,
        mentionerId: params.mentionerId,
        seq: newSeq,
        imageUrl: params.imageUrl ?? null,
        imageUrls: params.imageUrls || [],
      })

      tx.set(aiMessageRef, initialMessage)
      tx.update(roomRef, {
        lastSeq: newSeq,
        lastMessageAt: initialMessage.createdAt,
        lastMessage: initialMessage,
      })

      return {
        created: true,
        messageId: aiMessageId,
        seq: newSeq,
      }
    })
  },

  async completeAiMessage(
    params: CompleteAiMessageParams,
  ): Promise<CompleteAiMessageResult> {
    const roomRef = db.doc(`chats/${params.chatId}`)
    const messageRef = db.doc(
      `chats/${params.chatId}/messages/${params.messageId}`,
    )

    return db.runTransaction(async tx => {
      const [chatSnap, messageSnap] = await Promise.all([
        tx.get(roomRef),
        tx.get(messageRef),
      ])

      if (!chatSnap.exists) {
        throw new Error(`Chat room ${params.chatId} not found`)
      }

      if (!messageSnap.exists) {
        return {updated: false, reason: 'not_found'}
      }

      const messageData = messageSnap.data()
      const currentStatus = messageData?.status as
        | ChatMessageStatus
        | undefined
      if (currentStatus === 'success') {
        return {
          updated: false,
          reason: 'already_succeeded',
          existingStatus: currentStatus,
        }
      }

      const resolvedCreatedAt =
        params.createdAt ??
        messageData?.createdAt ??
        FieldValue.serverTimestamp()

      const finalMessage = {
        id: params.messageId,
        text: params.text,
        senderId: AI_BOT_ID,
        senderName: AI_BOT_NAME,
        createdAt: resolvedCreatedAt,
        type: 'ai_text' as const,
        status: 'success' as const,
      }

      const prevRecent = toAiRecentMessages(chatSnap.get('recentMessages'))
      const updatedRecent: AiRecentMessage[] = [
        ...prevRecent,
        {role: 'assistant' as const, content: params.text},
      ].slice(-10)

      tx.update(messageRef, {
        text: params.text,
        status: 'success' as const,
        error: FieldValue.delete(),
      })

      tx.update(roomRef, {
        lastMessage: finalMessage,
        lastMessageAt: resolvedCreatedAt,
        recentMessages: updatedRecent,
      })

      return {updated: true}
    })
  },

  async markAiMessageFailed(params: MarkAiMessageFailedParams): Promise<boolean> {
    const messageRef = db.doc(
      `chats/${params.chatId}/messages/${params.messageId}`,
    )

    return db.runTransaction(async tx => {
      const messageSnap = await tx.get(messageRef)
      if (!messageSnap.exists) {
        return false
      }

      const currentStatus = messageSnap.data()?.status as
        | ChatMessageStatus
        | undefined
      if (currentStatus === 'success' || currentStatus === 'failed') {
        return false
      }

      tx.update(messageRef, {
        status: 'failed' as const,
        text: '답변을 생성하는 중에 오류가 발생했습니다. 잠시 후 재시도 해주세요.',
        error: toErrorMessage(params.error),
        updatedAt: FieldValue.serverTimestamp(),
      })

      return true
    })
  },
})
