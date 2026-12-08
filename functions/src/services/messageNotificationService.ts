export interface MessageNotificationData {
  senderId?: string
  text?: string
  skipPush?: boolean
  type?: string | null
  senderName?: string | null
  senderPicURL?: string | null
  imageUrl?: string | null
  createdAt?: unknown
  seq?: number
}

export interface MessageNotificationInput {
  eventId?: string
  chatId?: string
  messageId?: string
  message?: MessageNotificationData
}

export interface MessagePushPayload {
  id: string
  chatId: string
  text: string
  type: string
  senderId: string
  senderName: string
  senderPicURL: string
  imageUrl: string
  createdAt: unknown
  seq?: number
}

export interface MessageNotificationDeps {
  claimEvent(params: {scope: string; key: string}): Promise<boolean>
  sendPush(chatId: string, message: MessagePushPayload): Promise<void>
}

export type MessageNotificationResult =
  | {status: 'missing_message' | 'missing_sender' | 'skipped' | 'sent'}
  | {status: 'duplicate'; eventKey: string}

/** 기존 푸시 생략·선점·발송 순서를 보존합니다. 오류 처리와 로깅은 trigger가 담당합니다. */
export async function handleMessageNotification(
  input: MessageNotificationInput,
  deps: MessageNotificationDeps,
): Promise<MessageNotificationResult> {
  const {message, chatId} = input
  if (!message || !chatId) return {status: 'missing_message'}

  const senderId = message.senderId
  if (!senderId) return {status: 'missing_sender'}
  const text = message.text || ''

  if (
    message.skipPush === true ||
    text === '팬디봇이 입력 중입니다...' ||
    text.includes('@팬디')
  ) {
    return {status: 'skipped'}
  }

  const eventKey = input.eventId || `${chatId}_${input.messageId}`
  const claimed = await deps.claimEvent({
    scope: 'sendNewMessageNotification',
    key: eventKey,
  })
  if (!claimed) return {status: 'duplicate', eventKey}

  await deps.sendPush(chatId, {
    // 정상 Firestore 이벤트는 snapshot.id가 존재합니다. 강제 변환은 하지 않습니다.
    id: input.messageId as string,
    chatId,
    text,
    type: message.type ?? '',
    senderId,
    senderName: message.senderName ?? '',
    senderPicURL: message.senderPicURL ?? '',
    imageUrl: message.imageUrl ?? '',
    createdAt: message.createdAt,
    seq: message.seq,
  })
  return {status: 'sent'}
}
