import type { CollectionAfterChangeHook, CollectionSlug, PayloadRequest, Where } from 'payload'

import { clientOf, outcomeUnknown, PrintifyError, type PrintifyOrder } from './client'
import { COPIED } from './fields'
import { maySend, NO_TRANSACTION_ERROR } from './guard'
import { claimLedger, noteLedger } from './ledger'
import { asPlugin } from './own'
import { childReq, ownReq } from './request'
import type { ResolvedPrintifyOptions } from './types'

const idOf = (v: unknown) => (v && typeof v === 'object' ? String((v as { id: unknown }).id) : v ? String(v) : '')
type Address = Partial<Record<'firstName' | 'lastName' | 'phone' | 'country' | 'state' | 'addressLine1' | 'addressLine2' | 'city' | 'postalCode', string | null>>

/** `fulfillment.status` of an order whose create may or may not have reached Printify. */
export const UNKNOWN_OUTCOME = 'unknown'
/** `fulfillment.status` while the create is out: set before the call, replaced by its answer. */
export const SENDING = 'sending'
/**
 * A `sending` order older than this was left by a process that stopped mid-send, so its outcome is
 * unknown too. Each Printify call times out after 20 seconds; this leaves plenty of room.
 */
export const SENDING_STALE_MS = 10 * 60_000

/** The order id Printify holds for one of its orders, from `external_id` or `metadata.shop_order_id`. */
export const externalRef = (o: PrintifyOrder): string | null => {
  const ref = o.external_id ?? o.metadata?.shop_order_id
  return ref == null || ref === '' ? null : String(ref)
}

/**
 * orders afterChange: when an order becomes paid ("processing"), create the
 * Printify order for its Printify items (our order id as external_id).
 * Failures and blocks are recorded on the order, never thrown: the customer
 * has already paid.
 *
 * The create is sent once. While it is out the order is `sending`. If it fails
 * with a 5xx, a timeout or a network error, Printify may have created the order
 * anyway, so the order is marked `fulfillment.status: 'unknown'` and this hook
 * never sends it again on its own. A signed Printify order webhook carrying that `external_id` settles it,
 * or staff settle it with `settleUnknownOrder` (see settle.ts).
 */
export const submitOrderHook =
  (opts: ResolvedPrintifyOptions): CollectionAfterChangeHook =>
  async ({ doc, previousDoc, operation, req, context }) => {
    if (context.printify || !opts.enabled || doc.status !== 'processing') return doc
    if (doc.fulfillment?.externalId) return doc
    if ([UNKNOWN_OUTCOME, SENDING, COPIED].includes(doc.fulfillment?.status)) return doc
    if (operation === 'update' && previousDoc?.status === 'processing') return doc
    await sendPaidOrder(opts, doc, req)
    return doc
  }

/**
 * What `sendPaidOrder` did. `fulfillment` is what it recorded on the order (null when it recorded
 * nothing); `skipped` says why it didn't send: another store's order, no Printify items, the claim
 * was taken (someone else is sending or settled it, or the send ledger holds a send whose outcome
 * is unknown), `beforePrintifyWrite` blocked it, the request had no database transaction to send in
 * (see guard.ts), the send ledger already held a Printify order for it (`recorded`: recorded on the
 * order again, nothing created), or the ledger couldn't be written (`unrecorded`: nothing sent).
 */
export type SendResult = {
  fulfillment: Record<string, unknown> | null
  skipped?: 'not-ours' | 'no-items' | 'taken' | 'held' | 'unlinked' | 'unguarded' | 'recorded' | 'unrecorded'
  error?: string
}

/** Why an order with Printify items wasn't sent because a line's Printify link doesn't hold up. */
export const UNLINKED_ERROR =
  'Not sent: an item’s Printify link doesn’t match its product. Run the Printify shop sync, then send the order again (set it back to pending, then to processing).'

