import {getFunctions} from 'firebase-admin/functions'

export const AI_STREAM_BACKUP_QUEUE_NAME =
  'locations/asia-northeast3/functions/onAiStreamBackup'
export const DEFAULT_AI_BACKUP_DELAY_SECONDS = 30

export interface EnqueueAiStreamBackupParams {
  chatId: string
  messageId: string
  delaySeconds?: number
}

export interface TaskRepository {
  enqueueAiStreamBackup(params: EnqueueAiStreamBackupParams): Promise<void>
}

export const createCloudTaskRepository = (): TaskRepository => ({
  async enqueueAiStreamBackup(params: EnqueueAiStreamBackupParams) {
    const queue = getFunctions().taskQueue(AI_STREAM_BACKUP_QUEUE_NAME)
    await queue.enqueue(
      {
        chatId: params.chatId,
        messageId: params.messageId,
      },
      {
        scheduleDelaySeconds:
          params.delaySeconds ?? DEFAULT_AI_BACKUP_DELAY_SECONDS,
      },
    )
  },
})
