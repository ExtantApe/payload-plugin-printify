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
