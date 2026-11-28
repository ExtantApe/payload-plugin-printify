import type { Config } from 'payload'
import { describe, expect, it } from 'vitest'

import { printifyPlugin } from '../src'
import { submitOrderHook } from '../src/orders'
import { ownValues } from '../src/own'
import type { PrintifyPluginOptions, ResolvedPrintifyOptions } from '../src/types'
import { withLedger } from './ledger'
import { fakeTransactions } from './tx'

// Paid orders cost real money in Printify. Every call here goes to a fake fetch.
const collections = ['products', 'variants', 'variantTypes', 'variantOptions', 'orders'].map((slug) => ({ slug, fields: [] }))
const resolved = (options: PrintifyPluginOptions) =>
  (printifyPlugin(options)({ collections, endpoints: [] } as unknown as Config) as Config & { custom: { printify: ResolvedPrintifyOptions } }).custom.printify

const TOKEN = 'fake-printify-token-abc123'

type Request = { method: string; url: string; auth: string | null; body: unknown }
const fakePrintify = (respond: (r: Request) => Response = () => new Response(JSON.stringify({ id: 'pf-order-9' }), { status: 200 })) => {
  const requests: Request[] = []
  const fetch = (async (url: string, init: RequestInit) => {
    const r = { method: String(init.method), url, auth: new Headers(init.headers).get('authorization'), body: init.body ? JSON.parse(String(init.body)) : undefined }
    requests.push(r)
    return respond(r)
  }) as typeof globalThis.fetch
  return { requests, fetch }
}

/** A fake Payload: variants v1 (Printify) and v-local (not Printify); records order updates, send claims and logs. */
const fakeReq = () => {
  const tx = fakeTransactions()
  const updates: { id: unknown; data: { fulfillment: Record<string, unknown> }; context: unknown; granted?: boolean }[] = []
  const claims: { where: unknown; data: { fulfillment: Record<string, unknown> } }[] = []
  const logs: unknown[] = []
  const variants: Record<string, unknown> = {
    v1: { id: 'v1', printify: { variantId: 1001, productId: 'pf-1' }, product: { id: 'p1', printify: { productId: 'pf-1' } } },
    'v-local': { id: 'v-local', product: { id: 'p2' } },
  }
  // Inside a live transaction, as a save through Payload is.
  const req = {
    transactionID: tx.live() as string | undefined,
    payload: {
      findByID: async ({ id }: { id: string }) => variants[id],
      // Records whether the write carried a live grant for exactly these values, then saves them.
      update: async (args: (typeof updates)[number]) => {
        updates.push({ ...args, granted: ownValues(args.context as never, 'orders', args.id, args.data.fulfillment) != null })
        return { id: args.id, fulfillment: args.data.fulfillment }
      },
      // The conditional write that claims the send. Its condition is proven on a real database (real-db.test.ts).
      db: { ...tx.db, updateOne: async (args: (typeof claims)[number]) => (claims.push(args), { id: 'ord-1' }) } as Record<string, unknown>,
      logger: { error: (obj: unknown) => void logs.push(obj), warn: (obj: unknown) => void logs.push(obj) },
    },
  }
  const ledger = withLedger(req.payload.db)
  return { req, updates, claims, logs, tx, ledger }
}

const paidOrder = (extra: Record<string, unknown> = {}) => ({
  id: 'ord-1',
  status: 'processing',
  tenant: 't1',
  customerEmail: 'buyer@example.com',
  shippingAddress: { firstName: 'Sam', lastName: 'Sample', country: 'US', state: 'AZ', addressLine1: '1 Test Way', city: 'Testville', postalCode: '85000' },
  items: [
    { variant: 'v1', quantity: 2 },
    { variant: 'v-local', quantity: 1 },
  ],
  ...extra,
})

