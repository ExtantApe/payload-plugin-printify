import type { PayloadRequest } from 'payload'
import { describe, expect, it } from 'vitest'

import { bulkPriceRefusal, bulkVisibilityRefusal, refuseBulkPush, refuseInBulk } from '../src/bulk'
import type { ResolvedPrintifyOptions } from '../src/types'

// The bulk refusal on a small fake Payload. real-db.test.ts runs it through REST and the Local API.
const options = (over: Partial<ResolvedPrintifyOptions> = {}) =>
  ({
    enabled: true,
    pushPrices: true,
    pushVisibility: true,
    allowUnguardedSends: false,
    currency: 'USD',
    collections: { products: 'products', variants: 'variants' },
    ...over,
  }) as ResolvedPrintifyOptions

/** A request whose `find` answers `docs` and records what it was asked. */
function fakeReq(docs: unknown[] = [], query?: Record<string, unknown>) {
  const finds: Record<string, unknown>[] = []
  const req = {
    query,
    context: {},
    payload: {
      config: { routes: { api: '/api' } },
      find: async (args: Record<string, unknown>) => {
        finds.push(args)
        return { docs }
      },
    },
  } as unknown as PayloadRequest
  return { req, finds }
}

type Args = Record<string, unknown>
const run = (opts: ResolvedPrintifyOptions, kind: 'price' | 'visibility', req: PayloadRequest, args: Args, operation = 'update', context: Args = {}) =>
  refuseBulkPush(opts, kind)({ args, operation, req, context, collection: {} } as never) as Promise<Args>

const byQuery = { where: { id: { in: ['a', 'b'] } } }

describe('the bulk refusal', () => {
  it('refuses a bulk price edit when a matched variant is linked to Printify at another price, before anything else runs', async () => {
    const { req, finds } = fakeReq([{ id: 'a' }])
    await expect(run(options(), 'price', req, { ...byQuery, data: { priceInUSD: 2100 }, overrideAccess: false })).rejects.toMatchObject({
      status: 400,
      message: bulkPriceRefusal(req, 'variants'),
    })
    expect(bulkPriceRefusal(req, 'variants')).toMatch(/PATCH \/api\/variants\/\{id\}/)
    expect(finds).toHaveLength(1)
    expect(finds[0]).toMatchObject({
      collection: 'variants',
      limit: 1,
      overrideAccess: false,
      where: { and: [byQuery.where, { and: [{ 'printify.variantId': { exists: true } }, { priceInUSD: { not_equals: 2100 } }] }] },
    })
  })

  it('refuses a bulk unpublish and a bulk publish when a matched product is linked to Printify in the other state', async () => {
    for (const [next, status] of [
      ['draft', { equals: 'published' }],
      ['published', { not_equals: 'published' }],
    ] as const) {
      const { req, finds } = fakeReq([{ id: 'a' }])
      await expect(run(options(), 'visibility', req, { ...byQuery, data: { _status: next } })).rejects.toMatchObject({
        status: 400,
        message: bulkVisibilityRefusal(req, 'products'),
      })
      expect(bulkVisibilityRefusal(req, 'products')).toMatch(/PATCH \/api\/products\/\{id\}/)
      expect(finds[0]).toMatchObject({ collection: 'products', where: { and: [byQuery.where, { and: [{ 'printify.productId': { exists: true } }, { _status: status }] }] } })
    }
  })

  it('reads as the caller unless overrideAccess is exactly true', async () => {
    for (const [given, used] of [[undefined, false], [false, false], ['true', false], [1, false], [true, true]] as const) {
      const { req, finds } = fakeReq()
      await run(options(), 'price', req, { ...byQuery, data: { priceInUSD: 2100 }, overrideAccess: given })
      expect(finds[0]!.overrideAccess).toBe(used)
    }
  })

  it('lets a bulk update through without a query when what it sets can’t push', async () => {
    for (const [kind, data, query] of [
      ['price', { title: 'No price here' }, undefined],
      ['price', { priceInUSD: '2100' }, undefined],
      ['visibility', { title: 'No status here' }, undefined],
      // Saving a draft leaves a published product published.
      ['visibility', { _status: 'draft' }, { draft: 'true' }],
    ] as const) {
      const { req, finds } = fakeReq([{ id: 'a' }], query)
      const args = await run(options(), kind, req, { ...byQuery, data })
      expect(finds).toEqual([])
      expect(args.data).toEqual(data)
    }
  })

  it('lets a bulk update through when no matched record would push, and refuses a record of it that would after all', async () => {
    const { req, finds } = fakeReq([])
    const args = await run(options(), 'price', req, { ...byQuery, data: { priceInUSD: 2100 } })
    expect(finds).toHaveLength(1)
    // The update runs on its own copy of the request. A record of it that would push is refused there.
    const own = args.req as PayloadRequest
    expect(own).not.toBe(req)
    expect(own.payload).toBe(req.payload)
    expect(() => refuseInBulk('price', own, 'variants')).toThrowError(bulkPriceRefusal(req, 'variants'))
    expect(() => refuseInBulk('visibility', own, 'products')).toThrowError(bulkVisibilityRefusal(req, 'products'))
    // The caller's own request, and so an edit of one record on it, is left alone.
    expect(() => refuseInBulk('price', req, 'variants')).not.toThrow()
  })

  it('leaves alone an edit of one record, other operations, the plugin’s own writes, and hosts with the push or the plugin off', async () => {
    const data = { priceInUSD: 2100 }
    const cases: [ResolvedPrintifyOptions, Args, string, Args][] = [
      [options(), { id: 'a', data }, 'update', {}],
      [options(), { id: 'a', where: byQuery.where, data }, 'update', {}],
      [options(), { ...byQuery, data }, 'delete', {}],
      [options(), { ...byQuery, data }, 'update', { printify: true }],
      [options({ pushPrices: false }), { ...byQuery, data }, 'update', {}],
      [options({ enabled: false }), { ...byQuery, data }, 'update', {}],
    ]
    for (const [opts, given, operation, context] of cases) {
      const { req, finds } = fakeReq([{ id: 'a' }])
      const args = await run(opts, 'price', req, given, operation, context)
      expect(args).toBe(given)
      expect(finds).toEqual([])
    }
  })

  it('is off under allowUnguardedSends only when it is exactly true', async () => {
    const given = { ...byQuery, data: { priceInUSD: 2100 } }
    const on = fakeReq([{ id: 'a' }])
    expect(await run(options({ allowUnguardedSends: true }), 'price', on.req, given)).toBe(given)
    expect(on.finds).toEqual([])
    for (const value of ['true', 'yes', 1, {}]) {
      const { req } = fakeReq([{ id: 'a' }])
      await expect(run(options({ allowUnguardedSends: value as never }), 'price', req, given)).rejects.toMatchObject({ status: 400 })
    }
  })
})
