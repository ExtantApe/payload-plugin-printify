import { createHmac } from 'node:crypto'
import type { Config, PayloadRequest } from 'payload'
import { describe, expect, it } from 'vitest'

import { mapPrintifyProduct, printifyPlugin, validPrintifySignature, type PrintifyProduct } from '../src'
import { mergeImageAlt } from '../src/sync'
import { pushSavedPriceHook, pushVariantPriceHook } from '../src/prices'
import { pushVisibilityHook } from '../src/visibility'
import type { PrintifyPluginOptions, ResolvedPrintifyOptions } from '../src/types'
import { webhookEndpoint } from '../src/webhook'
import { fakeTransactions, liveTransaction, saveProduct, saveVariant } from './tx'

const NOT_YES: [string, unknown][] = [
  ['no callback', undefined],
  ['false', () => false],
  ['a query', () => ({ tenant: { equals: 't1' } })],
  ['the string true', () => 'true'],
  ['1', () => 1],
  ['an object', () => ({})],
  ['undefined', () => undefined],
  ['an error', () => { throw new Error('roles service down') }],
  ['a rejected promise', async () => { throw new Error('roles service down') }],
]

/** Shaped like GET /v1/shops/{shop_id}/products/{id}.json. */
const tee = (overrides: Partial<PrintifyProduct> = {}): PrintifyProduct => ({
  id: 'pf-1',
  title: 'Leopard Gecko Tee',
  description: '<p>Soft cotton.</p><p>Printed &amp; shipped on demand.</p>',
  options: [
    { name: 'Colors', type: 'color', values: [{ id: 521, title: 'Black' }, { id: 522, title: 'White' }] },
    { name: 'Sizes', type: 'size', values: [{ id: 14, title: 'M' }, { id: 15, title: 'L' }, { id: 16, title: 'XL' }] },
  ],
  variants: [
    { id: 1001, sku: 'TEE-BLK-M', price: 2500, title: 'Black / M', is_enabled: true, is_available: true, options: [521, 14] },
    { id: 1002, sku: 'TEE-BLK-L', price: 2500, title: 'Black / L', is_enabled: true, is_available: true, options: [521, 15] },
    { id: 1003, sku: 'TEE-WHT-XL', price: 2700, title: 'White / XL', is_enabled: true, is_available: true, options: [522, 16] },
    { id: 1004, sku: 'TEE-WHT-M', price: 2500, title: 'White / M', is_enabled: false, options: [522, 14] },
  ],
  images: [
    { src: 'https://images-api.printify.com/mockup/back.jpg', variant_ids: [1001], position: 'back', is_default: false },
    { src: 'https://images-api.printify.com/mockup/front.jpg', variant_ids: [1001, 1002], position: 'front', is_default: true },
  ],
  visible: true,
  blueprint_id: 6,
  print_provider_id: 99,
  ...overrides,
})

const collections = ['products', 'variants', 'variantTypes', 'variantOptions', 'orders'].map((slug) => ({
  slug,
  fields: slug === 'products' ? [{ name: 'title', type: 'text' as const }] : [],
}))
const configure = (options: PrintifyPluginOptions) =>
  printifyPlugin({ access: { manage: () => true }, ...options })({ collections, endpoints: [] } as unknown as Config) as Config & { custom: { printify: ResolvedPrintifyOptions } }

/** Fake Printify API: GET returns the product, PUT records the body. */
const fakePrintify = (product: PrintifyProduct) => {
  const puts: { url: string; body: { variants: { id: number; price: number; is_enabled: boolean }[] } }[] = []
  const fetch = (async (url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') puts.push({ url, body: JSON.parse(String(init.body)) })
    return new Response(JSON.stringify(product), { status: 200 })
  }) as typeof globalThis.fetch
  return { puts, fetch }
}

describe('mapping', () => {
  it('keeps enabled variants, used options, plain-text descriptions and the default image first', () => {
    const m = mapPrintifyProduct(tee())
    expect(m.description).toBe('Soft cotton.\nPrinted & shipped on demand.')
    expect(m.variants.map((v) => v.printifyId)).toEqual([1001, 1002, 1003])
    expect(m.options.find((o) => o.name === 'sizes')?.values.map((v) => v.label)).toEqual(['M', 'L', 'XL'])
    expect(m.minPrice).toBe(2500)
    expect(m.images[0]?.isDefault).toBe(true)
    expect(mapPrintifyProduct(tee({ visible: false })).published).toBe(false)
  })
})

describe('image alt text', () => {
  const front = 'https://images-api.printify.com/mockup/front.jpg'
  const back = 'https://images-api.printify.com/mockup/back.jpg'
  const mapped = () => mapPrintifyProduct(tee()).images

  it('gives a new image the product title', () => {
    expect(mergeImageAlt(mapped(), undefined).map((i) => i.alt)).toEqual(['Leopard Gecko Tee', 'Leopard Gecko Tee'])
    expect(mergeImageAlt(mapped(), [{ url: 'https://example.test/other.jpg', alt: 'Other' }]).map((i) => i.alt)).toEqual(['Leopard Gecko Tee', 'Leopard Gecko Tee'])
  })

  it('keeps an alt a curator wrote through a resync, even when the title changes', () => {
    const stored = [{ url: front, alt: 'A gecko on a black tee, facing left' }, { url: back, alt: 'Leopard Gecko Tee' }]
    const out = mergeImageAlt(mapPrintifyProduct(tee({ title: 'Gecko Tee v2' })).images, stored)
    expect(out.find((i) => i.url === front)?.alt).toBe('A gecko on a black tee, facing left')
    expect(out.find((i) => i.url === back)?.alt).toBe('Leopard Gecko Tee')
  })

  it('refills an alt that was emptied', () => {
    const out = mergeImageAlt(mapped(), [{ url: front, alt: '' }, { url: back, alt: '   ' }])
    expect(out.map((i) => i.alt)).toEqual(['Leopard Gecko Tee', 'Leopard Gecko Tee'])
    expect(mergeImageAlt(mapped(), [{ url: front, alt: null }]).map((i) => i.alt)).toEqual(['Leopard Gecko Tee', 'Leopard Gecko Tee'])
  })
})

