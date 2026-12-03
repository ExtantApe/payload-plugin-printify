import { APIError, isolateObjectProperty, type CollectionBeforeOperationHook, type CollectionSlug, type PayloadRequest, type Where } from 'payload'

import type { ResolvedPrintifyOptions } from './types'

/**
 * Bulk edits (an update by query: REST `PATCH /<collection>?where=...`, the Local API's `update`
 * with `where`, the admin's Edit many, Publish many and Unpublish many) that would push a price or
 * a publish or unpublish to Printify are refused as a whole, before Payload saves any record and
 * before anything is sent. Payload saves a bulk update's records together and keeps a record whose
 * hook failed, so a record Printify refused could not be rolled back. An edit of one record can.
 *
 * `allowUnguardedSends: true` turns the refusal off, as it does the plugin's other guards.
 */

type Kind = 'price' | 'visibility'

const route = (req: PayloadRequest, slug: string) => `PATCH ${req.payload.config.routes.api}/${slug}/{id}`

/** What a bulk edit that would push a price is refused with. */
export const bulkPriceRefusal = (req: PayloadRequest, slug: string) =>
  `Price not changed: prices that go to Printify can’t be edited in bulk. Nothing was saved and nothing was sent to Printify. Edit one variant at a time (${route(req, slug)}, or an update by id).`

/** What a bulk edit that would publish or unpublish in Printify is refused with. */
export const bulkVisibilityRefusal = (req: PayloadRequest, slug: string) =>
  `Not changed: products that are published or unpublished in Printify too can’t be published or unpublished in bulk. Nothing was saved and nothing was sent to Printify. Publish or unpublish one product at a time (${route(req, slug)}, or an update by id).`

const refusalOf = (kind: Kind, req: PayloadRequest, slug: string) => new APIError(kind === 'price' ? bulkPriceRefusal(req, slug) : bulkVisibilityRefusal(req, slug), 400, null, true)

// The requests of bulk updates that passed the check below. Each is a copy made for that update
// alone, so nothing has to be cleared when the update ends or throws.
const bulkRequests = new WeakSet<object>()

/** Refuses a push that a record of a bulk update would make after all. Called by the price and visibility hooks. */
export function refuseInBulk(kind: Kind, req: PayloadRequest, slug: string): void {
  if (bulkRequests.has(req)) throw refusalOf(kind, req, slug)
}

const isTrue = (v: unknown) => v === true || v === 'true'

/** The records this bulk update would push for, as a query, or null when what it sets can't push anything. */
function wouldPush(opts: ResolvedPrintifyOptions, kind: Kind, args: { data?: unknown; draft?: unknown }, req: PayloadRequest): Where | null {
  const data = (args.data && typeof args.data === 'object' ? args.data : {}) as Record<string, unknown>
  if (kind === 'price') {
    const field = `priceIn${opts.currency}`
    const price = data[field]
    if (typeof price !== 'number') return null
    return { and: [{ 'printify.variantId': { exists: true } }, { [field]: { not_equals: price } }] }
  }
  // Payload sets the status to draft itself when it saves a draft.
  const next = data._status === 'published' || data._status === 'draft' ? data._status : isTrue(args.draft) ? 'draft' : null
  if (next === null) return null
  // Saving a draft leaves a published product published (see the visibility hook).
  if (next === 'draft' && isTrue((req.query as Record<string, unknown> | undefined)?.draft)) return null
  return { and: [{ 'printify.productId': { exists: true } }, { _status: next === 'published' ? { not_equals: 'published' } : { equals: 'published' } }] }
}

/**
 * products and variants beforeOperation: refuses a bulk update that would push a price (`kind`
 * `'price'`, on variants) or a publish or unpublish (`'visibility'`, on products) to Printify.
 *
 * A bulk update is let through when it can't push: it sets no price or status, or no record it
 * matches is linked to Printify with a different price or status. That is checked with one query
 * for the records the update names, read as the caller may read them. A record that would push
 * anyway (it changed after the check, or the caller can update what it can't read) is refused on its
 * own by the price or visibility hook, through `refuseInBulk`, before it is saved or sent.
 */
export const refuseBulkPush =
  (opts: ResolvedPrintifyOptions, kind: Kind): CollectionBeforeOperationHook =>
  async ({ args, operation, req, context }) => {
    const a = args as { id?: unknown; where?: Where; data?: unknown; draft?: unknown; overrideAccess?: unknown; trash?: unknown }
    if (operation !== 'update' || a.id !== undefined || a.where === undefined) return args
    if (context?.printify || !opts.enabled || opts.allowUnguardedSends === true) return args
    if (!(kind === 'price' ? opts.pushPrices : opts.pushVisibility)) return args
    const slug = kind === 'price' ? opts.collections.variants : opts.collections.products
    const pushing = wouldPush(opts, kind, a, req)
    if (pushing !== null) {
      const found = await req.payload.find({
        collection: slug as CollectionSlug,
        where: { and: [a.where, pushing] },
        limit: 1,
        depth: 0,
        pagination: false,
        draft: isTrue(a.draft),
        trash: a.trash === true,
        overrideAccess: a.overrideAccess === true,
        req,
      })
      if (found.docs.length > 0) throw refusalOf(kind, req, slug)
    }
    // The update runs on its own copy of the request, which the hooks of its records are given.
    const own = isolateObjectProperty(req, ['printifyBulk' as keyof PayloadRequest])
    bulkRequests.add(own)
    return { ...args, req: own } as typeof args
  }
