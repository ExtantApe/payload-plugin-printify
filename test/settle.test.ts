import type { Config, PayloadRequest } from 'payload'
import { describe, expect, it } from 'vitest'

import { printifyPlugin, PrintifySettleError, settleUnknownOrder } from '../src'
import { submitOrderHook } from '../src/orders'
import { settleEndpoint } from '../src/settle'
import type { PrintifyPluginOptions, ResolvedPrintifyOptions } from '../src/types'
import { withLedger } from './ledger'
import { fakeTransactions } from './tx'

// Settling decides whether a paid order is created in Printify again. Every call here goes to a
// fake Printify and a small in-memory Payload; nothing reaches Printify.
const TOKEN = 'fake-printify-token-abc123'
const collections = ['products', 'variants', 'variantTypes', 'variantOptions', 'orders'].map((slug) => ({ slug, fields: [] }))
const staffOnly = { manage: ({ req }: { req: { user?: { role?: string } } }) => req.user?.role === 'staff' }
const resolved = (options: Partial<PrintifyPluginOptions> = {}) =>
  (
    printifyPlugin({ apiToken: TOKEN, shopId: '123', access: staffOnly as never, ...options })({ collections, endpoints: [] } as unknown as Config) as Config & {
      custom: { printify: ResolvedPrintifyOptions }
    }
  ).custom.printify

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()
const unknownOrder = (extra: Record<string, unknown> = {}) => ({
  id: 'ord-1',
  status: 'processing',
  updatedAt: minutesAgo(60),
  shippingAddress: { firstName: 'Sam', lastName: 'Sample', country: 'US', addressLine1: '1 Test Way', city: 'Testville', postalCode: '85000' },
  items: [{ variant: 'v1', quantity: 2 }],
  fulfillment: { provider: 'printify', status: 'unknown', unknownAt: minutesAgo(60), error: 'Outcome unknown, check Printify before sending again (external_id ord-1). 502' },
  ...extra,
})

type Doc = Record<string, any>
type PfOrder = { id: string; status: string; external_id?: string; metadata?: { shop_order_id?: string }; shipments?: unknown[] }
type Failure = number | 'network'

/**
 * A fake Printify shop: GET one order, list orders (50 a page), create an order. `fail` makes a
 * route answer with that status or a dropped connection.
 */
const fakePrintify = (orders: PfOrder[] = []) => {
  const shop = { orders: [...orders], fail: {} as Partial<Record<'get' | 'list' | 'create', Failure>>, lastPage: undefined as number | undefined, next: 9 }
  const requests: { method: string; url: string; body: any }[] = []
  const answer = (failure: Failure | undefined, ok: () => Response) => {
    if (failure === 'network') throw new TypeError('fetch failed')
    return failure ? new Response('{"error":"nope"}', { status: failure }) : ok()
  }
  const fetch = (async (url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    requests.push({ method: String(init.method), url, body })
    const u = new URL(url)
    const one = u.pathname.match(/\/orders\/([^/]+)\.json$/)
    if (init.method === 'GET' && one)
      return answer(shop.fail.get, () => {
        const o = shop.orders.find((x) => x.id === decodeURIComponent(one[1]!))
        return o ? Response.json(o) : new Response('{"error":"Not found"}', { status: 404 })
      })
    if (init.method === 'GET' && u.pathname.endsWith('/orders.json'))
      return answer(shop.fail.list, () => {
        const page = Number(u.searchParams.get('page'))
        return Response.json({ data: shop.orders.slice((page - 1) * 50, page * 50), last_page: shop.lastPage ?? Math.max(1, Math.ceil(shop.orders.length / 50)) })
      })
    if (init.method === 'POST' && u.pathname.endsWith('/orders.json'))
      return answer(shop.fail.create, () => {
        const o = { id: `pf-order-${shop.next++}`, status: 'on-hold', external_id: body.external_id }
        shop.orders.push(o)
        return Response.json({ id: o.id })
      })
    return new Response('{}', { status: 404 })
  }) as typeof globalThis.fetch
  return { shop, requests, fetch }
}