describe('webhooks', () => {
  it('accepts only correctly signed bodies', () => {
    const body = JSON.stringify({ id: 'e1', type: 'product:updated' })
    const sig = `sha256=${createHmac('sha256', 'secret').update(body).digest('hex')}`
    expect(validPrintifySignature(body, sig, 'secret')).toBe(true)
    expect(validPrintifySignature(body + ' ', sig, 'secret')).toBe(false)
    expect(validPrintifySignature(body, sig, 'other')).toBe(false)
    expect(validPrintifySignature(body, null, 'secret')).toBe(false)
    expect(validPrintifySignature(body, sig, '')).toBe(false)
  })

  it('rejects unsigned requests with 401', async () => {
    const opts = configure({ apiToken: 't', shopId: '1', webhookSecret: 'secret' }).custom.printify
    const req = { text: async () => '{}', headers: new Headers() } as unknown as PayloadRequest
    const res = await webhookEndpoint(opts).handler(req)
    expect(res.status).toBe(401)
  })
})

describe('config', () => {
  it('adds the Printify fields, hooks, webhook endpoint and settle endpoint', () => {
    const config = configure({ apiToken: 't', shopId: '1' })
    const bySlug = Object.fromEntries((config.collections ?? []).map((c) => [c.slug, c]))
    const names = (slug: string) => bySlug[slug]!.fields.map((f) => ('name' in f ? f.name : null))
    expect(names('products')).toEqual(expect.arrayContaining(['title', 'slug', 'description', 'images', 'printify']))
    expect(names('products').filter((n) => n === 'title')).toHaveLength(1)
    expect(names('variants')).toContain('printify')
    expect(names('orders')).toContain('fulfillment')
    // The lock hook, then the push hook.
    expect(bySlug.variants!.hooks?.beforeChange).toHaveLength(2)
    expect(bySlug.products!.hooks?.beforeChange).toHaveLength(2)
    expect(bySlug.orders!.hooks?.beforeChange).toHaveLength(1)
    expect(bySlug.orders!.hooks?.afterChange).toHaveLength(1)
    expect(config.endpoints?.map((e) => `${e.method} ${e.path}`)).toEqual(['post /printify/webhook', 'post /printify/orders/:id/settle'])
    expect(config.custom.printify).toMatchObject({ enabled: true, pushPrices: false, pushVisibility: false, publishHandshake: false, currency: 'USD' })
  })

  it('is off without a token and shop id', () => {
    expect(configure({}).custom.printify.enabled).toBe(false)
  })

  describe('an option of the wrong kind refuses to start', () => {
    // A made-up value that must never show up in an error.
    const SECRET = 'made-up-value-7f3a91'
    const start = (options: Record<string, unknown>) => () => printifyPlugin({ apiToken: 't', shopId: '1', ...options } as never)
    const bad: [option: string, kind: string, options: Record<string, unknown>][] = [
      ['refuseLockedWrites', 'a string', { refuseLockedWrites: SECRET }],
      ['refuseLockedWrites', 'a number', { refuseLockedWrites: 1 }],
      ['refuseLockedWrites', 'a number', { refuseLockedWrites: 0 }],
      ['refuseLockedWrites', 'an object', { refuseLockedWrites: { on: SECRET } }],
      ['refuseLockedWrites', 'an array', { refuseLockedWrites: [SECRET] }],
      ['refuseLockedWrites', 'null', { refuseLockedWrites: null }],
      ['refuseLockedWrites', 'a function', { refuseLockedWrites: () => true }],
      ['access.manage', 'a string', { access: { manage: SECRET } }],
      ['access.manage', 'a boolean', { access: { manage: true } }],
      ['access.manage', 'a number', { access: { manage: 1 } }],
      ['access.manage', 'an object', { access: { manage: { role: SECRET } } }],
      ['access.manage', 'an array', { access: { manage: [SECRET] } }],
      ['access.manage', 'null', { access: { manage: null } }],
      ['access', 'a function', { access: () => true }],
      ['access', 'a string', { access: SECRET }],
      ['access', 'a boolean', { access: true }],
      ['access', 'a number', { access: 1 }],
      ['access', 'an array', { access: [SECRET] }],
      ['access', 'null', { access: null }],
    ]
    for (const [option, kind, options] of bad) {
      it(`refuses ${option} set to ${kind}, naming the option and the kind and never the value`, () => {
        let message = ''
        try {
          start(options)()
        } catch (error) {
          message = (error as Error).message
        }
        expect(message).toContain(`the ${option} option must be`)
        expect(message).toContain(`it is ${kind}.`)
        expect(message).not.toContain(SECRET)
      })
    }

    it('starts with each option left out, undefined or of the right kind', () => {
      for (const options of [{}, { refuseLockedWrites: undefined }, { refuseLockedWrites: true }, { refuseLockedWrites: false }, { access: undefined }, { access: {} }, { access: { manage: undefined } }, { access: { manage: () => true } }])
        expect(start(options)).not.toThrow()
      expect(configure({ refuseLockedWrites: true }).custom.printify.refuseLockedWrites).toBe(true)
      expect(configure({ refuseLockedWrites: false }).custom.printify.refuseLockedWrites).toBe(false)
    })
  })

  it('refuses an order update outside a live transaction while it can send inside one', async () => {
    const lockOf = (options: PrintifyPluginOptions) => configure(options).collections!.find((c) => c.slug === 'orders')!.hooks!.beforeChange![0]!
    const call = (options: PrintifyPluginOptions, operation: string, req: unknown) =>
      lockOf(options)({ operation, req, data: {}, originalDoc: { id: 'ord-1', fulfillment: {} }, context: {} } as never)
    const reqWith = (db: Record<string, unknown>, transactionID?: string) => ({ transactionID, payload: { db } }) as unknown as PayloadRequest
    const tx = fakeTransactions()
    const on = { apiToken: 't', shopId: '1' }
    // Local API with disableTransaction: no transaction on the request.
    await expect(call(on, 'update', reqWith(tx.db))).rejects.toThrow(/inside a database transaction/)
    await expect(call(on, 'update', reqWith(tx.db, 'gone'))).rejects.toThrow(/inside a database transaction/)
    await expect(call(on, 'update', reqWith(tx.db, tx.live()))).resolves.toBeTruthy()
    // Creates, a host that opted out, a turned-off plugin and a database that can't open one are left alone.
    await expect(call(on, 'create', reqWith(tx.db))).resolves.toBeTruthy()
    await expect(call({ ...on, allowUnguardedSends: true }, 'update', reqWith(tx.db))).resolves.toBeTruthy()
    await expect(call({}, 'update', reqWith(tx.db))).resolves.toBeTruthy()
    await expect(call(on, 'update', reqWith({ ...tx.db, transactionOptions: undefined }))).resolves.toBeTruthy()
  })

  it('logs an error at start when it can’t send, and runs the host’s own onInit', async () => {
    const run = async (options: PrintifyPluginOptions, db: Record<string, unknown>) => {
      const errors: unknown[] = []
      let hostInit = 0
      const config = printifyPlugin(options)({ collections, endpoints: [], onInit: async () => void hostInit++ } as unknown as Config) as Config
      await config.onInit!({ db, logger: { error: (m: unknown) => void errors.push(m) } } as never)
      return { errors, hostInit }
    }
    const tx = fakeTransactions()
    const on = { apiToken: 't', shopId: '1' }
    expect(await run(on, tx.db)).toEqual({ errors: [], hostInit: 1 })
    const off = await run(on, { ...tx.db, transactionOptions: undefined })
    expect(off.hostInit).toBe(1)
    expect(String(off.errors[0])).toMatch(/will NOT be sent/)
    expect((await run({ ...on, allowUnguardedSends: true }, { ...tx.db, transactionOptions: undefined })).errors).toEqual([])
  })
})