const run = async (
  options: PrintifyPluginOptions,
  args: {
    doc?: Record<string, unknown>
    previousDoc?: Record<string, unknown>
    operation?: string
    context?: Record<string, unknown>
    /** Sets up the fake before the hook runs (a ledger record, say). */
    seed?: (r: ReturnType<typeof fakeReq>) => void
    respond?: (r: Request) => Response
  } = {},
) => {
  const fake = fakePrintify(args.respond)
  const r = fakeReq()
  args.seed?.(r)
  const hook = submitOrderHook(resolved({ apiToken: TOKEN, shopId: '123', fetch: fake.fetch, ...options }))
  const doc = args.doc ?? paidOrder()
  const returned = await hook({ doc, previousDoc: args.previousDoc ?? { status: 'pending' }, operation: args.operation ?? 'update', req: r.req, context: args.context ?? {} } as never)
  return { ...fake, ...r, returned, doc }
}

describe('orders → Printify', () => {
  it('sends a paid order once, with only its Printify items, waiting for approval', async () => {
    const { requests, updates } = await run({})
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual(['POST https://api.printify.com/v1/shops/123/orders.json'])
    expect(requests[0]!.body).toMatchObject({
      external_id: 'ord-1',
      line_items: [{ product_id: 'pf-1', variant_id: 1001, quantity: 2 }],
      shipping_method: 1,
      send_shipping_notification: false,
      address_to: { first_name: 'Sam', country: 'US', zip: '85000', email: 'buyer@example.com' },
    })
    expect(updates).toHaveLength(1)
    expect(updates[0]!.data.fulfillment).toMatchObject({ provider: 'printify', externalId: 'pf-order-9', status: 'on-hold', error: null })
    // Marked as the plugin's own write to this order, with a grant only the plugin can make.
    expect(updates[0]!.context).toMatchObject({ printify: true })
    expect(updates[0]!.granted).toBe(true)
    expect(ownValues(updates[0]!.context as never, 'orders', 'ord-1', updates[0]!.data.fulfillment)).toBeNull() // ended when the write returned
  })

  it('sends to production only when asked', async () => {
    const { requests, updates } = await run({ sendToProduction: true })
    expect(requests.map((r) => r.url)).toEqual([
      'https://api.printify.com/v1/shops/123/orders.json',
      'https://api.printify.com/v1/shops/123/orders/pf-order-9/send_to_production.json',
    ])
    expect(updates[0]!.data.fulfillment.status).toBe('sending-to-production')
  })

  it('never sends unpaid, already-sent, re-saved or sync-written orders, or when turned off', async () => {
    const cases = [
      await run({}, { doc: paidOrder({ status: 'pending' }) }),
      await run({}, { doc: paidOrder({ fulfillment: { externalId: 'pf-order-1' } }) }),
      await run({}, { previousDoc: { status: 'processing' } }),
      await run({}, { context: { printify: true } }),
      await run({ enabled: false }),
      await run({ apiToken: undefined }),
      await run({}, { doc: paidOrder({ items: [{ variant: 'v-local', quantity: 1 }] }) }),
    ]
    for (const c of cases) {
      expect(c.requests).toHaveLength(0)
      expect(c.updates).toHaveLength(0)
    }
  })

  it('sends a new order created already paid', async () => {
    const { requests } = await run({}, { operation: 'create', previousDoc: {} })
    expect(requests).toHaveLength(1)
  })

  it('never sends another store’s order, or when the store tenant is unknown', async () => {
    const other = await run({ tenant: { resolve: async () => 't2' } })
    const unknown = await run({ tenant: { resolve: async () => null } })
    const ours = await run({ tenant: { resolve: async () => 't1' } })
    expect(other.requests).toHaveLength(0)
    expect(unknown.requests).toHaveLength(0)
    expect(ours.requests).toHaveLength(1)
  })

  it('claims the send, as sending, with one conditional write before calling Printify', async () => {
    const before = Date.now()
    const { claims, requests } = await run({})
    expect(claims).toHaveLength(1)
    expect(claims[0]!.where).toEqual({
      and: [{ id: { equals: 'ord-1' } }, { 'fulfillment.externalId': { exists: false } }, { 'fulfillment.status': { not_in: ['unknown', 'sending', 'copied'] } }],
    })
    expect(claims[0]!.data.fulfillment).toMatchObject({ provider: 'printify', status: 'sending', unknownAt: null })
    expect(new Date(String(claims[0]!.data.fulfillment.sendingAt)).getTime()).toBeGreaterThanOrEqual(before - 1000)
    expect(requests).toHaveLength(1)
  })

  it('sends nothing for an order that is already being sent', async () => {
    const { requests, claims, updates } = await run({}, { doc: paidOrder({ fulfillment: { provider: 'printify', status: 'sending', sendingAt: new Date(0).toISOString() } }) })
    expect(requests).toHaveLength(0)
    expect(claims).toHaveLength(0)
    expect(updates).toHaveLength(0)
  })

  it('sends nothing for a duplicated order (copied), created paid or paid later', async () => {
    for (const operation of ['create', 'update'])
      for (const previousDoc of [undefined, { status: 'pending' }]) {
        const { requests, claims, updates } = await run({}, { doc: paidOrder({ fulfillment: { status: 'copied' } }), operation, previousDoc })
        expect([requests.length, claims.length, updates.length]).toEqual([0, 0, 0])
      }
  })

  it('sends nothing and marks the order failed when the save isn’t inside a live MongoDB transaction', async () => {
    const cases: ((r: ReturnType<typeof fakeReq>) => void)[] = [
      (r) => void (r.req.transactionID = undefined), // Local API with disableTransaction
      (r) => void (r.tx.sessions['tx-live']!.open = false), // a transaction that already ended
      (r) => void (r.req.payload.db.transactionOptions = undefined), // transactionOptions: false, or no replica set
      (r) => void (r.req.payload.db.name = 'postgres'), // an adapter the plugin isn't tested with
    ]
    for (const change of cases) {
      const fake = fakePrintify()
      const r = fakeReq()
      change(r)
      await submitOrderHook(resolved({ apiToken: TOKEN, shopId: '123', fetch: fake.fetch }))({ doc: paidOrder(), previousDoc: { status: 'pending' }, operation: 'update', req: r.req, context: {} } as never)
      expect(fake.requests).toHaveLength(0)
      expect(r.updates).toHaveLength(0)
      // One conditional write, with the same conditions as a send's claim, so it never replaces a send.
      expect(r.claims).toHaveLength(1)
      expect(r.claims[0]!.where).toEqual({
        and: [{ id: { equals: 'ord-1' } }, { 'fulfillment.externalId': { exists: false } }, { 'fulfillment.status': { not_in: ['unknown', 'sending', 'copied'] } }],
      })
      expect(r.claims[0]!.data.fulfillment).toMatchObject({ provider: 'printify', status: 'failed' })
      expect(String(r.claims[0]!.data.fulfillment.error)).toMatch(/needs MongoDB transactions.*set it back to pending, then to processing/)
      expect(r.logs).toHaveLength(1)
    }
  })

  it('sends without a transaction only when the host sets allowUnguardedSends', async () => {
    const fake = fakePrintify()
    const r = fakeReq()
    r.req.transactionID = undefined
    r.req.payload.db.transactionOptions = undefined
    await submitOrderHook(resolved({ apiToken: TOKEN, shopId: '123', fetch: fake.fetch, allowUnguardedSends: true }))({ doc: paidOrder(), previousDoc: { status: 'pending' }, operation: 'update', req: r.req, context: {} } as never)
    expect(fake.requests).toHaveLength(1)
    expect(r.claims[0]!.data.fulfillment.status).toBe('sending')
  })

  it('sends nothing when another save claimed the send first', async () => {
    const fake = fakePrintify()
    const r = fakeReq()
    ;(r.req.payload as unknown as { db: { updateOne: () => Promise<null> } }).db.updateOne = async () => null
    const hook = submitOrderHook(resolved({ apiToken: TOKEN, shopId: '123', fetch: fake.fetch }))
    await hook({ doc: paidOrder(), previousDoc: { status: 'pending' }, operation: 'update', req: r.req, context: {} } as never)
    expect(fake.requests).toHaveLength(0)
    expect(r.updates).toHaveLength(0)
  })

  it('holds the order when the guard blocks it, without calling Printify', async () => {
    const { requests, updates, claims } = await run({ beforePrintifyWrite: () => { throw new Error('staging only reads Printify') } })
    expect(claims).toHaveLength(0)
    expect(requests).toHaveLength(0)
    expect(updates[0]!.data.fulfillment).toMatchObject({ provider: 'printify', status: 'held', error: 'staging only reads Printify' })
  })

  it('records a refused order on the order without throwing, and never logs the token or address', async () => {
    const fake = fakePrintify(() => new Response('{"error":"bad address"}', { status: 400 }))
    const r = fakeReq()
    const hook = submitOrderHook(resolved({ apiToken: TOKEN, shopId: '123', fetch: fake.fetch }))
    const doc = paidOrder()
    await expect(hook({ doc, previousDoc: { status: 'pending' }, operation: 'update', req: r.req, context: {} } as never)).resolves.toBe(doc)
    expect(r.updates[0]!.data.fulfillment).toMatchObject({ status: 'failed' })
    expect(String(r.updates[0]!.data.fulfillment.error)).toContain('400')
    expect(String(r.updates[0]!.data.fulfillment.error)).not.toContain(TOKEN)
    expect(r.logs).toEqual([{ order: 'ord-1' }])
  })

  describe('a create whose outcome is unknown', () => {
    // Printify may have created the order before the 5xx, timeout or dropped connection.
    const failing = {
      '5xx': () => new Response('bad gateway', { status: 502 }),
      timeout: () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError') },
      'network error': () => { throw new TypeError('fetch failed') },
    }
    for (const [name, respond] of Object.entries(failing)) {
      it(`sends a ${name} create once, marks it unknown, and never resends it`, async () => {
        const fake = fakePrintify(respond)
        const r = fakeReq()
        const hook = submitOrderHook(resolved({ apiToken: TOKEN, shopId: '123', fetch: fake.fetch, sendToProduction: true }))
        const doc = paidOrder()
        await expect(hook({ doc, previousDoc: { status: 'pending' }, operation: 'update', req: r.req, context: {} } as never)).resolves.toBe(doc)
        expect(fake.requests.map((q) => `${q.method} ${q.url}`)).toEqual(['POST https://api.printify.com/v1/shops/123/orders.json'])
        expect(r.updates).toHaveLength(1)
        const fulfillment = r.updates[0]!.data.fulfillment
        expect(fulfillment).toMatchObject({ provider: 'printify', status: 'unknown' })
        expect(fulfillment.externalId).toBeUndefined()
        expect(String(fulfillment.error)).toContain('Outcome unknown, check Printify before sending again')
        expect(String(fulfillment.error)).toContain('ord-1')
        expect(String(fulfillment.error)).not.toContain(TOKEN)
        expect(Number.isNaN(new Date(String(fulfillment.unknownAt)).getTime())).toBe(false)

        // The next hook runs (re-saved, or set back to paid) send nothing.
        const saved = { ...doc, fulfillment }
        for (const previousDoc of [{ status: 'processing' }, { status: 'pending' }]) {
          await hook({ doc: saved, previousDoc, operation: 'update', req: r.req, context: {} } as never)
        }
        expect(fake.requests).toHaveLength(1)
        expect(r.updates).toHaveLength(1)
      })
    }

    it('still records a refused create (4xx) as failed, not unknown', async () => {
      const fake = fakePrintify(() => new Response('{"error":"bad address"}', { status: 422 }))
      const r = fakeReq()
      await submitOrderHook(resolved({ apiToken: TOKEN, shopId: '123', fetch: fake.fetch }))({ doc: paidOrder(), previousDoc: { status: 'pending' }, operation: 'update', req: r.req, context: {} } as never)
      expect(fake.requests).toHaveLength(1)
      expect(r.updates[0]!.data.fulfillment.status).toBe('failed')
    })

    it('records the existing Printify order when Printify answers 409 for this external_id, and creates nothing more', async () => {
      const fake = fakePrintify((q) =>
        q.method === 'POST'
          ? new Response(JSON.stringify({ status: 'error', code: 8503, errors: { reason: 'Order already exists for the given external_id.', code: 8503 }, order: { id: 'pf-order-5', external_id: 'ord-1' } }), { status: 409 })
          : new Response(JSON.stringify({ id: 'pf-order-5', status: 'in-production', external_id: 'ord-1', shipments: [] }), { status: 200 }),
      )
      const r = fakeReq()
      await submitOrderHook(resolved({ apiToken: TOKEN, shopId: '123', fetch: fake.fetch, sendToProduction: true }))({ doc: paidOrder(), previousDoc: { status: 'pending' }, operation: 'update', req: r.req, context: {} } as never)
      expect(fake.requests.map((q) => `${q.method} ${q.url}`)).toEqual([
        'POST https://api.printify.com/v1/shops/123/orders.json',
        'GET https://api.printify.com/v1/shops/123/orders/pf-order-5.json',
      ])
      expect(r.updates[0]!.data.fulfillment).toMatchObject({ externalId: 'pf-order-5', status: 'in-production', error: null })
    })

    it('marks a 409 that names no order, or another order, as unknown, never failed', async () => {
      for (const body of ['{"error":"conflict"}', JSON.stringify({ order: { id: 'pf-order-5', external_id: 'ord-2' } }), 'not json']) {
        const fake = fakePrintify(() => new Response(body, { status: 409 }))
        const r = fakeReq()
        await submitOrderHook(resolved({ apiToken: TOKEN, shopId: '123', fetch: fake.fetch }))({ doc: paidOrder(), previousDoc: { status: 'pending' }, operation: 'update', req: r.req, context: {} } as never)
        expect(fake.requests).toHaveLength(1)
        expect(r.updates[0]!.data.fulfillment).toMatchObject({ status: 'unknown' })
        expect(r.updates[0]!.data.fulfillment.externalId).toBeUndefined()
      }
    })

    it('keeps the Printify id when the order was created but sending to production failed', async () => {
      const fake = fakePrintify((q) => (q.url.endsWith('/orders.json') ? new Response(JSON.stringify({ id: 'pf-order-9' }), { status: 200 }) : new Response('down', { status: 503 })))
      const r = fakeReq()
      await submitOrderHook(resolved({ apiToken: TOKEN, shopId: '123', fetch: fake.fetch, sendToProduction: true }))({ doc: paidOrder(), previousDoc: { status: 'pending' }, operation: 'update', req: r.req, context: {} } as never)
      expect(fake.requests).toHaveLength(2)
      expect(r.updates[0]!.data.fulfillment).toMatchObject({ externalId: 'pf-order-9', status: 'failed' })
    })
  })
})

