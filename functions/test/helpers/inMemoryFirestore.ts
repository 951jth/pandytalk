type MockDocData = Record<string, any>

// FieldValue.increment / arrayRemove 등 Admin SDK 센티널을 인메모리 문서에 반영합니다.
const applyMockFieldValues = (
  base: MockDocData,
  patch: MockDocData,
): MockDocData => {
  const next: MockDocData = {...base}
  for (const [key, value] of Object.entries(patch)) {
    const ctorName =
      value && typeof value === 'object' ? value.constructor?.name : undefined

    if (ctorName === 'NumericIncrementTransform' && typeof value.operand === 'number') {
      next[key] = Number(base[key] ?? 0) + value.operand
    } else if (ctorName === 'DeleteTransform') {
      delete next[key]
    } else if (ctorName === 'ArrayRemoveTransform' && Array.isArray(value.elements)) {
      const prevArr = Array.isArray(base[key]) ? base[key] : []
      next[key] = prevArr.filter((item: unknown) => !value.elements.includes(item))
    } else if (ctorName === 'ArrayUnionTransform' && Array.isArray(value.elements)) {
      const prevArr = Array.isArray(base[key]) ? [...base[key]] : []
      for (const item of value.elements) {
        if (!prevArr.includes(item)) prevArr.push(item)
      }
      next[key] = prevArr
    } else {
      next[key] = value
    }
  }
  return next
}

const createInMemoryFirestore = (
  initialDocs: Record<string, MockDocData> = {},
) => {
  const store = new Map<string, MockDocData>()
  for (const [path, data] of Object.entries(initialDocs)) {
    store.set(path, {...data})
  }

  let autoIdSeq = 0

  const makeAlreadyExistsError = (path: string) => {
    const err: Error & {code?: number} = new Error(
      `6 ALREADY_EXISTS: Document already exists: ${path}`,
    )
    err.code = 6
    return err
  }

  const makeDocRef = (path: string): any => ({
    path,
    id: path.split('/').pop() || '',
    collection(subName: string) {
      return makeCollectionRef(`${path}/${subName}`)
    },
    async create(data: MockDocData) {
      if (store.has(path)) {
        throw makeAlreadyExistsError(path)
      }
      store.set(path, applyMockFieldValues({}, data))
    },
    async set(data: MockDocData, options?: {merge?: boolean}) {
      if (options?.merge) {
        const prev = store.get(path) || {}
        store.set(path, applyMockFieldValues(prev, data))
      } else {
        store.set(path, applyMockFieldValues({}, data))
      }
    },
    async update(data: MockDocData) {
      const prev = store.get(path)
      if (!prev) {
        throw new Error(`NOT_FOUND: ${path}`)
      }
      store.set(path, applyMockFieldValues(prev, data))
    },
    async delete() {
      store.delete(path)
    },
    async get() {
      const data = store.get(path)
      return {
        exists: data !== undefined,
        id: path.split('/').pop() || '',
        data: () => (data ? {...data} : undefined),
        get: (field: string) => (data ? data[field] : undefined),
      }
    },
  })

  const makeCollectionRef = (colPath: string): any => ({
    path: colPath,
    doc(docId?: string) {
      const resolvedId = docId || `auto_${++autoIdSeq}`
      return makeDocRef(`${colPath}/${resolvedId}`)
    },
  })

  const db = {
    doc: (path: string) => makeDocRef(path),
    collection: (colPath: string) => makeCollectionRef(colPath),
    async getAll(...refs: Array<{path: string}>) {
      return Promise.all(refs.map(ref => makeDocRef(ref.path).get()))
    },
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      let hasWritten = false
      const stagedWrites: Array<() => void> = []

      const tx = {
        async get(ref: {path: string}) {
          if (hasWritten) {
            throw new Error(
              'Firestore transactions require all reads to be executed before all writes.',
            )
          }
          return makeDocRef(ref.path).get()
        },
        create(ref: {path: string}, data: MockDocData) {
          hasWritten = true
          stagedWrites.push(() => {
            if (store.has(ref.path)) {
              throw makeAlreadyExistsError(ref.path)
            }
            store.set(ref.path, applyMockFieldValues({}, data))
          })
        },
        set(
          ref: {path: string},
          data: MockDocData,
          options?: {merge?: boolean},
        ) {
          hasWritten = true
          stagedWrites.push(() => {
            if (options?.merge) {
              const prev = store.get(ref.path) || {}
              store.set(ref.path, applyMockFieldValues(prev, data))
            } else {
              store.set(ref.path, applyMockFieldValues({}, data))
            }
          })
        },
        update(ref: {path: string}, data: MockDocData) {
          hasWritten = true
          stagedWrites.push(() => {
            const prev = store.get(ref.path)
            if (!prev) {
              throw new Error(`NOT_FOUND: ${ref.path}`)
            }
            store.set(ref.path, applyMockFieldValues(prev, data))
          })
        },
        delete(ref: {path: string}) {
          hasWritten = true
          stagedWrites.push(() => {
            store.delete(ref.path)
          })
        },
      }

      const result = await fn(tx)
      // 트랜잭션 커밋 시점에만 스냅샷 백업 후 일괄 적용 (실패 시 원자적 롤백)
      const backup = new Map<string, MockDocData>()
      for (const [k, v] of store.entries()) {
        backup.set(k, {...v})
      }
      try {
        for (const applyWrite of stagedWrites) {
          applyWrite()
        }
      } catch (err) {
        store.clear()
        for (const [k, v] of backup.entries()) {
          store.set(k, v)
        }
        throw err
      }
      return result
    },
  }

  return {db: db as any, store}
}

const createMockMessaging = (
  customResponder?: (message: any) => {
    responses: Array<{success: boolean; error?: {code?: string; message?: string}}>
    successCount: number
    failureCount: number
  },
) => {
  const sentMessages: any[] = []
  const messaging = {
    async sendEachForMulticast(message: any) {
      sentMessages.push(message)
      if (customResponder) {
        return customResponder(message)
      }
      const tokens = Array.isArray(message.tokens) ? message.tokens : []
      return {
        responses: tokens.map(() => ({success: true})),
        successCount: tokens.length,
        failureCount: 0,
      }
    },
  }
  return {messaging: messaging as any, sentMessages}
}

const makeDocSnapshot = (id: string, data?: MockDocData) => ({
  id,
  exists: data !== undefined,
  data: () => (data ? {...data} : undefined),
  get: (field: string) => (data ? data[field] : undefined),
})

module.exports = {
  applyMockFieldValues,
  createInMemoryFirestore,
  createMockMessaging,
  makeDocSnapshot,
}