const compare = (a: unknown, b: unknown) => new Date(String(a)).getTime() - new Date(String(b)).getTime()
const get = (doc: Doc, path: string) => path.split('.').reduce<any>((v, k) => v?.[k], doc)
/** Enough of Payload's query operators for the plugin's lookups and claims. */
const matches = (doc: Doc, where: any): boolean => {
  if (Array.isArray(where.and)) return where.and.every((w: unknown) => matches(doc, w))
  if (Array.isArray(where.or)) return where.or.some((w: unknown) => matches(doc, w))
  return Object.entries(where).every(([path, c]: [string, any]) => {
    const v = get(doc, path)
    if ('exists' in c) return (v != null) === c.exists
    if ('not_equals' in c) return v !== c.not_equals
    if ('in' in c) return c.in.includes(v)
    if ('not_in' in c) return !c.not_in.includes(v)
    if ('less_than' in c) return v != null && compare(v, c.less_than) < 0
    return v === c.equals
  })
}

/** Orders, one Printify variant and the orders collection's update access. `db.updateOne` checks its `where` and writes in one step. */
const store = (
  options: Partial<PrintifyPluginOptions> = {},
  orders: Doc[] = [unknownOrder()],
  { printify = [] as PfOrder[], update = (({ req }: { req: { user?: { role?: string } } }) => req.user?.role === 'staff') as unknown, variantLink = { variantId: 1001, productId: 'pf-1' } as Doc } = {},
) => {
  const pf = fakePrintify(printify)
  const opts = resolved({ fetch: pf.fetch, ...options })
  const docs: Record<string, Doc[]> = { orders: orders.map((o) => structuredClone(o)) }
  const writes: { op: string; id: unknown; data: Doc }[] = []
  const tick = () => new Promise((r) => setTimeout(r, 0))
  const manageCalls: unknown[] = []
  const updateCalls: unknown[] = []
  const tx = fakeTransactions()
  const payload = {
    config: { custom: { printify: opts } },
    collections: { orders: { config: { access: { update: typeof update === 'function' ? (args: { id: unknown }) => (updateCalls.push(args.id), (update as (a: unknown) => unknown)(args)) : update } } } },
    find: async ({ collection, where }: { collection: string; where: unknown }) => {
      await tick()
      return { docs: (docs[collection] ?? []).filter((d) => matches(d, where)).map((d) => structuredClone(d)) }
    },
    findByID: async ({ id }: { id: string }) =>
      id === 'v1' ? { id: 'v1', printify: variantLink, product: { id: 'p1', printify: { productId: 'pf-1' } } } : null,
    update: async ({ collection, id, data }: { collection: string; id: unknown; data: Doc }) => {
      await tick()
      const doc = docs[collection]!.find((d) => d.id === id)!
      Object.assign(doc, data)
      writes.push({ op: 'update', id, data })
      return doc
    },
    db: {
      ...tx.db,
      updateOne: async ({ collection, where, data }: { collection: string; where: unknown; data: Doc }) => {
        await tick()
        const doc = (docs[collection] ?? []).find((d) => matches(d, where))
        if (!doc) return null
        Object.assign(doc, data)
        writes.push({ op: 'db.updateOne', id: doc.id, data })
        return doc
      },
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
  const ledger = withLedger(payload.db as Record<string, unknown>)
  if (opts.access?.manage) {
    const manage = opts.access.manage
    opts.access = { manage: ((args: { id: unknown }) => (manageCalls.push(args.id), manage(args as never))) as never }
  }
  const req = (role?: string) => ({ payload, user: role ? { role } : null }) as unknown as PayloadRequest
  const order = (id = 'ord-1') => docs.orders!.find((d) => d.id === id)!
  const creates = () => pf.requests.filter((r) => r.method === 'POST')
  return { opts, payload: payload as never, req, requests: pf.requests, shop: pf.shop, writes, order, creates, manageCalls, updateCalls, tx, ledger }
}

const refusal = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as PrintifySettleError)
const inPrintify = (extra: Partial<PfOrder> = {}): PfOrder => ({ id: 'pf-order-7', status: 'in-production', external_id: 'ord-1', shipments: [], ...extra })
const RESEND = { settle: { resend: true } }

describe('settling: who may', () => {
  it('refuses anyone the manage access does not answer exactly true for, before reading or writing', async () => {
    const cases: [Partial<PrintifyPluginOptions>, string | undefined][] = [
      [{}, 'customer'], // wrong role
      [{}, undefined], // signed out
      [{ access: undefined }, 'staff'], // no manage access configured: nobody
      [{ access: { manage: () => ({ tenant: { equals: 't1' } }) } }, 'staff'], // a query is not a yes
      [{ access: { manage: (() => 'yes') as never } }, 'staff'], // truthy is not a yes
      [{ access: { manage: (() => 1) as never } }, 'staff'],
      [{ access: { manage: () => { throw new Error('roles service down') } } }, 'staff'], // an error is a no
      [{ access: { manage: async () => { throw new Error('roles service down') } } }, 'staff'], // a rejected promise is a no
      [{ access: { manage: () => false } }, 'staff'],
      [{ access: { manage: (() => 'true') as never } }, 'staff'],
      [{ access: { manage: (() => undefined) as never } }, 'staff'],
      [{ access: { manage: (() => ({})) as never } }, 'staff'],
    ]
    for (const [options, role] of cases) {
      const s = store({ ...RESEND, ...options }, undefined, { printify: [inPrintify()] })
      for (const outcome of ['sent', 'resend'] as const) {
        const error = await refusal(settleUnknownOrder(s.payload, { order: 'ord-1', outcome, printifyId: 'pf-order-7', req: s.req(role) }))
        expect(error).toBeInstanceOf(PrintifySettleError)
        expect(error!.status).toBe(403)
      }
      expect(s.writes).toHaveLength(0)
      expect(s.requests).toHaveLength(0)
      expect(s.order().fulfillment.status).toBe('unknown')
    }
  })

  it('gives the manage access the order id', async () => {
    const s = store({}, undefined, { printify: [inPrintify()] })
    await settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'sent', printifyId: 'pf-order-7', req: s.req('staff') })
    expect(s.manageCalls).toEqual(['ord-1'])
    expect(s.updateCalls).toEqual(['ord-1'])
  })

  it('tells the manage access the action, the signed-in user, the order id and the site', async () => {
    const seen: Record<string, unknown>[] = []
    const s = store({ access: { manage: (args: unknown) => (seen.push(args as Record<string, unknown>), true) }, tenant: { resolve: async () => 'site-9' } }, [unknownOrder({ tenant: 'site-9' })], { printify: [inPrintify()] })
    await settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'sent', printifyId: 'pf-order-7', req: s.req('staff') })
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ action: 'settle', id: 'ord-1', site: 'site-9', user: { role: 'staff' }, data: { outcome: 'sent', printifyId: 'pf-order-7' } })
  })

  it('refuses when manage wants a site the store does not resolve to, and when resolving fails', async () => {
    const manage = ({ site }: { site: unknown }) => site === 'site-1'
    for (const resolve of [async () => 'site-2', async () => null, async () => { throw new Error('db down') }]) {
      const s = store({ access: { manage: manage as never }, tenant: { resolve } }, [unknownOrder({ tenant: 'site-1' })], { printify: [inPrintify()] })
      const error = await refusal(settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'sent', printifyId: 'pf-order-7', req: s.req('staff') }))
      expect(error!.status).toBe(403)
      expect(s.writes).toHaveLength(0)
      expect(s.requests).toHaveLength(0)
      expect(s.order().fulfillment.status).toBe('unknown')
    }
  })

  it('refuses a site that throws or resolves to nothing (null, undefined or an empty string) before manage is asked, even for a host that allows a missing site', async () => {
    for (const resolve of [async () => { throw new Error('db down') }, async () => null, async () => undefined, async () => '']) {
      let asked = 0
      const manage = ({ site }: { site: unknown }) => (asked++, site == null || site === '' || site === 'site-1')
      const s = store({ access: { manage: manage as never }, tenant: { resolve: resolve as never } }, [unknownOrder({ tenant: 'site-1' })], { printify: [inPrintify()] })
      const error = await refusal(settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'sent', printifyId: 'pf-order-7', req: s.req('staff') }))
      expect(error!.status).toBe(403)
      expect(asked).toBe(0)
      expect(s.writes).toHaveLength(0)
      expect(s.requests).toHaveLength(0)
      expect(s.order().fulfillment.status).toBe('unknown')
    }
  })

  it('refuses unless the orders collection’s update access allows this order, before reading Printify or writing', async () => {
    const denials: unknown[] = [
      () => false,
      () => {
        throw new Error('access check failed')
      },
      () => ({}), // an empty query is not a yes
      // An empty `and` or `or`, at any depth, matches every order: not a yes either.
      () => ({ or: [] }),
      () => ({ and: [] }),
      () => ({ and: [{ id: { equals: 'ord-1' } }, { or: [] }] }),
      () => ({ or: [{ and: [{ or: [{}] }] }] }),
      () => ({ and: 'not a list' }),
      () => 'yes',
      () => [{ id: { equals: 'ord-1' } }],
      () => ({ id: { equals: 'ord-2' } }), // a query this order doesn't match
      null, // no update access to ask: nobody
    ]
    for (const update of denials) {
      const s = store(RESEND, undefined, { printify: [inPrintify()], update })
      for (const outcome of ['sent', 'resend'] as const) {
        const error = await refusal(settleUnknownOrder(s.payload, { order: 'ord-1', outcome, printifyId: 'pf-order-7', req: s.req('staff') }))
        expect(error!.status).toBe(403)
      }
      expect(s.writes).toHaveLength(0)
      expect(s.requests).toHaveLength(0)
      expect(s.order().fulfillment.status).toBe('unknown')
    }
  })

  it('settles an order the update access answers a matching query for', async () => {
    const s = store({}, undefined, { printify: [inPrintify()], update: () => ({ id: { equals: 'ord-1' } }) })
    const result = await settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'sent', printifyId: 'pf-order-7', req: s.req('staff') })
    expect(result.fulfillment).toMatchObject({ externalId: 'pf-order-7' })
  })
})

