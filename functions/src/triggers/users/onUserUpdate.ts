import {onDocumentUpdated} from 'firebase-functions/v2/firestore'
import {db} from '../../core/firebase'
import {createFirestoreUserRepository} from '../../repositories/userRepository'

const userRepository = createFirestoreUserRepository(db)

export const onUserGroupIdUpdated = onDocumentUpdated(
  {region: 'asia-northeast3', document: 'users/{uid}'},
  async event => {
    const uid = event.params.uid as string
    const before = event.data?.before
    const after = event.data?.after
    if (!before || !after) return

    const prevGroupId = (before.get('groupId') as string | null) ?? null
    const nextGroupId = (after.get('groupId') as string | null) ?? null
    if (prevGroupId === nextGroupId) return

    const eventId =
      event.id || `${uid}_${prevGroupId ?? 'none'}_${nextGroupId ?? 'none'}`

    await userRepository.applyUserGroupChange({
      eventId,
      uid,
      prevGroupId,
      nextGroupId,
    })
  },
)