describe('at start, with pushes on', () => {
  it('logs no warning about bulk updates, which are refused when they would push', async () => {
    const warnings: unknown[] = []
    const tx = fakeTransactions()
    const config = printifyPlugin({ apiToken: 't', shopId: '1', pushPrices: true, pushVisibility: true })({ collections, endpoints: [] } as unknown as Config) as Config
    await config.onInit!({ db: tx.db, logger: { error: () => {}, warn: (m: unknown) => void warnings.push(m) } } as never)
    expect(warnings).toEqual([])
  })
})

describe('price push', () => {
  const variant = { id: 'v2', product: 'p1', priceInUSD: 2500, printify: { variantId: 1002 } }
  const reqWith = (live: { transactionID?: string; db: Record<string, unknown> }) =>
    ({ transactionID: live.transactionID, payload: { db: live.db, findByID: async () => ({ id: 'p1', printify: { productId: 'pf-1' } }) } }) as unknown as PayloadRequest
  const req = reqWith(liveTransaction())
  const run = (options: PrintifyPluginOptions, price: number, context: Record<string, unknown> = {}, on: PayloadRequest = req) => {
    return saveVariant(configure({ apiToken: 't', shopId: '123', pushPrices: true, ...options }).custom.printify, { data: { priceInUSD: price }, originalDoc: variant, req: on, context })
  }

  it('takes the product, then the variant, before it reads Printify', async () => {
    const live = liveTransaction()
    const fake = fakePrintify(tee())
    const seen: string[][] = []
    const fetch = ((...args: Parameters<typeof globalThis.fetch>) => (seen.push([...live.taken]), fake.fetch(...args))) as typeof globalThis.fetch
    await expect(run({ fetch }, 2300, {}, reqWith(live))).resolves.toEqual({ priceInUSD: 2300 })
    expect(live.taken).toEqual(['products p1', 'variants v2'])
    expect(seen.length).toBeGreaterThanOrEqual(2)
    for (const taken of seen) expect(taken).toEqual(['products p1', 'variants v2'])
  })

  it('refuses with a 409, before reading Printify, when another save holds the product or the variant', async () => {
    const conflict = () => {
      throw Object.assign(new Error('Write conflict during plan execution'), { code: 112, codeName: 'WriteConflict' })
    }
    const labeled = () => {
      throw Object.assign(new Error('aborted'), { hasErrorLabel: (l: string) => l === 'TransientTransactionError' })
    }
    for (const refuse of [{ products: conflict }, { variants: conflict }, { variants: labeled }, { products: () => null }, { variants: () => null }]) {
      const calls: unknown[] = []
      const fetch = ((...args: Parameters<typeof globalThis.fetch>) => (calls.push(args[0]), fakePrintify(tee()).fetch(...args))) as typeof globalThis.fetch
      const attempt = run({ fetch }, 2300, {}, reqWith(liveTransaction(refuse)))
      await expect(attempt).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/being saved by someone else at the same moment/) })
      expect(calls).toEqual([])
    }
  })

  it('passes on any other database error from taking a record, and sends nothing', async () => {
    const calls: unknown[] = []
    const fetch = ((...args: Parameters<typeof globalThis.fetch>) => (calls.push(args[0]), fakePrintify(tee()).fetch(...args))) as typeof globalThis.fetch
    const live = liveTransaction({
      products: () => {
        throw new Error('connection lost')
      },
    })
    await expect(run({ fetch }, 2300, {}, reqWith(live))).rejects.toThrow('connection lost')
    expect(calls).toEqual([])
  })

  it('refuses a price edit outside a live transaction with a 409, and sends nothing', async () => {
    const live = liveTransaction()
    const calls: unknown[] = []
    const fetch = ((...args: Parameters<typeof globalThis.fetch>) => (calls.push(args[0]), fakePrintify(tee()).fetch(...args))) as typeof globalThis.fetch
    for (const on of [reqWith({ db: live.db }), reqWith({ db: live.db, transactionID: 'gone' }), reqWith({ db: { ...live.db, transactionOptions: undefined }, transactionID: live.transactionID })])
      await expect(run({ fetch }, 2300, {}, on)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/needs a database transaction/) })
    expect(calls).toEqual([])
    expect(live.taken).toEqual([])
  })

  it('pushes outside a transaction when the host set allowUnguardedSends, taking nothing', async () => {
    const live = liveTransaction()
    const fake = fakePrintify(tee())
    await expect(run({ fetch: fake.fetch, allowUnguardedSends: true }, 2300, {}, reqWith({ db: live.db }))).resolves.toEqual({ priceInUSD: 2300 })
    expect(fake.puts).toHaveLength(1)
    expect(live.taken).toEqual([])
  })

  it('sends one at a time for one Printify product, so two pushes at once keep both prices', async () => {
    // A Printify that holds the product and takes a moment to answer, as the real one does.
    const held = tee()
    const fetch = (async (_url: string, init?: RequestInit) => {
      await new Promise((r) => setTimeout(r, 10))
      if (init?.method === 'PUT') {
        const sent = (JSON.parse(String(init.body)) as { variants: { id: number; price: number }[] }).variants
        held.variants = held.variants.map((v) => ({ ...v, price: sent.find((s) => s.id === v.id)!.price }))
        return Response.json({})
      }
      return Response.json(structuredClone(held))
    }) as typeof globalThis.fetch
    const opts = configure({ apiToken: 't', shopId: '123', pushPrices: true, fetch }).custom.printify
    const otherId = held.variants.find((v) => v.id !== 1002)!.id
    const other = { id: 'v1', product: 'p1', priceInUSD: 2500, printify: { variantId: otherId } }
    await Promise.all([
      saveVariant(opts, { data: { priceInUSD: 2300 }, originalDoc: variant, req }),
      saveVariant(opts, { data: { priceInUSD: 2700 }, originalDoc: other, req }),
    ])
    expect(held.variants.find((v) => v.id === 1002)!.price).toBe(2300)
    expect(held.variants.find((v) => v.id === otherId)!.price).toBe(2700)
  })

  it('sends every variant with the one price changed', async () => {
    const fake = fakePrintify(tee())
    await expect(run({ fetch: fake.fetch }, 2300)).resolves.toEqual({ priceInUSD: 2300 })
    expect(fake.puts).toHaveLength(1)
    expect(fake.puts[0]!.url).toBe('https://api.printify.com/v1/shops/123/products/pf-1.json')
    expect(fake.puts[0]!.body.variants).toEqual(
      tee().variants.map((v) => ({ id: v.id, price: v.id === 1002 ? 2300 : v.price, is_enabled: v.is_enabled })),
    )
  })

  it('refuses the edit when the guard blocks it or the product is locked', async () => {
    const fake = fakePrintify(tee())
    const blocked = run({ fetch: fake.fetch, beforePrintifyWrite: () => { throw new Error('staging only reads Printify') } }, 2300)
    await expect(blocked).rejects.toMatchObject({ status: 403, message: 'Price not changed: this site’s check before writing to Printify refused it.' })
    const locked = fakePrintify(tee({ is_locked: true }))
    await expect(run({ fetch: locked.fetch }, 2300)).rejects.toThrow(/publishing/)
    expect(fake.puts.length + locked.puts.length).toBe(0)
  })

  it('sends nothing before the save inside a transaction, and nothing at all when Payload refuses the save', async () => {
    const fake = fakePrintify(tee())
    const sent: unknown[] = []
    const fetch = ((...args: Parameters<typeof globalThis.fetch>) => (sent.push(args[0]), fake.fetch(...args))) as typeof globalThis.fetch
    const opts = configure({ apiToken: 't', shopId: '123', pushPrices: true, fetch }).custom.printify
    const on = reqWith(liveTransaction())
    let atSave: number | null = null
    const refused = saveVariant(opts, { data: { priceInUSD: 2300 }, originalDoc: variant, req: on }, () => {
      atSave = sent.length
      throw new Error('The following field is invalid: options')
    })
    await expect(refused).rejects.toThrow(/invalid/)
    expect(atSave).toBe(0)
    expect(sent).toEqual([])
    // A later save of the record on the same request that leaves the price alone sends nothing for the refused one.
    await saveVariant(opts, { data: { title: 'Renamed' }, originalDoc: variant, req: on })
    expect(sent).toEqual([])
    // A save that goes through sends once, after the save.
    await saveVariant(opts, { data: { priceInUSD: 2300 }, originalDoc: variant, req: on }, () => void (atSave = sent.length))
    expect(atSave).toBe(0)
    expect(fake.puts).toHaveLength(1)
  })

  it('refuses outside a transaction unless allowUnguardedSends is exactly true', async () => {
    const live = liveTransaction()
    const fake = fakePrintify(tee())
    for (const almost of ['true', 'yes', 1, {}, false, undefined])
      await expect(run({ fetch: fake.fetch, allowUnguardedSends: almost as never }, 2300, {}, reqWith({ db: live.db }))).rejects.toMatchObject({ status: 409 })
    expect(fake.puts).toHaveLength(0)
  })

  it('sends the price that was saved when a later hook changed it, and nothing when it was put back', async () => {
    const fake = fakePrintify(tee())
    const opts = configure({ apiToken: 't', shopId: '123', pushPrices: true, fetch: fake.fetch }).custom.printify
    const before = pushVariantPriceHook(opts)
    const after = pushSavedPriceHook(opts)
    const on = reqWith(liveTransaction())
    await before({ data: { priceInUSD: 2300 }, originalDoc: variant, operation: 'update', req: on, context: {} } as never)
    await after({ doc: { ...variant, priceInUSD: 2400 }, previousDoc: variant, req: on, context: {} } as never)
    expect(fake.puts.map((p) => p.body.variants.find((v) => v.id === 1002)!.price)).toEqual([2400])
    await before({ data: { priceInUSD: 2300 }, originalDoc: variant, operation: 'update', req: on, context: {} } as never)
    await after({ doc: { ...variant }, previousDoc: variant, req: on, context: {} } as never)
    expect(fake.puts).toHaveLength(1)
  })

  it('leaves sync writes, unchanged prices and disabled pushes alone', async () => {
    const fake = fakePrintify(tee())
    await run({ fetch: fake.fetch }, 2300, { printify: true })
    await run({ fetch: fake.fetch }, 2500)
    await run({ fetch: fake.fetch, pushPrices: false }, 2300)
    expect(fake.puts).toHaveLength(0)
  })
})