describe('settling: which orders', () => {
  it('refuses orders that are not waiting to be settled, a send still under way, and missing orders', async () => {
    const others = [
      unknownOrder({ fulfillment: { provider: 'printify', status: 'failed', error: 'bad address' } }),
      unknownOrder({ fulfillment: { provider: 'printify', status: 'on-hold', externalId: 'pf-order-1' } }),
      unknownOrder({ fulfillment: { provider: 'printify', status: 'unknown', externalId: 'pf-order-1' } }),
      unknownOrder({ fulfillment: { provider: 'printify', status: 'held' } }),
      unknownOrder({ fulfillment: { provider: 'printify', status: 'sending', sendingAt: minutesAgo(1) } }),
      unknownOrder({ fulfillment: { provider: 'printify', status: 'sending' } }),
      unknownOrder({ fulfillment: null }),
    ]
    for (const doc of others) {
      const s = store(RESEND, [doc], { printify: [inPrintify()] })
      for (const outcome of ['sent', 'resend'] as const) {
        const error = await refusal(settleUnknownOrder(s.payload, { order: 'ord-1', outcome, printifyId: 'pf-order-7', req: s.req('staff') }))
        expect(error!.status).toBe(409)
      }
      expect(s.writes).toHaveLength(0)
      expect(s.requests).toHaveLength(0)
    }
    const s = store(RESEND)
    expect((await refusal(settleUnknownOrder(s.payload, { order: 'ord-404', outcome: 'resend', req: s.req('staff') })))!.status).toBe(404)
    expect(s.writes).toHaveLength(0)
  })

  it('settles a send that has stayed under way longer than a send can take', async () => {
    const s = store({}, [unknownOrder({ fulfillment: { provider: 'printify', status: 'sending', sendingAt: minutesAgo(11) } })], { printify: [inPrintify()] })
    const result = await settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'sent', printifyId: 'pf-order-7', req: s.req('staff') })
    expect(result.fulfillment).toMatchObject({ externalId: 'pf-order-7', status: 'in-production' })
  })

  it('refuses "sent" without a usable Printify order id, and an unknown outcome', async () => {
    const s = store()
    for (const printifyId of [undefined, '', '   ', '../shops/9/orders/x', 'a b', 'x'.repeat(65)]) {
      const error = await refusal(settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'sent', printifyId, req: s.req('staff') }))
      expect(error!.status).toBe(400)
    }
    expect((await refusal(settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'retry' as never, req: s.req('staff') })))!.status).toBe(400)
    expect(s.writes).toHaveLength(0)
    expect(s.requests).toHaveLength(0)
    expect(s.order().fulfillment.status).toBe('unknown')
  })

  it('refuses both outcomes when Printify is turned off, since neither can be checked', async () => {
    const s = store({ enabled: false, ...RESEND })
    for (const outcome of ['sent', 'resend'] as const)
      expect((await refusal(settleUnknownOrder(s.payload, { order: 'ord-1', outcome, printifyId: 'pf-order-7', req: s.req('staff') })))!.status).toBe(409)
    expect(s.writes).toHaveLength(0)
    expect(s.requests).toHaveLength(0)
  })
})

