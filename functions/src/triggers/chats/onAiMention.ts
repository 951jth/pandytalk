import * as logger from 'firebase-functions/logger'
import {onDocumentCreated} from 'firebase-functions/v2/firestore'
import {db} from '../../core/firebase'
import {createFirestoreChatRepository} from '../../repositories/chatRepository'
import {createCloudTaskRepository} from '../../repositories/taskRepository'
import {handleAiMention} from '../../services/aiMentionService'
import type {ChatMessage} from '../../types/chat'

const chatRepository = createFirestoreChatRepository(db)
const taskRepository = createCloudTaskRepository()

// OpenAI 객체 초기화는 함수 내부에서 진행 (Secret Manager 주입 시점 문제 방지)
export const onAiMention = onDocumentCreated(
  {
    region: 'asia-northeast3',
    document: 'chats/{chatId}/messages/{messageId}',
    secrets: ['OPENAI_API_SECRET', 'TAVILY_API_SECRET', 'SERPER_API_SECRET'],
  },
  async event => {
    try {
      const message = event.data?.data() as Partial<ChatMessage> | undefined
      const chatId = event.params.chatId as string
      const sourceMessageId =
        (event.params.messageId as string) || event.data?.id

      if (!message || !chatId || !sourceMessageId) return

      await handleAiMention(
        {
          chatId,
          sourceMessageId,
          senderId: message.senderId,
          text: message.text,
          seq: message.seq,
          imageUrl: message.imageUrl || null,
          imageUrls: message.imageUrls || [],
        },
        {chatRepository, taskRepository},
      )
    } catch (e) {
      logger.error('🤖 팬디봇 트리거 에러', e)
    }
  },
)