describe('visibility push', () => {
  const product = { id: 'p1', _status: 'published', printify: { productId: 'pf-1' } }
  const calls = (product: PrintifyProduct) => {
    const posts: string[] = []
    const fetch = (async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') posts.push(url)
      return new Response(JSON.stringify(product), { status: 200 })
    }) as typeof globalThis.fetch
    return { posts, fetch }
  }
  const run = (options: PrintifyPluginOptions, status: string, original = product, query: Record<string, unknown> = {}, context: Record<string, unknown> = {}) => {
    const live = liveTransaction()
    const on = { query, transactionID: live.transactionID, payload: { db: live.db } } as unknown as PayloadRequest
    return saveProduct(configure({ apiToken: 't', shopId: '123', pushVisibility: true, ...options }).custom.printify, { data: { _status: status }, originalDoc: original, req: on, context })
  }

  it('unpublishes and publishes in Printify', async () => {
    const fake = calls(tee())
    await run({ fetch: fake.fetch }, 'draft')
    await run({ fetch: fake.fetch }, 'published', { ...product, _status: 'draft' })
    expect(fake.posts).toEqual([
      'https://api.printify.com/v1/shops/123/products/pf-1/unpublish.json',
      'https://api.printify.com/v1/shops/123/products/pf-1/publish.json',
    ])
  })

  it('leaves draft saves, unchanged status, sync writes and disabled pushes alone', async () => {
    const fake = calls(tee())
    await run({ fetch: fake.fetch }, 'draft', product, { draft: 'true' })
    await run({ fetch: fake.fetch }, 'published')
    await run({ fetch: fake.fetch }, 'draft', product, {}, { printify: true })
    await run({ fetch: fake.fetch, pushVisibility: false }, 'draft')
    expect(fake.posts).toHaveLength(0)
  })

  it('takes the product and sends nothing before the save, and nothing at all when Payload refuses the save', async () => {
    const fake = calls(tee())
    const sent: unknown[] = []
    const fetch = ((...args: Parameters<typeof globalThis.fetch>) => (sent.push(args[0]), fake.fetch(...args))) as typeof globalThis.fetch
    const opts = configure({ apiToken: 't', shopId: '123', pushVisibility: true, fetch }).custom.printify
    const live = liveTransaction()
    const on = { query: {}, transactionID: live.transactionID, payload: { db: live.db } } as unknown as PayloadRequest
    const refused = saveProduct(opts, { data: { _status: 'draft' }, originalDoc: product, req: on }, () => {
      expect(live.taken).toEqual(['products p1'])
      expect(sent).toEqual([])
      throw new Error('The following field is invalid: title')
    })
    await expect(refused).rejects.toThrow(/invalid/)
    expect(sent).toEqual([])
    // A later save on the same request that leaves the status alone sends nothing for the refused one.
    await saveProduct(opts, { data: { title: 'Renamed' }, originalDoc: product, req: on })
    expect(fake.posts).toEqual([])
  })

  it('refuses with a 409, before reading Printify, when another save holds the product', async () => {
    const conflict = () => {
      throw Object.assign(new Error('Write conflict during plan execution'), { code: 112, codeName: 'WriteConflict' })
    }
    for (const refuse of [{ products: conflict }, { products: () => null }]) {
      const fake = calls(tee())
      const sent: unknown[] = []
      const fetch = ((...args: Parameters<typeof globalThis.fetch>) => (sent.push(args[0]), fake.fetch(...args))) as typeof globalThis.fetch
      const live = liveTransaction(refuse)
      const on = { query: {}, transactionID: live.transactionID, payload: { db: live.db } } as unknown as PayloadRequest
      const attempt = saveProduct(configure({ apiToken: 't', shopId: '123', pushVisibility: true, fetch }).custom.printify, { data: { _status: 'draft' }, originalDoc: product, req: on })
      await expect(attempt).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/this product was being saved by someone else at the same moment/) })
      expect(sent).toEqual([])
    }
  })

  it('pushes before the save, taking nothing, when the request has no transaction', async () => {
    const fake = calls(tee())
    const live = liveTransaction()
    const on = { query: {}, payload: { db: live.db } } as unknown as PayloadRequest
    let atSave: number | null = null
    await saveProduct(configure({ apiToken: 't', shopId: '123', pushVisibility: true, fetch: fake.fetch }).custom.printify, { data: { _status: 'draft' }, originalDoc: product, req: on }, () => void (atSave = fake.posts.length))
    expect(atSave).toBe(1)
    expect(fake.posts).toHaveLength(1)
    expect(live.taken).toEqual([])
  })

  it('refuses the change when the guard blocks it or the product is locked', async () => {
    const fake = calls(tee())
    await expect(run({ fetch: fake.fetch, beforePrintifyWrite: () => { throw new Error('staging only reads Printify') } }, 'draft')).rejects.toMatchObject({ status: 403, message: 'Not unpublished: this site’s check before writing to Printify refused it.' })
    const locked = calls(tee({ is_locked: true }))
    await expect(run({ fetch: locked.fetch }, 'draft')).rejects.toThrow(/publishing/)
    expect(fake.posts.length + locked.posts.length).toBe(0)
  })
})

