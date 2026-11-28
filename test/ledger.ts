/**
 * The send ledger's database calls, faked for unit tests: `create` refuses a second record for one
 * order, and `updateOne` applies only when every `equals` / `exists: false` condition holds. Other
 * collections go to the fake's own `updateOne`. The real adapter is exercised in real-db.test.ts.
 */
type Entry = Record<string, unknown> & { id: string }
type Cond = Record<string, { equals?: unknown; exists?: boolean }>

export function withLedger<D extends Record<string, unknown>>(db: D, slug = 'printify-sends') {
  const records = new Map<string, Entry>()
  const log: string[] = []
  const matches = (e: Entry, where: { and: Cond[] }) =>
    where.and.every((c) => Object.entries(c).every(([k, v]) => (v.exists === false ? e[k] == null : e[k] === v.equals)))
  const inner = db.updateOne as ((args: Record<string, unknown>) => Promise<unknown>) | undefined
  Object.assign(db, {
    create: async ({ collection, data }: { collection: string; data: Entry }) => {
      if (collection !== slug) throw new Error(`unexpected create in ${collection}`)
      if (records.has(data.id)) throw Object.assign(new Error('duplicate'), { code: 11000 })
      records.set(data.id, { ...data })
      log.push(`create ${data.id} ${String(data.status)}`)
      return data
    },
    findOne: async ({ collection, where }: { collection: string; where: { and: Cond[] } }) => {
      if (collection !== slug) throw new Error(`unexpected findOne in ${collection}`)
      return [...records.values()].find((e) => matches(e, where)) ?? null
    },
    updateOne: async (args: { collection: string; where: { and: Cond[] }; data: Record<string, unknown> }) => {
      if (args.collection !== slug) return inner?.(args)
      const e = [...records.values()].find((x) => matches(x, args.where))
      if (!e) return null
      Object.assign(e, args.data)
      log.push(`update ${e.id} ${String(e.status)}${e.externalId ? ` ${String(e.externalId)}` : ''}`)
      return e
    },
  })
  return { records, log }
}
