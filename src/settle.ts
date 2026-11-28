import { commitTransaction, initTransaction, killTransaction, type CollectionSlug, type Endpoint, type Payload, type PayloadRequest, type Where } from 'payload'

import { clientOf, PrintifyError, type PrintifyOrder } from './client'
import { maySend, NO_TRANSACTION_SETTLE } from './guard'
import { noteSettled } from './ledger'
import { externalRef, fulfillmentFromPrintify, SENDING, SENDING_STALE_MS, sendPaidOrder, UNKNOWN_OUTCOME } from './orders'
import { ownReq } from './request'
import type { ResolvedPrintifyOptions } from './types'

/** A refused settle: `status` is the HTTP status the endpoint answers with. */
export class PrintifySettleError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = 'PrintifySettleError'
  }
}

type Fulfillment = Record<string, unknown>
type OrderDoc = { id: number | string; status?: unknown; fulfillment?: Fulfillment | null } & Record<string, unknown>

/**
 * Rewrite an order's fulfillment, only if it is still `unknown` or `sending` when the write lands.
 * The status is part of the write's `where`, so of two callers racing for the same order, one gets
 * the order back and the other gets null. Hooks don't run (it's a database write).
 */
export async function claimUnknownOrder(
  payload: Payload,
  opts: ResolvedPrintifyOptions,
  args: { id: number | string; also?: Where[]; fulfillment: (current: Fulfillment) => Fulfillment; req?: Partial<PayloadRequest> },
): Promise<{ doc: OrderDoc; fulfillment: Fulfillment } | null> {
  const collection = opts.collections.orders as CollectionSlug
  const where: Where = {
    and: [{ id: { equals: args.id } }, { 'fulfillment.externalId': { exists: false } }, { 'fulfillment.status': { in: [UNKNOWN_OUTCOME, SENDING] } }, ...(args.also ?? [])],
  }
  const doc = (await payload.find({ pagination: false, collection, where, limit: 1, depth: 0, overrideAccess: true, req: args.req })).docs[0] as OrderDoc | undefined
  if (!doc) return null
  const fulfillment = args.fulfillment({ ...(doc.fulfillment ?? {}) })
  const claimed = await payload.db.updateOne({ collection, where, data: { fulfillment }, req: args.req })
  return claimed ? { doc, fulfillment } : null
}

/**
 * A signed Printify order event for an order we don't know by Printify id: if
 * its `external_id` is one of our `unknown` or `sending` orders (in this store), the create
 * did reach Printify. Record the Printify id and status. Returns whether it settled one.
 */
export async function settleFromPrintify(payload: Payload, opts: ResolvedPrintifyOptions, tenantId: number | string | null, order: PrintifyOrder): Promise<boolean> {
  const ref = externalRef(order)
  if (!ref || !order.id) return false
  const claimed = await claimUnknownOrder(payload, opts, {
    id: ref,
    also: opts.tenant ? [{ [opts.tenant.field ?? 'tenant']: { equals: tenantId } }] : [],
    fulfillment: (current) => sentFulfillment(current, order),
  })
  if (claimed) {
    await noteSettled(payload, opts.collections.sends, String(claimed.doc.id), order.id, order.status)
    payload.logger.info({ order: claimed.doc.id }, 'Printify order with an unknown outcome found in Printify by external_id; recorded')
  }
  return claimed != null
}

const sentFulfillment = (current: Fulfillment, order: PrintifyOrder): Fulfillment => ({
  ...current,
  provider: 'printify',
  externalId: order.id,
  error: null,
  submittedAt: current.submittedAt ?? new Date().toISOString(),
  ...fulfillmentFromPrintify(order),
})

export type SettleOutcome = 'sent' | 'resend'

/** Printify order ids are short letter-and-digit strings; anything else never reaches a request path. */
const PRINTIFY_ID = /^[A-Za-z0-9_-]{1,64}$/
/** At most this many pages of 50 are read when a resend looks for the order in Printify. */
const LOOKUP_PAGES = 100
const DEFAULT_RESEND_AFTER_MIN = 30
const MIN_RESEND_AFTER_MIN = 10

/** Whether a Printify order carries this order id, as `external_id` or `metadata.shop_order_id`. */
const carries = (o: PrintifyOrder, id: string) =>
  (o.external_id != null && String(o.external_id) === id) || (o.metadata?.shop_order_id != null && String(o.metadata.shop_order_id) === id)
const time = (v: unknown) => (typeof v === 'string' || v instanceof Date ? new Date(v).getTime() : NaN)
/** A non-empty query whose `and` and `or` lists are non-empty at every depth (an empty one matches every order). */
const isPlainWhere = (v: unknown): v is Where => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  const entries = Object.entries(v)
  return (
    entries.length > 0 &&
    entries.every(([k, sub]) => (k === 'and' || k === 'or' ? Array.isArray(sub) && sub.length > 0 && sub.every(isPlainWhere) : true))
  )
}
const minutes = (ms: number) => Math.max(1, Math.ceil(ms / 60_000))