describe('access.manage on price and visibility pushes', () => {
  const variant = { id: 'v2', product: 'p1', priceInUSD: 2500, printify: { variantId: 1002 } }
  const product = { id: 'p1', _status: 'published', printify: { productId: 'pf-1' } }
  const reads: string[] = []
  const live = liveTransaction()
  const req = {
    user: { id: 'u1', role: 'staff' },
    payload: { db: live.db, findByID: async () => (reads.push('findByID'), { id: 'p1', printify: { productId: 'pf-1' } }) },
    transactionID: live.transactionID,
  } as unknown as PayloadRequest
  const price = (options: Partial<PrintifyPluginOptions>) =>
    saveVariant(configure({ apiToken: 't', shopId: '123', pushPrices: true, access: undefined, ...options }).custom.printify, { data: { priceInUSD: 2300 }, originalDoc: variant, req })
  const visibility = (options: Partial<PrintifyPluginOptions>) =>
    saveProduct(configure({ apiToken: 't', shopId: '123', pushVisibility: true, access: undefined, ...options }).custom.printify, { data: { _status: 'draft' }, originalDoc: product, req: { ...req, query: {} } })
  const fakeAll = () => {
    const sent: string[] = []
    const fetch = (async (url: string, init?: RequestInit) => {
      sent.push(`${init?.method ?? 'GET'} ${url}`)
      return new Response(JSON.stringify(tee()), { status: 200 })
    }) as typeof globalThis.fetch
    return { sent, fetch }
  }

  for (const [name, manage] of NOT_YES) {
    it(`refuses a price edit and a publish change when manage answers ${name}, before reading or writing anything`, async () => {
      const fake = fakeAll()
      let guarded = 0
      const options = { fetch: fake.fetch, beforePrintifyWrite: () => void guarded++, access: manage ? { manage: manage as never } : undefined }
      reads.length = 0
      await expect(price(options)).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/can’t manage Printify/) })
      await expect(visibility(options)).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/can’t manage Printify/) })
      expect(fake.sent).toEqual([]) // Printify never reached
      expect(reads).toEqual([]) // nothing read for the refused price edit
      expect(guarded).toBe(0) // beforePrintifyWrite not reached
    })
  }

  it('allows both when manage answers exactly true, and tells it who, what and which site', async () => {
    const fake = fakeAll()
    const seen: Record<string, unknown>[] = []
    const manage = (args: Record<string, unknown>) => (seen.push(args), true)
    const tenant = { resolve: async () => 'site-9' }
    await expect(price({ fetch: fake.fetch, access: { manage }, tenant })).resolves.toEqual({ priceInUSD: 2300 })
    await expect(visibility({ fetch: fake.fetch, access: { manage }, tenant })).resolves.toEqual({ _status: 'draft' })
    expect(fake.sent.some((s) => s.startsWith('PUT '))).toBe(true)
    expect(fake.sent.some((s) => s.includes('/unpublish.json'))).toBe(true)
    expect(seen.map((a) => [a.action, (a.user as { id: string }).id, a.site])).toEqual([
      ['price', 'u1', 'site-9'],
      ['visibility', 'u1', 'site-9'],
    ])
    expect(seen[0]!.doc).toMatchObject({ id: 'v2', priceInUSD: 2500 }) // as stored
    expect(seen[0]!.data).toEqual({ priceInUSD: 2300 }) // what the request changes
    expect(seen[0]!.id).toBe('v2')
    expect(seen[1]!.doc).toMatchObject({ id: 'p1', _status: 'published' })
    expect(seen[1]!.data).toEqual({ _status: 'draft' })
    expect(seen[1]!.id).toBe('p1')
  })

  it('refuses when the site can’t be resolved and manage was not told one it accepts', async () => {
    const fake = fakeAll()
    const manage = ({ site }: { site: unknown }) => site === 'site-9'
    await expect(price({ fetch: fake.fetch, access: { manage }, tenant: { resolve: async () => { throw new Error('db down') } } })).rejects.toMatchObject({ status: 403 })
    await expect(price({ fetch: fake.fetch, access: { manage }, tenant: { resolve: async () => 'other' } })).rejects.toMatchObject({ status: 403 })
    expect(fake.sent).toEqual([])
  })

  describe('owner fields come from the stored record, never the request body', () => {
    // The host allows only record "ok" of tenant "a". The stored record is "bad" of tenant "b".
    const allowOk = ({ id, doc, site }: { id?: string; doc?: Record<string, any> | undefined; site: unknown }) => // eslint-disable-line @typescript-eslint/no-explicit-any
      id === 'v-ok' && doc?.id === 'v-ok' && doc?.product === 'p-ok' && doc?.tenant === 'a' && site === 'a'
    const storedVariant = { id: 'v-bad', product: 'p-bad', tenant: 'b', priceInUSD: 2500, printify: { variantId: 1002 } }
    const storedProduct = { id: 'p-bad', tenant: 'b', _status: 'published', printify: { productId: 'pf-1' } }
    const spoofs: [string, Record<string, unknown>][] = [
      ['id', { id: 'v-ok' }],
      ['product', { product: 'p-ok' }],
      ['tenant', { tenant: 'a' }],
      ['id, product and tenant together', { id: 'v-ok', product: 'p-ok', tenant: 'a' }],
    ]
    const options = (fetch: typeof globalThis.fetch, extra: Partial<PrintifyPluginOptions> = {}) => ({ fetch, access: { manage: allowOk as never }, tenant: { field: 'tenant', resolve: async () => 'a' }, ...extra })
    const priceWith = (opts: Partial<PrintifyPluginOptions>, originalDoc: Record<string, unknown>, data: Record<string, unknown>) =>
      pushVariantPriceHook(configure({ apiToken: 't', shopId: '123', pushPrices: true, ...opts }).custom.printify)({ data: { priceInUSD: 2300, ...data }, originalDoc, operation: 'update', req, context: {} } as never)
    const visibilityWith = (opts: Partial<PrintifyPluginOptions>, originalDoc: Record<string, unknown>, data: Record<string, unknown>) =>
      pushVisibilityHook(configure({ apiToken: 't', shopId: '123', pushVisibility: true, ...opts }).custom.printify)({ data: { _status: 'draft', ...data }, originalDoc, operation: 'update', req: { ...req, query: {} }, context: {} } as never)

    for (const [name, spoof] of spoofs) {
      it(`refuses a price edit on an out-of-scope variant whose body spoofs ${name}, and pushes nothing`, async () => {
        const fake = fakeAll()
        reads.length = 0
        await expect(priceWith(options(fake.fetch), storedVariant, spoof)).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/can’t manage Printify/) })
        expect(fake.sent).toEqual([])
        expect(reads).toEqual([])
      })
      it(`refuses a publish change on an out-of-scope product whose body spoofs ${name}, and pushes nothing`, async () => {
        const fake = fakeAll()
        await expect(visibilityWith(options(fake.fetch), storedProduct, { id: 'p-ok', ...spoof })).rejects.toMatchObject({ status: 403 })
        expect(fake.sent).toEqual([])
      })
    }

    it('lets the in-scope stored record through, and hands manage the stored values with the body in data', async () => {
      const fake = fakeAll()
      const seen: Record<string, unknown>[] = []
      const manage = (a: Record<string, unknown>) => (seen.push(a), true)
      const stored = { ...storedVariant, id: 'v-ok', product: 'p-ok', tenant: 'a' }
      await priceWith(options(fake.fetch, { access: { manage } }), stored, { id: 'v-evil', product: 'p-evil', tenant: 'evil' })
      expect(seen[0]).toMatchObject({ id: 'v-ok', doc: { id: 'v-ok', product: 'p-ok', tenant: 'a' }, data: { id: 'v-evil', product: 'p-evil', tenant: 'evil' } })
    })

    it('hands beforePrintifyWrite the stored record too', async () => {
      const fake = fakeAll()
      const docs: Record<string, unknown>[] = []
      const beforePrintifyWrite = ({ doc }: { doc: Record<string, unknown> }) => void docs.push(doc)
      const stored = { ...storedVariant, id: 'v-ok', product: 'p-ok', tenant: 'a' }
      await priceWith(options(fake.fetch, { access: { manage: () => true }, beforePrintifyWrite: beforePrintifyWrite as never }), stored, { tenant: 'evil' })
      expect(docs[0]).toMatchObject({ id: 'v-ok', tenant: 'a' })
    })

    it('does not look up the product from the request body when the stored variant has none', async () => {
      const fake = fakeAll()
      const lookups: unknown[] = []
      const spyReq = { user: req.user, payload: { findByID: async (a: { id: unknown }) => (lookups.push(a.id), { id: 'x' }) } } as unknown as PayloadRequest
      const hook = pushVariantPriceHook(configure({ apiToken: 't', shopId: '123', pushPrices: true, fetch: fake.fetch, access: { manage: () => true } }).custom.printify)
      await hook({ data: { priceInUSD: 2300, product: 'p-evil' }, originalDoc: { id: 'v', priceInUSD: 2500, printify: { variantId: 1 } }, operation: 'update', req: spyReq, context: {} } as never)
      expect(lookups).not.toContain('p-evil')
    })
  })

  describe('a site that does not resolve', () => {
    const lenient = ({ site }: { site: unknown }) => site == null || site === '' || site === 'site-9' // a host written to allow when there is no site
    for (const [name, resolve] of [
      ['throws', async () => { throw new Error('db down') }],
      ['returns null', async () => null],
      ['returns undefined', async () => undefined],
      ['returns an empty string', async () => ''],
    ] as const) {
      it(`refuses with a 403 when tenant.resolve ${name}, before manage is asked, even for a host that allows a missing site`, async () => {
        const fake = fakeAll()
        let asked = 0
        const manage = (a: { site: unknown }) => (asked++, lenient(a))
        reads.length = 0
        await expect(price({ fetch: fake.fetch, access: { manage }, tenant: { resolve: resolve as never } })).rejects.toMatchObject({ status: 403 })
        await expect(visibility({ fetch: fake.fetch, access: { manage }, tenant: { resolve: resolve as never } })).rejects.toMatchObject({ status: 403 })
        expect(asked).toBe(0)
        expect(fake.sent).toEqual([])
        expect(reads).toEqual([])
      })
    }
    it('still passes null as the site when the host has no tenant option', async () => {
      const fake = fakeAll()
      const seen: unknown[] = []
      await price({ fetch: fake.fetch, access: { manage: ({ site }: { site: unknown }) => (seen.push(site), true) } })
      expect(seen).toEqual([null])
    })
  })

  it('leaves edits that push nothing alone, with no manage access at all', async () => {
    const fake = fakeAll()
    await expect(price({ fetch: fake.fetch, pushPrices: false })).resolves.toBeDefined()
    await expect(visibility({ fetch: fake.fetch, pushVisibility: false })).resolves.toBeDefined()
    expect(fake.sent).toEqual([])
  })
})