/**
 * Create the Printify order for a paid order's Printify items, once, and record
 * the result on the order.
 *
 * The send is claimed first in one conditional database write, so only one caller reaches Printify.
 * By default the claim takes an order with no Printify id that isn't `unknown` or `sending`.
 * Settling passes its own `claim` conditions instead; then a block by `beforePrintifyWrite` records
 * nothing, so the order keeps its unknown state.
 *
 * Then the send ledger (ledger.ts) is claimed, outside the request's transaction: only the caller
 * that claims it calls Printify, so an order whose earlier send was rolled back or saved over is
 * never created twice.
 */
export async function sendPaidOrder(
  opts: ResolvedPrintifyOptions,
  doc: Record<string, any>,
  callerReq: PayloadRequest,
  settle?: { claim: Where[] },
): Promise<SendResult> {
  // This send keeps the transaction the caller is in now, whatever else shares the caller's request.
  const req = ownReq(callerReq)
  const { payload } = req
  if (opts.tenant) {
    const owner = await opts.tenant.resolve(payload)
    if (owner == null || idOf(doc[opts.tenant.field ?? 'tenant']) !== String(owner)) return { fulfillment: null, skipped: 'not-ours' }
  }

  // Each line is sent as the Printify product and variant the sync wrote on the variant. The
  // variant's product must be the one the sync linked to that same Printify product; if any line
  // fails that, nothing is sent.
  const lineItems: { product_id: string; variant_id: number; quantity: number }[] = []
  let unlinked = false
  for (const item of (doc.items ?? []) as { variant?: unknown; quantity: number }[]) {
    if (!item.variant) continue
    const variant = (await payload.findByID({ collection: opts.collections.variants as CollectionSlug, id: idOf(item.variant), depth: 1, draft: true, req })) as {
      printify?: { variantId?: number | null; productId?: string | null }
      product?: { printify?: { productId?: string | null } } | string
    }
    const link = variant?.printify
    if (link?.variantId == null) continue
    const product = typeof variant.product === 'object' ? variant.product : null
    if (!link.productId || link.productId !== product?.printify?.productId) unlinked = true
    else lineItems.push({ product_id: link.productId, variant_id: link.variantId, quantity: item.quantity })
  }
  if (!unlinked && lineItems.length === 0) return { fulfillment: null, skipped: 'no-items' }

  const orders = opts.collections.orders as CollectionSlug
  const sendable: Where[] = [
    { id: { equals: doc.id } },
    { 'fulfillment.externalId': { exists: false } },
    { 'fulfillment.status': { not_in: [UNKNOWN_OUTCOME, SENDING, COPIED] } },
  ]
  // Send only inside a live database transaction on this request, unless the host opted out.
  // Otherwise nothing is sent, and the order is marked failed in a conditional write that never
  // replaces a send or a Printify id, so it can be sent once transactions are on.
  if (!(await maySend(opts.allowUnguardedSends, req))) {
    payload.logger.error({ order: doc.id }, 'Printify order not sent: sending needs MongoDB transactions (or the allowUnguardedSends option)')
    if (settle) return { fulfillment: null, skipped: 'unguarded', error: NO_TRANSACTION_ERROR }
    const failed = { ...(doc.fulfillment ?? {}), provider: 'printify', status: 'failed', error: NO_TRANSACTION_ERROR }
    const marked = await payload.db.updateOne({ collection: orders, where: { and: sendable }, data: { fulfillment: failed }, req })
    return { fulfillment: marked ? failed : null, skipped: 'unguarded', error: NO_TRANSACTION_ERROR }
  }
  const record = async (fulfillment: Record<string, unknown>) => {
    const written = { provider: 'printify', ...fulfillment }
    const { doc: saved, saved: landed } = await asPlugin({ collection: orders, id: doc.id, field: 'fulfillment', values: written }, (context) =>
      payload.update({ collection: orders, id: doc.id, data: { fulfillment: written } as never, context, req: childReq(req) }) as Promise<Record<string, any>>,
    )
    if (!landed) {
      // Something else on this request kept the record from landing. Write it straight to the
      // database, so an order Printify may have is never left looking unsent, but only while the
      // order still holds what the update saved: a newer Printify state is never replaced.
      payload.logger.error({ order: doc.id }, 'Printify result was not saved by the update; writing it directly')
      const now = (saved?.fulfillment ?? {}) as Record<string, unknown>
      const same = (v: unknown) => (v == null ? { exists: false } : { equals: v })
      const forced = await payload.db.updateOne({
        collection: orders,
        where: { and: [{ id: { equals: doc.id } }, { 'fulfillment.status': same(now.status) }, { 'fulfillment.externalId': same(now.externalId) }] },
        data: { fulfillment: { ...now, ...written } },
        req,
      })
      if (!forced) payload.logger.error({ order: doc.id }, 'Printify result not written: the order changed meanwhile. Check it against Printify.')
    }
    return written
  }
  if (unlinked) {
    payload.logger.error({ order: doc.id }, 'Printify order not sent: an item’s Printify link does not match its product')
    if (settle) return { fulfillment: null, skipped: 'unlinked', error: UNLINKED_ERROR }
    return { fulfillment: await record({ status: 'failed', error: UNLINKED_ERROR }), skipped: 'unlinked', error: UNLINKED_ERROR }
  }
  try {
    await opts.beforePrintifyWrite?.({ action: 'order', doc, req })
  } catch (error) {
    const message = (error as Error).message
    if (settle) return { fulfillment: null, skipped: 'held', error: message }
    return { fulfillment: await record({ status: 'held', error: message }), skipped: 'held', error: message }
  }
  // Claim the send in one conditional write before calling Printify, so of two saves that pay the
  // same order at once only one gets here. Until the answer is recorded the order is `sending`; if
  // the process stops, it stays `sending`, and after SENDING_STALE_MS settling treats it like
  // `unknown`.
  const claim: Where[] = settle?.claim ?? sendable
  const claimed = await payload.db.updateOne({
    collection: opts.collections.orders as CollectionSlug,
    where: { and: claim },
    data: {
      fulfillment: {
        ...(doc.fulfillment ?? {}),
        provider: 'printify',
        status: SENDING,
        sendingAt: new Date().toISOString(),
        unknownAt: null,
        error: `Sending to Printify. If this stays, the outcome is unknown: check Printify for external_id ${String(doc.id)} before sending again.`,
      },
    },
    req,
  })
  if (!claimed) return { fulfillment: null, skipped: 'taken' }

  // The ledger outlives this request's transaction. If an earlier send of this order already
  // reached Printify (and its record on the order was rolled back or saved over), record that
  // Printify order again; if an earlier send's outcome is unknown, leave the order for staff.
  let attempt: number
  try {
    const ledger = await claimLedger(payload, opts.collections.sends, String(doc.id), settle != null)
    if (!ledger.ok) {
      const e = ledger.entry
      if (e.externalId) {
        payload.logger.warn({ order: doc.id }, 'Printify already has this order from an earlier send; recorded it again, nothing sent')
        return {
          fulfillment: await record({ externalId: e.externalId, status: e.printifyStatus || 'submitted', error: null, submittedAt: e.updatedAt ?? new Date().toISOString() }),
          skipped: 'recorded',
        }
      }
      payload.logger.error({ order: doc.id }, 'Printify order not sent: an earlier send of this order has an unknown outcome')
      return {
        fulfillment: await record({
          status: UNKNOWN_OUTCOME,
          unknownAt: new Date().toISOString(),
          error: `Outcome unknown: this order was sent to Printify before. Check Printify for external_id ${String(doc.id)} before sending again.`,
        }),
        skipped: 'taken',
      }
    }
    attempt = ledger.attempt
  } catch (error) {
    const message = `Not sent: the Printify send couldn’t be recorded (${(error as Error).message}). Send the order again (set it back to pending, then to processing).`.slice(0, 500)
    payload.logger.error({ order: doc.id }, message)
    return { fulfillment: await record({ status: 'failed', error: message }), skipped: 'unrecorded', error: message }
  }
  const note = (result: Parameters<typeof noteLedger>[4]) => noteLedger(payload, opts.collections.sends, String(doc.id), attempt, result)
  const a = (doc.shippingAddress ?? {}) as Address
  const client = clientOf(opts)
  let created: { id: string }
  try {
    created = await client.createOrder(opts.shopId!, {
      external_id: String(doc.id),
      label: String(doc.id),
      line_items: lineItems,
      shipping_method: opts.shippingMethod,
      send_shipping_notification: false,
      address_to: {
        first_name: a.firstName ?? '',
        last_name: a.lastName ?? '',
        email: (doc.customerEmail as string | undefined) ?? undefined,
        phone: a.phone ?? undefined,
        country: a.country ?? '',
        region: a.state ?? undefined,
        address1: a.addressLine1 ?? '',
        address2: a.addressLine2 ?? undefined,
        city: a.city ?? '',
        zip: a.postalCode ?? '',
      },
    })
  } catch (error) {
    const message = (error as Error).message
    const existing = error instanceof PrintifyError && error.status === 409 ? existingOrder(error.body, String(doc.id)) : null
    if (existing) {
      // Printify already has an order with this external_id: record it, never create another.
      payload.logger.warn({ order: doc.id }, 'Printify already had an order with this external_id; recorded it')
      const current = await client.order(opts.shopId!, existing).catch(() => null)
      await note({ status: 'sent', externalId: existing, printifyStatus: current && current.id === existing ? current.status : null })
      return {
        fulfillment: await record({
          externalId: existing,
          status: 'submitted',
          ...(current && current.id === existing ? fulfillmentFromPrintify(current) : {}),
          error: null,
          submittedAt: new Date().toISOString(),
        }),
      }
    }
    // A 409 that doesn't name this order may still mean Printify has it: unknown, never failed.
    if (outcomeUnknown(error) || (error instanceof PrintifyError && error.status === 409)) {
      payload.logger.error({ order: doc.id }, `Printify order outcome unknown: ${message}`)
      await note({ status: 'unknown' })
      return {
        fulfillment: await record({
          status: UNKNOWN_OUTCOME,
          unknownAt: new Date().toISOString(),
          error: `Outcome unknown, check Printify before sending again (external_id ${String(doc.id)}). ${message}`.slice(0, 500),
        }),
      }
    }
    payload.logger.error({ order: doc.id }, `Printify order failed: ${message}`)
    await note({ status: 'failed' })
    return { fulfillment: await record({ status: 'failed', error: message.slice(0, 500) }) }
  }
  await note({ status: 'sent', externalId: created.id, printifyStatus: 'on-hold' })
  try {
    if (opts.sendToProduction) await client.sendToProduction(opts.shopId!, created.id)
    return {
      fulfillment: await record({
        externalId: created.id,
        status: opts.sendToProduction ? 'sending-to-production' : 'on-hold',
        error: null,
        submittedAt: new Date().toISOString(),
      }),
    }
  } catch (error) {
    // The order exists in Printify: keep its id so it is never created twice.
    payload.logger.error({ order: doc.id }, `Printify send to production failed: ${(error as Error).message}`)
    return { fulfillment: await record({ externalId: created.id, status: 'failed', error: (error as Error).message.slice(0, 500), submittedAt: new Date().toISOString() }) }
  }
}

/** The Printify id in a 409 body that names an existing order with this external_id, else null. */
function existingOrder(body: string, externalId: string): string | null {
  try {
    const order = (JSON.parse(body) as { order?: { id?: unknown; external_id?: unknown } } | null)?.order
    return order && typeof order.id === 'string' && order.id && String(order.external_id) === externalId ? order.id : null
  } catch {
    return null
  }
}

/** Printify's status and shipments, as stored on the order. */
export const fulfillmentFromPrintify = (o: PrintifyOrder) => ({
  status: o.status,
  shipments: (o.shipments ?? []).map((s) => ({ carrier: s.carrier, number: s.number, url: s.url, deliveredAt: s.delivered_at ?? null })),
})