describe('the send ledger', () => {
  const seedLedger = (entry: Record<string, unknown>) => (r: ReturnType<typeof fakeReq>) => void r.ledger.records.set('ord-1', { id: 'ord-1', attempt: 1, ...entry })

  it('records each send in the ledger, as sending before the call and sent with the Printify id after it', async () => {
    const { ledger, requests } = await run({})
    expect(requests).toHaveLength(1)
    expect(ledger.log).toEqual(['create ord-1 sending', 'update ord-1 sent pf-order-9'])
    expect(ledger.records.get('ord-1')).toMatchObject({ status: 'sent', attempt: 1, externalId: 'pf-order-9', printifyStatus: 'on-hold' })
  })

  it('records the Printify id in the ledger before asking for production', async () => {
    let seeded: ReturnType<typeof fakeReq> | undefined
    let atProduction: unknown
    const { requests } = await run(
      { sendToProduction: true },
      {
        seed: (r) => void (seeded = r),
        respond: (req) => {
          if (req.url.endsWith('/send_to_production.json')) atProduction = { ...seeded!.ledger.records.get('ord-1') }
          return new Response(JSON.stringify({ id: 'pf-order-9' }), { status: 200 })
        },
      },
    )
    expect(requests).toHaveLength(2)
    expect(atProduction).toMatchObject({ status: 'sent', externalId: 'pf-order-9' })
  })

  it('records an order Printify already has from the ledger, without calling Printify', async () => {
    const { requests, updates, returned } = await run({}, { seed: seedLedger({ status: 'sent', externalId: 'pf-earlier', printifyStatus: 'on-hold' }) })
    expect(requests).toHaveLength(0)
    expect(updates).toHaveLength(1)
    expect(updates[0]!.data.fulfillment).toMatchObject({ externalId: 'pf-earlier', status: 'on-hold', error: null })
    expect(returned).toBeTruthy()
  })

  it('leaves the order unknown, without calling Printify, when an earlier send is still out or unclear', async () => {
    for (const status of ['sending', 'unknown']) {
      const { requests, updates, ledger } = await run({}, { seed: seedLedger({ status }) })
      expect(requests).toHaveLength(0)
      expect(updates[0]!.data.fulfillment).toMatchObject({ status: 'unknown' })
      expect(String(updates[0]!.data.fulfillment.error)).toContain('external_id ord-1')
      expect(ledger.records.get('ord-1')).toMatchObject({ status, attempt: 1 })
    }
  })

  it('sends again, once, after an earlier send definitely failed, under the next attempt number', async () => {
    const { requests, ledger } = await run({}, { seed: seedLedger({ status: 'failed', attempt: 2 }) })
    expect(requests).toHaveLength(1)
    expect(ledger.records.get('ord-1')).toMatchObject({ status: 'sent', attempt: 3, externalId: 'pf-order-9' })
  })

  it('records a definite refusal as failed and an unclear answer as unknown in the ledger', async () => {
    const refused = await run({}, { respond: () => new Response(JSON.stringify({ error: 'Invalid address' }), { status: 400 }) })
    expect(refused.ledger.records.get('ord-1')).toMatchObject({ status: 'failed', attempt: 1 })
    const unclear = await run({}, { respond: () => new Response('Bad gateway', { status: 502 }) })
    expect(unclear.ledger.records.get('ord-1')).toMatchObject({ status: 'unknown', attempt: 1 })
  })

  it('sends nothing and marks the order failed when the ledger can’t be written', async () => {
    const { requests, updates, returned } = await run(
      {},
      {
        seed: (r) =>
          Object.assign(r.req.payload.db, {
            create: async () => {
              throw new Error('database unavailable')
            },
            findOne: async () => null,
          }),
      },
    )
    expect(requests).toHaveLength(0)
    expect(updates[0]!.data.fulfillment).toMatchObject({ status: 'failed' })
    expect(String(updates[0]!.data.fulfillment.error)).toContain('couldn’t be recorded')
    expect(returned).toBeTruthy()
  })

  it('adds the hidden ledger collection, which refuses Payload’s own writes', async () => {
    const config = printifyPlugin({ apiToken: TOKEN, shopId: '123' })({ collections, endpoints: [] } as unknown as Config) as Config
    const sends = config.collections!.find((c) => c.slug === 'printify-sends')!
    expect(sends.admin?.hidden).toBe(true)
    for (const op of ['read', 'create', 'update', 'delete'] as const) expect((sends.access![op] as () => boolean)()).toBe(false)
    const hook = sends.hooks!.beforeOperation![0]!
    for (const operation of ['create', 'update', 'delete']) expect(() => hook({ operation, args: {} } as never)).toThrow(/only by the Printify plugin/)
    const renamed = printifyPlugin({ apiToken: TOKEN, shopId: '123', collections: { sends: 'shop-printify-sends' } })({ collections, endpoints: [] } as unknown as Config) as Config
    expect(renamed.collections!.map((c) => c.slug)).toContain('shop-printify-sends')
  })
})