describe('refuseLockedWrites', () => {
  const lockOf = (options: PrintifyPluginOptions, slug: string) => configure(options).collections!.find((c) => c.slug === slug)!.hooks!.beforeChange![0]!
  const originalDoc = { id: 'ord-1', fulfillment: { status: 'unknown', externalId: null, shipments: [] } }
  const call = (options: PrintifyPluginOptions, data: Record<string, unknown>, operation = 'update', context: Record<string, unknown> = {}) =>
    (lockOf(options, 'orders') as (a: unknown) => Promise<Record<string, any>>)({ data, originalDoc, operation, context, req: { payload: {} } }) // eslint-disable-line @typescript-eslint/no-explicit-any

  it('keeps the stored values by default and says so in the docs, saving the rest', async () => {
    const out = await call({}, { note: 'x', fulfillment: { status: 'submitted' } })
    expect(out.note).toBe('x')
    expect(out.fulfillment.status).toBe('unknown')
  })

  it('refuses a write that changes a plugin-only field, with a 409 and nothing saved', async () => {
    await expect(call({ refuseLockedWrites: true }, { note: 'x', fulfillment: { status: 'submitted' } })).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/only by the Printify plugin/) })
    await expect(call({ refuseLockedWrites: true }, { fulfillment: { externalId: 'pf-1' } })).rejects.toMatchObject({ status: 409 })
    await expect(call({ refuseLockedWrites: true }, { fulfillment: { shipments: [{ number: '1Z' }] } })).rejects.toMatchObject({ status: 409 })
  })

  it('lets through a write that leaves the fields out or sends them as stored', async () => {
    const options = { refuseLockedWrites: true }
    expect((await call(options, { note: 'x' })).note).toBe('x')
    expect((await call(options, { note: 'x', fulfillment: {} })).note).toBe('x')
    expect((await call(options, { fulfillment: { status: 'unknown', externalId: null } })).fulfillment.status).toBe('unknown')
  })

  it('does not refuse creates, which start empty either way', async () => {
    expect((await call({ refuseLockedWrites: true }, { fulfillment: { status: 'submitted' } }, 'create')).fulfillment.status).toBeNull()
  })
})
