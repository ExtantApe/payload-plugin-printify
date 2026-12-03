/**
 * The parts of the MongoDB adapter the plugin's transaction check reads, faked for unit tests:
 * `name`, `transactionOptions`, `beginTransaction`, and a session per transaction id that answers
 * `inTransaction()`. The real adapter is exercised in real-db.test.ts.
 */
export function fakeTransactions() {
  const sessions: Record<string, { inTransaction: () => boolean; open: boolean }> = {}
  const log: string[] = []
  let n = 0
  const session = () => {
    const s = { open: true, inTransaction: () => s.open }
    return s
  }
  return {
    log,
    sessions,
    /** A transaction id that is already live, for a request that is inside one. */
    live(id = 'tx-live') {
      sessions[id] = session()
      return id
    },
    db: {
      name: 'mongoose',
      transactionOptions: {},
      sessions,
      beginTransaction: async () => {
        const id = `tx-${++n}`
        sessions[id] = session()
        log.push(`begin ${id}`)
        return id
      },
      commitTransaction: async (id: string) => {
        log.push(`commit ${id}`)
        sessions[id]!.open = false
      },
      rollbackTransaction: async (id: string) => {
        log.push(`rollback ${id}`)
        sessions[id]!.open = false
      },
    },
  }
}

/**
 * What a price push needs from its request: a live transaction, and a database that lets it take
 * the product and the variant. `taken` lists what was taken, in order. `refuse` replaces the answer
 * for one collection: return null for a record that is gone, or throw as MongoDB would.
 */
export function liveTransaction(refuse: Record<string, (() => unknown) | undefined> = {}) {
  const tx = fakeTransactions()
  const taken: string[] = []
  const updateOne = async ({ collection, where }: { collection: string; where: { id: { equals: unknown } } }) => {
    if (refuse[collection]) return refuse[collection]()
    taken.push(`${collection} ${String(where.id.equals)}`)
    return { id: where.id.equals }
  }
  return { transactionID: tx.live(), db: { ...tx.db, updateOne }, taken }
}