describe('settling as sent', () => {
  it('records the order only after Printify shows it carries this order id, with Printify’s status', async () => {
    const shipments = [{ carrier: 'usps', number: '9400', url: 'https://example.com/t/9400', delivered_at: null }]
    const s = store({}, undefined, { printify: [inPrintify({ shipments })] })
    const result = await settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'sent', printifyId: ' pf-order-7 ', req: s.req('staff') })
    expect(s.requests.map((r) => `${r.method} ${r.url}`)).toEqual(['GET https://api.printify.com/v1/shops/123/orders/pf-order-7.json'])
    expect(result.fulfillment).toMatchObject({ provider: 'printify', externalId: 'pf-order-7', status: 'in-production', error: null })
    expect(s.order().fulfillment).toMatchObject({ externalId: 'pf-order-7', status: 'in-production', shipments: [{ carrier: 'usps', number: '9400' }] })
    expect(s.writes.map((w) => w.op)).toEqual(['db.updateOne'])
    expect(s.creates()).toHaveLength(0)
    // Settled once: a second try is refused.
    expect((await refusal(settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'sent', printifyId: 'pf-order-7', req: s.req('staff') })))!.status).toBe(409)
  })

  it('accepts the order id from Printify’s metadata when external_id is absent', async () => {
    const s = store({}, undefined, { printify: [{ id: 'pf-order-7', status: 'on-hold', metadata: { shop_order_id: 'ord-1' } }] })
    const result = await settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'sent', printifyId: 'pf-order-7', req: s.req('staff') })
    expect(result.fulfillment).toMatchObject({ externalId: 'pf-order-7', status: 'on-hold' })
  })

  it('refuses an id Printify doesn’t have, or one that belongs to another order, without writing', async () => {
    const cases: [PfOrder[], string][] = [
      [[], 'pf-order-7'], // not in Printify
      [[inPrintify({ external_id: 'ord-2' })], 'pf-order-7'], // another order's
      [[inPrintify({ external_id: undefined })], 'pf-order-7'], // carries no order id
      [[inPrintify({ external_id: 'ord-2', metadata: { shop_order_id: 'ord-2' } })], 'pf-order-7'],
    ]
    for (const [printify, printifyId] of cases) {
      const s = store({}, undefined, { printify })
      const error = await refusal(settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'sent', printifyId, req: s.req('staff') }))
      expect(error!.status).toBe(409)
      expect(s.writes).toHaveLength(0)
      expect(s.order().fulfillment.status).toBe('unknown')
    }
  })

  it('refuses a Printify order another order already holds', async () => {
    const holder = unknownOrder({ id: 'ord-2', fulfillment: { provider: 'printify', status: 'on-hold', externalId: 'pf-order-7' } })
    const s = store({}, [unknownOrder(), holder], { printify: [inPrintify()] })
    expect((await refusal(settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'sent', printifyId: 'pf-order-7', req: s.req('staff') })))!.status).toBe(409)
    expect(s.writes).toHaveLength(0)
  })

  it('answers 502 and writes nothing when Printify can’t be reached', async () => {
    const s = store({}, undefined, { printify: [inPrintify()] })
    s.shop.fail.get = 'network'
    expect((await refusal(settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'sent', printifyId: 'pf-order-7', req: s.req('staff') })))!.status).toBe(502)
    s.shop.fail.get = 401
    expect((await refusal(settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'sent', printifyId: 'pf-order-7', req: s.req('staff') })))!.status).toBe(502)
    expect(s.writes).toHaveLength(0)
    expect(s.order().fulfillment.status).toBe('unknown')
  })
})

