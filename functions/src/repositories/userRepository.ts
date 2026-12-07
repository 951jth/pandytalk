import {
  DocumentReference,
  DocumentSnapshot,
  FieldValue,
  Firestore,
} from 'firebase-admin/firestore'
import {
  createIdempotencyRecord,
  getIdempotencyDocRef,
} from '../utils/idempotency'

export const USER_GROUP_UPDATE_SCOPE = 'onUserGroupIdUpdated'

export interface ApplyUserGroupChangeParams {
  eventId: string
  uid: string
  prevGroupId: string | null
  nextGroupId: string | null
}

export interface ApplyUserGroupChangeResult {
  applied: boolean
}

export interface UserRepository {
  applyUserGroupChange(
    params: ApplyUserGroupChangeParams,
  ): Promise<ApplyUserGroupChangeResult>
}

export const createFirestoreUserRepository = (
  db: Pick<Firestore, 'doc' | 'runTransaction'>,
): UserRepository => ({
  async applyUserGroupChange(
    params: ApplyUserGroupChangeParams,
  ): Promise<ApplyUserGroupChangeResult> {
    const {eventId, uid, prevGroupId, nextGroupId} = params
    const idempotencyRef = getIdempotencyDocRef(
      db,
      USER_GROUP_UPDATE_SCOPE,
      eventId,
    )

    return db.runTransaction(async tx => {
      const ts = FieldValue.serverTimestamp()

      // ---------- READ PHASE ----------
      const roomRef: DocumentReference | null = nextGroupId
        ? db.doc(`chats/${nextGroupId}`)
        : null

      const [idempotencySnap, roomSnap]: [
        DocumentSnapshot,
        DocumentSnapshot | null,
      ] = roomRef
        ? await Promise.all([tx.get(idempotencyRef), tx.get(roomRef)])
        : [await tx.get(idempotencyRef), null]

      if (idempotencySnap.exists) {
        return {applied: false}
      }

      // ---------- WRITE PHASE ----------
      tx.create(
        idempotencyRef,
        createIdempotencyRecord({
          scope: USER_GROUP_UPDATE_SCOPE,
          key: eventId,
        }),
      )

      if (prevGroupId) {
        const prevMem = db.doc(`groups/${prevGroupId}/members/${uid}`)
        const prevChat = db.doc(`users/${uid}/chats/${prevGroupId}`)
        const prevGroup = db.doc(`groups/${prevGroupId}`)

        tx.set(prevMem, {isActive: false, leftAt: ts}, {merge: true})
        tx.delete(prevChat)
        tx.set(
          prevGroup,
          {memberCount: FieldValue.increment(-1)},
          {merge: true},
        )
      }

      if (nextGroupId) {
        const nextMem = db.doc(`groups/${nextGroupId}/members/${uid}`)
        const nextGroup = db.doc(`groups/${nextGroupId}`)

        if (roomRef && roomSnap && !roomSnap.exists) {
          tx.set(roomRef, {
            groupId: nextGroupId,
            type: 'group',
            isDefault: true,
            createdAt: ts,
            lastMessage: null,
          })
        }

        tx.set(
          nextMem,
          {role: 'MEMBER', isActive: true, joinedAt: ts, leftAt: null},
          {merge: true},
        )

        tx.set(
          nextGroup,
          {memberCount: FieldValue.increment(1)},
          {merge: true},
        )
      }

      return {applied: true}
    })
  },
})
