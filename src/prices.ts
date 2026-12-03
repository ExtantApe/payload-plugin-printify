import { APIError, type CollectionAfterChangeHook, type CollectionBeforeChangeHook, type CollectionSlug, type PayloadRequest } from 'payload'

import { clientOf, PrintifyError } from './client'
import { inTransaction } from './guard'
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

/** MongoDB's answer to a write on a record another transaction changed first. */
const isWriteConflict = (error: unknown) => {
  const e = error as { code?: unknown; codeName?: unknown; hasErrorLabel?: (label: string) => boolean } | null
  return e != null && typeof e === 'object' && (e.code === 112 || e.codeName === 'WriteConflict' || e.hasErrorLabel?.('TransientTransactionError') === true)
}

/**
 * Take a record for this request's transaction by writing its `updatedAt`. MongoDB lets one
 * transaction at a time write a record: a second one that tries, or one that read the record before
 * another's change was committed, is refused at once. The record stays taken until the transaction
 * commits or rolls back.
 */
async function take(req: PayloadRequest, collection: string, id: unknown): Promise<void> {
  let taken: unknown
  try {
    taken = await req.payload.db.updateOne({ collection: collection as CollectionSlug, where: { id: { equals: id as string } }, data: {}, req })
  } catch (error) {
    if (isWriteConflict(error)) throw new APIError(PRICE_BUSY, 409)
    throw error
  }
  if (!taken) throw new APIError(PRICE_BUSY, 409)
}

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

/**
 * variants beforeChange (pushPrices): a price edited in Payload on a synced
 * variant is written to the Printify product first; if Printify refuses
 * (blocked, product locked while publishing, API error) the edit is refused
 * too, so the two never disagree. Sync writes (context.printify) skip this.
 *
 * Before Printify is read or written, the edit takes the product and the variant for its
 * transaction (see `take`). Of two edits that overlap on one Printify product, the later one is
 * refused with a 409 before it sends anything, so the price Printify ends on is the one Payload
 * saves. Outside a transaction nothing can be taken, and the edit is refused unless the host set
 * `allowUnguardedSends`.
 */
export const pushVariantPriceHook =
  (opts: ResolvedPrintifyOptions): CollectionBeforeChangeHook =>
  async ({ data, originalDoc, operation, req, context }) => {
    if (operation !== 'update' || context.printify || !opts.enabled || !opts.pushPrices) return data
    const field = `priceIn${opts.currency}`
    const price = data[field]
    const variantId = originalDoc?.printify?.variantId as number | null | undefined
    if (variantId == null || typeof price !== 'number' || price === originalDoc?.[field]) return data
    if (!Number.isInteger(price) || price <= 0) throw new APIError('Printify prices are whole cents above zero.', 400)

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

    try {
      await opts.beforePrintifyWrite?.({ action: 'price', doc: originalDoc, data, req })
    } catch (error) {
      throw new APIError(`Price not changed: ${(error as Error).message}`, 403)
    }
    // The product first, then the variant, in every edit. From here to the commit no other
    // transaction can save either, so this request's own save of the variant can't lose after the push.
    if (await inTransaction(req)) {
      await take(req, opts.collections.products, idOf(originalDoc?.product))
      await take(req, opts.collections.variants, originalDoc?.id)
    } else if (!opts.allowUnguardedSends) throw new APIError(NO_TRANSACTION_PRICE, 409)

    const client = clientOf(opts)
    try {
      await oneAtATime(`${opts.shopId}/${productId}`, async () => {
        const current = await client.product(opts.shopId!, productId)
        if (current.is_locked) throw new APIError('Printify is publishing this product; try again in a few minutes.', 409)
        if (!current.variants.some((v) => v.id === variantId)) throw new APIError('Printify no longer has this variant.', 409)
        // Printify replaces the variant list: send every variant, changing one price.
        await client.updateProduct(opts.shopId!, productId, {
          variants: current.variants.map((v) => ({ id: v.id, price: v.id === variantId ? price : v.price, is_enabled: v.is_enabled })),
        })
      })
    } catch (error) {
      if (error instanceof APIError) throw error
      const reason = error instanceof PrintifyError ? `Printify answered ${error.status}` : (error as Error).message
      throw new APIError(`Price not changed: ${reason}.`, 502)
    }
    return data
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
      await req.payload.update({
        collection: opts.collections.products as CollectionSlug,
        id: product,
        data: { [field]: Math.min(...prices) } as never,
        req,
        ...trusted,
      })
    return doc
  }