describe('settling with a resend', () => {
  it('is refused unless the host turns resending on', async () => {
    const s = store()
    expect((await refusal(settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'resend', req: s.req('staff') })))!.status).toBe(409)
    expect(s.requests).toHaveLength(0)
    expect(s.writes).toHaveLength(0)
  })

  it('is refused before the wait is over, and for orders that are no longer paid', async () => {
    const cases: [Partial<PrintifyPluginOptions>, Doc][] = [
      [RESEND, unknownOrder({ fulfillment: { provider: 'printify', status: 'unknown', unknownAt: minutesAgo(5) } })],
      [{ settle: { resend: true, resendAfterMinutes: 90 } }, unknownOrder()],
      [{ settle: { resend: true, resendAfterMinutes: 1 } }, unknownOrder({ fulfillment: { provider: 'printify', status: 'unknown', unknownAt: minutesAgo(5) } })], // at least 10
      [RESEND, unknownOrder({ updatedAt: minutesAgo(5), fulfillment: { provider: 'printify', status: 'unknown' } })], // older records: since the last save
      [RESEND, unknownOrder({ fulfillment: { provider: 'printify', status: 'sending', sendingAt: minutesAgo(15) } })],
      [RESEND, unknownOrder({ status: 'canceled' })],
    ]
    for (const [options, doc] of cases) {
      const s = store(options, [doc])
      expect((await refusal(settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'resend', req: s.req('staff') })))!.status).toBe(409)
      expect(s.requests).toHaveLength(0)
      expect(s.writes).toHaveLength(0)
    }
  })

  it('records the order instead of creating it when Printify already has it', async () => {
    const others = Array.from({ length: 60 }, (_, i) => ({ id: `pf-other-${i}`, status: 'fulfilled', external_id: `old-${i}` }))
    const s = store(RESEND, undefined, { printify: [...others, inPrintify()] })
    const result = await settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'resend', req: s.req('staff') })
    expect(result).toMatchObject({ foundInPrintify: true, fulfillment: { externalId: 'pf-order-7', status: 'in-production' } })
    expect(s.requests.map((r) => r.url)).toEqual([
      'https://api.printify.com/v1/shops/123/orders.json?limit=50&page=1',
      'https://api.printify.com/v1/shops/123/orders.json?limit=50&page=2',
    ])
    expect(s.creates()).toHaveLength(0)
  })

  it('creates nothing and changes nothing when it can’t tell whether Printify has the order', async () => {
    const cases: [string, (s: ReturnType<typeof store>) => void, number][] = [
      ['the list can’t be read', (s) => void (s.shop.fail.list = 'network'), 502],
      ['the list is refused', (s) => void (s.shop.fail.list = 403), 502],
      ['an order carries no order id', (s) => void s.shop.orders.push({ id: 'pf-x', status: 'on-hold' }), 502],
      ['too many pages to read', (s) => void (s.shop.lastPage = 101), 502],
      ['two Printify orders carry this id', (s) => void s.shop.orders.push(inPrintify(), inPrintify({ id: 'pf-order-8' })), 409],
    ]
    for (const [, arrange, status] of cases) {
      const s = store(RESEND)
      arrange(s)
      expect((await refusal(settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'resend', req: s.req('staff') })))!.status).toBe(status)
      expect(s.creates()).toHaveLength(0)
      expect(s.writes).toHaveLength(0)
      expect(s.order().fulfillment.status).toBe('unknown')
    }
  })

  it('sends an order Printify doesn’t have exactly once, and nothing sends it again', async () => {
    const s = store(RESEND)
    const result = await settleUnknownOrder(s.payload, { order: { id: 'ord-1' }, outcome: 'resend', req: s.req('staff') })
    expect(s.creates().map((r) => r.url)).toEqual(['https://api.printify.com/v1/shops/123/orders.json'])
    expect(s.creates()[0]!.body).toMatchObject({ external_id: 'ord-1', line_items: [{ product_id: 'pf-1', variant_id: 1001, quantity: 2 }] })
    expect(result).toMatchObject({ foundInPrintify: false, fulfillment: { externalId: 'pf-order-9', status: 'on-hold', error: null } })
    expect(s.order().fulfillment).toMatchObject({ externalId: 'pf-order-9', status: 'on-hold' })

    // Again by staff, or by the paid-order hook on a re-save or a change back to paid: nothing more.
    expect((await refusal(settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'resend', req: s.req('staff') })))!.status).toBe(409)
    const hook = submitOrderHook(s.opts)
    for (const previousDoc of [{ status: 'processing' }, { status: 'pending' }])
      await hook({ doc: s.order(), previousDoc, operation: 'update', req: s.req('staff'), context: {} } as never)
    expect(s.creates()).toHaveLength(1)
  })

  it('answers 502 when the resent create fails, with the order unknown again', async () => {
    const s = store(RESEND)
    s.shop.fail.create = 502
    expect((await refusal(settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'resend', req: s.req('staff') })))!.status).toBe(502)
    expect(s.creates()).toHaveLength(1)
    expect(s.order().fulfillment.status).toBe('unknown')
    expect(compare(s.order().fulfillment.unknownAt, minutesAgo(1))).toBeGreaterThan(0)
    // The wait starts again.
    s.shop.fail.create = undefined
    expect((await refusal(settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'resend', req: s.req('staff') })))!.status).toBe(409)
    expect(s.creates()).toHaveLength(1)
  })

  it('settles inside its own transaction and commits it, even when it refuses after a send went out', async () => {
    const s = store(RESEND)
    s.shop.fail.create = 502
    expect((await refusal(settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'resend', req: s.req('staff') })))!.status).toBe(502)
    // The unknown record from the failed create is kept, so the wait before another resend holds.
    expect(s.tx.log).toEqual(['begin tx-1', 'commit tx-1'])
    const ok = store({}, undefined, { printify: [inPrintify()] })
    const req = ok.req('staff')
    await settleUnknownOrder(ok.payload, { order: 'ord-1', outcome: 'sent', printifyId: 'pf-order-7', req })
    expect(ok.tx.log).toEqual(['begin tx-1', 'commit tx-1'])
    expect(req.transactionID).toBeUndefined()
  })

  it('uses a transaction the caller already has, and leaves it to the caller', async () => {
    const s = store({}, undefined, { printify: [inPrintify()] })
    const req = s.req('staff')
    req.transactionID = s.tx.live('caller-tx')
    await settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'sent', printifyId: 'pf-order-7', req })
    expect(s.tx.log).toEqual([])
    expect(req.transactionID).toBe('caller-tx')
    expect(s.order().fulfillment.externalId).toBe('pf-order-7')
  })

  it('refuses both outcomes, before reading Printify or writing, when the database can’t open a transaction', async () => {
    const adapters: ((db: Record<string, unknown>) => void)[] = [
      (db) => void (db.transactionOptions = undefined), // transactionOptions: false, or no replica set
      (db) => void (db.name = 'postgres'), // an adapter the plugin isn't tested with
      (db) => void (db.beginTransaction = async () => null), // begins nothing
    ]
    for (const change of adapters)
      for (const args of [{ outcome: 'sent', printifyId: 'pf-order-1' }, { outcome: 'resend' }] as const) {
        const s = store(RESEND)
        change((s.payload as unknown as { db: Record<string, unknown> }).db)
        const error = await refusal(settleUnknownOrder(s.payload, { order: 'ord-1', ...args, req: s.req('staff') }))
        expect(error!.status).toBe(500)
        expect(error!.message).toMatch(/needs MongoDB transactions/)
        expect([s.requests.length, s.writes.length]).toEqual([0, 0])
        expect(s.order().fulfillment.status).toBe('unknown')
      }
  })

  it('settles without a transaction only when the host sets allowUnguardedSends', async () => {
    const s = store({ ...RESEND, allowUnguardedSends: true })
    ;(s.payload as unknown as { db: Record<string, unknown> }).db.transactionOptions = undefined
    const done = await settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'resend', req: s.req('staff') })
    expect(done.fulfillment.externalId).toMatch(/^pf-order-/)
    expect(s.creates()).toHaveLength(1)
  })

  it('sends nothing and keeps the order unknown when an item’s Printify link doesn’t match its product', async () => {
    for (const variantLink of [{ variantId: 1001 }, { variantId: 1001, productId: 'pf-other' }]) {
      const s = store(RESEND, undefined, { variantLink })
      const error = await refusal(settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'resend', req: s.req('staff') }))
      expect(error!.status).toBe(409)
      expect(error!.message).toMatch(/Printify shop sync/)
      expect(s.creates()).toHaveLength(0)
      expect(s.order().fulfillment.status).toBe('unknown')
    }
  })

  it('keeps the order unknown when the write guard blocks the resend', async () => {
    const s = store({ ...RESEND, beforePrintifyWrite: () => { throw new Error('staging only reads Printify') } })
    const error = await refusal(settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'resend', req: s.req('staff') }))
    expect(error!.status).toBe(409)
    expect(error!.message).toContain('staging only reads Printify')
    expect(s.creates()).toHaveLength(0)
    expect(s.writes).toHaveLength(0)
    expect(s.order().fulfillment.status).toBe('unknown')
  })

  it('lets only one of two resends at once win', async () => {
    const s = store(RESEND)
    const results = await Promise.allSettled([
      settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'resend', req: s.req('staff') }),
      settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'resend', req: s.req('staff') }),
    ])
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult
    expect((lost.reason as PrintifySettleError).status).toBe(409)
    expect(s.creates()).toHaveLength(1)
    // One send claim (sending until Printify answers), then the answer.
    expect(s.writes.filter((w) => w.op === 'db.updateOne').map((w) => w.data.fulfillment.status)).toEqual(['sending'])
  })

  it('lets only one of a resend and a "sent" at once win, and creates nothing when "sent" wins', async () => {
    const s = store(RESEND, undefined, { printify: [inPrintify({ external_id: 'ord-1' })] })
    s.shop.fail.list = undefined
    const results = await Promise.allSettled([
      settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'sent', printifyId: 'pf-order-7', req: s.req('staff') }),
      settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'resend', req: s.req('staff') }),
    ])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(s.creates()).toHaveLength(0)
    expect(s.order().fulfillment.externalId).toBe('pf-order-7')
  })
})