/**
 * Settle an order whose Printify create had an unclear outcome (`fulfillment.status: 'unknown'`, or
 * `sending` for longer than a send can take):
 *
 * - `'sent'`: staff found it in Printify. The plugin reads that Printify order and records it only if
 *   it carries this order's id as `external_id` and no other order holds it, with Printify's status.
 * - `'resend'`: off unless `settle.resend` is on. After `settle.resendAfterMinutes`, the plugin looks
 *   through the shop's Printify orders for this order's id. Found once: it records that one. Not
 *   found: it sends the order, once. If it can't tell, it changes nothing.
 *
 * Allowed only when the plugin's `access.manage` answers exactly `true` and the orders collection's
 * `update` access allows this order (`true`, or a query the order matches). Refused with a
 * `PrintifySettleError` otherwise, and whenever the outcome can't be confirmed. The result says
 * `foundInPrintify` when a resend found the order already there.
 */
export async function settleUnknownOrder(
  payload: Payload,
  args: { order: number | string | { id: number | string }; outcome: SettleOutcome; printifyId?: string; req: PayloadRequest },
): Promise<SettleResult> {
  // Settling runs inside a transaction: the caller's, or one started here for this call alone. One
  // started here is committed whatever happens, so a send that reached Printify is never rolled back
  // to look unsent; it is rolled back only when the commit itself fails.
  // Its own copy of the request's transaction id and loader, so two settles sharing one request
  // never read or write through each other's transaction, and the caller's request is left as it was.
  const req = ownReq(args.req)
  const own = await initTransaction(req)
  try {
    const result = await settle(payload, { ...args, req })
    if (own) await commitTransaction(req)
    return result
  } catch (error) {
    if (own) await commitTransaction(req).catch(() => killTransaction(req))
    // Another write to this order landed first, inside its own transaction.
    if (writeConflict(error)) throw new PrintifySettleError('This order changed while it was being settled, so nothing changed here. Look at it again.', 409)
    throw error
  }
}

/** MongoDB's answer when two transactions write the same document: the later one is refused. */
const writeConflict = (error: unknown) => {
  const e = error as { code?: unknown; hasErrorLabel?: (label: string) => boolean } | null
  return e?.code === 112 || (typeof e?.hasErrorLabel === 'function' && e.hasErrorLabel('TransientTransactionError'))
}

type SettleResult = { order: number | string; outcome: SettleOutcome; fulfillment: Fulfillment; foundInPrintify?: boolean }