describe('what an order line is sent as', () => {
  const hookFor = (fake: ReturnType<typeof fakePrintify>) => submitOrderHook(resolved({ apiToken: TOKEN, shopId: '123', fetch: fake.fetch }))
  const variantsOf = (r: ReturnType<typeof fakeReq>) => (r.req.payload as unknown as { findByID: unknown }) as { findByID: (a: { id: string }) => Promise<unknown> }

  it.each([
    ['no Printify product stored on the variant (synced by an earlier release)', { variantId: 1001 }, 'pf-1'],
    ['a variant whose product is linked to another Printify product', { variantId: 1001, productId: 'pf-1' }, 'pf-2'],
    ['a variant whose product has no Printify link', { variantId: 1001, productId: 'pf-1' }, null],
  ])('sends nothing and records why, for %s', async (_name, printify, productLink) => {
    const fake = fakePrintify()
    const r = fakeReq()
    variantsOf(r).findByID = async ({ id }) =>
      id === 'v1' ? { id: 'v1', printify, product: { id: 'p9', printify: productLink ? { productId: productLink } : null } } : { id, product: { id: 'p2' } }
    await hookFor(fake)({ doc: paidOrder(), previousDoc: { status: 'pending' }, operation: 'update', req: r.req, context: {} } as never)
    expect(fake.requests).toHaveLength(0)
    expect(r.claims).toHaveLength(0)
    expect(r.updates).toHaveLength(1)
    expect(r.updates[0]!.data.fulfillment).toMatchObject({ status: 'failed' })
    expect(r.updates[0]!.data.fulfillment.error).toMatch(/Printify shop sync/)
  })

  it('sends nothing for the whole order when one of its lines doesn’t hold up', async () => {
    const fake = fakePrintify()
    const r = fakeReq()
    const base = variantsOf(r).findByID
    variantsOf(r).findByID = async (a) => (a.id === 'v2' ? { id: 'v2', printify: { variantId: 2002, productId: 'pf-2' }, product: { id: 'p1', printify: { productId: 'pf-1' } } } : base(a))
    await hookFor(fake)({ doc: paidOrder({ items: [{ variant: 'v1', quantity: 1 }, { variant: 'v2', quantity: 1 }] }), previousDoc: { status: 'pending' }, operation: 'update', req: r.req, context: {} } as never)
    expect(fake.requests).toHaveLength(0)
    expect(r.updates[0]!.data.fulfillment.status).toBe('failed')
  })

  it('writes the result straight to the database, and logs it, when the update doesn’t save it', async () => {
    const fake = fakePrintify()
    const r = fakeReq()
    ;(r.req.payload as unknown as { update: unknown }).update = async (args: { id: unknown }) => ({ id: args.id, fulfillment: { status: 'sending' } })
    await hookFor(fake)({ doc: paidOrder(), previousDoc: { status: 'pending' }, operation: 'update', req: r.req, context: {} } as never)
    expect(fake.requests).toHaveLength(1)
    // The claim, then the direct write of what Printify answered.
    expect(r.claims).toHaveLength(2)
    expect(r.claims[1]!.data.fulfillment).toMatchObject({ externalId: 'pf-order-9', status: 'on-hold' })
    // Only while the order still holds what the update saved.
    expect(JSON.stringify(r.claims[1]!.where)).toContain('"fulfillment.status":{"equals":"sending"}')
    expect(r.logs.length).toBeGreaterThan(0)
  })
})
