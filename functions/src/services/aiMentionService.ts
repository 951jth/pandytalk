import * as logger from 'firebase-functions/logger'
import {AI_BOT_ID} from '../constants/ai'
import type {ChatRepository} from '../repositories/chatRepository'
import type {TaskRepository} from '../repositories/taskRepository'

export interface HandleAiMentionInput {
  chatId: string
  sourceMessageId: string
  senderId?: string
  text?: string
  seq?: number
  imageUrl?: string | null
  imageUrls?: string[]
}

export interface HandleAiMentionDeps {
  chatRepository: ChatRepository
  taskRepository: TaskRepository
}

export interface HandleAiMentionResult {
  handled: boolean
  reason?:
    | 'bot_message'
    | 'no_mention'
    | 'empty_prompt'
    | 'duplicate_event'
  messageId?: string
  seq?: number
}

export async function handleAiMention(
  input: HandleAiMentionInput,
  deps: HandleAiMentionDeps,
): Promise<HandleAiMentionResult> {
  const {chatId, sourceMessageId} = input
  const senderId = input.senderId || ''
  const text = input.text || ''

  // 봇 메시지는 다시 AI 응답 생성을 트리거하지 않음
  if (senderId === AI_BOT_ID) {
    return {handled: false, reason: 'bot_message'}
  }

  // "@팬디" 멘션 확인
  if (!text.includes('@팬디')) {
    return {handled: false, reason: 'no_mention'}
  }

  const prompt = text.replace('@팬디', '').trim()
  const imageUrl = input.imageUrl || null
  const imageUrls = input.imageUrls || []

  // 텍스트와 이미지 둘 다 없으면 무시
  if (!prompt && !imageUrl && imageUrls.length === 0) {
    return {handled: false, reason: 'empty_prompt'}
  }

  logger.info(`🤖 팬디봇 호출 감지: [${chatId}] ${prompt}`)

  // 1. 결정적 문서 ID로 AI 초기 메시지 예약 (중복 실행 시 생성 및 lastSeq 증가 차단)
  const reserved = await deps.chatRepository.reserveAiMessage({
    chatId,
    sourceMessageId,
    prompt,
    mentionerId: senderId,
    fallbackSeq: input.seq,
    imageUrl,
    imageUrls,
  })

  if (!reserved.created) {
    logger.info(
      `ℹ️ [onAiMention] 중복 이벤트 스킵: [${chatId}] messageId=${reserved.messageId}`,
    )
    return {
      handled: false,
      reason: 'duplicate_event',
      messageId: reserved.messageId,
      seq: reserved.seq,
    }
  }

  logger.info(
    `🤖 팬디봇 메시지 예약 완료: [${chatId}] messageId=${reserved.messageId}`,
  )

  // 2. 질문자가 30초 내에 SSE를 시작하지 않을 경우를 대비한 백업 태스크 예약
  // 백업 예약 실패는 보조 경로 오류이므로, 이미 시작될 수 있는 주 SSE 경로(streaming)를 failed로 덮어쓰지 않습니다.
  try {
    await deps.taskRepository.enqueueAiStreamBackup({
      chatId,
      messageId: reserved.messageId,
      delaySeconds: 30,
    })
    logger.info(`🤖 백업 태스크 예약 완료: ${reserved.messageId}`)
  } catch (err) {
    logger.error(
      `🤖 백업 태스크 예약 실패 (주 SSE 경로 유지): [${chatId}] messageId=${reserved.messageId}`,
      err,
    )
  }

  return {
    handled: true,
    messageId: reserved.messageId,
    seq: reserved.seq,
  }
}
