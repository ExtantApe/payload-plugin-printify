import { APIError, type CollectionSlug, type Payload, type PayloadRequest } from 'payload'

/**
 * Sending an order to Printify, and settling one, happen only inside a live MongoDB transaction on
 * the request, unless the host sets `allowUnguardedSends`. Inside one, an admin save that started
 * from an older copy of the order fails instead of writing that copy back over the plugin's record.
 *
 * Only the MongoDB adapter is accepted: it is the one this plugin is tested with, and its
 * transactions turn such a save into an error. Other adapters are refused until they are tested.
 */

type MongoLike = {
  name?: string
  transactionOptions?: unknown
  beginTransaction?: unknown
  sessions?: Record<string, { inTransaction?: () => boolean } | undefined>
}

/** Whether the database adapter can open the kind of transaction the plugin relies on. */
export function canGuard(payload: Payload): boolean {
  const db = payload.db as unknown as MongoLike
  return db.name === 'mongoose' && typeof db.beginTransaction === 'function' && typeof db.transactionOptions === 'object' && db.transactionOptions !== null
}

/** Whether this request is inside a live transaction the plugin can rely on. */
export async function inTransaction(req: PayloadRequest): Promise<boolean> {
  if (!canGuard(req.payload)) return false
  let id: unknown = req.transactionID
  if (id instanceof Promise) id = await id.catch(() => null)
  if (typeof id !== 'string' && typeof id !== 'number') return false
  const session = (req.payload.db as unknown as MongoLike).sessions?.[String(id)]
  return session?.inTransaction?.() === true
}

/** Whether the plugin may send or settle on this request. */
export async function maySend(allowUnguarded: boolean | undefined, req: PayloadRequest): Promise<boolean> {
  return allowUnguarded === true || (await inTransaction(req))
}

/** What an order not sent for want of a transaction says. */
export const NO_TRANSACTION_ERROR =
  'Not sent: sending to Printify needs MongoDB transactions (a replica set, with Payload’s transactionOptions left on). Turn them on, then send the order again (set it back to pending, then to processing).'

/** What a settle refused for want of a transaction says. */
export const NO_TRANSACTION_SETTLE =
  'Settling needs MongoDB transactions (a replica set, with Payload’s transactionOptions left on), so nothing changed. Turn them on, then settle again.'

/** What an order update outside a transaction is refused with, while the plugin can send. */
export const NO_TRANSACTION_UPDATE =
  'Orders can only be changed inside a database transaction while the Printify plugin sends orders. Leave out disableTransaction when updating orders.'

// MongoDB's answer to a write on a record another transaction changed first.
const isWriteConflict = (error: unknown) => {
  const e = error as { code?: unknown; codeName?: unknown; hasErrorLabel?: (label: string) => boolean } | null
  return e != null && typeof e === 'object' && (e.code === 112 || e.codeName === 'WriteConflict' || e.hasErrorLabel?.('TransientTransactionError') === true)
}

// Take a record for this request's transaction by writing its `updatedAt`. MongoDB lets one
// transaction at a time write a record: a second one that tries, or one that read the record before
// another's change was committed, is refused at once, here with a 409 that says `busy`. The record
// stays taken until the transaction commits or rolls back.
export async function take(req: PayloadRequest, collection: string, id: unknown, busy: string): Promise<void> {
  let taken: unknown
  try {
    taken = await req.payload.db.updateOne({ collection: collection as CollectionSlug, where: { id: { equals: id as string } }, data: {}, req })
  } catch (error) {
    if (isWriteConflict(error)) throw new APIError(busy, 409)
    throw error
  }
  if (!taken) throw new APIError(busy, 409)
}

// A push to Printify that a beforeChange hook allowed and that the matching afterChange hook sends
// once Payload has checked and saved the record. Kept per request and record, outside `req.context`,
// which nested calls and a bulk update's records share.
const waiting = new WeakMap<object, Map<string, unknown>>()
export const pushes = {
  set(req: PayloadRequest, key: string, push: unknown): void {
    let mine = waiting.get(req)
    if (!mine) waiting.set(req, (mine = new Map()))
    mine.set(key, push)
  },
  // Removes and returns the waiting push, if there is one.
  take<T>(req: PayloadRequest, key: string): T | undefined {
    const mine = waiting.get(req)
    const push = mine?.get(key) as T | undefined
    mine?.delete(key)
    return push
  },
}

// What a change refused by the host's `beforePrintifyWrite` says. The host's own words stay in the server log.
export const WRITE_REFUSED = 'this site’s check before writing to Printify refused it.'

// Runs the host's `beforePrintifyWrite`. When it throws, logs why and answers 403 with a fixed message.
export async function askBeforeWrite(req: PayloadRequest, what: string, ask: () => unknown): Promise<void> {
  try {
    await ask()
  } catch (error) {
    req.payload.logger?.error?.({ err: error }, `Printify: beforePrintifyWrite refused (${what})`)
    throw new APIError(`${what}: ${WRITE_REFUSED}`, 403)
  }
}
