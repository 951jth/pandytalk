import type {User} from './auth'
import type {ServerTime} from './firebase'

import {AI_BOT_ID, AI_BOT_NAME} from '../constants/ai'

export const PANDY_AI_BOT = {
  uid: AI_BOT_ID,
  name: AI_BOT_NAME,
}

export const CHAT_MESSAGE_TYPES = ['text', 'image', 'file', 'ai_text'] as const
export type ChatMessageType = (typeof CHAT_MESSAGE_TYPES)[number]

export const CHAT_MESSAGE_STATUSES = [
  'pending',
  'success',
  'failed',
  'streaming',
] as const
export type ChatMessageStatus = (typeof CHAT_MESSAGE_STATUSES)[number]

export const CHAT_ROOM_TYPES = ['dm', 'group', 'ai'] as const
export type ChatRoomType = (typeof CHAT_ROOM_TYPES)[number]

export type AiRecentMessageRole = 'user' | 'assistant'

export interface AiTextContentPart {
  type: 'text'
  text: string
}

export interface AiImageUrlContentPart {
  type: 'image_url'
  image_url: {
    url: string
  }
}

export type AiRecentUserContent =
  | string
  | Array<AiTextContentPart | AiImageUrlContentPart>

export type AiRecentMessage =
  | {
      role: 'user'
      content: AiRecentUserContent
    }
  | {
      role: 'assistant'
      content: string
    }

export interface ChatMessage {
  id: string
  senderId: string
  text?: string
  prompt?: string // AI 응답 시 원본 질문 보관 (SSE 연동용)
  mentionerId?: string // AI 질문자 식별 및 스트림 요청 권한 확인용
  type: ChatMessageType
  imageUrl?: string
  imageUrls?: string[]
  createdAt: number //sqlite에 저장하기 위해 number 타입으로 변환함
  senderPicURL?: string
  senderName?: string
  seq?: number
  status?: ChatMessageStatus
  aiResponseExpiresAt?: number
  roomTitle?: string
  roomUrl?: string
  skipPush?: boolean
}

export interface ChatRoom {
  id: string
  type: ChatRoomType
  createdAt: ServerTime
  members?: string[]
  name?: string // 그룹일 경우만
  image?: string // 그룹일 경우만
  lastMessage?: ChatMessage
  lastMessageAt?: ServerTime
  memberInfos?: User[] | null
  lastReadTimestamps?: Record<string, number | null> | null
  lastReadSeqs?: Record<string, number | null>
  unreadCount?: number | null
  chatId?: string
  groupId?: string
  lastSeq?: number
  recentMessages?: AiRecentMessage[]
}
