import {
  DocumentReference,
  FieldValue,
  Firestore,
  Timestamp,
  Transaction,
} from 'firebase-admin/firestore'

export const IDEMPOTENCY_COLLECTION = '_functionEvents'
export const DEFAULT_IDEMPOTENCY_TTL_MS = 7 * 24 * 60 * 60 * 1000

export interface IdempotencyKeyParams {
  scope: string
  key: string
  ttlMs?: number
}

export interface IdempotencyRecord {
  scope: string
  key: string
  createdAt: FieldValue
  expiresAt: Timestamp
}

const sanitizeKeySegment = (value: string, fieldName: string): string => {
  const trimmed = value.trim()
  if (!trimmed) {
    throw new Error(`[idempotency] ${fieldName} must be a non-empty string`)
  }
  return trimmed.replace(/[^a-zA-Z0-9_-]/g, '_')
}

export const buildIdempotencyDocId = (scope: string, key: string): string => {
  const safeScope = sanitizeKeySegment(scope, 'scope')
  const safeKey = sanitizeKeySegment(key, 'key')
  return `${safeScope}_${safeKey}`
}

export const getIdempotencyDocRef = (
  db: Pick<Firestore, 'doc'>,
  scope: string,
  key: string,
): DocumentReference => {
  const docId = buildIdempotencyDocId(scope, key)
  return db.doc(`${IDEMPOTENCY_COLLECTION}/${docId}`)
}

export const createIdempotencyRecord = (
  params: IdempotencyKeyParams,
  nowMs: number = Date.now(),
): IdempotencyRecord => {
  const ttlMs = params.ttlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS
  return {
    scope: params.scope,
    key: params.key,
    createdAt: FieldValue.serverTimestamp(),
    expiresAt: Timestamp.fromMillis(nowMs + ttlMs),
  }
}

export const isAlreadyExistsError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') return false

  const err = error as {code?: unknown; message?: unknown}
  if (
    err.code === 6 ||
    err.code === '6' ||
    err.code === 'already-exists' ||
    err.code === 'ALREADY_EXISTS'
  ) {
    return true
  }

  if (typeof err.message === 'string') {
    return (
      err.message.includes('ALREADY_EXISTS') ||
      err.message.includes('Document already exists')
    )
  }

  return false
}

/**
 * Firestore의 원자적 create()를 이용해 이벤트 키를 1회만 선점합니다.
 * - 최초 실행: 문서 생성 후 true 반환
 * - 중복 실행(ALREADY_EXISTS): false 반환
 * - 기타 일시적/권한 오류: 에러를 그대로 전파
 */
export const claimEventOnce = async (
  db: Pick<Firestore, 'doc'>,
  params: IdempotencyKeyParams,
): Promise<boolean> => {
  const docRef = getIdempotencyDocRef(db, params.scope, params.key)
  const record = createIdempotencyRecord(params)

  try {
    await docRef.create(record)
    return true
  } catch (error) {
    if (isAlreadyExistsError(error)) {
      return false
    }
    throw error
  }
}

/**
 * Firestore 트랜잭션 내에서 멱등성 키를 검사하고 기록합니다.
 * 주의: Firestore 트랜잭션 규칙상 다른 tx.get() 호출이 있다면 모두 마친 뒤 호출하세요.
 */
export const claimEventInTransaction = async (
  tx: Pick<Transaction, 'get' | 'create'>,
  db: Pick<Firestore, 'doc'>,
  params: IdempotencyKeyParams,
): Promise<boolean> => {
  const docRef = getIdempotencyDocRef(db, params.scope, params.key)
  const snap = await tx.get(docRef)
  if (snap.exists) {
    return false
  }
  tx.create(docRef, createIdempotencyRecord(params))
  return true
}
