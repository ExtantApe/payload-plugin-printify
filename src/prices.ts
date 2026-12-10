import { APIError, type CollectionAfterChangeHook, type CollectionBeforeChangeHook, type CollectionSlug, type PayloadRequest } from 'payload'

import { refuseInBulk } from './bulk'
import { clientOf } from './client'
import { askBeforeWrite, inTransaction, pushes, pushRefusal, take } from './guard'
import { mayManage, NOT_MANAGER } from './manage'
import type { ResolvedPrintifyOptions } from './types'

const idOf = (v: unknown) => (v && typeof v === 'object' ? String((v as { id: unknown }).id) : v ? String(v) : '')
// No context here: with `req`, a nested call's context is merged into the
// request's, and context.printify would mark the editor's own save as a sync.
const trusted = { overrideAccess: true } as const

/** What a price edit outside a transaction is refused with. */
export const NO_TRANSACTION_PRICE =
  'Price not changed: pushing a price to Printify needs a database transaction (MongoDB as a replica set, with Payload’s transactionOptions left on, and no disableTransaction on the update). Nothing was sent to Printify.'

/** What the later of two overlapping price edits on one Printify product is refused with. */
export const PRICE_BUSY =
  'Price not changed: this product or variant was being saved by someone else at the same moment. Nothing was sent to Printify. Reload and try again.'

/**
 * One Printify product at a time within this process. Printify replaces a product's whole variant
 * list, so a price push reads the list and writes it back; two of them at once for one product (a
 * bulk update runs its records in parallel in one transaction) would each write the other's old price.
 */
const queues = new Map<string, Promise<unknown>>()
async function oneAtATime<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const mine = (queues.get(key) ?? Promise.resolve()).then(fn, fn)
  const settled = mine.catch(() => undefined)
  queues.set(key, settled)
  try {
    return await mine
  } finally {
    if (queues.get(key) === settled) queues.delete(key)
  }
}

type PricePush = { productId: string; variantId: number; price: number }
const keyOf = (opts: ResolvedPrintifyOptions, id: unknown) => `${opts.collections.variants}/${String(id)}`

const WHOLE_CENTS = 'Printify prices are whole cents above zero.'

/**
 * Reads the Printify product and writes its variant list back with one price changed. `saved` says
 * Payload has already saved the variant, which decides what a failure says (see `pushRefusal`).
 */
async function sendPrice(opts: ResolvedPrintifyOptions, req: PayloadRequest, { productId, variantId, price }: PricePush, saved: boolean): Promise<void> {
  const client = clientOf(opts)
  let sent = false
  try {
    if (!Number.isInteger(price) || price <= 0) throw new APIError(WHOLE_CENTS, 400)
    await oneAtATime(`${opts.shopId}/${productId}`, async () => {
      const current = await client.product(opts.shopId!, productId)
      if (current.is_locked) throw new APIError('Printify is publishing this product; try again in a few minutes.', 409)
      if (!current.variants.some((v) => v.id === variantId)) throw new APIError('Printify no longer has this variant.', 409)
      sent = true
      // Printify replaces the variant list: send every variant, changing one price.
      await client.updateProduct(opts.shopId!, productId, {
        variants: current.variants.map((v) => ({ id: v.id, price: v.id === variantId ? price : v.price, is_enabled: v.is_enabled })),
      })
    })
  } catch (error) {
    throw await pushRefusal(req, error, { what: 'Price', old: 'price', saved, sent })
  }
}

/**
 * variants beforeChange (pushPrices): decides whether a price edited in Payload on a synced variant
 * may go to Printify, and holds the records it needs. Sync writes (context.printify) skip this.
 *
 * Inside a transaction nothing is sent here. The edit takes the product and the variant for its
 * transaction (see `take`) and leaves the push for `pushSavedPriceHook`, which runs after Payload
 * has checked every field and saved the variant. So a save Payload refuses (a field that fails its
 * check) sends nothing, and of two edits that overlap on one Printify product the later one is
 * refused with a 409 before anything is sent.
 *
 * Outside a transaction nothing can be held or rolled back, and the edit is refused unless the
 * host set `allowUnguardedSends` to exactly `true`. Then the price goes to Printify here, before
 * the save, as it always did: a refusal by Printify still stops the save, and a save Payload
 * refuses afterward has already reached Printify.
 */
