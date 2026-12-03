import { APIError, type CollectionAfterOperationHook, type CollectionBeforeOperationHook, type CollectionSlug, type Payload, type PayloadRequest } from 'payload'

import { outcomeUnknown, PrintifyError } from './client'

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

/** Whether the adapter gives each record of a bulk update its own transaction. */
export const perRecordBulk = (payload: Payload): boolean => (payload.db as unknown as { bulkOperationsSingleTransaction?: unknown }).bulkOperationsSingleTransaction === true

// Bulk updates that would push are refused before they start (see bulk.ts) unless the host set
// `allowUnguardedSends`. What follows is for the ones that run then.
//
// The transactions of bulk updates that save all their records together, per database. Payload
// reports an error a hook throws for one record of such an update and still commits that record
// with the rest. Counted, since a bulk update can run another inside it on the same transaction.
// An entry is dropped when its update ends; one that throws before then leaves its id behind.
const together = new WeakMap<object, Map<string, number>>()
const transactionOf = async (req: PayloadRequest): Promise<string | null> => {
  let id: unknown = req.transactionID
  if (id instanceof Promise) id = await id.catch(() => null)
  return typeof id === 'string' || typeof id === 'number' ? String(id) : null
}
const isBulk = (args: unknown) => (args as { id?: unknown } | null)?.id === undefined && (args as { where?: unknown } | null)?.where !== undefined

/** products and variants beforeOperation: notes the transaction of a bulk update that saves its records together. */
export const noteBulkUpdate: CollectionBeforeOperationHook = async ({ args, operation, req }) => {
  if (operation !== 'update' || !isBulk(args) || perRecordBulk(req.payload)) return args
  const id = await transactionOf(req)
  if (id === null) return args
  let mine = together.get(req.payload.db)
  if (!mine) together.set(req.payload.db, (mine = new Map()))
  mine.set(id, (mine.get(id) ?? 0) + 1)
  return args
}

/** products and variants afterOperation: forgets what `noteBulkUpdate` noted, now that the bulk update is done. */
export const forgetBulkUpdate: CollectionAfterOperationHook = async ({ args, operation, req, result }) => {
  if (operation !== 'update' || !isBulk(args) || perRecordBulk(req.payload)) return result
  const id = await transactionOf(req)
  const mine = together.get(req.payload.db)
  const n = id === null ? undefined : mine?.get(id)
  if (n === undefined) return result
  if (n > 1) mine!.set(id!, n - 1)
  else mine!.delete(id!)
  return result
}

/** Whether Payload will keep this record's save even if a hook throws now: it is one of a bulk update's records, saved together. */
export async function keptAnyway(req: PayloadRequest): Promise<boolean> {
  const id = await transactionOf(req)
  return id !== null && together.get(req.payload.db)?.has(id) === true
}

/** What a push answers when Printify can't be reached or its answer can't be read. The error itself goes to the server log. */
export const UNREACHABLE = 'Printify could not be reached, or its answer could not be read.'

/**
 * The error a failed push is refused with. `error` is what went wrong, `what` names the change
 * ('Price' or 'Visibility'), and `old` names what Printify held before ('price' or 'visibility').
 *
 * Where the save is rolled back, or was never made, it says the change was not made. `saved` says
 * the push ran after Payload saved the record; when that record is one of a bulk update's, saved
 * together, Payload keeps it, and the message says so: saved in Payload, not changed in Printify.
 * `sent` says the write had gone out to Printify when it failed, so a failure with no clear answer
 * is reported as not confirmed. An error that isn't Printify's own answer is logged and never quoted.
 */
export async function pushRefusal(req: PayloadRequest, error: unknown, { what, old, saved, sent }: { what: 'Price' | 'Visibility'; old: string; saved: boolean; sent: boolean }): Promise<APIError> {
  const ours = error instanceof APIError
  let reason: string
  if (ours) reason = error.message
  else if (error instanceof PrintifyError) reason = `Printify answered ${error.status}.`
  else {
    req.payload.logger?.error?.({ err: error }, `Printify: ${what.toLowerCase()} push failed`)
    reason = UNREACHABLE
  }
  const status = ours ? error.status : 502
  if (!(saved && (await keptAnyway(req)))) return ours ? error : new APIError(`${what} not changed: ${reason}`, status)
  if (!ours && sent && outcomeUnknown(error))
    return new APIError(`${what} saved in Payload, but Printify did not confirm the change: ${reason} Check the ${old} in Printify.`, status)
  return new APIError(`${what} saved in Payload but not changed in Printify: ${reason} Printify still holds the old ${old}.`, status)
}
