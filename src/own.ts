import { APIError, type CollectionBeforeChangeHook, type PayloadRequest, type RequestContext } from 'payload'

/**
 * Marks the plugin's own writes to the Printify fields (an order's fulfillment, a product's or
 * variant's Printify link), so the lock hooks let them through and put back everything else.
 *
 * A grant names one collection, one document (or one create) and the exact values the plugin is
 * writing to the locked group. It is kept under a symbol only this module holds, checked against
 * grants this module made, and it lasts only while the plugin's own call runs (`asPlugin`). The lock
 * lets a write through only when it carries a live grant for that document and its incoming values
 * are the granted ones, and then it writes exactly the granted values. Any other write on the same
 * request (a host hook's nested write, for example) is locked and leaves the grant alone. REST,
 * GraphQL and the admin can't set request context at all, and host code can't build a grant.
 */
const GRANT = Symbol('printify.ownWrite')
type Fields = Record<string, unknown>
type Grant = { collection: string; id: string | undefined; values: Fields }
const live = new WeakSet<Grant>()
const key = (id: unknown) => (id == null ? undefined : String(id))

const ISO = /^\d{4}-\d{2}-\d{2}/
const time = (v: unknown) => (v instanceof Date ? v.getTime() : typeof v === 'string' && ISO.test(v) ? Date.parse(v) : NaN)

/**
 * Whether `actual` holds every value in `expected`: null and undefined are the same, dates compare
 * by time, arrays row by row, and keys `expected` doesn't name are ignored (row ids Payload adds).
 */
export function holds(actual: unknown, expected: unknown): boolean {
  if (expected == null) return actual == null
  if (actual == null) return false
  const t = time(expected)
  if (!Number.isNaN(t)) return time(actual) === t
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length && expected.every((row, i) => holds(actual[i], row))
  if (typeof expected === 'object') return typeof actual === 'object' && Object.entries(expected as Fields).every(([k, v]) => holds((actual as Fields)[k], v))
  return actual === expected
}

/** Context for one plugin write of `values` to the locked group of `collection` (document `id`, or a create). */
export function ownWrite(collection: string, id: unknown, values: Fields, extra: Record<string, unknown> = {}): RequestContext {
  const grant: Grant = { collection, id: key(id), values }
  live.add(grant)
  return { ...extra, printify: true, [GRANT]: grant } as RequestContext
}

/** Ends a grant: no later write counts as the plugin's. */
export function endOwnWrite(context: RequestContext): void {
  const grant = (context as Record<symbol, unknown>)[GRANT] as Grant | undefined
  if (grant) live.delete(grant)
  delete (context as Record<symbol, unknown>)[GRANT]
}

/** The granted values, when this write carries a live grant for this document and is writing exactly them. */
export function ownValues(context: RequestContext | undefined, collection: string, id: unknown, incoming: unknown): Fields | null {
  const grant = (context as Record<symbol, unknown> | undefined)?.[GRANT] as Grant | undefined
  if (!grant || !live.has(grant) || grant.collection !== collection || grant.id !== key(id)) return null
  return holds(incoming, grant.values) ? grant.values : null
}

/**
 * Runs one plugin write of `values` to `field`, with a grant that ends when the write returns, then
 * checks that the saved document holds them. `saved` is false when something else on the request
 * kept the write from landing; the caller must not treat that as recorded.
 */
export async function asPlugin<T extends Fields>(
  target: { collection: string; id?: unknown; field: string; values: Fields; extra?: Record<string, unknown> },
  write: (context: RequestContext) => Promise<T>,
): Promise<{ doc: T; saved: boolean }> {
  const context = ownWrite(target.collection, target.id, target.values, target.extra)
  try {
    const doc = await write(context)
    return { doc, saved: holds(doc?.[target.field], target.values) }
  } finally {
    endOwnWrite(context)
  }
}

const pick = (from: Fields | null | undefined, names: readonly string[], arrays: readonly string[] = []): Fields =>
  Object.fromEntries([
    ...names.map((n) => [n, from?.[n] ?? null]),
    ...arrays.map((n) => [n, Array.isArray(from?.[n]) ? (from![n] as unknown[]).map((row) => ({ ...(row as Fields) })) : []]),
  ])

/** Whether `incoming` carries a value for a locked subfield that differs from what is stored. Subfields it leaves out don't count. */
const changes = (incoming: Fields | undefined, stored: Fields, names: readonly string[], arrays: readonly string[] = []): boolean =>
  incoming != null && typeof incoming === 'object' && [...names, ...arrays].some((n) => n in incoming && !holds(incoming[n], stored[n]))

/**
 * collection beforeChange: the group `field` keeps what is stored (on update, version restores
 * included) or starts empty (on create, duplicates included), except for the plugin's own write,
 * which sets exactly its granted values over that. Every locked subfield is written out, so nothing
 * is filled in from a restored version or a duplicated document afterwards. Subfields not in
 * `names` or `arrays` are left to the host.
 */
export const lockGroup = (opts: {
  collection: string
  field: string
  names: readonly string[]
  arrays?: readonly string[]
  /** What a create that isn't the plugin's own starts with, given the document being duplicated (if any). */
  onCreate?: (duplicatedFrom: Fields | undefined) => Fields
  /** Runs first on every update; throw to refuse the update. */
  onUpdate?: (req: PayloadRequest) => void | Promise<void>
  /** On an update that isn't the plugin's own, refuse a write that carries a different value for a locked subfield, instead of keeping the stored one. */
  refuse?: boolean
}): CollectionBeforeChangeHook =>
  async ({ data, originalDoc, operation, context, req }) => {
    if (operation === 'update') await opts.onUpdate?.(req)
    const incoming = (data[opts.field] ?? undefined) as Fields | undefined
    const update = operation === 'update'
    const granted = ownValues(context, opts.collection, update ? originalDoc?.id : undefined, incoming)
    const stored = update ? pick(originalDoc?.[opts.field] as Fields | undefined, opts.names, opts.arrays) : pick(undefined, opts.names, opts.arrays)
    if (update && !granted && opts.refuse && changes(incoming, stored, opts.names, opts.arrays))
      throw new APIError(`${opts.field} is written only by the Printify plugin, so nothing was saved. Leave it out of the write.`, 409, null, true)
    const base = granted ?? (update ? {} : (opts.onCreate?.(originalDoc?.[opts.field] as Fields | undefined) ?? {}))
    data[opts.field] = { ...incoming, ...stored, ...base }
    return data
  }