describe('settling and the send ledger', () => {
  it('records a Printify order settled as sent in the ledger', async () => {
    const s = store({}, undefined, { printify: [inPrintify()] })
    s.ledger.records.set('ord-1', { id: 'ord-1', status: 'unknown', attempt: 1 })
    await settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'sent', printifyId: 'pf-order-7', req: s.req('staff') })
    expect(s.ledger.records.get('ord-1')).toMatchObject({ status: 'sent', externalId: 'pf-order-7', printifyStatus: 'in-production' })
    // With no record yet (an order from before the ledger), one is made.
    const fresh = store({}, undefined, { printify: [inPrintify()] })
    await settleUnknownOrder(fresh.payload, { order: 'ord-1', outcome: 'sent', printifyId: 'pf-order-7', req: fresh.req('staff') })
    expect(fresh.ledger.records.get('ord-1')).toMatchObject({ status: 'sent', externalId: 'pf-order-7' })
  })

  it('takes over an unclear send on a resend, under the next attempt number, and sends once', async () => {
    for (const status of ['unknown', 'sending']) {
      const s = store(RESEND)
      s.ledger.records.set('ord-1', { id: 'ord-1', status, attempt: 1 })
      await settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'resend', req: s.req('staff') })
      expect(s.creates()).toHaveLength(1)
      expect(s.ledger.records.get('ord-1')).toMatchObject({ status: 'sent', attempt: 2, externalId: 'pf-order-9' })
    }
  })

  it('records the Printify order the ledger holds on a resend, without creating another', async () => {
    const s = store(RESEND)
    s.ledger.records.set('ord-1', { id: 'ord-1', status: 'sent', attempt: 1, externalId: 'pf-earlier', printifyStatus: 'on-hold' })
    const result = await settleUnknownOrder(s.payload, { order: 'ord-1', outcome: 'resend', req: s.req('staff') })
    expect(s.creates()).toHaveLength(0)
    expect(result).toMatchObject({ foundInPrintify: true, fulfillment: { externalId: 'pf-earlier' } })
    expect(s.order().fulfillment).toMatchObject({ externalId: 'pf-earlier' })
  })
})

describe('the settle endpoint', () => {
  it('answers with 403, 400, 409 and 200', async () => {
    const s = store({}, undefined, { printify: [inPrintify()] })
    const call = (role: string | undefined, body: unknown) =>
      settleEndpoint().handler({ ...s.req(role), routeParams: { id: 'ord-1' }, json: async () => body } as unknown as PayloadRequest)
    expect((await call('customer', { outcome: 'resend' })).status).toBe(403)
    expect((await call('staff', { outcome: 'sent' })).status).toBe(400)
    const bad = await settleEndpoint().handler({ ...s.req('staff'), routeParams: { id: 'ord-1' }, json: async () => { throw new SyntaxError('not JSON') } } as unknown as PayloadRequest)
    expect(bad.status).toBe(400)
    expect((await call('staff', { outcome: 'resend' })).status).toBe(409) // resend is off
    const ok = await call('staff', { outcome: 'sent', printifyId: 'pf-order-7' })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toMatchObject({ order: 'ord-1', outcome: 'sent', fulfillment: { externalId: 'pf-order-7', status: 'in-production' } })
    expect((await call('staff', { outcome: 'sent', printifyId: 'pf-order-7' })).status).toBe(409)
    expect(s.creates()).toHaveLength(0)
  })
})
