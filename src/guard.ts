import type { Payload, PayloadRequest } from 'payload'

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