export const pushVariantPriceHook =
  (opts: ResolvedPrintifyOptions): CollectionBeforeChangeHook =>
  async ({ data, originalDoc, operation, req, context }) => {
    if (operation !== 'update' || context.printify || !opts.enabled || !opts.pushPrices) return data
    const field = `priceIn${opts.currency}`
    const price = data[field]
    const variantId = originalDoc?.printify?.variantId as number | null | undefined
    if (variantId == null || typeof price !== 'number' || price === originalDoc?.[field]) return data
    // One of a bulk update's records, which the check before the update didn't see would push.
    refuseInBulk('price', req, opts.collections.variants)
    if (!Number.isInteger(price) || price <= 0) throw new APIError(WHOLE_CENTS, 400)

    if (!(await mayManage(opts, { req, action: 'price', id: originalDoc?.id, doc: originalDoc, data }))) throw new APIError(`Price not changed: ${NOT_MANAGER}`, 403)

    const product = (await req.payload.findByID({
      collection: opts.collections.products as CollectionSlug,
      id: idOf(originalDoc?.product),
      depth: 0,
      draft: true,
      req,
      ...trusted,
    })) as { printify?: { productId?: string | null } }
    const productId = product?.printify?.productId
    if (!productId) return data

    await askBeforeWrite(req, 'Price not changed', () => opts.beforePrintifyWrite?.({ action: 'price', doc: originalDoc, data, req }))
    const push: PricePush = { productId, variantId, price }
    if ((await inTransaction(req)) === true) {
      // The product first, then the variant, in every edit. From here to the commit no other
      // transaction can save either, so this request's own save of the variant can't lose.
      await take(req, opts.collections.products, idOf(originalDoc?.product), PRICE_BUSY)
      await take(req, opts.collections.variants, originalDoc?.id, PRICE_BUSY)
      pushes.set(req, keyOf(opts, originalDoc?.id), push)
      return data
    }
    if (opts.allowUnguardedSends !== true) throw new APIError(NO_TRANSACTION_PRICE, 409)
    await sendPrice(opts, req, push, false)
    return data
  }

/**
 * variants afterChange (pushPrices): sends the price `pushVariantPriceHook` allowed, now that
 * Payload has checked and saved the variant inside the transaction. If Printify refuses (blocked,
 * product locked while publishing, API error) this throws. Payload then rolls the save back, except
 * for a record of a bulk update that saves its records together (one runs only under
 * `allowUnguardedSends`): that one is kept, and the error says so (see `pushRefusal`). It sends the price that was saved. Runs last of the plugin's hooks.
 */
export const pushSavedPriceHook =
  (opts: ResolvedPrintifyOptions): CollectionAfterChangeHook =>
  async ({ doc, previousDoc, req, context }) => {
    const push = pushes.take<PricePush>(req, keyOf(opts, doc?.id))
    if (!push || context.printify) return doc
    // What was saved, in case a later hook changed it. A response narrowed by `select` may leave it out.
    const field = `priceIn${opts.currency}`
    const saved = doc[field]
    const price = typeof saved === 'number' ? saved : push.price
    // Nothing to send when the price ended up as it was: a later hook put it back, or the push was
    // left waiting by an earlier save on this request that Payload refused.
    if (price === previousDoc?.[field]) return doc
    await sendPrice(opts, req, { ...push, price }, true)
    return doc
  }

/** variants afterChange: keep the product's "from" price (lowest published variant) current after an edit. */
export const productFromPriceHook =
  (opts: ResolvedPrintifyOptions): CollectionAfterChangeHook =>
  async ({ doc, previousDoc, req, context }) => {
    const field = `priceIn${opts.currency}`
    if (context.printify || !opts.enabled || doc.printify?.variantId == null || doc[field] === previousDoc?.[field]) return doc
    const product = idOf(doc.product)
    const { docs } = await req.payload.find({
      pagination: false,
      collection: opts.collections.variants as CollectionSlug,
      where: { and: [{ product: { equals: product } }, { _status: { equals: 'published' } }] },
      limit: 500,
      depth: 0,
      req,
      ...trusted,
    })
    const prices = (docs as unknown as Record<string, unknown>[]).map((v) => v[field]).filter((p): p is number => typeof p === 'number')
    if (prices.length)
      // whitehat-allow context-on-shared-req: passes no context on purpose (see the note at the top of this file), so nothing is merged into the caller's context and the editor's own save is not marked as a sync.
      await req.payload.update({
        collection: opts.collections.products as CollectionSlug,
        id: product,
        data: { [field]: Math.min(...prices) } as never,
        req,
        ...trusted,
      })
    return doc
  }