async function settle(
  payload: Payload,
  args: { order: number | string | { id: number | string }; outcome: SettleOutcome; printifyId?: string; req: PayloadRequest },
): Promise<SettleResult> {
  const opts = payload.config.custom?.printify as ResolvedPrintifyOptions | undefined
  if (!opts) throw new PrintifySettleError('The Printify plugin is not installed.', 500)
  const { req, outcome } = args
  const id = typeof args.order === 'object' && args.order ? args.order.id : args.order
  const printifyId = typeof args.printifyId === 'string' ? args.printifyId.trim() : ''

  let allowed: unknown = false
  try {
    allowed = opts.access?.manage ? await opts.access.manage({ req, id, data: { outcome, printifyId } } as never) : false
  } catch {
    allowed = false
  }
  if (allowed !== true) throw new PrintifySettleError('You can’t settle Printify orders.', 403)

  if (outcome !== 'sent' && outcome !== 'resend') throw new PrintifySettleError('Outcome must be "sent" or "resend".', 400)
  if (id == null || id === '') throw new PrintifySettleError('Say which order to settle.', 400)
  if (outcome === 'sent' && !printifyId) throw new PrintifySettleError('Give the Printify order id you found (printifyId).', 400)
  if (outcome === 'sent' && !PRINTIFY_ID.test(printifyId)) throw new PrintifySettleError('That doesn’t look like a Printify order id.', 400)
  if (!opts.enabled || !opts.apiToken || !opts.shopId) throw new PrintifySettleError('Printify is turned off here, so the order can’t be checked in Printify.', 409)
  if (outcome === 'resend' && !opts.settle?.resend)
    throw new PrintifySettleError('Resending is turned off. Find the order in Printify and settle it as sent, or turn on settle.resend.', 409)
  if (!(await maySend(opts.allowUnguardedSends, req))) throw new PrintifySettleError(NO_TRANSACTION_SETTLE, 500)

  // This store's orders only.
  const tenantField = opts.tenant?.field ?? 'tenant'
  let tenantId: number | string | null = null
  if (opts.tenant) {
    tenantId = await opts.tenant.resolve(payload)
    if (tenantId == null) throw new PrintifySettleError('This store has no tenant, so its orders can’t be settled.', 409)
  }

  // The orders collection's own update access, for this order: true, or a query the order must match.
  const collection = opts.collections.orders as CollectionSlug
  const update = payload.collections?.[collection]?.config.access?.update
  let access: unknown = false
  try {
    access = typeof update === 'function' ? await update({ req, id, data: {} } as never) : false
  } catch {
    access = false
  }
  if (access !== true && !isPlainWhere(access)) throw new PrintifySettleError('You can’t change this order.', 403)

  const inStore: Where[] = opts.tenant ? [{ [tenantField]: { equals: tenantId } }] : []
  const scope: Where[] = [{ id: { equals: id } }, ...inStore, ...(access === true ? [] : [access as Where])]
  const doc = (await payload.find({ collection, where: { and: scope }, limit: 1, depth: 0, pagination: false, overrideAccess: true, req })).docs[0] as OrderDoc | undefined
  if (!doc) {
    if (access !== true) throw new PrintifySettleError('You can’t change this order.', 403)
    throw new PrintifySettleError('There’s no such order in this store.', 404)
  }

  const f = doc.fulfillment ?? {}
  const now = Date.now()
  if (f.externalId) throw new PrintifySettleError('This order is already recorded as sent to Printify.', 409)
  const sendingFor = f.status === SENDING ? now - time(f.sendingAt) : NaN
  if (f.status === SENDING && !(sendingFor >= SENDING_STALE_MS))
    throw new PrintifySettleError('This order is being sent to Printify right now. Wait a few minutes, then look again.', 409)
  if (f.status !== UNKNOWN_OUTCOME && f.status !== SENDING)
    throw new PrintifySettleError('This order isn’t waiting to be settled: its Printify status isn’t unknown (someone may have settled it already).', 409)

  const client = clientOf(opts)
  const shopId = opts.shopId
  const notSent: Where = { 'fulfillment.externalId': { exists: false } }
  const settleable = (cutoffUnknown: number | null, cutoffSending: number): Where => ({
    or: [
      cutoffUnknown == null
        ? { 'fulfillment.status': { equals: UNKNOWN_OUTCOME } }
        : {
            or: [
              { and: [{ 'fulfillment.status': { equals: UNKNOWN_OUTCOME } }, { 'fulfillment.unknownAt': { less_than: new Date(cutoffUnknown).toISOString() } }] },
              {
                and: [
                  { 'fulfillment.status': { equals: UNKNOWN_OUTCOME } },
                  { 'fulfillment.unknownAt': { exists: false } },
                  { updatedAt: { less_than: new Date(cutoffUnknown).toISOString() } },
                ],
              },
            ],
          },
      { and: [{ 'fulfillment.status': { equals: SENDING } }, { 'fulfillment.sendingAt': { less_than: new Date(cutoffSending).toISOString() } }] },
    ],
  })

  /** Record a Printify order that carries this order's id, if it's still settleable and no other order holds it. */
  const recordFound = async (found: PrintifyOrder, settleWhere: Where) => {
    const holder = await payload.find({
      collection,
      where: { and: [{ 'fulfillment.externalId': { equals: found.id } }, { id: { not_equals: id } }, ...inStore] },
      limit: 1,
      depth: 0,
      pagination: false,
      overrideAccess: true,
      req,
    })
    if (holder.docs.length > 0) throw new PrintifySettleError('Another order is already recorded with that Printify order.', 409)
    const fulfillment = sentFulfillment(f, found)
    const claimed = await payload.db.updateOne({ collection, where: { and: [...scope, notSent, settleWhere] }, data: { fulfillment }, req })
    if (!claimed) throw new PrintifySettleError('This order isn’t waiting to be settled any more (someone may have settled it already).', 409)
    await noteSettled(payload, opts.collections.sends, String(id), found.id, found.status)
    payload.logger.info({ order: id, outcome }, 'Printify order with an unknown outcome settled by staff')
    return fulfillment
  }

  if (outcome === 'sent') {
    let found: PrintifyOrder
    try {
      found = await client.order(shopId, printifyId)
    } catch (error) {
      if (error instanceof PrintifyError && [400, 404, 422].includes(error.status))
        throw new PrintifySettleError('Printify has no order with that id in this shop.', 409)
      throw new PrintifySettleError('Couldn’t check the order in Printify, so nothing changed. Try again later.', 502)
    }
    if (!found || found.id !== printifyId) throw new PrintifySettleError('Printify answered with a different order, so nothing changed.', 502)
    if (!carries(found, String(id)))
      throw new PrintifySettleError('That Printify order belongs to another order: its external_id isn’t this order’s id.', 409)
    const fulfillment = await recordFound(found, settleable(null, now - SENDING_STALE_MS))
    return { order: id, outcome, fulfillment }
  }

  // Resend: a paid order, unknown for long enough, and not found in Printify.
  if (doc.status !== 'processing') throw new PrintifySettleError('This order is no longer paid, so it won’t be sent.', 409)
  const waitMs = Math.max(MIN_RESEND_AFTER_MIN, opts.settle?.resendAfterMinutes ?? DEFAULT_RESEND_AFTER_MIN) * 60_000
  const since = f.status === SENDING ? time(f.sendingAt) : f.unknownAt ? time(f.unknownAt) : time(doc.updatedAt)
  if (!(now - since >= waitMs))
    throw new PrintifySettleError(
      `Printify may still be creating this order. Try a resend again in ${Number.isNaN(since) ? minutes(waitMs) : minutes(waitMs - (now - since))} minutes.`,
      409,
    )

  const matches: PrintifyOrder[] = []
  try {
    for (let page = 1; ; page++) {
      const r = await client.ordersPage(shopId, page)
      if (!Array.isArray(r?.data)) throw new Error('unreadable order list')
      for (const o of r.data) {
        // An order we can't place could be this one, so the answer would be a guess.
        if (externalRef(o) == null) throw new Error('order without external_id')
        if (carries(o, String(id))) matches.push(o)
      }
      const last = Number(r.last_page)
      if (!Number.isFinite(last) || page >= last) break
      if (page >= LOOKUP_PAGES) throw new Error('too many orders to check')
    }
  } catch {
    throw new PrintifySettleError(
      'Couldn’t look through Printify’s orders to be sure this one isn’t there, so nothing was sent. Find it in Printify and settle it as sent, or try again later.',
      502,
    )
  }
  const cutoff = now - waitMs
  if (matches.length > 1) throw new PrintifySettleError('More than one Printify order carries this order’s id. Settle it as sent with the right one.', 409)
  if (matches.length === 1) {
    const fulfillment = await recordFound(matches[0]!, settleable(cutoff, cutoff))
    return { order: id, outcome, fulfillment, foundInPrintify: true }
  }

  const sent = await sendPaidOrder(opts, doc, req, { claim: [...scope, notSent, { status: { equals: 'processing' } }, settleable(cutoff, cutoff)] })
  if (sent.fulfillment?.externalId) {
    payload.logger.info({ order: id, outcome }, 'Printify order with an unknown outcome resent by staff')
    return { order: id, outcome, fulfillment: sent.fulfillment, foundInPrintify: sent.skipped === 'recorded' }
  }
  if (sent.skipped === 'taken') throw new PrintifySettleError('This order isn’t waiting to be settled any more (someone may have settled it already).', 409)
  if (sent.skipped === 'unlinked') throw new PrintifySettleError('An item’s Printify link doesn’t match its product, so nothing was sent. Run the Printify shop sync, then settle again.', 409)
  if (sent.skipped === 'unguarded') throw new PrintifySettleError(NO_TRANSACTION_SETTLE, 500)
  if (sent.skipped === 'held') throw new PrintifySettleError(`Sending was blocked, so nothing changed: ${sent.error ?? ''}`.trim(), 409)
  if (sent.skipped) throw new PrintifySettleError('This order has nothing to send to Printify from this store, so nothing changed.', 409)
  throw new PrintifySettleError(`Printify didn’t confirm the order. Its status is now ${String(sent.fulfillment?.status)}: ${String(sent.fulfillment?.error ?? '')}`.slice(0, 500), 502)
}

/** `POST /api/printify/orders/:id/settle` with `{ outcome, printifyId? }`, for the admin (signed-in session). */
export const settleEndpoint = (): Endpoint => ({
  path: '/printify/orders/:id/settle',
  method: 'post',
  handler: async (req: PayloadRequest) => {
    let body: Record<string, unknown> = {}
    try {
      body = ((await req.json?.()) ?? {}) as Record<string, unknown>
    } catch {
      return Response.json({ error: 'Send a JSON body: { "outcome": "sent" | "resend", "printifyId"?: string }' }, { status: 400 })
    }
    try {
      const result = await settleUnknownOrder(req.payload, {
        order: String(req.routeParams?.id ?? ''),
        outcome: body.outcome as SettleOutcome,
        printifyId: typeof body.printifyId === 'string' ? body.printifyId : undefined,
        req,
      })
      return Response.json(result)
    } catch (error) {
      if (error instanceof PrintifySettleError) return Response.json({ error: error.message }, { status: error.status })
      throw error
    }
  },
})
