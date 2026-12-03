import { APIError, type CollectionAfterChangeHook, type CollectionBeforeChangeHook, type PayloadRequest } from 'payload'

import { refuseInBulk } from './bulk'
import { clientOf } from './client'
import { askBeforeWrite, inTransaction, pushes, pushRefusal, take } from './guard'
import { mayManage, NOT_MANAGER } from './manage'
import type { ResolvedPrintifyOptions } from './types'

/** What a publish or unpublish that overlaps another save of the product is refused with. */
export const VISIBILITY_BUSY =
  'Not changed: this product was being saved by someone else at the same moment. Nothing was sent to Printify. Reload and try again.'

type VisibilityPush = { productId: string; next: 'draft' | 'published' }
const keyOf = (opts: ResolvedPrintifyOptions, id: unknown) => `${opts.collections.products}/${String(id)}`

/**
 * Publishes or unpublishes the Printify product, unless Printify has it locked. `saved` says Payload
 * has already saved the product, which decides what a failure says (see `pushRefusal`).
 */
async function sendVisibility(opts: ResolvedPrintifyOptions, req: PayloadRequest, { productId, next }: VisibilityPush, saved: boolean): Promise<void> {
  const client = clientOf(opts)
  let sent = false
  try {
    const current = await client.product(opts.shopId!, productId)
    if (current.is_locked) throw new APIError('Printify is publishing this product; try again in a few minutes.', 409)
    sent = true
    if (next === 'published') await client.publish(opts.shopId!, productId)
    else await client.unpublish(opts.shopId!, productId)
  } catch (error) {
    throw await pushRefusal(req, error, { what: 'Visibility', old: 'visibility', saved, sent })
  }
}

/**
 * products beforeChange (pushVisibility): decides whether publishing or unpublishing a synced
 * product in Payload may publish or unpublish it in Printify. Sync writes (context.printify) skip
 * this; they copy Printify's `visible` the other way.
 *
 * Inside a transaction nothing is sent here. The change takes the product for its transaction (see
 * `take`) and leaves the push for `pushSavedVisibilityHook`, which runs after Payload has checked
 * every field and saved the product. So a save Payload refuses sends nothing, and a publish or
 * unpublish that overlaps another one, or a price edit of one of the product's variants, is refused
 * with a 409 before anything is sent.
 *
 * Outside a transaction nothing can be held or rolled back, so the change goes to Printify here,
 * before the save, as it always did: a refusal by Printify still stops the save, and a save Payload
 * refuses afterward has already reached Printify.
 */
export const pushVisibilityHook =
  (opts: ResolvedPrintifyOptions): CollectionBeforeChangeHook =>
  async ({ data, originalDoc, operation, req, context }) => {
    if (operation !== 'update' || context.printify || !opts.enabled || !opts.pushVisibility) return data
    const productId = originalDoc?.printify?.productId as string | null | undefined
    const next = data._status
    if (!productId || (next !== 'published' && next !== 'draft')) return data
    // "Save draft" on a published product also sends _status 'draft' but leaves
    // it published; only Publish/Unpublish (no ?draft=true) change visibility.
    const draft = (req.query as Record<string, unknown> | undefined)?.draft
    if (next === 'draft' && (draft === 'true' || draft === true)) return data
    const was = originalDoc?._status === 'published'
    if ((next === 'published') === was) return data
    // One of a bulk update's records, which the check before the update didn't see would push.
    refuseInBulk('visibility', req, opts.collections.products)

    if (!(await mayManage(opts, { req, action: 'visibility', id: originalDoc?.id, doc: originalDoc, data }))) throw new APIError(`Not changed: ${NOT_MANAGER}`, 403)
    await askBeforeWrite(req, next === 'published' ? 'Not published' : 'Not unpublished', () => opts.beforePrintifyWrite?.({ action: 'visibility', doc: originalDoc, data, req }))
    const push: VisibilityPush = { productId, next }
    if (await inTransaction(req)) {
      await take(req, opts.collections.products, originalDoc?.id, VISIBILITY_BUSY)
      pushes.set(req, keyOf(opts, originalDoc?.id), push)
      return data
    }
    await sendVisibility(opts, req, push, false)
    return data
  }

/**
 * products afterChange (pushVisibility): sends the publish or unpublish `pushVisibilityHook`
 * allowed, now that Payload has checked and saved the product inside the transaction. If Printify
 * refuses (blocked, locked while publishing, API error) this throws. Payload then rolls the save
 * back, except for a record of a bulk update that saves its records together (one runs only under
 * `allowUnguardedSends`): that one is kept, and the error says so (see `pushRefusal`).
 */
export const pushSavedVisibilityHook =
  (opts: ResolvedPrintifyOptions): CollectionAfterChangeHook =>
  async ({ doc, previousDoc, req, context }) => {
    const push = pushes.take<VisibilityPush>(req, keyOf(opts, doc?.id))
    if (!push || context.printify) return doc
    // Nothing to send when the status ended up as it was: a later hook put it back, or the push was
    // left waiting by an earlier save on this request that Payload refused. `select` may leave it out.
    const now = typeof doc._status === 'string' ? doc._status : push.next
    if (now !== push.next || (now === 'published') === (previousDoc?._status === 'published')) return doc
    await sendVisibility(opts, req, push, true)
    return doc
  }
