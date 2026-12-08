import { createHmac } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { ecommercePlugin } from '@payloadcms/plugin-ecommerce'
import { multiTenantPlugin } from '@payloadcms/plugin-multi-tenant'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, createLocalReq, getPayload, handleEndpoints, initTransaction, killTransaction, type Access, type CollectionConfig, type Payload, type PayloadRequest, type Plugin } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { asPlugin } from '../src/own'
import { runContextLeakCheck } from './context-leak'
import { printifyPlugin, PrintifySettleError, settleUnknownOrder, syncPrintifyProduct, type PrintifyProduct, type ResolvedPrintifyOptions } from '../src'

// A real Payload with Payload's own ecommerce plugin (and, for tenancy, its multi-tenant plugin) on
// an in-memory MongoDB replica set. Printify is a fake fetch: nothing here reaches Printify.
// Made-up shop, products, orders, people and addresses throughout.
type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

const TOKEN = 'fake-printify-token-abc123'
const SECRET = 'fake-webhook-secret'
const SHOP = '123'
const PASSWORD = 'a-made-up-test-password'

/**
 * A fake Printify. Each order create waits a little (so racing callers overlap) and answers with
 * `create(n, body)` for the n-th create. `orders` is what Printify holds, for its GET order and order
 * list answers. `list` replaces the list answer when set.
 */
function fakePrintify() {
  const state = {
    calls: [] as { method: string; path: string; body?: Doc }[],
    create: (n: number, _body?: Doc): Response | Promise<Response> => Response.json({ id: `pf-order-${n}` }),
    orders: new Map<string, Doc>(),
    list: null as null | (() => Response),
    /** Printify's products, for the price and visibility pushes. */
    products: new Map<string, Doc>(),
    /**
     * Called for each product PUT, before (`'before'`) and after (`'after'`) Printify takes the new
     * variant list. A test returns a promise from it to hold that request there, or a Response from
     * `'before'` to answer the request with it and leave the variant list as it was.
     */
    onPut: null as null | ((when: 'before' | 'after', body: Doc) => void | Response | Promise<void | Response>),
    // Called for each publish or unpublish before Printify answers. A test returns a promise from it to hold that request there, or a Response to answer with.
    onVisibility: null as null | ((path: string) => void | Response | Promise<void | Response>),
  }
  const fetch = (async (url: string, init: RequestInit) => {
    const path = url.replace('https://api.printify.com/v1', '')
    const call = { method: String(init.method), path, body: init.body ? (JSON.parse(String(init.body)) as Doc) : undefined }
    state.calls.push(call)
    if (call.method === 'POST' && path === `/shops/${SHOP}/orders.json`) {
      const n = creates(state).length
      await new Promise((r) => setTimeout(r, 25))
      return state.create(n, call.body)
    }
    const order = path.match(/^\/shops\/\d+\/orders\/([^/]+)\.json$/)
    if (call.method === 'GET' && order) {
      const found = state.orders.get(order[1]!)
      return found ? Response.json(found) : Response.json({ error: 'not found' }, { status: 404 })
    }
    const list = path.match(/^\/shops\/\d+\/orders\.json\?(.*)$/)
    if (call.method === 'GET' && list) {
      if (state.list) return state.list()
      const page = Number(new URLSearchParams(list[1]).get('page') ?? 1)
      const all = [...state.orders.values()]
      return Response.json({ data: all.slice((page - 1) * 50, page * 50), last_page: Math.max(1, Math.ceil(all.length / 50)) })
    }
    if (call.method === 'POST' && path.endsWith('/send_to_production.json')) return Response.json({})
    const prod = path.match(/^\/shops\/\d+\/products\/([^/]+)\.json$/)
    if (prod && call.method === 'GET') {
      const found = state.products.get(prod[1]!)
      return found ? Response.json(found) : Response.json({ error: 'not found' }, { status: 404 })
    }
    if (prod && call.method === 'PUT') {
      const refused = await state.onPut?.('before', call.body!)
      if (refused instanceof Response) return refused
      // Printify replaces the variant list with the one sent.
      const held = state.products.get(prod[1]!)
      if (held && Array.isArray(call.body?.variants))
        held.variants = (held.variants as Doc[]).map((v) => ({ ...v, ...(call.body!.variants as Doc[]).find((sent) => sent.id === v.id) }))
      await state.onPut?.('after', call.body!)
      return Response.json({})
    }
    if (call.method === 'POST' && /\/products\/[^/]+\/(publish|unpublish)\.json$/.test(path)) {
      const refused = await state.onVisibility?.(path)
      return refused instanceof Response ? refused : Response.json({})
    }
    return Response.json({ error: `unexpected ${call.method} ${path}` }, { status: 500 })
  }) as typeof globalThis.fetch
  return { ...state, state, fetch }
}
const creates = (s: { calls: { method: string; path: string; body?: Doc }[] }) => s.calls.filter((c) => c.method === 'POST' && c.path === `/shops/${SHOP}/orders.json`)

const product = (id: string, variantId: number, title: string): PrintifyProduct => ({
  id,
  title,
  description: '<p>A made-up test product.</p>',
  options: [{ name: 'Size', type: 'size', values: [{ id: variantId, title: '11 oz' }] }],
  variants: [{ id: variantId, price: 1500, title: '11 oz', is_enabled: true, options: [variantId] }],
  images: [],
  visible: true,
  blueprint_id: 1,
  print_provider_id: 2,
})

const isAdmin = ({ req }: { req: PayloadRequest }) => (req.user as Doc | null)?.roles?.includes('admin') === true
const ecommerceAccess = {
  isAdmin,
  adminOnlyFieldAccess: isAdmin,
  adminOrPublishedStatus: ({ req }: { req: PayloadRequest }) => isAdmin({ req }) || { _status: { equals: 'published' } },
  customerOnlyFieldAccess: ({ req }: { req: PayloadRequest }) => Boolean(req.user),
  isCustomer: ({ req }: { req: PayloadRequest }) => Boolean(req.user),
  isDocumentOwner: ({ req }: { req: PayloadRequest }) => (req.user ? { customer: { equals: req.user.id } } : false),
}

/**
 * Some stores create the order before payment and mark it paid later. Payload's ecommerce plugin
 * creates it paid ('processing'); this host adds a 'pending' status before it, so tests can race two
 * saves that both turn an order paid.
 */
const withPending = ({ defaultCollection }: { defaultCollection: CollectionConfig }): CollectionConfig => ({
  ...defaultCollection,
  fields: defaultCollection.fields.map((f) =>
    'name' in f && f.name === 'status' && f.type === 'select' ? { ...f, options: [{ label: 'Pending', value: 'pending' }, ...f.options] } : f,
  ),
})

type Store = {
  key: string
  payload: Payload
  printify: ReturnType<typeof fakePrintify>
  opts: ResolvedPrintifyOptions
  users: Record<string, Doc>
  tokens: Map<string, string>
}

async function boot(
  mongo: MongoMemoryReplSet,
  key: string,
  tenancy: { tenants: Plugin; resolve: () => string | null } | null,
  { transactions = true, staffManage = false, catalog = false, perRecord = false } = {},
): Promise<Store> {
  // catalog: orders keep versions, and editors may update products and variants (not orders), as a
  // host with a catalog team might set it up.
  // staffManage: staff are the store's admins too, as per-site admins are on a multi-tenant host
  // (the multi-tenant plugin narrows their access to their own stores).
  const isManager = ({ req }: { req: PayloadRequest }) => {
    const roles = (req.user as Doc | null)?.roles as string[] | undefined
    return roles?.includes('admin') === true || (staffManage && roles?.includes('staff') === true)
  }
  const manage: Access = ({ req }) => isManager({ req })
  const printify = fakePrintify()
  const isEditor = ({ req }: { req: PayloadRequest }) => isManager({ req }) || ((req.user as Doc | null)?.roles as string[] | undefined)?.includes('editor') === true
  const editable = ({ defaultCollection }: { defaultCollection: CollectionConfig }): CollectionConfig => ({
    ...defaultCollection,
    access: { ...defaultCollection.access, update: isEditor as never },
  })
  const orders = (args: { defaultCollection: CollectionConfig }): CollectionConfig => {
    const pending = withPending(args)
    const c = {
      ...pending,
      hooks: {
        ...pending.hooks,
        beforeChange: [...(pending.hooks?.beforeChange ?? []), slowHostBefore, holdOrderBefore],
        afterChange: [...(pending.hooks?.afterChange ?? []), watchRecorded],
      },
    }
    if (!catalog) return c
    return {
      ...c,
      versions: { maxPerDoc: 20 },
      hooks: { ...c.hooks, beforeChange: [...(c.hooks?.beforeChange ?? []), nestedHostBefore], afterChange: [...(c.hooks?.afterChange ?? []), nestedHostWrite] },
    }
  }
  const payload = await getPayload({
    key,
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      serverURL: 'https://shop.example.com',
      typescript: { autoGenerate: false },
      // Without transactions, as Payload runs on a MongoDB that isn't a replica set.
      // perRecord: a bulk update gives each record its own transaction (the adapter's bulkOperationsSingleTransaction).
      db: mongooseAdapter({
        url: mongo.getUri(key),
        ensureIndexes: true,
        ...(transactions ? {} : { transactionOptions: false as const }),
        ...(perRecord ? { bulkOperationsSingleTransaction: true } : {}),
      }),
      collections: [
        ...(tenancy ? [{ slug: 'tenants', fields: [{ name: 'name', type: 'text' as const }] }] : []),
        { slug: 'users', auth: true, fields: [{ name: 'roles', type: 'select', hasMany: true, options: ['admin', 'staff', 'editor', 'customer'] }] },
      ],
      admin: { user: 'users' },
      plugins: [
        ecommercePlugin({
          access: { ...ecommerceAccess, isAdmin: isManager, adminOnlyFieldAccess: isManager } as never,
          customers: { slug: 'users' },
          inventory: false,
          products: catalog ? { variants: { variantsCollectionOverride: editable as never }, productsCollectionOverride: editable as never } : { variants: true },
          orders: { ordersCollectionOverride: orders as never },
        }),
        printifyPlugin({
          apiToken: TOKEN,
          shopId: SHOP,
          webhookSecret: SECRET,
          fetch: printify.fetch,
          access: { manage },
          ...(tenancy ? { tenant: { field: 'tenant', resolve: async () => tenancy.resolve() } } : {}),
        }),
        ...(tenancy ? [tenancy.tenants] : []),
      ],
    }),
  } as never)
  const users: Record<string, Doc> = {}
  for (const [name, roles] of [
    ['admin', ['admin']],
    ['staff', ['staff']],
    ['editor', ['editor']],
    ['customer', ['customer']],
  ] as const)
    users[name] = await payload.create({ collection: 'users', data: { email: `${name}@example.com`, password: PASSWORD, roles: [...roles] } as never })
  return { key, payload, printify, opts: payload.config.custom.printify as ResolvedPrintifyOptions, users, tokens: new Map() }
}

/**
 * A host afterChange hook on orders that, while `nested.target` is set and the plugin is writing an
 * order, writes `fulfillment` on the target order with the same request (once). It stands for any
 * host code that runs nested writes from inside the plugin's own write.
 */
const nested = { target: null as string | null, ran: 0 }
const nestedHostWrite = async ({ req, context }: { req: PayloadRequest; context: Doc }) => {
  if (!nested.target || !context.printify) return
  const target = nested.target
  nested.target = null
  nested.ran++
  await req.payload.update({ collection: 'orders', id: target, req, data: { fulfillment: { status: 'submitted', externalId: 'pf-nested' } } as never })
}

/**
 * A host beforeChange hook on orders that, while `nestedBefore.on` is set and the plugin is writing
 * an order, updates that same order with the same request first (once).
 */
const nestedBefore = { on: false, ran: 0, change: false }
const nestedHostBefore = async ({ req, context, operation, originalDoc, data }: { req: PayloadRequest; context: Doc; operation: string; originalDoc?: Doc; data: Doc }) => {
  if (!nestedBefore.on || !context.printify || operation !== 'update' || !originalDoc) return data
  nestedBefore.on = false
  nestedBefore.ran++
  // Or, instead, change the plugin's fulfillment values in its own write.
  if (nestedBefore.change) return { ...data, fulfillment: { ...data.fulfillment, status: 'changed-by-host' } }
  await req.payload.update({ collection: 'orders', id: originalDoc.id, req, data: { customerEmail: 'nested@example.com' } as never })
  return data
}

/**
 * A host beforeChange hook on orders that pauses a save setting the customer email to
 * `slowHost.email` until `slowHost.release` settles, as a slow host hook or a slow admin save would.
 * The save has read the order before it pauses, and `slowHost.reached` says so.
 */
const slowHost = { email: null as string | null, reached: null as null | (() => void), release: null as null | Promise<void> }
const slowHostBefore = async ({ data }: { data: Doc }) => {
  if (slowHost.email && data.customerEmail === slowHost.email) {
    // Tell the test the save has read the order and is waiting, then wait until the test lets it go.
    slowHost.reached?.()
    await slowHost.release
  }
  return data
}

/**
 * A host beforeChange hook on orders that holds one save of an order open until the test lets it go, as a slow host
 * hook would. `holds` maps an order id to where to hold it: in the host's own save (`'save'`, before the plugin's
 * submit hook has run for it) or in the plugin's write of its result (`'record'`, while the plugin's mark for that
 * write is live). Each hold fires once.
 */
type Hold = { at: 'save' | 'record'; arrived: () => void; release: Promise<void> }
const holds = new Map<string, Hold>()
/** Releases every hold, fired or not, so a failing test never leaves a save waiting. */
const letGoAll = new Set<() => void>()
const holdOrderBefore = async ({ data, originalDoc, context }: { data: Doc; originalDoc?: Doc; context: Doc }) => {
  const id = originalDoc?.id == null ? null : String(originalDoc.id)
  const hold = id ? holds.get(id) : undefined
  if (hold && (hold.at === 'record') === Boolean(context.printify)) {
    holds.delete(id!)
    hold.arrived()
    await hold.release
  }
  return data
}
/** Holds the next save of order `id` at `at`. `reached` settles once it is held; `letGo` releases it. */
function holdOrder(id: unknown, at: Hold['at']) {
  let letGo!: () => void
  const release = new Promise<void>((r) => (letGo = r))
  let arrived!: () => void
  const reached = new Promise<void>((r) => (arrived = r))
  holds.set(String(id), { at, arrived, release })
  letGoAll.add(letGo)
  return { reached, letGo }
}

/** A host afterChange hook on orders that reports each write the plugin makes of an order's result. */
const recorded = { on: null as null | ((id: string, fulfillment: Doc) => void) }
const watchRecorded = async ({ doc, context }: { doc: Doc; context: Doc }) => {
  if (context.printify) recorded.on?.(String(doc.id), doc.fulfillment)
  return doc
}
/** Settles with order `id`'s recorded result once the plugin writes it. */
const recordOf = (id: unknown) =>
  new Promise<Doc>((resolve) => {
    const before = recorded.on
    recorded.on = (got, fulfillment) => {
      before?.(got, fulfillment)
      if (got === String(id)) resolve(fulfillment)
    }
  })

/** `p`, or a clear failure after `ms` instead of a test that hangs. */
async function within<T>(p: Promise<T>, what: string, ms = 15_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([p, new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error(`timed out waiting for ${what}`)), ms)))])
  } finally {
    clearTimeout(timer)
  }
}

/** Through Payload's own REST routing, as the admin's browser or Printify would send it. */
async function rest(s: Store, path: string, init: { user?: string; body?: string; headers?: Record<string, string>; method?: string } = {}) {
  const headers = new Headers({ 'content-type': 'application/json', ...init.headers })
  if (init.user) {
    if (!s.tokens.has(init.user))
      s.tokens.set(init.user, (await s.payload.login({ collection: 'users', data: { email: `${init.user}@example.com`, password: PASSWORD } })).token!)
    headers.set('Authorization', `JWT ${s.tokens.get(init.user)}`)
  }
  const request = new Request(`https://shop.example.com/api${path}`, { method: init.method ?? 'POST', headers, body: init.body })
  const res = await handleEndpoints({ config: Promise.resolve(s.payload.config), payloadInstanceCacheKey: s.key, request } as never)
  const text = await res.text()
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Doc }
}

const sign = (body: string, secret = SECRET) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`
const webhook = (s: Store, event: Doc, signature?: string | null) => {
  const body = JSON.stringify(event)
  return rest(s, '/printify/webhook', { body, headers: signature === null ? {} : { 'x-pfy-signature': signature ?? sign(body) } })
}
const orderEvent = (printifyId: string, n = 1) => ({ id: `evt-${printifyId}-${n}`, type: 'order:updated', resource: { id: printifyId, type: 'order' } })
const settleOver = (s: Store, id: unknown, user: string | undefined, body: Doc) => rest(s, `/printify/orders/${id}/settle`, { user, body: JSON.stringify(body) })

const get = (s: Store, id: unknown) => s.payload.findByID({ collection: 'orders', id: id as string, depth: 0 }) as Promise<Doc>
const reqAs = async (s: Store, user: string | null) => ({ payload: s.payload, user: user ? { ...s.users[user], collection: 'users' } : null }) as unknown as PayloadRequest

/** A Printify product synced into the store (by the plugin's own sync), and its variant. */
async function stocked(s: Store, tenantId: string | null, p: PrintifyProduct) {
  const ours = await syncPrintifyProduct(s.payload, s.opts, tenantId, p)
  const variant = (await s.payload.find({ collection: 'variants', where: { product: { equals: ours.id } }, depth: 0, draft: true })).docs[0] as Doc
  return { product: ours.id, variant: String(variant.id) }
}

let address = 0
async function order(s: Store, item: { product: string; variant: string }, data: Doc = {}) {
  address++
  return (await s.payload.create({
    collection: 'orders',
    // Test set-up. With the multi-tenant plugin, a create's first commands in a transaction are two
    // relationship checks at once, and MongoDB sometimes refuses the second under load (a Payload
    // and driver quirk, not this plugin's). Paying the order, an update, keeps its transaction, and so
    // does a create that pays it, as Payload's own checkout creates paid orders in one.
    disableTransaction: data.status !== 'processing',
    data: {
      status: 'pending',
      customerEmail: `buyer${address}@example.com`,
      shippingAddress: { firstName: 'Sam', lastName: 'Sample', addressLine1: `${address} Test Way`, city: 'Testville', state: 'AZ', postalCode: '85000', country: 'US' },
      items: [{ product: item.product, variant: item.variant, quantity: 2 }],
      ...data,
    } as never,
  })) as Doc
}
const pay = (s: Store, id: unknown) => s.payload.update({ collection: 'orders', id: id as string, data: { status: 'processing' } as never })
/** An order whose Printify create had an unclear outcome (a 502), as the paid-order hook leaves it. */
async function unknownOrder(s: Store, item: { product: string; variant: string }, data: Doc = {}) {
  const o = await order(s, item, data)
  const before = s.printify.state.create
  s.printify.state.create = () => new Response('Bad gateway', { status: 502 })
  await pay(s, o.id)
  s.printify.state.create = before
  const doc = await get(s, o.id)
  expect(doc.fulfillment.status).toBe('unknown')
  return doc
}
/** Moves an unknown order's clock back, as if it had been unknown for `minutes`. Written directly: no one else can. */
async function aged(s: Store, id: unknown, minutes = 60) {
  const doc = await get(s, id)
  const then = new Date(Date.now() - minutes * 60_000).toISOString()
  await s.payload.db.updateOne({ collection: 'orders', where: { id: { equals: id } }, data: { fulfillment: { ...doc.fulfillment, unknownAt: then, sendingAt: then } } })
}
/** Runs `fn` with the store's settle options changed, then puts them back. */
async function withSettle<T>(s: Store, settle: ResolvedPrintifyOptions['settle'], fn: () => Promise<T>): Promise<T> {
  const saved = s.opts.settle
  s.opts.settle = settle
  try {
    return await fn()
  } finally {
    s.opts.settle = saved
  }
}
const RESEND = { resend: true }

describe('image alt text, on a real database', () => {
  const withImage = (title: string): PrintifyProduct => ({
    ...product('pf-alt-1', 4001, title),
    images: [{ src: 'https://images-api.printify.com/mockup/alt.jpg', variant_ids: [4001], position: 'front', is_default: true }],
  })
  const altOf = async (id: string) => ((await one.payload.findByID({ collection: 'products', id, depth: 0, draft: true })) as Doc).images as Doc[]
  const setAlt = async (id: string, alt: string) =>
    one.payload.update({ collection: 'products', id, data: { images: (await altOf(id)).map((i) => ({ ...i, alt })) } as never, draft: true })

  it('fills alt, keeps a curator’s alt through resyncs, and refills it when emptied', async () => {
    const { id } = await syncPrintifyProduct(one.payload, one.opts, null, withImage('Alt Mug'))
    expect((await altOf(id))[0]!.alt).toBe('Alt Mug')
    await setAlt(id, 'A white mug with a gecko')
    await syncPrintifyProduct(one.payload, one.opts, null, withImage('Alt Mug 2'))
    expect((await altOf(id))[0]!.alt).toBe('A white mug with a gecko')
    await setAlt(id, '')
    await syncPrintifyProduct(one.payload, one.opts, null, withImage('Alt Mug 2'))
    expect((await altOf(id))[0]!.alt).toBe('Alt Mug 2')
  })
})

let mongo: MongoMemoryReplSet
let dbPath: string
let one: Store
let item: { product: string; variant: string }

beforeAll(async () => {
  // Bound to 127.0.0.1 on a free port, with no unix socket, in its own folder (removed in afterAll).
  dbPath = mkdtempSync(join(tmpdir(), 'printify-real-db-'))
  mongo = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger', ip: '127.0.0.1', args: ['--nounixsocket'] },
    instanceOpts: [{ dbPath }],
  })
  one = await boot(mongo, 'printify-single', null)
  item = await stocked(one, null, product('pf-prod-1', 1001, 'Test Mug'))
}, 120_000)

// Stops everything this file started, pass or fail: each store's connection, then the MongoDB
// server, then the one folder this file made for it (`dbPath`, recorded when it was created).
// Each step runs even if an earlier one throws, and nothing else is deleted. The default 10 s hook
// timeout is too short for four stores and a server, so this has its own.
afterAll(async () => {
  try {
    await Promise.allSettled([one, many, bare, cat, each].filter(Boolean).map((s) => s.payload.destroy()))
    await mongo?.stop({ doCleanup: true, force: true }).catch(() => undefined)
  } finally {
    if (dbPath && existsSync(dbPath)) rmSync(dbPath, { recursive: true, force: true })
  }
  // Self-audit: the folder this file made is gone.
  if (dbPath && existsSync(dbPath)) throw new Error('the test database folder was not removed')
}, 120_000)

describe('the paid-order hook, on a real database', () => {
  it('sends a paid order to Printify once, with the synced Printify ids, and records it', async () => {
    const before = creates(one.printify).length
    const o = await order(one, item)
    expect(creates(one.printify).length).toBe(before) // not paid yet
    await pay(one, o.id)
    const sent = creates(one.printify).slice(before)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.body).toMatchObject({ external_id: String(o.id), line_items: [{ product_id: 'pf-prod-1', variant_id: 1001, quantity: 2 }] })
    const doc = await get(one, o.id)
    expect(doc.fulfillment).toMatchObject({ provider: 'printify', externalId: `pf-order-${before + 1}`, status: 'on-hold', error: null })
    // Saving it again, paid, sends nothing more.
    await one.payload.update({ collection: 'orders', id: o.id, data: { customerEmail: 'changed@example.com' } as never })
    await pay(one, o.id)
    expect(creates(one.printify).length).toBe(before + 1)
  })

  it('sends a paid order exactly once when two saves that pay it race', async () => {
    for (let round = 0; round < 5; round++) {
      const o = await order(one, item)
      const before = creates(one.printify).length
      await Promise.allSettled([pay(one, o.id), pay(one, o.id)])
      const sent = creates(one.printify).slice(before)
      expect(sent.map((c) => c.body!.external_id)).toEqual([String(o.id)])
      const doc = await get(one, o.id)
      expect(doc.status).toBe('processing')
      expect(doc.fulfillment.externalId).toBe(`pf-order-${before + 1}`)
    }
  })

  it('sends an order created paid exactly once when it is saved again at the same time', async () => {
    const before = creates(one.printify).length
    const o = await order(one, item, { status: 'processing' })
    await Promise.allSettled([pay(one, o.id), pay(one, o.id), one.payload.update({ collection: 'orders', id: o.id, data: { customerEmail: 'again@example.com' } as never })])
    expect(creates(one.printify).slice(before).map((c) => c.body!.external_id)).toEqual([String(o.id)])
  })

  it('keeps the Printify record when a save that read the order before a send lands after it', async () => {
    for (let round = 0; round < 3; round++) {
      const o = await order(one, item)
      const before = creates(one.printify).length
      slowHost.email = `slow${round}@example.com`
      let letGo!: () => void
      slowHost.release = new Promise<void>((r) => (letGo = r))
      const reached = new Promise<void>((r) => (slowHost.reached = r))
      try {
        const slow = rest(one, `/orders/${o.id}`, { method: 'PATCH', user: 'admin', body: JSON.stringify({ customerEmail: slowHost.email }) })
        // Wait until the slow save has read the order and is paused, then pay it, then let the slow save go.
        await reached
        await pay(one, o.id)
        letGo()
        const answer = await slow
        // The older save is refused inside its transaction instead of writing its copy back.
        expect(answer.status).toBeGreaterThanOrEqual(400)
      } finally {
        letGo()
        slowHost.email = null
        slowHost.reached = null
        slowHost.release = null
      }
      const doc = await get(one, o.id)
      expect(doc.fulfillment).toMatchObject({ externalId: `pf-order-${before + 1}`, status: 'on-hold' })
      // Setting it back to pending, then to processing, sends nothing more.
      await one.payload.update({ collection: 'orders', id: o.id, data: { status: 'pending' } as never })
      await pay(one, o.id)
      expect(creates(one.printify).slice(before).map((c) => c.body!.external_id)).toEqual([String(o.id)])
      expect((await get(one, o.id)).fulfillment.externalId).toBe(`pf-order-${before + 1}`)
    }
  })

  it('refuses an order update made outside a transaction, and the record stands', async () => {
    const o = await order(one, item)
    await pay(one, o.id)
    const sent = (await get(one, o.id)).fulfillment
    expect(sent.externalId).toBeTruthy()
    for (const data of [{ customerEmail: 'outside@example.com' }, { status: 'pending' }])
      await expect(one.payload.update({ collection: 'orders', id: o.id, data: data as never, disableTransaction: true })).rejects.toThrow(/inside a database transaction/)
    const doc = await get(one, o.id)
    expect(doc.customerEmail).not.toBe('outside@example.com')
    expect(doc.status).toBe('processing')
    expect(doc.fulfillment).toMatchObject({ externalId: sent.externalId, status: sent.status })
  })

  it('sends nothing and marks the order failed when it is created paid outside a transaction', async () => {
    const before = creates(one.printify).length
    const o = (await one.payload.create({
      collection: 'orders',
      disableTransaction: true,
      data: { status: 'processing', customerEmail: 'outside@example.com', items: [{ product: item.product, variant: item.variant, quantity: 1 }] } as never,
    })) as Doc
    expect(creates(one.printify).length).toBe(before)
    expect((await get(one, o.id)).fulfillment).toMatchObject({ provider: 'printify', status: 'failed' })
    // Setting it back to pending, then to processing, through Payload sends it, once.
    await one.payload.update({ collection: 'orders', id: o.id, data: { status: 'pending' } as never })
    await pay(one, o.id)
    expect(creates(one.printify).slice(before).map((c) => c.body!.external_id)).toEqual([String(o.id)])
  })

  it('marks an order unknown on a 5xx and never sends it again on its own', async () => {
    const o = await unknownOrder(one, item)
    expect(o.fulfillment.error).toContain(`external_id ${o.id}`)
    expect(o.fulfillment.externalId ?? null).toBeNull()
    const before = creates(one.printify).length
    await one.payload.update({ collection: 'orders', id: o.id, data: { status: 'pending' } as never })
    await pay(one, o.id)
    await Promise.allSettled([pay(one, o.id), pay(one, o.id)])
    expect(creates(one.printify).length).toBe(before)
    expect((await get(one, o.id)).fulfillment.status).toBe('unknown')
  })

  it('marks an order failed on a 4xx, as a refusal', async () => {
    const o = await order(one, item)
    const before = one.printify.state.create
    one.printify.state.create = () => Response.json({ error: 'Invalid address' }, { status: 400 })
    await pay(one, o.id)
    one.printify.state.create = before
    const doc = await get(one, o.id)
    expect(doc.fulfillment.status).toBe('failed')
    expect(doc.fulfillment.error).toContain('Printify 400')
    expect(doc.fulfillment.externalId ?? null).toBeNull()
  })
})

describe('one request for several writes', () => {
  // Payload merges a nested call's context into the request it is given and runs a bulk update's
  // docs in parallel on one request. The order-recording write must not leave printify: true there.
  it('sends every paid order when one request pays them one after another', async () => {
    const [a, b] = [await order(one, item), await order(one, item)]
    const before = creates(one.printify).length
    const req = await createLocalReq({}, one.payload)
    for (const o of [a, b]) await one.payload.update({ collection: 'orders', id: o.id, data: { status: 'processing' } as never, req })
    expect(creates(one.printify).length).toBe(before + 2)
    expect(req.context.printify).toBeUndefined()
  })

  it('still runs the price guard for a variant edit after a paid order on the same request', async () => {
    const o = await order(one, item)
    const req = await createLocalReq({}, one.payload)
    await one.payload.update({ collection: 'orders', id: o.id, data: { status: 'processing' } as never, req })
    const saved = { pushPrices: one.opts.pushPrices, guard: one.opts.beforePrintifyWrite }
    Object.assign(one.opts, {
      pushPrices: true,
      beforePrintifyWrite: ({ action }: { action: string }) => {
        if (action === 'price') throw new Error('Held by the host for review.')
      },
    })
    try {
      await expect(one.payload.update({ collection: 'variants', id: item.variant, data: { priceInUSD: 1999 } as never, req })).rejects.toThrow()
    } finally {
      Object.assign(one.opts, { pushPrices: saved.pushPrices, beforePrintifyWrite: saved.guard })
    }
  })

  // Timing decides whether the parallel docs overlap, so this one passed before the fix too. It stays as a guard.
  it('sends every paid order in a bulk update, where docs run in parallel on one request', async () => {
    const [a, b] = [await order(one, item), await order(one, item)]
    const before = creates(one.printify).length
    const req = await createLocalReq({}, one.payload)
    await one.payload.update({ collection: 'orders', where: { id: { in: [a.id, b.id] } }, data: { status: 'processing' } as never, req })
    expect(creates(one.printify).length).toBe(before + 2)
    expect((await get(one, a.id)).fulfillment.externalId).toBeTruthy()
    expect((await get(one, b.id)).fulfillment.externalId).toBeTruthy()
  })
})

describe('a staff bulk edit with one order held open, on a real database', () => {
  // Payload runs a bulk update's orders in parallel on one request. Each test holds one order partway through, lets
  // the other run to the end meanwhile, then lets the held one go. Every order must still get its own submit and its
  // own recorded result, nothing the plugin marks for one order may reach the other, and the caller's req.context
  // must end as it started (the context leak check). The bulk data also carries a made-up Printify result, which the
  // plugin's lock must keep out of both orders.
  const forged = { status: 'submitted', externalId: 'pf-forged' }
  const ledger = (id: unknown) => one.payload.db.findOne({ collection: 'printify-sends' as never, where: { id: { equals: String(id) } } }) as Promise<Doc | null>
  const sentFor = (from: number) => creates(one.printify).slice(from).map((c) => String(c.body!.external_id))

  /** Pays `a` and `b` in one bulk update as the admin, on a request made by the leak check, while `during` runs. */
  async function bulkPay(a: Doc, b: Doc, during: () => Promise<void>) {
    let result: { docs: Doc[]; errors: unknown[] } | undefined
    let failed: unknown
    const findings = await runContextLeakCheck({
      payload: one.payload,
      user: { ...one.users.admin, collection: 'users' },
      operation: async (req) => {
        const run = one.payload.update({
          collection: 'orders',
          where: { id: { in: [a.id, b.id] } },
          data: { status: 'processing', fulfillment: forged } as never,
          overrideAccess: false,
          req,
        }) as unknown as Promise<{ docs: Doc[]; errors: unknown[] }>
        try {
          await during()
        } catch (error) {
          failed = error
        } finally {
          holds.clear()
          for (const go of letGoAll) go()
          letGoAll.clear()
        }
        result = await run
      },
    })
    recorded.on = null
    if (failed) throw failed
    return { findings, result: result! }
  }

  it('sends and records the other order while one is held before its submit, then the held one, each once with its own Printify id', async () => {
    const [a, b] = [await order(one, item), await order(one, item)]
    const before = creates(one.printify).length
    const gate = holdOrder(a.id, 'save')
    const bRecord = recordOf(b.id)
    const aRecord = recordOf(a.id)
    const { findings, result } = await bulkPay(a, b, async () => {
      await within(gate.reached, 'order A to be held')
      // While A is held: B was sent and its result recorded, and nothing was sent for A.
      const recordedB = await within(bRecord, 'order B to be recorded')
      expect(recordedB.externalId).toMatch(/^pf-order-/)
      expect(sentFor(before)).toEqual([String(b.id)])
      gate.letGo()
      await within(aRecord, 'order A to be recorded')
    })
    expect(findings).toEqual([{ status: 'pass', how: 'req.context was the same before and after the operation.' }])
    expect(result.errors).toEqual([])
    expect(sentFor(before)).toEqual([String(b.id), String(a.id)])
    const [docA, docB] = [await get(one, a.id), await get(one, b.id)]
    for (const doc of [docA, docB]) {
      expect(doc.status).toBe('processing')
      expect(doc.fulfillment).toMatchObject({ provider: 'printify', status: 'on-hold', error: null })
      expect(doc.fulfillment.externalId).not.toBe(forged.externalId)
      expect(await ledger(doc.id)).toMatchObject({ status: 'sent', externalId: doc.fulfillment.externalId })
    }
    expect(docA.fulfillment.externalId).not.toBe(docB.fulfillment.externalId)
  })

  it('still submits and records the other order while one is held inside the plugin’s own write of its result', async () => {
    const [a, b] = [await order(one, item), await order(one, item)]
    const before = creates(one.printify).length
    // B waits before its submit hook; A goes on until the plugin is writing A's result, and is held there.
    const holdB = holdOrder(b.id, 'save')
    const holdA = holdOrder(a.id, 'record')
    const bRecord = recordOf(b.id)
    const aRecord = recordOf(a.id)
    const { findings, result } = await bulkPay(a, b, async () => {
      await within(holdB.reached, 'order B to be held')
      await within(holdA.reached, 'order A’s result write to be held')
      expect(sentFor(before)).toEqual([String(a.id)])
      // With the plugin's write for A open, B now runs its submit hook and has its own result recorded.
      holdB.letGo()
      const recordedB = await within(bRecord, 'order B to be recorded')
      expect(recordedB.externalId).toMatch(/^pf-order-/)
      expect(sentFor(before)).toEqual([String(a.id), String(b.id)])
      holdA.letGo()
      await within(aRecord, 'order A to be recorded')
    })
    expect(findings).toEqual([{ status: 'pass', how: 'req.context was the same before and after the operation.' }])
    expect(result.errors).toEqual([])
    const [docA, docB] = [await get(one, a.id), await get(one, b.id)]
    for (const doc of [docA, docB]) {
      expect(doc.fulfillment).toMatchObject({ provider: 'printify', status: 'on-hold', error: null })
      expect(doc.fulfillment.externalId).not.toBe(forged.externalId)
      expect(await ledger(doc.id)).toMatchObject({ status: 'sent', externalId: doc.fulfillment.externalId })
    }
    expect(docA.fulfillment.externalId).not.toBe(docB.fulfillment.externalId)
  })

  it('refuses the same bulk edit from an account that may not update orders, writing and sending nothing', async () => {
    const [a, b] = [await order(one, item), await order(one, item)]
    const stored = [await get(one, a.id), await get(one, b.id)]
    const before = one.printify.calls.length
    for (const who of ['customer', 'editor'] as const) {
      const req = await createLocalReq({ user: { ...one.users[who], collection: 'users' } as never }, one.payload)
      await expect(
        one.payload.update({ collection: 'orders', where: { id: { in: [a.id, b.id] } }, data: { status: 'processing', fulfillment: forged } as never, overrideAccess: false, req }),
      ).rejects.toMatchObject({ status: 403 })
      expect(req.context).toEqual({})
    }
    expect(one.printify.calls.slice(before)).toEqual([])
    expect([await get(one, a.id), await get(one, b.id)]).toEqual(stored)
    expect(await ledger(a.id)).toBeNull()
    expect(await ledger(b.id)).toBeNull()
  })
})

describe('the send ledger, on a real database', () => {
  const ledgerOf = (s: Store, id: unknown) => s.payload.db.findOne({ collection: 'printify-sends' as never, where: { id: { equals: String(id) } } }) as Promise<Doc | null>
  /** Printify answers each create with an id made from its external_id, so every order's id is its own. */
  const byExternalId = (_n: number, body?: Doc) => Response.json({ id: `pf-for-${String(body?.external_id)}` })

  it('records each send, and the Local API can neither write nor read the ledger', async () => {
    const o = await order(one, item)
    await pay(one, o.id)
    const sent = (await get(one, o.id)).fulfillment
    expect(await ledgerOf(one, o.id)).toMatchObject({ status: 'sent', externalId: sent.externalId, attempt: 1 })
    const id = String(o.id)
    await expect(one.payload.create({ collection: 'printify-sends' as never, data: { id: 'made-up' } as never })).rejects.toThrow(/only by the Printify plugin/)
    await expect(one.payload.update({ collection: 'printify-sends' as never, id, data: { status: 'failed' } as never })).rejects.toThrow(/only by the Printify plugin/)
    await expect(one.payload.delete({ collection: 'printify-sends' as never, id })).rejects.toThrow(/only by the Printify plugin/)
    const req = await reqAs(one, 'admin')
    await expect(one.payload.find({ collection: 'printify-sends' as never, overrideAccess: false, req })).rejects.toThrow()
    expect(await ledgerOf(one, o.id)).toMatchObject({ status: 'sent', externalId: sent.externalId })
  })

  it('sends once when the host rolls back the transaction that paid the order, and records the order again on the next pay', async () => {
    for (let round = 0; round < 3; round++) {
      const o = await order(one, item)
      const before = creates(one.printify).length
      const req = await createLocalReq({}, one.payload)
      await initTransaction(req)
      await one.payload.update({ collection: 'orders', id: o.id, data: { status: 'processing' } as never, req })
      await killTransaction(req)
      expect(creates(one.printify).length).toBe(before + 1)
      const rolledBack = await get(one, o.id)
      expect(rolledBack.status).toBe('pending')
      expect(rolledBack.fulfillment?.externalId ?? null).toBeNull()
      // Paying it again records the Printify order already made, without a second create.
      await pay(one, o.id)
      expect(creates(one.printify).slice(before).map((c) => c.body!.external_id)).toEqual([String(o.id)])
      expect((await get(one, o.id)).fulfillment).toMatchObject({ externalId: `pf-order-${before + 1}`, error: null })
      expect(await ledgerOf(one, o.id)).toMatchObject({ status: 'sent', externalId: `pf-order-${before + 1}` })
    }
  })

  it('sends once when the transaction is rolled back while the create is out', async () => {
    const o = await order(one, item)
    const before = creates(one.printify).length
    const req = await createLocalReq({}, one.payload)
    await initTransaction(req)
    one.printify.state.create = async (n) => {
      await killTransaction(req)
      return Response.json({ id: `pf-order-${n}` })
    }
    try {
      await one.payload.update({ collection: 'orders', id: o.id, data: { status: 'processing' } as never, req }).catch(() => undefined)
    } finally {
      one.printify.state.create = (n) => Response.json({ id: `pf-order-${n}` })
    }
    await pay(one, o.id).catch(() => undefined)
    await pay(one, o.id)
    expect(creates(one.printify).slice(before).map((c) => c.body!.external_id)).toEqual([String(o.id)])
    expect((await get(one, o.id)).fulfillment.externalId).toBe(`pf-order-${before + 1}`)
  })

  it('records each order’s own Printify id when one request without a transaction pays several at once', async () => {
    one.printify.state.create = byExternalId
    try {
      for (let round = 0; round < 3; round++) {
        const orders = [await order(one, item), await order(one, item), await order(one, item)]
        const before = creates(one.printify).length
        const req = await createLocalReq({}, one.payload)
        await Promise.allSettled(orders.map((o) => one.payload.update({ collection: 'orders', id: o.id, data: { status: 'processing' } as never, req })))
        const made = creates(one.printify).slice(before).map((c) => String(c.body!.external_id))
        // Each order is created in Printify at most once.
        expect(new Set(made).size).toBe(made.length)
        // Then each order, paid again where needed, holds its own id and no other.
        for (const o of orders) {
          if ((await get(one, o.id)).status !== 'processing') await pay(one, o.id)
          expect((await get(one, o.id)).fulfillment.externalId).toBe(`pf-for-${o.id}`)
          expect(await ledgerOf(one, o.id)).toMatchObject({ externalId: `pf-for-${o.id}` })
        }
        const total = creates(one.printify).length
        for (const o of orders) {
          await one.payload.update({ collection: 'orders', id: o.id, data: { status: 'pending' } as never })
          await pay(one, o.id)
        }
        expect(creates(one.printify).length).toBe(total)
        expect(creates(one.printify).slice(before).map((c) => String(c.body!.external_id)).sort()).toEqual(orders.map((o) => String(o.id)).sort())
      }
    } finally {
      one.printify.state.create = (n) => Response.json({ id: `pf-order-${n}` })
    }
  })

  it('records the order’s Printify id in the ledger when staff settle it as sent, and a later pay keeps it', async () => {
    const o = await unknownOrder(one, item)
    expect(await ledgerOf(one, o.id)).toMatchObject({ status: 'unknown' })
    one.printify.state.orders.set('pf-settled-1', { id: 'pf-settled-1', external_id: String(o.id), status: 'in-production' })
    const answer = await settleOver(one, o.id, 'admin', { outcome: 'sent', printifyId: 'pf-settled-1' })
    expect(answer.status).toBe(200)
    expect(await ledgerOf(one, o.id)).toMatchObject({ status: 'sent', externalId: 'pf-settled-1' })
    const before = creates(one.printify).length
    await one.payload.update({ collection: 'orders', id: o.id, data: { status: 'pending' } as never })
    await pay(one, o.id)
    expect(creates(one.printify).length).toBe(before)
    expect((await get(one, o.id)).fulfillment.externalId).toBe('pf-settled-1')
  })
})

describe('settleUnknownOrder and its endpoint, on a real database', () => {
  it('lets exactly one of two resends at once win, and sends once (the atomic claim on MongoDB)', async () => {
    for (let round = 0; round < 3; round++) {
      const o = await unknownOrder(one, item)
      await aged(one, o.id)
      const before = creates(one.printify).length
      const admin = await reqAs(one, 'admin')
      const results = await withSettle(one, RESEND, () =>
        Promise.allSettled([
          settleUnknownOrder(one.payload, { order: o.id, outcome: 'resend', req: admin }),
          settleUnknownOrder(one.payload, { order: o.id, outcome: 'resend', req: admin }),
        ]),
      )
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
      const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult
      expect(lost.reason).toBeInstanceOf(PrintifySettleError)
      expect(lost.reason.status).toBe(409)
      expect(creates(one.printify).slice(before).map((c) => c.body!.external_id)).toEqual([String(o.id)])
      expect((await get(one, o.id)).fulfillment).toMatchObject({ externalId: `pf-order-${before + 1}`, status: 'on-hold' })
    }
  })

  it('lets exactly one of two resends over the endpoint win', async () => {
    const o = await unknownOrder(one, item)
    await aged(one, o.id)
    const before = creates(one.printify).length
    await settleOver(one, 'warm-up', 'admin', { outcome: 'maybe' }) // signs in first: two sign-ins at once race on the session list
    const answers = await withSettle(one, RESEND, () => Promise.all([settleOver(one, o.id, 'admin', { outcome: 'resend' }), settleOver(one, o.id, 'admin', { outcome: 'resend' })]))
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409])
    expect(creates(one.printify).length).toBe(before + 1)
  })

  it('lets only one of a resend and a "sent" at once win, and sends nothing when Printify has the order', async () => {
    const o = await unknownOrder(one, item)
    await aged(one, o.id)
    one.printify.state.orders.set('pf-found-1', { id: 'pf-found-1', status: 'on-hold', external_id: String(o.id) })
    const before = creates(one.printify).length
    const admin = await reqAs(one, 'admin')
    const results = await withSettle(one, RESEND, () =>
      Promise.allSettled([
        settleUnknownOrder(one.payload, { order: o.id, outcome: 'resend', req: admin }),
        settleUnknownOrder(one.payload, { order: o.id, outcome: 'sent', printifyId: 'pf-found-1', req: admin }),
      ]),
    )
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(creates(one.printify).length).toBe(before)
    expect((await get(one, o.id)).fulfillment).toMatchObject({ externalId: 'pf-found-1', status: 'on-hold', error: null })
  })

  it('records "sent" only after Printify confirms the order carries this order id, and only once', async () => {
    const o = await unknownOrder(one, item)
    one.printify.state.orders.set('pf-found-2', { id: 'pf-found-2', status: 'in-production', external_id: String(o.id) })
    const calls = one.printify.calls.length
    const res = await settleOver(one, o.id, 'admin', { outcome: 'sent', printifyId: ' pf-found-2 ' })
    expect(res.status).toBe(200)
    expect(res.body.fulfillment).toMatchObject({ externalId: 'pf-found-2', status: 'in-production', error: null })
    expect((await get(one, o.id)).fulfillment).toMatchObject({ provider: 'printify', externalId: 'pf-found-2', status: 'in-production', error: null })
    expect(one.printify.calls.slice(calls).map((c) => `${c.method} ${c.path}`)).toEqual([`GET /shops/${SHOP}/orders/pf-found-2.json`])
    expect(creates(one.printify).length).toBe(creates({ calls: one.printify.calls.slice(0, calls) }).length)
    expect((await settleOver(one, o.id, 'admin', { outcome: 'sent', printifyId: 'pf-found-2' })).status).toBe(409)
    expect((await withSettle(one, RESEND, () => settleOver(one, o.id, 'admin', { outcome: 'resend' }))).status).toBe(409)
    expect((await get(one, o.id)).fulfillment.externalId).toBe('pf-found-2')
  })

  it('refuses "sent" for an id Printify does not have, that carries another order, that another order holds, or when Printify is unreachable', async () => {
    const o = await unknownOrder(one, item)
    const other = await order(one, item)
    await pay(one, other.id)
    const held = (await get(one, other.id)).fulfillment.externalId as string
    one.printify.state.orders.set('pf-elsewhere', { id: 'pf-elsewhere', status: 'on-hold', external_id: String(other.id) })
    one.printify.state.orders.set(held, { id: held, status: 'on-hold', external_id: String(o.id) })
    one.printify.state.orders.set('pf-mismatch', { id: 'pf-other-id', status: 'on-hold', external_id: String(o.id) })
    one.printify.state.orders.set('pf-shop-ref', { id: 'pf-shop-ref', status: 'on-hold', metadata: { shop_order_id: String(other.id) } })
    const tries: [string, number][] = [
      ['pf-not-there', 409],
      ['pf-elsewhere', 409],
      ['pf-shop-ref', 409],
      [held, 409],
      ['pf-mismatch', 502],
      ['../orders', 400],
    ]
    for (const [printifyId, status] of tries) expect((await settleOver(one, o.id, 'admin', { outcome: 'sent', printifyId })).status, printifyId).toBe(status)
    const fetch = one.opts.fetch
    one.opts.fetch = (async () => {
      throw new TypeError('fetch failed')
    }) as typeof globalThis.fetch
    try {
      one.printify.state.orders.set('pf-real', { id: 'pf-real', status: 'on-hold', external_id: String(o.id) })
      expect((await settleOver(one, o.id, 'admin', { outcome: 'sent', printifyId: 'pf-real' })).status).toBe(502)
    } finally {
      one.opts.fetch = fetch
    }
    const doc = await get(one, o.id)
    expect(doc.fulfillment.status).toBe('unknown')
    expect(doc.fulfillment.externalId ?? null).toBeNull()
  })

  it('refuses a resend unless the host turned it on, and until the order has been unknown long enough', async () => {
    const o = await unknownOrder(one, item)
    const before = creates(one.printify).length
    expect((await settleOver(one, o.id, 'admin', { outcome: 'resend' })).status).toBe(409)
    const early = await withSettle(one, RESEND, () => settleOver(one, o.id, 'admin', { outcome: 'resend' }))
    expect(early.status).toBe(409)
    expect(early.body.error).toMatch(/again in \d+ minutes/)
    // A host can't shorten the wait below the floor.
    await aged(one, o.id, 5)
    expect((await withSettle(one, { resend: true, resendAfterMinutes: 0 }, () => settleOver(one, o.id, 'admin', { outcome: 'resend' }))).status).toBe(409)
    expect(creates(one.printify).length).toBe(before)
    await aged(one, o.id, 11)
    expect((await withSettle(one, { resend: true, resendAfterMinutes: 0 }, () => settleOver(one, o.id, 'admin', { outcome: 'resend' }))).status).toBe(200)
    expect(creates(one.printify).length).toBe(before + 1)
  })

  it('records the order Printify already has, carrying this order id, instead of resending it', async () => {
    const o = await unknownOrder(one, item)
    await aged(one, o.id)
    one.printify.state.orders.set('pf-arrived', { id: 'pf-arrived', status: 'on-hold', metadata: { shop_order_id: String(o.id) } })
    const before = creates(one.printify).length
    const res = await withSettle(one, RESEND, () => settleOver(one, o.id, 'admin', { outcome: 'resend' }))
    expect(res.status).toBe(200)
    expect(res.body.foundInPrintify).toBe(true)
    expect(creates(one.printify).length).toBe(before)
    expect((await get(one, o.id)).fulfillment).toMatchObject({ externalId: 'pf-arrived', status: 'on-hold', error: null })
  })

  it('sends nothing on a resend when Printify’s order list cannot be read, and keeps the order unknown', async () => {
    const o = await unknownOrder(one, item)
    await aged(one, o.id)
    const before = creates(one.printify).length
    one.printify.state.list = () => Response.json({ error: 'Not allowed' }, { status: 403 })
    try {
      expect((await withSettle(one, RESEND, () => settleOver(one, o.id, 'admin', { outcome: 'resend' }))).status).toBe(502)
      one.printify.state.list = () => Response.json({ unexpected: true })
      expect((await withSettle(one, RESEND, () => settleOver(one, o.id, 'admin', { outcome: 'resend' }))).status).toBe(502)
    } finally {
      one.printify.state.list = null
    }
    expect(creates(one.printify).length).toBe(before)
    expect((await get(one, o.id)).fulfillment.status).toBe('unknown')
  })

  it('refuses anyone but staff with access, before touching the order', async () => {
    const o = await unknownOrder(one, item)
    await aged(one, o.id)
    const calls = one.printify.calls.length
    await withSettle(one, RESEND, async () => {
      for (const user of [undefined, 'customer', 'staff'])
        expect((await settleOver(one, o.id, user, { outcome: 'resend' })).status, String(user)).toBe(403)
      await expect(settleUnknownOrder(one.payload, { order: o.id, outcome: 'resend', req: await reqAs(one, 'staff') })).rejects.toMatchObject({ status: 403 })
    })
    expect(one.printify.calls.length).toBe(calls)
    expect((await get(one, o.id)).fulfillment.status).toBe('unknown')
  })

  it('refuses orders that are not unknown, no longer paid, or missing, and bad requests', async () => {
    const calls = one.printify.calls.length
    const sent = await order(one, item)
    await pay(one, sent.id)
    const failed = await order(one, item)
    one.printify.state.create = () => Response.json({ error: 'Invalid address' }, { status: 400 })
    await pay(one, failed.id)
    one.printify.state.create = (n) => Response.json({ id: `pf-order-${n}` })
    const unpaid = await order(one, item)
    const canceled = await unknownOrder(one, item)
    await one.payload.update({ collection: 'orders', id: canceled.id, data: { status: 'cancelled' } as never })
    await aged(one, canceled.id)
    const afterSetup = one.printify.calls.length
    await withSettle(one, RESEND, async () => {
      for (const o of [sent, failed, unpaid]) {
        expect((await settleOver(one, o.id, 'admin', { outcome: 'resend' })).status).toBe(409)
        expect((await settleOver(one, o.id, 'admin', { outcome: 'sent', printifyId: 'pf-x' })).status).toBe(409)
      }
      expect((await settleOver(one, canceled.id, 'admin', { outcome: 'resend' })).status).toBe(409)
      expect((await settleOver(one, '000000000000000000000000', 'admin', { outcome: 'resend' })).status).toBe(404)
    })
    expect((await get(one, canceled.id)).fulfillment.status).toBe('unknown')
    expect((await settleOver(one, canceled.id, 'admin', { outcome: 'sent' })).status).toBe(400)
    expect((await settleOver(one, canceled.id, 'admin', { outcome: 'maybe' })).status).toBe(400)
    expect((await rest(one, `/printify/orders/${canceled.id}/settle`, { user: 'admin', body: 'not json' })).status).toBe(400)
    expect(creates(one.printify).length).toBe(creates({ calls: one.printify.calls.slice(0, afterSetup) }).length)
    expect(afterSetup).toBeGreaterThan(calls)
    expect((await get(one, sent.id)).fulfillment.status).toBe('on-hold')
    expect((await get(one, failed.id)).fulfillment.status).toBe('failed')
  })
})

describe('the fulfillment fields, on a real database', () => {
  it('ignores fulfillment values sent through the REST API or the Local API without overrideAccess, even from an admin', async () => {
    const o = await unknownOrder(one, item)
    const before = (await get(one, o.id)).fulfillment
    const patch = async (fulfillment: unknown) =>
      rest(one, `/orders/${o.id}`, { method: 'PATCH', user: 'admin', body: JSON.stringify({ fulfillment, customerEmail: 'patched@example.com' }) })
    for (const value of [null, {}, { status: null, externalId: null }, { status: 'submitted', externalId: 'pf-typed-in' }, { status: 'failed' }]) {
      const res = await patch(value)
      expect(res.status, JSON.stringify(value)).toBe(200)
      const now = (await get(one, o.id)).fulfillment
      expect([now.status, now.externalId ?? null, now.error], JSON.stringify(value)).toEqual([before.status, before.externalId ?? null, before.error])
    }
    expect((await get(one, o.id)).customerEmail).toBe('patched@example.com')
    const admin = { ...one.users.admin, collection: 'users' }
    for (const value of [null, { status: 'submitted', externalId: 'pf-typed-in' }])
      await one.payload.update({ collection: 'orders', id: o.id, overrideAccess: false, user: admin as never, data: { fulfillment: value } as never })
    const after = (await get(one, o.id)).fulfillment
    expect([after.status, after.externalId ?? null]).toEqual(['unknown', null])
    // An order created with fulfillment values starts without them, so it is sent once it's paid.
    const created = (await one.payload.create({
      collection: 'orders',
      overrideAccess: false,
      user: admin as never,
      disableTransaction: true,
      data: {
        status: 'pending',
        customerEmail: 'made-up@example.com',
        shippingAddress: { firstName: 'Sam', lastName: 'Sample', addressLine1: '1 Test Way', city: 'Testville', state: 'AZ', postalCode: '85000', country: 'US' },
        items: [{ product: item.product, variant: item.variant, quantity: 1 }],
        fulfillment: { provider: 'printify', status: 'submitted', externalId: 'pf-typed-in' },
      } as never,
    })) as Doc
    expect(created.fulfillment?.externalId ?? null).toBeNull()
    const sentBefore = creates(one.printify).length
    await pay(one, created.id)
    expect(creates(one.printify).length).toBe(sentBefore + 1)
  })
})

// A host whose orders keep versions and whose editors manage the catalog.
let cat: Store
// A host whose bulk updates give each record its own transaction. Booted by the test that needs it.
let each: Store
let catItem: { product: string; variant: string }
// Booted once, by whichever group runs first.
let catalog: Promise<Store> | null = null
const catalogStore = () => (catalog ??= boot(mongo, 'printify-catalog', null, { catalog: true }))
const fulfillmentOf = async (s: Store, id: unknown) => (await get(s, id)).fulfillment ?? {}
const versionsOf = async (s: Store, collection: 'orders' | 'products', id: unknown) =>
  (await s.payload.findVersions({ collection, where: { parent: { equals: id } }, sort: 'createdAt', depth: 0, limit: 50 })).docs as Doc[]
const productDoc = (s: Store, id: unknown) => s.payload.findByID({ collection: 'products', id: id as string, depth: 0, draft: true }) as Promise<Doc>
const variantDoc = (s: Store, id: unknown) => s.payload.findByID({ collection: 'variants', id: id as string, depth: 0, draft: true }) as Promise<Doc>

/** Runs `fn` with pushes on and `manage` as the host's answer, then puts the options back. */
async function withManage<T>(s: Store, manage: (args: Doc) => unknown, fn: () => Promise<T>): Promise<T> {
  const saved = { prices: s.opts.pushPrices, visibility: s.opts.pushVisibility, access: s.opts.access }
  s.opts.access = { manage: manage as never }
  s.opts.pushPrices = true
  s.opts.pushVisibility = true
  try {
    return await fn()
  } finally {
    s.opts.pushPrices = saved.prices
    s.opts.pushVisibility = saved.visibility
    s.opts.access = saved.access
  }
}

/** Runs `fn` with `allowUnguardedSends` on, which lets bulk price and visibility edits through, then puts it back. */
async function unguarded<T>(s: Store, fn: () => Promise<T>): Promise<T> {
  const saved = s.opts.allowUnguardedSends
  s.opts.allowUnguardedSends = true
  try {
    return await fn()
  } finally {
    s.opts.allowUnguardedSends = saved
  }
}

describe('the Printify fields are kept on every write but the plugin’s own, on a real database', () => {
  beforeAll(async () => {
    cat = await catalogStore()
    catItem = await stocked(cat, null, product('pf-cat-1', 5001, 'Catalog Mug'))
  }, 120_000)

  it('keeps an order’s fulfillment through a version restore over REST and the Local API, so paying again sends nothing', async () => {
    const before = creates(cat.printify).length
    const o = await order(cat, catItem)
    await pay(cat, o.id)
    expect(creates(cat.printify).length).toBe(before + 1)
    const sent = await fulfillmentOf(cat, o.id)
    expect(sent.externalId).toBe(`pf-order-${before + 1}`)
    const first = (await versionsOf(cat, 'orders', o.id))[0]!
    expect(first.version.fulfillment?.externalId ?? null).toBeNull() // the version from before it was sent
    const restored = await rest(cat, `/orders/versions/${first.id}`, { user: 'admin', body: '{}' })
    expect(restored.status).toBe(200)
    const after = await get(cat, o.id)
    expect(after.status).toBe('pending') // the rest of the version came back
    expect([after.fulfillment.externalId, after.fulfillment.status]).toEqual([sent.externalId, sent.status])
    await pay(cat, o.id)
    expect(creates(cat.printify).length).toBe(before + 1)
    await cat.payload.restoreVersion({ collection: 'orders', id: first.id })
    expect((await fulfillmentOf(cat, o.id)).externalId).toBe(sent.externalId)
    await pay(cat, o.id)
    expect(creates(cat.printify).length).toBe(before + 1)

    // An unknown order stays unknown through a restore, and is not sent again on its own.
    const u = await unknownOrder(cat, catItem)
    const sentU = creates(cat.printify).length
    const firstU = (await versionsOf(cat, 'orders', u.id))[0]!
    expect((await rest(cat, `/orders/versions/${firstU.id}`, { user: 'admin', body: '{}' })).status).toBe(200)
    expect((await fulfillmentOf(cat, u.id)).status).toBe('unknown')
    await pay(cat, u.id)
    expect(creates(cat.printify).length).toBe(sentU)
  })

  it('ignores fulfillment written by the Local API with its default overrideAccess, and by nested writes started inside the plugin’s own write', async () => {
    const u = await unknownOrder(cat, catItem)
    await cat.payload.update({ collection: 'orders', id: u.id, data: { fulfillment: { status: null, externalId: 'pf-local' } } as never })
    expect([(await fulfillmentOf(cat, u.id)).status, (await fulfillmentOf(cat, u.id)).externalId ?? null]).toEqual(['unknown', null])

    // A host hook writes another order's fulfillment from inside the plugin's write of this one.
    const ran = nested.ran
    const o = await order(cat, catItem)
    nested.target = String(u.id)
    await pay(cat, o.id)
    expect(nested.ran).toBe(ran + 1)
    expect([(await fulfillmentOf(cat, u.id)).status, (await fulfillmentOf(cat, u.id)).externalId ?? null]).toEqual(['unknown', null])
    // ... and of the very order the plugin is writing.
    const o2 = await order(cat, catItem)
    nested.target = String(o2.id)
    const before = creates(cat.printify).length
    await pay(cat, o2.id)
    expect(nested.ran).toBe(ran + 2)
    expect((await fulfillmentOf(cat, o2.id)).externalId).toBe(`pf-order-${before + 1}`)
  })

  it('records the plugin’s result when a host hook updates the same order from inside the plugin’s write', async () => {
    const o = await order(cat, catItem)
    const before = creates(cat.printify).length
    const ran = nestedBefore.ran
    nestedBefore.on = true
    await pay(cat, o.id)
    expect(nestedBefore.ran).toBe(ran + 1)
    expect(creates(cat.printify).length).toBe(before + 1)
    const after = await get(cat, o.id)
    expect([after.fulfillment.externalId, after.fulfillment.status]).toEqual([`pf-order-${before + 1}`, 'on-hold'])
    await cat.payload.update({ collection: 'orders', id: o.id, data: { status: 'pending' } as never })
    await pay(cat, o.id)
    expect(creates(cat.printify).length).toBe(before + 1)
  })

  it('still records the plugin’s result when a host hook changes it inside the plugin’s write', async () => {
    const o = await order(cat, catItem)
    const before = creates(cat.printify).length
    nestedBefore.on = true
    nestedBefore.change = true
    try {
      await pay(cat, o.id)
    } finally {
      nestedBefore.change = false
    }
    expect(creates(cat.printify).length).toBe(before + 1)
    expect(await fulfillmentOf(cat, o.id)).toMatchObject({ externalId: `pf-order-${before + 1}`, status: 'on-hold' })
  })

  it('marks a duplicated order copied and never sends it: REST duplicate (the admin button), the Local API, a copy paid later, and a copy of a copy', async () => {
    const before = creates(cat.printify).length
    const paid = await order(cat, catItem)
    await pay(cat, paid.id)
    expect(creates(cat.printify).length).toBe(before + 1)
    const sent = creates(cat.printify).length

    // The admin's Duplicate button posts to this same REST route.
    const dup = await rest(cat, `/orders/${paid.id}/duplicate`, { user: 'admin', body: '{}' })
    expect(dup.status).toBeLessThan(300)
    const copy = await get(cat, dup.body.doc.id)
    expect(copy.status).toBe('processing')
    expect([copy.fulfillment.status, copy.fulfillment.externalId ?? null]).toEqual(['copied', null])
    // Paid again later: still never sent.
    await cat.payload.update({ collection: 'orders', id: copy.id, data: { status: 'pending' } as never })
    await pay(cat, copy.id)
    expect((await fulfillmentOf(cat, copy.id)).status).toBe('copied')

    const local = (await cat.payload.duplicate({ collection: 'orders', id: paid.id })) as Doc
    expect((await fulfillmentOf(cat, local.id)).status).toBe('copied')

    const pending = await order(cat, catItem)
    const pendingCopy = (await rest(cat, `/orders/${pending.id}/duplicate`, { user: 'admin', body: '{}' })).body.doc
    expect((await fulfillmentOf(cat, pendingCopy.id)).status).toBe('copied')
    await pay(cat, pendingCopy.id)
    const ofCopy = (await rest(cat, `/orders/${copy.id}/duplicate`, { user: 'admin', body: '{}' })).body.doc
    expect((await fulfillmentOf(cat, ofCopy.id)).status).toBe('copied')
    await cat.payload.update({ collection: 'orders', id: ofCopy.id, data: { status: 'pending' } as never })
    await pay(cat, ofCopy.id)
    expect(creates(cat.printify).length).toBe(sent)

    // Settling a copy is refused and sends nothing.
    const calls = cat.printify.calls.length
    await withSettle(cat, RESEND, async () => {
      for (const body of [{ outcome: 'sent', printifyId: 'pf-order-1' }, { outcome: 'resend' }]) expect((await settleOver(cat, copy.id, 'admin', body)).status).toBe(409)
    })
    expect(cat.printify.calls.length).toBe(calls)
    // The original keeps its own record.
    expect((await fulfillmentOf(cat, paid.id)).externalId).toBe(`pf-order-${before + 1}`)
  })

  it('ships what the sync linked, whatever an editor writes to a product’s or variant’s Printify fields', async () => {
    const it2 = await stocked(cat, null, product('pf-cat-2', 5002, 'Catalog Cup'))
    const pv = await rest(cat, `/variants/${it2.variant}`, { method: 'PATCH', user: 'editor', body: JSON.stringify({ printify: { variantId: 2002, sku: 'X' } }) })
    const pp = await rest(cat, `/products/${it2.product}`, { method: 'PATCH', user: 'editor', body: JSON.stringify({ printify: { productId: 'pf-dear', shopId: '999' } }) })
    expect([pv.status, pp.status]).toEqual([200, 200])
    expect((await variantDoc(cat, it2.variant)).printify.variantId).toBe(5002)
    expect((await productDoc(cat, it2.product)).printify).toMatchObject({ productId: 'pf-cat-2', shopId: SHOP })
    const before = creates(cat.printify).length
    const o = await order(cat, it2)
    await pay(cat, o.id)
    const sent = creates(cat.printify).slice(before)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.body!.line_items).toEqual([{ product_id: 'pf-cat-2', variant_id: 5002, quantity: 2 }])
  })

  it('unpublishes only the product the sync linked when Printify deletes one, after editors tried to repoint links', async () => {
    const x = await stocked(cat, null, product('pf-cat-x', 5003, 'Catalog X'))
    const y = await stocked(cat, null, product('pf-cat-y', 5004, 'Catalog Y'))
    await rest(cat, `/products/${y.product}`, { method: 'PATCH', user: 'editor', body: JSON.stringify({ printify: { productId: 'pf-taken' } }) })
    await rest(cat, `/products/${x.product}`, { method: 'PATCH', user: 'editor', body: JSON.stringify({ printify: { productId: 'pf-cat-y' } }) })
    const wh = await webhook(cat, { id: 'evt-del-y', type: 'product:deleted', resource: { id: 'pf-cat-y', type: 'product' } })
    expect(wh.status).toBe(200)
    const [xd, yd] = [await productDoc(cat, x.product), await productDoc(cat, y.product)]
    expect([xd._status, xd.printify.productId]).toEqual(['published', 'pf-cat-x'])
    expect([yd._status, yd.printify.productId]).toEqual(['draft', 'pf-cat-y'])
  })

  it('pushes price and visibility edits only to the product the sync linked', async () => {
    const own = await stocked(cat, null, product('pf-cat-own', 5005, 'Catalog Own'))
    cat.printify.state.products.set('pf-cat-own', { ...product('pf-cat-own', 5005, 'Catalog Own'), is_locked: false })
    cat.printify.state.products.set('pf-foreign', { ...product('pf-foreign', 5005, 'Not ours'), is_locked: false })
    const saved = { prices: cat.opts.pushPrices, visibility: cat.opts.pushVisibility, access: cat.opts.access }
    cat.opts.access = { manage: () => true }
    cat.opts.pushPrices = true
    cat.opts.pushVisibility = true
    try {
      const before = cat.printify.calls.length
      await rest(cat, `/products/${own.product}`, { method: 'PATCH', user: 'editor', body: JSON.stringify({ printify: { productId: 'pf-foreign' } }) })
      await rest(cat, `/variants/${own.variant}`, { method: 'PATCH', user: 'editor', body: JSON.stringify({ printify: { variantId: 9999 } }) })
      expect((await rest(cat, `/variants/${own.variant}`, { method: 'PATCH', user: 'editor', body: JSON.stringify({ priceInUSD: 1700 }) })).status).toBe(200)
      expect((await rest(cat, `/products/${own.product}`, { method: 'PATCH', user: 'editor', body: JSON.stringify({ _status: 'draft' }) })).status).toBe(200)
      const calls = cat.printify.calls.slice(before).map((c) => `${c.method} ${c.path}`)
      expect(calls.some((c) => c.includes('pf-foreign'))).toBe(false)
      expect(calls).toContain(`PUT /shops/${SHOP}/products/pf-cat-own.json`)
      expect(calls).toContain(`POST /shops/${SHOP}/products/pf-cat-own/unpublish.json`)
      const put = cat.printify.calls.slice(before).find((c) => c.method === 'PUT')!
      expect(put.body!.variants).toEqual([{ id: 5005, price: 1700, is_enabled: true }])
    } finally {
      cat.opts.pushPrices = saved.prices
      cat.opts.pushVisibility = saved.visibility
      cat.opts.access = saved.access
    }
  })

  it('refuses a price edit and a publish change from someone manage says no to, and writes nothing', async () => {
    const own = await stocked(cat, null, product('pf-cat-nomanage', 5007, 'Catalog No Manage'))
    cat.printify.state.products.set('pf-cat-nomanage', { ...product('pf-cat-nomanage', 5007, 'Catalog No Manage'), is_locked: false })
    const saved = { prices: cat.opts.pushPrices, visibility: cat.opts.pushVisibility, access: cat.opts.access }
    cat.opts.pushPrices = true
    cat.opts.pushVisibility = true
    try {
      const priceBefore = (await variantDoc(cat, own.variant)).priceInUSD
      const before = cat.printify.calls.length
      const price = await rest(cat, `/variants/${own.variant}`, { method: 'PATCH', user: 'editor', body: JSON.stringify({ priceInUSD: 1900 }) })
      const hide = await rest(cat, `/products/${own.product}`, { method: 'PATCH', user: 'editor', body: JSON.stringify({ _status: 'draft' }) })
      expect([price.status, hide.status]).toEqual([403, 403])
      expect(JSON.stringify([price.body, hide.body])).toMatch(/can’t manage Printify/)
      expect(cat.printify.calls.length).toBe(before) // Printify was not reached
      expect((await variantDoc(cat, own.variant)).priceInUSD).toBe(priceBefore)
      expect((await productDoc(cat, own.product))._status).toBe('published')
      // With no manage access at all, the same edit by an admin is refused too.
      cat.opts.access = undefined
      expect((await rest(cat, `/variants/${own.variant}`, { method: 'PATCH', user: 'admin', body: JSON.stringify({ priceInUSD: 1900 }) })).status).toBe(403)
      expect(cat.printify.calls.length).toBe(before)
      expect((await variantDoc(cat, own.variant)).priceInUSD).toBe(priceBefore)
      // The admin, whom manage says yes to, gets through.
      cat.opts.access = saved.access
      expect((await rest(cat, `/variants/${own.variant}`, { method: 'PATCH', user: 'admin', body: JSON.stringify({ priceInUSD: 1900 }) })).status).toBe(200)
      expect((await variantDoc(cat, own.variant)).priceInUSD).toBe(1900)
    } finally {
      cat.opts.pushPrices = saved.prices
      cat.opts.pushVisibility = saved.visibility
      cat.opts.access = saved.access
    }
  })

  it('refuses a price edit or publish change on an out-of-scope record whose body names an in-scope one, and changes and pushes nothing', async () => {
    const bad = await stocked(cat, null, product('pf-cat-spoof-a', 5020, 'Catalog Out Of Scope'))
    const ok = await stocked(cat, null, product('pf-cat-spoof-b', 5021, 'Catalog In Scope'))
    for (const [id, v] of [['pf-cat-spoof-a', 5020], ['pf-cat-spoof-b', 5021]] as const) cat.printify.state.products.set(id, { ...product(id, v, 'Spoof'), is_locked: false })
    // The host allows only the in-scope store: the variant, its product and the product itself.
    const inScope = new Set([ok.variant, ok.product].map(String))
    const seen: Doc[] = []
    const manage = ({ id, doc, action }: Doc) => {
      seen.push({ id, doc, action })
      return inScope.has(String(id)) && inScope.has(String(doc?.id)) && (action === 'visibility' || inScope.has(String(doc?.product?.id ?? doc?.product)))
    }
    await withManage(cat, manage, async () => {
      const priceBefore = (await variantDoc(cat, bad.variant)).priceInUSD
      const productBefore = String((await variantDoc(cat, bad.variant)).product)
      const before = cat.printify.calls.length
      const spoofs: Doc[] = [
        { id: ok.variant, product: ok.product, tenant: 'evil' }, // the exact probe
        { id: ok.variant },
        { product: ok.product },
        { tenant: 'evil' },
      ]
      for (const spoof of spoofs) {
        seen.length = 0
        const res = await rest(cat, `/variants/${bad.variant}`, { method: 'PATCH', user: 'editor', body: JSON.stringify({ ...spoof, priceInUSD: 1900 }) })
        expect(res.status, JSON.stringify(spoof)).toBe(403)
        expect(JSON.stringify(res.body)).toMatch(/can’t manage Printify/)
        // manage was asked about the stored record, whatever the body said.
        expect(String(seen[0]!.id)).toBe(bad.variant)
        expect(String(seen[0]!.doc.id)).toBe(bad.variant)
        expect(String(seen[0]!.doc.product?.id ?? seen[0]!.doc.product)).toBe(bad.product)
        const after = await variantDoc(cat, bad.variant)
        expect(after.priceInUSD).toBe(priceBefore)
        expect(String(after.product)).toBe(productBefore)
        expect(cat.printify.calls.length).toBe(before)
      }
      // The same for a publish change: the product is out of scope, the body names the in-scope one.
      for (const spoof of [{ id: ok.product, tenant: 'evil' }, { id: ok.product }, { tenant: 'evil' }] as Doc[]) {
        seen.length = 0
        const res = await rest(cat, `/products/${bad.product}`, { method: 'PATCH', user: 'editor', body: JSON.stringify({ ...spoof, _status: 'draft' }) })
        expect(res.status, JSON.stringify(spoof)).toBe(403)
        expect(JSON.stringify(res.body)).toMatch(/can’t manage Printify/)
        expect(String(seen[0]!.id)).toBe(bad.product)
        expect((await productDoc(cat, bad.product))._status).toBe('published')
        expect(cat.printify.calls.length).toBe(before)
      }
      // The in-scope record itself still goes through.
      const good = await rest(cat, `/variants/${ok.variant}`, { method: 'PATCH', user: 'editor', body: JSON.stringify({ priceInUSD: 1900 }) })
      expect(good.status).toBe(200)
      expect((await variantDoc(cat, ok.variant)).priceInUSD).toBe(1900)
      expect(cat.printify.calls.slice(before).some((c) => c.method === 'PUT' && c.path.includes('pf-cat-spoof-b'))).toBe(true)
    })
  })

  it('asks manage about the order id in the settle URL, not one in the body', async () => {
    const u = await unknownOrder(cat, catItem)
    const other = await unknownOrder(cat, catItem)
    const seen: Doc[] = []
    await withManage(cat, (args) => (seen.push(args), false), async () => {
      const res = await settleOver(cat, u.id, 'admin', { outcome: 'resend', id: other.id, order: other.id, tenant: 'evil' })
      expect(res.status).toBe(403)
    })
    expect(seen.map((a) => String(a.id))).toEqual([String(u.id)])
    expect(seen[0]!.doc).toBeUndefined()
    expect((await fulfillmentOf(cat, u.id)).status).toBe('unknown')
    expect((await fulfillmentOf(cat, other.id)).status).toBe('unknown')
  })

  it('starts a duplicated product or variant unlinked, and keeps the link through a version restore', async () => {
    const src = await stocked(cat, null, product('pf-cat-dup', 5006, 'Catalog Dup'))
    const pdup = await rest(cat, `/products/${src.product}/duplicate`, { user: 'admin', body: '{}' })
    expect(pdup.status).toBeLessThan(300)
    expect((await productDoc(cat, pdup.body.doc.id)).printify?.productId ?? null).toBeNull()
    const vdup = (await cat.payload.duplicate({ collection: 'variants', id: src.variant, draft: true })) as Doc
    expect((await variantDoc(cat, vdup.id)).printify?.variantId ?? null).toBeNull()
    const linked = await cat.payload.find({ collection: 'products', where: { 'printify.productId': { equals: 'pf-cat-dup' } }, draft: true, depth: 0 })
    expect(linked.docs.map((d) => String(d.id))).toEqual([src.product])

    // A product made by hand, later linked: restoring its first version keeps the link.
    const hand = (await cat.payload.create({ collection: 'products', draft: true, data: { title: 'Made by hand', printify: { productId: 'pf-seed' } } as never })) as Doc
    expect((await productDoc(cat, hand.id)).printify?.productId ?? null).toBeNull() // seed code can't link a product
    const first = (await versionsOf(cat, 'products', hand.id))[0]!
    // Linked the way the sync writes it, with the plugin's own grant.
    const link = { productId: 'pf-cat-hand', shopId: SHOP }
    await asPlugin({ collection: 'products', id: hand.id, field: 'printify', values: link }, (context) =>
      cat.payload.update({ collection: 'products', id: hand.id, data: { printify: link } as never, context }) as Promise<Doc>,
    )
    expect((await productDoc(cat, hand.id)).printify.productId).toBe('pf-cat-hand')
    expect((await rest(cat, `/products/versions/${first.id}`, { user: 'admin', body: '{}' })).status).toBe(200)
    expect((await cat.payload.findByID({ collection: 'products', id: hand.id, depth: 0 })).printify).toMatchObject({ productId: 'pf-cat-hand' })
  })

  it('sends nothing when a variant’s product is changed away from the one the sync linked, until a sync puts it back', async () => {
    const mine = await stocked(cat, null, product('pf-cat-r1', 5010, 'Catalog Mine'))
    const other = await stocked(cat, null, product('pf-cat-r2', 5011, 'Catalog Other'))
    const moved = await rest(cat, `/variants/${mine.variant}`, { method: 'PATCH', user: 'editor', body: JSON.stringify({ product: other.product }) })
    expect(moved.status).toBe(200)
    const before = creates(cat.printify).length
    const o = await order(cat, mine)
    await pay(cat, o.id)
    expect(creates(cat.printify).length).toBe(before)
    const failed = await fulfillmentOf(cat, o.id)
    expect(failed.status).toBe('failed')
    expect(failed.error).toMatch(/Printify shop sync/)
    // A sync of the Printify product puts the variant back under its product; the order then sends.
    await syncPrintifyProduct(cat.payload, cat.opts, null, product('pf-cat-r1', 5010, 'Catalog Mine'))
    const v = await variantDoc(cat, mine.variant)
    expect(String(v.product)).toBe(mine.product)
    expect(v.printify).toMatchObject({ variantId: 5010, productId: 'pf-cat-r1' })
    // The other product's sync leaves a variant linked elsewhere alone.
    await syncPrintifyProduct(cat.payload, cat.opts, null, product('pf-cat-r2', 5011, 'Catalog Other'))
    expect(String((await variantDoc(cat, mine.variant)).product)).toBe(mine.product)
    await cat.payload.update({ collection: 'orders', id: o.id, data: { status: 'pending' } as never })
    await pay(cat, o.id)
    const sent = creates(cat.printify).slice(before)
    expect(sent.map((c) => c.body!.line_items)).toEqual([[{ product_id: 'pf-cat-r1', variant_id: 5010, quantity: 2 }]])
  })

  it('sends nothing for a variant synced without its Printify product until a sync fills it in, even when nothing changed in Printify', async () => {
    const p = product('pf-cat-old', 5012, 'Catalog Old')
    const old = await stocked(cat, null, p)
    // As an earlier release left it: no Printify product on the variant, in the document and its versions.
    const id = cat.payload.db.versions['variants']!.base.Types.ObjectId
    await cat.payload.db.collections['variants']!.updateOne({ _id: new id(old.variant) }, { $unset: { 'printify.productId': 1 } })
    await cat.payload.db.versions['variants']!.updateMany({ parent: new id(old.variant) }, { $unset: { 'version.printify.productId': 1 } })
    expect((await variantDoc(cat, old.variant)).printify.productId ?? null).toBeNull()
    const before = creates(cat.printify).length
    const o = await order(cat, old)
    await pay(cat, o.id)
    expect(creates(cat.printify).length).toBe(before)
    expect((await fulfillmentOf(cat, o.id)).status).toBe('failed')
    await syncPrintifyProduct(cat.payload, cat.opts, null, p)
    expect((await variantDoc(cat, old.variant)).printify).toMatchObject({ variantId: 5012, productId: 'pf-cat-old' })
    const variants = (await cat.payload.find({ collection: 'variants', where: { product: { equals: old.product } }, depth: 0, draft: true })).docs
    expect(variants).toHaveLength(1) // filled in, not duplicated
    await cat.payload.update({ collection: 'orders', id: o.id, data: { status: 'pending' } as never })
    await pay(cat, o.id)
    expect(creates(cat.printify).slice(before).map((c) => c.body!.line_items)).toEqual([[{ product_id: 'pf-cat-old', variant_id: 5012, quantity: 2 }]])
  })

  it('keeps two products that offer the same Printify variant apart', async () => {
    const a = await stocked(cat, null, product('pf-cat-s1', 5020, 'Catalog Shared A'))
    const b = await stocked(cat, null, product('pf-cat-s2', 5020, 'Catalog Shared B'))
    await syncPrintifyProduct(cat.payload, cat.opts, null, product('pf-cat-s1', 5020, 'Catalog Shared A'))
    expect((await variantDoc(cat, a.variant)).printify.productId).toBe('pf-cat-s1')
    expect((await variantDoc(cat, b.variant)).printify.productId).toBe('pf-cat-s2')
    expect(String((await variantDoc(cat, b.variant)).product)).toBe(b.product)
    const before = creates(cat.printify).length
    for (const item of [a, b]) await pay(cat, (await order(cat, item)).id)
    expect(creates(cat.printify).slice(before).map((c) => c.body!.line_items[0].product_id)).toEqual(['pf-cat-s1', 'pf-cat-s2'])
  })

  it('lets the sync’s own writes land: a resync updates the link and adds new variants linked', async () => {
    const p1 = product('pf-cat-sync', 5007, 'Catalog Sync')
    const first = await stocked(cat, null, p1)
    const was = (await productDoc(cat, first.product)).printify.syncedAt
    await new Promise((r) => setTimeout(r, 5))
    const p2 = { ...p1, print_provider_id: 7, options: [{ name: 'Size', type: 'size', values: [{ id: 5007, title: '11 oz' }, { id: 5008, title: '15 oz' }] }], variants: [...p1.variants, { id: 5008, price: 1800, title: '15 oz', is_enabled: true, options: [5008] }] }
    await syncPrintifyProduct(cat.payload, cat.opts, null, p2)
    const now = (await productDoc(cat, first.product)).printify
    expect(now.printProviderId).toBe(7)
    expect(now.syncedAt).not.toBe(was)
    const vs = (await cat.payload.find({ collection: 'variants', where: { product: { equals: first.product } }, depth: 0, draft: true })).docs as Doc[]
    expect(vs.map((v) => v.printify.variantId).sort()).toEqual([5007, 5008])
  })
})

describe('price edits that overlap, on a real database', () => {
  beforeAll(async () => {
    cat = await catalogStore()
  }, 120_000)

  const twoSizes = (id: string, a: number, b: number): Doc => ({
    ...product(id, a, `Overlap ${id}`),
    options: [{ name: 'Size', type: 'size', values: [{ id: a, title: '11 oz' }, { id: b, title: '15 oz' }] }],
    variants: [
      { id: a, price: 1500, title: '11 oz', is_enabled: true, options: [a] },
      { id: b, price: 1800, title: '15 oz', is_enabled: true, options: [b] },
    ],
    is_locked: false,
  })
  /** A two-variant Printify product, synced into the catalog store. Returns the variant ids by Printify variant id. */
  async function twoVariants(id: string, a: number, b: number) {
    const p = twoSizes(id, a, b)
    cat.printify.state.products.set(id, p)
    const ours = await syncPrintifyProduct(cat.payload, cat.opts, null, p as PrintifyProduct)
    const vs = (await cat.payload.find({ collection: 'variants', where: { product: { equals: ours.id } }, depth: 0, draft: true })).docs as Doc[]
    const of = (n: number) => String(vs.find((v) => v.printify.variantId === n)!.id)
    return { product: ours.id, a: of(a), b: of(b) }
  }
  const atPrintify = (id: string, variantId: number) => (cat.printify.state.products.get(id)!.variants as Doc[]).find((v) => v.id === variantId)!.price as number
  const puts = (from: number) => cat.printify.calls.slice(from).filter((c) => c.method === 'PUT')
  const edit = (variant: string, price: number, user = 'admin') => rest(cat, `/variants/${variant}`, { method: 'PATCH', user, body: JSON.stringify({ priceInUSD: price }) })
  /** Holds the PUT that carries `price`, `when` Printify takes it, until the returned `letGo` is called. `reached` settles once it is held. */
  function holdPut(price: number, when: 'before' | 'after') {
    let letGo!: () => void
    const release = new Promise<void>((r) => (letGo = r))
    let arrived!: () => void
    const reached = new Promise<void>((r) => (arrived = r))
    cat.printify.state.onPut = (at, body) => {
      if (at !== when || !(body.variants as Doc[]).some((v) => v.price === price)) return
      arrived()
      return release
    }
    return { reached, letGo }
  }

  it('answers 200 and 409 to two edits of one variant at once, and Payload and Printify hold the same price', async () => {
    const own = await twoVariants('pf-overlap-1', 6101, 6102)
    await withManage(cat, () => true, async () => {
      // Six rounds. The first edit is held between its read and its push (even rounds) or between
      // its push and its commit (odd rounds) while the second runs to its answer.
      for (let round = 0; round < 6; round++) {
        const first = 5100 + round * 200
        const second = first + 100
        const before = cat.printify.calls.length
        const priceBefore = (await variantDoc(cat, own.a)).priceInUSD
        const hold = holdPut(first, round % 2 ? 'after' : 'before')
        let answers: { status: number; body: Doc }[]
        try {
          const held = edit(own.a, first)
          await hold.reached
          const other = await edit(own.a, second)
          hold.letGo()
          answers = [await held, other]
        } finally {
          hold.letGo()
          cat.printify.state.onPut = null
        }
        expect(priceBefore).not.toBe(first)
        expect(answers.map((a) => a.status)).toEqual([200, 409])
        expect(JSON.stringify(answers[1]!.body)).toMatch(/being saved by someone else at the same moment/)
        // The refused edit sent nothing, so the one push is the winner's, and all three agree.
        expect(puts(before).map((c) => (c.body!.variants as Doc[]).find((v) => v.id === 6101)!.price)).toEqual([first])
        expect((await variantDoc(cat, own.a)).priceInUSD).toBe(first)
        expect(atPrintify('pf-overlap-1', 6101)).toBe(first)
        expect(atPrintify('pf-overlap-1', 6102)).toBe(1800)
      }
    })
  })

  it('keeps Payload and Printify the same when two edits of one variant are sent together, with nothing held', async () => {
    const own = await twoVariants('pf-overlap-2', 6201, 6202)
    await withManage(cat, () => true, async () => {
      for (let round = 0; round < 8; round++) {
        const prices = [7100 + round * 200, 7200 + round * 200]
        const before = cat.printify.calls.length
        const answers = await Promise.all(prices.map((p) => edit(own.a, p)))
        const statuses = answers.map((a) => a.status)
        // Never a 500. One is saved; the other is refused, or saved too when it started after the first finished.
        expect(statuses.filter((s) => s !== 200 && s !== 409)).toEqual([])
        const won = prices.filter((_, i) => statuses[i] === 200)
        expect(won.length).toBeGreaterThanOrEqual(1)
        // Only the saved edits were sent, and Payload holds the price Printify was sent last.
        const sent = puts(before).map((c) => (c.body!.variants as Doc[]).find((v) => v.id === 6201)!.price as number)
        expect([...sent].sort()).toEqual([...won].sort())
        const stored = (await variantDoc(cat, own.a)).priceInUSD
        expect(stored).toBe(sent.at(-1))
        expect(atPrintify('pf-overlap-2', 6201)).toBe(stored)
      }
    })
  })

  it('refuses an edit of another variant of the same product while one is being pushed, so neither price is lost at Printify', async () => {
    const own = await twoVariants('pf-overlap-3', 6301, 6302)
    await withManage(cat, () => true, async () => {
      for (let round = 0; round < 3; round++) {
        const [a, b] = [8100 + round * 100, 9100 + round * 100]
        const before = cat.printify.calls.length
        const otherBefore = (await variantDoc(cat, own.b)).priceInUSD
        const hold = holdPut(a, 'before')
        try {
          const held = edit(own.a, a)
          await hold.reached
          const other = await edit(own.b, b)
          expect(other.status).toBe(409)
          expect((await variantDoc(cat, own.b)).priceInUSD).toBe(otherBefore)
          hold.letGo()
          expect((await held).status).toBe(200)
        } finally {
          hold.letGo()
          cat.printify.state.onPut = null
        }
        expect(puts(before)).toHaveLength(1)
        // Tried again, the second edit goes through, and Printify holds both.
        expect((await edit(own.b, b)).status).toBe(200)
        expect([(await variantDoc(cat, own.a)).priceInUSD, (await variantDoc(cat, own.b)).priceInUSD]).toEqual([a, b])
        expect([atPrintify('pf-overlap-3', 6301), atPrintify('pf-overlap-3', 6302)]).toEqual([a, b])
      }
    })
  })

  describe('bulk edits that would push to Printify', () => {
    const BULK_PRICE =
      'Price not changed: prices that go to Printify can’t be edited in bulk. Nothing was saved and nothing was sent to Printify. Edit one variant at a time (PATCH /api/variants/{id}, or an update by id).'
    const BULK_VISIBILITY =
      'Not changed: products that are published or unpublished in Printify too can’t be published or unpublished in bulk. Nothing was saved and nothing was sent to Printify. Publish or unpublish one product at a time (PATCH /api/products/{id}, or an update by id).'
    const messagesOf = (body: Doc) => (body.errors as { message: string }[]).map((e) => e.message)
    const patch = (path: string, body: Doc, user = 'admin') => rest(cat, path, { method: 'PATCH', user, body: JSON.stringify(body) })
    const as = (user: string) => ({ user: { ...cat.users[user], collection: 'users' }, overrideAccess: false }) as never as { overrideAccess: false }
    const idIn = (ids: unknown[]) => ids.map((id, i) => `where[id][in][${i}]=${String(id)}`).join('&')
    /** Two published one-variant products, held by the fake Printify and synced into the catalog store. */
    async function twoProducts(ids: [string, string], variantIds: [number, number]) {
      const own: string[] = []
      for (const [i, id] of ids.entries()) {
        const p = { ...product(id, variantIds[i]!, `Bulk ${id}`), is_locked: false }
        cat.printify.state.products.set(id, p)
        own.push((await stocked(cat, null, p)).product)
      }
      return own as [string, string]
    }
    const both = async (collection: 'products' | 'variants', ids: string[]) => Promise.all(ids.map((id) => (collection === 'variants' ? variantDoc(cat, id) : productDoc(cat, id))))

    it('refuses a bulk price edit over REST with a 400, by query, by a list of ids as Edit many sends, and as a draft, changing neither variant and sending nothing', async () => {
      const own = await twoVariants('pf-refuse-1', 6411, 6412)
      await withManage(cat, () => true, async () => {
        const stored = await both('variants', [own.a, own.b])
        const before = cat.printify.calls.length
        for (const query of [`where[product][equals]=${own.product}`, idIn([own.a, own.b]), `draft=true&where[product][equals]=${own.product}`]) {
          const refused = await patch(`/variants?${query}`, { priceInUSD: 2100 })
          expect(refused.status).toBe(400)
          expect(messagesOf(refused.body)).toEqual([BULK_PRICE])
        }
        expect(puts(before)).toHaveLength(0)
        expect(cat.printify.calls.slice(before)).toEqual([])
        expect(await both('variants', [own.a, own.b])).toEqual(stored)
        expect(stored.map((v) => v.priceInUSD)).toEqual([1500, 1800])
        expect([atPrintify('pf-refuse-1', 6411), atPrintify('pf-refuse-1', 6412)]).toEqual([1500, 1800])
      })
    })

    it('refuses a bulk price edit through the Local API, with overrideAccess false and with its default, changing neither variant and sending nothing', async () => {
      const own = await twoVariants('pf-refuse-2', 6421, 6422)
      await withManage(cat, () => true, async () => {
        const stored = await both('variants', [own.a, own.b])
        const before = cat.printify.calls.length
        for (const access of [as('admin'), {}]) {
          const attempt = cat.payload.update({ collection: 'variants', where: { product: { equals: own.product } }, data: { priceInUSD: 2100 } as never, ...access })
          await expect(attempt).rejects.toMatchObject({ status: 400, message: BULK_PRICE })
        }
        expect(puts(before)).toHaveLength(0)
        expect(cat.printify.calls.slice(before)).toEqual([])
        expect(await both('variants', [own.a, own.b])).toEqual(stored)
        expect([atPrintify('pf-refuse-2', 6421), atPrintify('pf-refuse-2', 6422)]).toEqual([1500, 1800])
      })
    })

    it('refuses a bulk unpublish and a bulk publish over REST with a 400, changing neither product and sending nothing', async () => {
      const own = await twoProducts(['pf-refuse-3', 'pf-refuse-4'], [6431, 6432])
      await withManage(cat, () => true, async () => {
        const published = await both('products', own)
        let before = cat.printify.calls.length
        const hide = await patch(`/products?${idIn(own)}`, { _status: 'draft' })
        expect(hide.status).toBe(400)
        expect(messagesOf(hide.body)).toEqual([BULK_VISIBILITY])
        expect(cat.printify.calls.slice(before)).toEqual([])
        expect(await both('products', own)).toEqual(published)
        expect(published.map((p) => p._status)).toEqual(['published', 'published'])
        // Unpublished one at a time, then published in bulk: refused the same way.
        for (const id of own) expect((await patch(`/products/${id}`, { _status: 'draft' })).status).toBe(200)
        const drafts = await both('products', own)
        before = cat.printify.calls.length
        const show = await patch(`/products?${idIn(own)}`, { _status: 'published' })
        expect(show.status).toBe(400)
        expect(messagesOf(show.body)).toEqual([BULK_VISIBILITY])
        expect(puts(before)).toHaveLength(0)
        expect(cat.printify.calls.slice(before)).toEqual([])
        expect(await both('products', own)).toEqual(drafts)
        expect(drafts.map((p) => p._status)).toEqual(['draft', 'draft'])
      })
    })

    it('refuses a bulk unpublish through the Local API, with overrideAccess false and with its default, changing neither product and sending nothing', async () => {
      const own = await twoProducts(['pf-refuse-5', 'pf-refuse-6'], [6441, 6442])
      await withManage(cat, () => true, async () => {
        const published = await both('products', own)
        const before = cat.printify.calls.length
        for (const access of [as('admin'), {}]) {
          const attempt = cat.payload.update({ collection: 'products', where: { id: { in: own } }, data: { _status: 'draft' } as never, ...access })
          await expect(attempt).rejects.toMatchObject({ status: 400, message: BULK_VISIBILITY })
        }
        expect(puts(before)).toHaveLength(0)
        expect(cat.printify.calls.slice(before)).toEqual([])
        expect(await both('products', own)).toEqual(published)
        expect(published.map((p) => p._status)).toEqual(['published', 'published'])
      })
    })

    it('refuses a record on its own, unsaved and unsent, when the check before the bulk update could not see it', async () => {
      // An editor may update every variant and read only published ones, so the check, which reads as the caller, misses a draft variant.
      const own = await twoVariants('pf-refuse-7', 6451, 6452)
      await cat.payload.update({ collection: 'variants', id: own.a, data: { _status: 'draft' } as never })
      await withManage(cat, () => true, async () => {
        const stored = await variantDoc(cat, own.a)
        const before = cat.printify.calls.length
        const result = (await cat.payload.update({ collection: 'variants', where: { id: { equals: own.a } }, data: { priceInUSD: 2100 } as never, ...as('editor') })) as unknown as { docs: Doc[]; errors: { id: unknown; message: string }[] }
        expect(result.docs).toEqual([])
        expect(result.errors.map((e) => [String(e.id), e.message])).toEqual([[own.a, BULK_PRICE]])
        expect(cat.printify.calls.slice(before)).toEqual([])
        expect(await variantDoc(cat, own.a)).toEqual(stored)
        expect(stored.priceInUSD).toBe(1500)
        // Over REST the same update answers 400 with that record's error.
        const over = await patch(`/variants?where[id][equals]=${own.a}`, { priceInUSD: 2100 }, 'editor')
        expect(over.status).toBe(400)
        expect(messagesOf(over.body)).toEqual([BULK_PRICE])
        expect(cat.printify.calls.slice(before)).toEqual([])
        expect(await variantDoc(cat, own.a)).toEqual(stored)
      })
    })

    it('lets a bulk edit through that changes neither a price nor what is published, and sends nothing', async () => {
      const own = await twoVariants('pf-refuse-8', 6461, 6462)
      const products = await twoProducts(['pf-refuse-9', 'pf-refuse-10'], [6471, 6472])
      await withManage(cat, () => true, async () => {
        const before = cat.printify.calls.length
        // The price the one matched variant already has.
        const same = await patch(`/variants?${idIn([own.a])}`, { priceInUSD: 1500 })
        expect(same.status).toBe(200)
        // Published products saved as published with a new title, as Edit many sends it.
        const renamed = await patch(`/products?${idIn(products)}`, { _status: 'published', title: 'Renamed in bulk' })
        expect(renamed.status).toBe(200)
        expect((await both('products', products)).map((p) => [p.title, p._status])).toEqual([
          ['Renamed in bulk', 'published'],
          ['Renamed in bulk', 'published'],
        ])
        expect(cat.printify.calls.slice(before)).toEqual([])
      })
    })

    it('still pushes an edit of one variant and an unpublish of one product', async () => {
      const own = await twoVariants('pf-refuse-11', 6481, 6482)
      await withManage(cat, () => true, async () => {
        const before = cat.printify.calls.length
        expect((await edit(own.a, 2100)).status).toBe(200)
        expect(puts(before)).toHaveLength(1)
        expect([(await variantDoc(cat, own.a)).priceInUSD, atPrintify('pf-refuse-11', 6481)]).toEqual([2100, 2100])
        expect((await patch(`/products/${own.product}`, { _status: 'draft' })).status).toBe(200)
        expect(cat.printify.calls.slice(before).map((c) => `${c.method} ${c.path}`)).toContain(`POST /shops/${SHOP}/products/pf-refuse-11/unpublish.json`)
        expect((await productDoc(cat, own.product))._status).toBe('draft')
      })
    })
  })

  // With `allowUnguardedSends` the refusal is off, and a bulk update runs as it did before.
  it('with allowUnguardedSends, pushes both prices when one bulk update changes two variants of a product at once', async () => {
    const own = await twoVariants('pf-overlap-4', 6401, 6402)
    await withManage(cat, () => true, async () => {
      const before = cat.printify.calls.length
      // Each push waits a little between its read and its write, so two at once would overlap.
      cat.printify.state.onPut = (when) => (when === 'before' ? new Promise<void>((r) => setTimeout(r, 30)) : undefined)
      let result: { errors: unknown[] }
      try {
        result = await unguarded(cat, () => cat.payload.update({ collection: 'variants', where: { product: { equals: own.product } }, data: { priceInUSD: 2100 } as never }))
      } finally {
        cat.printify.state.onPut = null
      }
      expect(result.errors).toEqual([])
      expect(puts(before)).toHaveLength(2)
      expect([(await variantDoc(cat, own.a)).priceInUSD, (await variantDoc(cat, own.b)).priceInUSD]).toEqual([2100, 2100])
      expect([atPrintify('pf-overlap-4', 6401), atPrintify('pf-overlap-4', 6402)]).toEqual([2100, 2100])
    })
  })

  describe('with allowUnguardedSends, a bulk update in which Printify refuses one record’s push', () => {
    const refusal = () => Response.json({ error: 'made-up refusal' }, { status: 422 })
    const eachStore = async () => (each ??= await boot(mongo, 'printify-per-record', null, { perRecord: true }))
    // Two variants of one product get one price, the second variant saved first (it costs more, and the
    // update sorts by price, highest first). Printify fails the write that carries the new price of the
    // variant `fail` picks (the second unless told otherwise), with `how` (a network failure unless told otherwise).
    async function bulk(s: Store, id: string, a: number, b: number, how: () => Response | undefined = () => { throw new Error('made-up network failure') }, fail: 'a' | 'b' = 'b') {
      const p = twoSizes(id, a, b)
      s.printify.state.products.set(id, p)
      const ours = await syncPrintifyProduct(s.payload, s.opts, null, p as PrintifyProduct)
      const vs = (await s.payload.find({ collection: 'variants', where: { product: { equals: ours.id } }, depth: 0, draft: true })).docs as Doc[]
      const of = (n: number) => String(vs.find((v) => v.printify.variantId === n)!.id)
      const held = (n: number) => (s.printify.state.products.get(id)!.variants as Doc[]).find((v) => v.id === n)!.price as number
      const failing = fail === 'a' ? a : b
      s.printify.state.onPut = (when, body) => {
        if (when === 'before' && (body.variants as Doc[]).some((v) => v.id === failing && v.price === 2900)) return how()
      }
      let result: { docs: Doc[]; errors: { id: unknown; message: string }[] }
      try {
        result = (await withManage(s, () => true, () =>
          unguarded(s, () => s.payload.update({ collection: 'variants', where: { product: { equals: ours.id } }, sort: '-priceInUSD', data: { priceInUSD: 2900 } as never })),
        )) as never
      } finally {
        s.printify.state.onPut = null
      }
      const stored = [(await variantDoc(s, of(a))).priceInUSD, (await variantDoc(s, of(b))).priceInUSD]
      return {
        failed: result.errors.map((e) => String(e.id)),
        messages: result.errors.map((e) => e.message),
        updated: result.docs.map((d) => String(d.id)),
        a: of(a),
        b: of(b),
        stored,
        atPrintify: [held(a), held(b)],
      }
    }

    it('rolls back that record alone when the adapter gives each record its own transaction and it is the first one saved', async () => {
      const after = await bulk(await eachStore(), 'pf-bulk-1', 6601, 6602)
      expect(after.failed).toEqual([after.b])
      expect(after.stored).toEqual([2900, 1800])
      expect(after.atPrintify).toEqual([2900, 1800])
    }, 120_000)

    it('reports that record’s error but keeps its save when the whole bulk update is one transaction (Payload’s default)', async () => {
      const after = await bulk(cat, 'pf-bulk-2', 6701, 6702)
      expect(after.failed).toEqual([after.b])
      // Payload commits a bulk update's records together and keeps the one whose hook failed.
      expect(after.stored).toEqual([2900, 2900])
      expect(after.atPrintify).toEqual([2900, 1800])
    })

    it('says the price was saved and Printify still holds the old one, where the bulk update keeps the record', async () => {
      const after = await bulk(cat, 'pf-bulk-3', 6801, 6802, refusal)
      expect(after.failed).toEqual([after.b])
      expect(after.messages).toEqual(['Price saved in Payload but not changed in Printify: Printify answered 422. Printify still holds the old price.'])
      expect(after.stored).toEqual([2900, 2900])
      expect(after.atPrintify).toEqual([2900, 1800])
      // The same refusal of a single edit afterward is rolled back, and says the price was not changed.
      cat.printify.state.onPut = (when) => (when === 'before' ? refusal() : undefined)
      let single: { status: number; body: Doc }
      try {
        single = await withManage(cat, () => true, () => edit(after.a, 3100))
      } finally {
        cat.printify.state.onPut = null
      }
      expect(single.status).toBe(502)
      expect((single.body.errors as { message: string }[]).map((e) => e.message)).toEqual(['Price not changed: Printify answered 422.'])
      expect((await variantDoc(cat, after.a)).priceInUSD).toBe(2900)
    })

    it('says Printify did not confirm, where the bulk update keeps the record and the write got no clear answer', async () => {
      const after = await bulk(cat, 'pf-bulk-4', 6901, 6902)
      expect(after.messages).toEqual([
        'Price saved in Payload, but Printify did not confirm the change: Printify could not be reached, or its answer could not be read. Check the price in Printify.',
      ])
      expect(after.stored).toEqual([2900, 2900])
    })

    it('says the price was not changed, where the adapter rolls that record back on its own', async () => {
      const after = await bulk(await eachStore(), 'pf-bulk-5', 6611, 6612, refusal)
      expect(after.failed).toEqual([after.b])
      expect(after.messages).toEqual(['Price not changed: Printify answered 422.'])
      expect(after.stored).toEqual([2900, 1800])
      expect(after.atPrintify).toEqual([2900, 1800])
    }, 120_000)

    it('also rolls back a record saved earlier in the same bulk update, whose price Printify already took, even with a transaction for each record', async () => {
      // Payload starts a record's own transaction only after the first failure: the records before it share the one the update opened.
      const after = await bulk(await eachStore(), 'pf-bulk-6', 6621, 6622, refusal, 'a')
      expect(after.failed).toEqual([after.a])
      expect(after.messages).toEqual(['Price not changed: Printify answered 422.'])
      // The second variant was saved first, sent to Printify and reported as updated. Its save is gone.
      expect(after.updated).toEqual([after.b])
      expect(after.stored).toEqual([1500, 1800])
      expect(after.atPrintify).toEqual([1500, 2900])
    }, 120_000)

    // Two published products are unpublished by one bulk update. Printify refuses the unpublish of the second.
    async function bulkHide(s: Store, ids: [string, string], variantIds: [number, number]) {
      const own: { product: string }[] = []
      for (const [i, id] of ids.entries()) {
        const p = { ...product(id, variantIds[i]!, `Bulk hide ${id}`), is_locked: false }
        s.printify.state.products.set(id, p)
        own.push(await stocked(s, null, p))
      }
      const before = s.printify.calls.length
      s.printify.state.onVisibility = (path) => (path.includes(`/products/${ids[1]}/`) ? refusal() : undefined)
      let result: { errors: { id: unknown; message: string }[] }
      try {
        result = (await withManage(s, () => true, () =>
          unguarded(s, () => s.payload.update({ collection: 'products', where: { id: { in: own.map((o) => o.product) } }, data: { _status: 'draft' } as never })),
        )) as never
      } finally {
        s.printify.state.onVisibility = null
      }
      const asked = s.printify.calls.slice(before).filter((c) => c.method === 'POST').map((c) => c.path).sort()
      const stored = [(await productDoc(s, own[0]!.product))._status, (await productDoc(s, own[1]!.product))._status]
      return { failed: result.errors.map((e) => String(e.id)), messages: result.errors.map((e) => e.message), second: String(own[1]!.product), stored, asked }
    }

    it('keeps an unpublish Printify refused in a bulk update that is one transaction, and says it was saved and Printify still holds the old visibility', async () => {
      const after = await bulkHide(cat, ['pf-bulk-hide-1', 'pf-bulk-hide-2'], [6911, 6912])
      expect(after.failed).toEqual([after.second])
      expect(after.messages).toEqual(['Visibility saved in Payload but not changed in Printify: Printify answered 422. Printify still holds the old visibility.'])
      expect(after.asked).toEqual([`/shops/${SHOP}/products/pf-bulk-hide-1/unpublish.json`, `/shops/${SHOP}/products/pf-bulk-hide-2/unpublish.json`])
      // Both are drafts in Payload, though Printify refused the second.
      expect(after.stored).toEqual(['draft', 'draft'])
    })

    it('rolls back an unpublish Printify refused where the adapter gives each record its own transaction, and says it was not changed', async () => {
      const after = await bulkHide(await eachStore(), ['pf-bulk-hide-3', 'pf-bulk-hide-4'], [6921, 6922])
      expect(after.failed).toEqual([after.second])
      expect(after.messages).toEqual(['Visibility not changed: Printify answered 422.'])
      expect(after.stored).toEqual(['draft', 'published'])
    }, 120_000)
  })

  it('refuses a price edit made outside a transaction, sends nothing and keeps the price', async () => {
    const own = await twoVariants('pf-overlap-5', 6501, 6502)
    await withManage(cat, () => true, async () => {
      const before = cat.printify.calls.length
      const attempt = cat.payload.update({ collection: 'variants', id: own.a, data: { priceInUSD: 2600 } as never, disableTransaction: true })
      await expect(attempt).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/needs a database transaction/) })
      expect(cat.printify.calls.slice(before)).toEqual([])
      expect((await variantDoc(cat, own.a)).priceInUSD).toBe(1500)
      expect(atPrintify('pf-overlap-5', 6501)).toBe(1500)
    })
  })
})

describe('pushes wait for Payload’s checks and its save, on a real database', () => {
  beforeAll(async () => {
    cat = await catalogStore()
  }, 120_000)

  // A request held at Printify: `reached` settles once it is there, `letGo` lets it finish.
  const gate = () => {
    let letGo!: () => void
    const release = new Promise<void>((r) => (letGo = r))
    let arrived!: () => void
    const reached = new Promise<void>((r) => (arrived = r))
    return { reached, release, arrived, letGo }
  }
  // A one-variant Printify product, held by the fake Printify and synced into the catalog store.
  async function synced(id: string, variantId: number) {
    const p = { ...product(id, variantId, `Checked ${id}`), is_locked: false }
    cat.printify.state.products.set(id, p)
    return stocked(cat, null, p)
  }
  const sent = (from: number) => cat.printify.calls.slice(from).map((c) => `${c.method} ${c.path}`)
  const patch = (path: string, body: Doc, user = 'admin') => rest(cat, path, { method: 'PATCH', user, body: JSON.stringify(body) })
  const atPrintify = (id: string) => (cat.printify.state.products.get(id)!.variants as Doc[])[0]!.price as number
  const unpublishes = (id: string, from: number) => sent(from).filter((c) => c === `POST /shops/${SHOP}/products/${id}/unpublish.json`)

  it('sends nothing for a price edit whose save Payload refuses for another field', async () => {
    const own = await synced('pf-checked-1', 7101)
    await withManage(cat, () => true, async () => {
      const before = cat.printify.calls.length
      const refused = await patch(`/variants/${own.variant}`, { priceInUSD: 1900, options: [] })
      expect(refused.status).toBe(400)
      expect(JSON.stringify(refused.body)).toMatch(/options/i)
      expect(sent(before)).toEqual([])
      expect((await variantDoc(cat, own.variant)).priceInUSD).toBe(1500)
      expect(atPrintify('pf-checked-1')).toBe(1500)
      // The same price with the other field left alone goes through, to both.
      expect((await patch(`/variants/${own.variant}`, { priceInUSD: 1900 })).status).toBe(200)
      expect([(await variantDoc(cat, own.variant)).priceInUSD, atPrintify('pf-checked-1')]).toEqual([1900, 1900])
    })
  })

  it('sends nothing for a publish whose save Payload refuses', async () => {
    const own = await synced('pf-checked-2', 7201)
    await withManage(cat, () => true, async () => {
      expect((await patch(`/products/${own.product}`, { _status: 'draft' })).status).toBe(200)
      const before = cat.printify.calls.length
      const refused = await patch(`/products/${own.product}`, { _status: 'published', title: '' })
      expect(refused.status).toBe(400)
      expect(JSON.stringify(refused.body)).toMatch(/title/i)
      expect(sent(before)).toEqual([])
      expect((await productDoc(cat, own.product))._status).toBe('draft')
      // Published with its title left alone, it goes through.
      expect((await patch(`/products/${own.product}`, { _status: 'published' })).status).toBe(200)
      expect(sent(before)).toContain(`POST /shops/${SHOP}/products/pf-checked-2/publish.json`)
      expect((await productDoc(cat, own.product))._status).toBe('published')
    })
  })

  it('rolls the save back when Printify refuses a price or an unpublish after Payload saved it', async () => {
    const own = await synced('pf-checked-3', 7301)
    await withManage(cat, () => true, async () => {
      const fromPrice = (await productDoc(cat, own.product)).priceInUSD
      const before = cat.printify.calls.length
      cat.printify.state.products.get('pf-checked-3')!.is_locked = true
      const price = await patch(`/variants/${own.variant}`, { priceInUSD: 2300 })
      const hide = await patch(`/products/${own.product}`, { _status: 'draft' })
      cat.printify.state.products.get('pf-checked-3')!.is_locked = false
      expect([price.status, hide.status]).toEqual([409, 409])
      expect(JSON.stringify([price.body, hide.body])).toMatch(/Printify is publishing this product/)
      // Printify was read and not written, and Payload holds what it held before.
      expect(sent(before)).toEqual([`GET /shops/${SHOP}/products/pf-checked-3.json`, `GET /shops/${SHOP}/products/pf-checked-3.json`])
      expect((await variantDoc(cat, own.variant)).priceInUSD).toBe(1500)
      expect((await productDoc(cat, own.product)).priceInUSD).toBe(fromPrice)
      expect((await productDoc(cat, own.product))._status).toBe('published')
      // A write Printify fails is a 502, and the price stays as it was on both sides.
      cat.printify.state.onPut = () => {
        throw new Error('made-up network failure')
      }
      let failed: { status: number; body: Doc }
      try {
        failed = await patch(`/variants/${own.variant}`, { priceInUSD: 2300 })
      } finally {
        cat.printify.state.onPut = null
      }
      expect(failed.status).toBe(502)
      expect([(await variantDoc(cat, own.variant)).priceInUSD, atPrintify('pf-checked-3')]).toEqual([1500, 1500])
    })
  })

  it('refuses an unpublish while a price edit of the product is open, and a price edit while an unpublish is open, sending nothing for either', async () => {
    const own = await synced('pf-checked-4', 7401)
    await withManage(cat, () => true, async () => {
      const before = cat.printify.calls.length
      // The price edit is held at its push, with its transaction open.
      const edit = gate()
      cat.printify.state.onPut = (when) => (when === 'before' ? (edit.arrived(), edit.release) : undefined)
      try {
        const held = patch(`/variants/${own.variant}`, { priceInUSD: 2100 })
        await edit.reached
        const then = cat.printify.calls.length
        const hide = await patch(`/products/${own.product}`, { _status: 'draft' })
        expect(hide.status).toBe(409)
        expect(JSON.stringify(hide.body)).toMatch(/this product was being saved by someone else at the same moment/)
        expect(sent(then)).toEqual([])
        expect((await productDoc(cat, own.product))._status).toBe('published')
        edit.letGo()
        expect((await held).status).toBe(200)
      } finally {
        edit.letGo()
        cat.printify.state.onPut = null
      }
      expect(unpublishes('pf-checked-4', before)).toEqual([])
      expect([(await variantDoc(cat, own.variant)).priceInUSD, atPrintify('pf-checked-4')]).toEqual([2100, 2100])

      // The other way round: the unpublish is held at Printify, and the price edit is refused.
      const hiding = gate()
      cat.printify.state.onVisibility = () => (hiding.arrived(), hiding.release)
      try {
        const held = patch(`/products/${own.product}`, { _status: 'draft' })
        await hiding.reached
        const then = cat.printify.calls.length
        const price = await patch(`/variants/${own.variant}`, { priceInUSD: 2200 })
        expect(price.status).toBe(409)
        expect(JSON.stringify(price.body)).toMatch(/being saved by someone else at the same moment/)
        expect(sent(then)).toEqual([])
        hiding.letGo()
        expect((await held).status).toBe(200)
      } finally {
        hiding.letGo()
        cat.printify.state.onVisibility = null
      }
      expect(unpublishes('pf-checked-4', before)).toHaveLength(1)
      expect((await productDoc(cat, own.product))._status).toBe('draft')
      expect([(await variantDoc(cat, own.variant)).priceInUSD, atPrintify('pf-checked-4')]).toEqual([2100, 2100])
    })
  })

  it('answers 200 and 409 to two unpublishes of one product at once, and sends one', async () => {
    const own = await synced('pf-checked-5', 7501)
    await withManage(cat, () => true, async () => {
      for (let round = 0; round < 3; round++) {
        if (round) expect((await patch(`/products/${own.product}`, { _status: 'published' })).status).toBe(200)
        const before = cat.printify.calls.length
        const first = gate()
        cat.printify.state.onVisibility = () => (first.arrived(), first.release)
        try {
          const held = patch(`/products/${own.product}`, { _status: 'draft' })
          await first.reached
          const then = cat.printify.calls.length
          const second = await patch(`/products/${own.product}`, { _status: 'draft' })
          expect(second.status).toBe(409)
          expect(JSON.stringify(second.body)).toMatch(/this product was being saved by someone else at the same moment/)
          expect(sent(then)).toEqual([])
          first.letGo()
          expect((await held).status).toBe(200)
        } finally {
          first.letGo()
          cat.printify.state.onVisibility = null
        }
        expect(unpublishes('pf-checked-5', before)).toHaveLength(1)
        expect((await productDoc(cat, own.product))._status).toBe('draft')
      }
    })
  })

  it('never answers 500 to two unpublishes sent together with nothing held, and sends one', async () => {
    const own = await synced('pf-checked-6', 7601)
    await withManage(cat, () => true, async () => {
      for (let round = 0; round < 6; round++) {
        if (round) expect((await patch(`/products/${own.product}`, { _status: 'published' })).status).toBe(200)
        const before = cat.printify.calls.length
        const answers = await Promise.all([0, 1].map(() => patch(`/products/${own.product}`, { _status: 'draft' })))
        const statuses = answers.map((a) => a.status)
        // One is saved. The other is refused, or finds the product already unpublished and has nothing to do.
        expect(statuses.filter((s) => s !== 200 && s !== 409)).toEqual([])
        expect(statuses).toContain(200)
        expect(unpublishes('pf-checked-6', before)).toHaveLength(1)
        expect((await productDoc(cat, own.product))._status).toBe('draft')
      }
    })
  })

  it('says the visibility was not changed when Printify refuses a single unpublish, and keeps the product published', async () => {
    const own = await synced('pf-checked-8', 7801)
    await withManage(cat, () => true, async () => {
      cat.printify.state.onVisibility = () => Response.json({ error: 'made-up refusal' }, { status: 422 })
      let hide: { status: number; body: Doc }
      try {
        hide = await patch(`/products/${own.product}`, { _status: 'draft' })
      } finally {
        cat.printify.state.onVisibility = null
      }
      expect(hide.status).toBe(502)
      expect((hide.body.errors as { message: string }[]).map((e) => e.message)).toEqual(['Visibility not changed: Printify answered 422.'])
      expect((await productDoc(cat, own.product))._status).toBe('published')
    })
  })

  it('answers fixed text when a push fails with an error that isn’t Printify’s answer, and logs the error', async () => {
    const own = await synced('pf-checked-9', 7901)
    const detail = 'connect ECONNREFUSED 10.20.30.40:8443'
    const logged: unknown[] = []
    const logger = cat.payload.logger as unknown as { error: (...args: unknown[]) => void }
    const error = logger.error
    logger.error = (...args: unknown[]) => void logged.push(args)
    cat.printify.state.onPut = () => {
      throw new Error(detail)
    }
    cat.printify.state.onVisibility = () => {
      throw new Error(detail)
    }
    try {
      await withManage(cat, () => true, async () => {
        const price = await patch(`/variants/${own.variant}`, { priceInUSD: 2400 })
        const hide = await patch(`/products/${own.product}`, { _status: 'draft' })
        expect([price.status, hide.status]).toEqual([502, 502])
        expect((price.body.errors as { message: string }[]).map((e) => e.message)).toEqual(['Price not changed: Printify could not be reached, or its answer could not be read.'])
        expect((hide.body.errors as { message: string }[]).map((e) => e.message)).toEqual(['Visibility not changed: Printify could not be reached, or its answer could not be read.'])
        expect(JSON.stringify([price.body, hide.body])).not.toMatch(/ECONNREFUSED|10\.20\.30\.40|8443/)
        expect((await variantDoc(cat, own.variant)).priceInUSD).toBe(1500)
        expect((await productDoc(cat, own.product))._status).toBe('published')
      })
    } finally {
      cat.printify.state.onPut = null
      cat.printify.state.onVisibility = null
      logger.error = error
    }
    const mine = logged.filter((args) => /push failed/.test(String((args as unknown[])[1])))
    expect(mine.map((args) => (args as unknown[])[1])).toEqual(['Printify: price push failed', 'Printify: visibility push failed'])
    expect(mine.map((args) => ((args as unknown[])[0] as { err: Error }).err.message)).toEqual([detail, detail])
  })

  it('answers a refusal by the host’s beforePrintifyWrite with a fixed message, and keeps its words in the server log', async () => {
    const own = await synced('pf-checked-7', 7701)
    const detail = 'made-up internal detail: writes are off on host-17'
    const logged: unknown[] = []
    const logger = cat.payload.logger as unknown as { error: (...args: unknown[]) => void }
    const error = logger.error
    logger.error = (...args: unknown[]) => void logged.push(args)
    cat.opts.beforePrintifyWrite = () => {
      throw new Error(detail)
    }
    try {
      await withManage(cat, () => true, async () => {
        const before = cat.printify.calls.length
        const price = await patch(`/variants/${own.variant}`, { priceInUSD: 2400 })
        const hide = await patch(`/products/${own.product}`, { _status: 'draft' })
        expect([price.status, hide.status]).toEqual([403, 403])
        expect(JSON.stringify(price.body)).toMatch(/Price not changed: this site’s check before writing to Printify refused it\./)
        expect(JSON.stringify(hide.body)).toMatch(/Not unpublished: this site’s check before writing to Printify refused it\./)
        expect(JSON.stringify([price.body, hide.body])).not.toMatch(/host-17|internal detail/)
        expect(sent(before)).toEqual([])
        expect((await variantDoc(cat, own.variant)).priceInUSD).toBe(1500)
        expect((await productDoc(cat, own.product))._status).toBe('published')
      })
    } finally {
      cat.opts.beforePrintifyWrite = undefined
      logger.error = error
    }
    const mine = logged.filter((args) => /beforePrintifyWrite refused/.test(String((args as unknown[])[1])))
    expect(mine).toHaveLength(2)
    expect(((mine[0] as unknown[])[0] as { err: Error }).err.message).toBe(detail)
  })
})

describe('webhooks, on a real database', () => {
  it('copies a signed order event onto the order with that Printify id, and no other', async () => {
    const a = await order(one, item)
    await pay(one, a.id)
    const b = await order(one, item)
    await pay(one, b.id)
    const pa = (await get(one, a.id)).fulfillment.externalId as string
    one.printify.state.orders.set(pa, { id: pa, status: 'fulfilled', external_id: String(a.id), shipments: [{ carrier: 'usps', number: 'TEST123', url: 'https://tracking.example.com/TEST123', delivered_at: null }] })
    const res = await webhook(one, orderEvent(pa))
    expect(res.status).toBe(200)
    expect((await get(one, a.id)).fulfillment).toMatchObject({ externalId: pa, status: 'fulfilled', shipments: [{ carrier: 'usps', number: 'TEST123' }] })
    expect((await get(one, b.id)).fulfillment.status).toBe('on-hold')
  })

  it('settles an unknown order by external_id, once', async () => {
    const o = await unknownOrder(one, item)
    one.printify.state.orders.set('pf-late-1', { id: 'pf-late-1', status: 'on-hold', external_id: String(o.id) })
    const before = creates(one.printify).length
    const [r1, r2] = await Promise.all([webhook(one, orderEvent('pf-late-1', 1)), webhook(one, orderEvent('pf-late-1', 2))])
    expect([r1.status, r2.status]).toEqual([200, 200])
    expect((await get(one, o.id)).fulfillment).toMatchObject({ externalId: 'pf-late-1', status: 'on-hold', error: null })
    expect(creates(one.printify).length).toBe(before)
    expect((await settleOver(one, o.id, 'admin', { outcome: 'resend' })).status).toBe(409)
  })

  it('leaves orders alone for an external_id that is not an unknown order, or not an order id at all', async () => {
    const o = await unknownOrder(one, item)
    const sent = await order(one, item)
    await pay(one, sent.id)
    const sentDoc = await get(one, sent.id)
    for (const [pid, external] of [
      ['pf-stray-1', String(sent.id)],
      ['pf-stray-2', 'not-an-order-id'],
      ['pf-stray-3', '000000000000000000000000'],
      ['pf-stray-4', undefined],
    ] as const) {
      one.printify.state.orders.set(pid, { id: pid, status: 'on-hold', ...(external ? { external_id: external } : {}) })
      expect((await webhook(one, orderEvent(pid))).status, pid).toBe(200)
    }
    expect((await get(one, o.id)).fulfillment.status).toBe('unknown')
    expect((await get(one, sent.id)).fulfillment).toMatchObject({ externalId: sentDoc.fulfillment.externalId, status: 'on-hold' })
  })

  it('refuses unsigned, wrongly signed and tampered events before reading or writing anything', async () => {
    const o = await unknownOrder(one, item)
    one.printify.state.orders.set('pf-forged', { id: 'pf-forged', status: 'fulfilled', external_id: String(o.id) })
    const calls = one.printify.calls.length
    const event = orderEvent('pf-forged')
    const body = JSON.stringify(event)
    const tampered = JSON.stringify({ ...event, resource: { ...event.resource, id: 'pf-other' } })
    const answers = [
      await webhook(one, event, null),
      await webhook(one, event, 'sha256='),
      await webhook(one, event, sign(body, 'wrong-secret')),
      await webhook(one, event, sign(body).replace('sha256=', '')),
      await rest(one, '/printify/webhook', { body: tampered, headers: { 'x-pfy-signature': sign(body) } }),
    ]
    expect(answers.map((a) => a.status)).toEqual([401, 401, 401, 401, 401])
    expect(one.printify.calls.length).toBe(calls)
    expect((await get(one, o.id)).fulfillment.status).toBe('unknown')
  })
})

// Two stores on one Payload with Payload's multi-tenant plugin. The Printify shop belongs to store A
// (the plugin's `tenant.resolve`); store B sells its own things.
let many: Store
let tenantA: string, tenantB: string
let itemA: { product: string; variant: string }, itemB: { product: string; variant: string }

describe('tenancy, with Payload’s multi-tenant plugin', () => {
  beforeAll(async () => {
    let owner: string | null = null
    many = await boot(mongo, 'printify-tenants', {
      tenants: multiTenantPlugin({
        collections: { products: {}, variants: {}, variantTypes: {}, variantOptions: {}, orders: {} },
        userHasAccessToAllTenants: (user) => (user as Doc).roles?.includes('admin') === true,
      }) as Plugin,
      resolve: () => owner,
    }, { staffManage: true })
    tenantA = String((await many.payload.create({ collection: 'tenants' as never, data: { name: 'Store A' } as never })).id)
    tenantB = String((await many.payload.create({ collection: 'tenants' as never, data: { name: 'Store B' } as never })).id)
    owner = tenantA
    itemA = await stocked(many, tenantA, product('pf-prod-a', 2001, 'Store A Mug'))
    // Store B's copy of a Printify product, as if another integration had put it there.
    itemB = await stocked(many, tenantB, product('pf-prod-b', 3001, 'Store B Mug'))
    // Per-site admins: staff for one store each.
    for (const [name, tenant] of [
      ['staff-a', tenantA],
      ['staff-b', tenantB],
    ] as const)
      many.users[name] = await many.payload.create({ collection: 'users', data: { email: `${name}@example.com`, password: PASSWORD, roles: ['staff'], tenants: [{ tenant }] } as never })
  }, 120_000)

  const tenantOf = (d: Doc) => String(d.tenant?.id ?? d.tenant)

  it('refuses a price edit or publish change on store B’s record when the body claims store A, and changes nothing', async () => {
    const saved = many.opts.access
    many.printify.state.products.set('pf-prod-b', { ...product('pf-prod-b', 3001, 'Store B Mug'), is_locked: false })
    // The host allows a record only when its stored tenant is the site this request resolves to (store A).
    const sameSite = ({ doc, site }: Doc) => String(doc?.tenant?.id ?? doc?.tenant) === String(site)
    try {
      await withManage(many, sameSite, async () => {
        const before = many.printify.calls.length
        const priceBefore = (await variantDoc(many, itemB.variant)).priceInUSD
        const res = await rest(many, `/variants/${itemB.variant}`, { method: 'PATCH', user: 'admin', body: JSON.stringify({ tenant: tenantA, priceInUSD: 1900 }) })
        expect(res.status).toBe(403)
        expect((await variantDoc(many, itemB.variant)).priceInUSD).toBe(priceBefore)
        const hide = await rest(many, `/products/${itemB.product}`, { method: 'PATCH', user: 'admin', body: JSON.stringify({ tenant: tenantA, _status: 'draft' }) })
        expect(hide.status).toBe(403)
        expect((await productDoc(many, itemB.product))._status).toBe('published')
        expect(many.printify.calls.length).toBe(before)
      })
    } finally {
      many.opts.access = saved
    }
  })

  it('syncs into the owning store only', async () => {
    const products = (await many.payload.find({ collection: 'products', depth: 0, draft: true, limit: 10 })).docs as Doc[]
    expect(products.map((p) => [p.printify.productId, tenantOf(p)]).sort()).toEqual([
      ['pf-prod-a', tenantA],
      ['pf-prod-b', tenantB],
    ])
  })

  it('sends store A’s paid orders, and never store B’s', async () => {
    const before = creates(many.printify).length
    const a = await order(many, itemA, { tenant: tenantA })
    const b = await order(many, itemB, { tenant: tenantB })
    await Promise.all([pay(many, a.id), pay(many, b.id)])
    expect(creates(many.printify).slice(before).map((c) => c.body!.external_id)).toEqual([String(a.id)])
    expect((await get(many, b.id)).fulfillment?.status ?? null).toBeNull()
    // Resending B's order over the endpoint sends nothing either.
    await many.payload.db.updateOne({ collection: 'orders', where: { id: { equals: b.id } }, data: { fulfillment: { provider: 'printify', status: 'unknown' } } })
    await settleOver(many, b.id, 'admin', { outcome: 'resend' })
    expect(creates(many.printify).length).toBe(before + 1)
  })

  it('settles an unknown order by external_id only in store A', async () => {
    // Store B's order in the unknown state (written directly: the plugin never sends B's orders).
    const b = await order(many, itemB, { tenant: tenantB })
    await many.payload.db.updateOne({ collection: 'orders', where: { id: { equals: b.id } }, data: { status: 'processing', fulfillment: { provider: 'printify', status: 'unknown' } } })
    many.printify.state.orders.set('pf-b-claim', { id: 'pf-b-claim', status: 'on-hold', external_id: String(b.id) })
    // With no unknown order in store A, an event that isn't ours costs no Printify call.
    const calls = many.printify.calls.length
    expect((await webhook(many, orderEvent('pf-b-claim'))).status).toBe(200)
    expect(many.printify.calls.length).toBe(calls)

    const a = await order(many, itemA, { tenant: tenantA })
    many.printify.state.create = () => new Response('Bad gateway', { status: 502 })
    await pay(many, a.id)
    many.printify.state.create = (n) => Response.json({ id: `pf-order-${n}` })
    expect((await get(many, a.id)).fulfillment.status).toBe('unknown')

    // Now store A has one, Printify is asked, and store B's order is still left alone.
    expect((await webhook(many, orderEvent('pf-b-claim', 2))).status).toBe(200)
    expect((await get(many, b.id)).fulfillment).toMatchObject({ status: 'unknown' })
    expect((await get(many, b.id)).fulfillment.externalId ?? null).toBeNull()

    many.printify.state.orders.set('pf-a-claim', { id: 'pf-a-claim', status: 'on-hold', external_id: String(a.id) })
    expect((await webhook(many, orderEvent('pf-a-claim'))).status).toBe(200)
    expect((await get(many, a.id)).fulfillment).toMatchObject({ externalId: 'pf-a-claim', status: 'on-hold' })
  })

  it('lets a store’s own admin settle its orders, and refuses each store’s admin the other store’s orders', async () => {
    // B's order, unknown (written directly: the plugin never sends B's orders).
    const b = await order(many, itemB, { tenant: tenantB })
    await many.payload.db.updateOne({ collection: 'orders', where: { id: { equals: b.id } }, data: { status: 'processing', fulfillment: { provider: 'printify', status: 'unknown' } } })
    many.printify.state.orders.set('pf-b-sent', { id: 'pf-b-sent', status: 'on-hold', external_id: String(b.id) })
    const a = await order(many, itemA, { tenant: tenantA })
    many.printify.state.create = () => new Response('Bad gateway', { status: 502 })
    await pay(many, a.id)
    many.printify.state.create = (n) => Response.json({ id: `pf-order-${n}` })
    many.printify.state.orders.set('pf-a-sent', { id: 'pf-a-sent', status: 'on-hold', external_id: String(a.id) })
    const calls = many.printify.calls.length
    for (const [user, id, printifyId] of [
      ['staff-b', a.id, 'pf-a-sent'],
      ['staff-a', b.id, 'pf-b-sent'],
      ['staff-b', b.id, 'pf-b-sent'],
      ['customer', a.id, 'pf-a-sent'],
    ] as const)
      expect((await settleOver(many, id, user, { outcome: 'sent', printifyId })).status, `${user} on ${id === a.id ? 'A' : 'B'}`).toBe(403)
    expect(many.printify.calls.length).toBe(calls)
    expect((await get(many, a.id)).fulfillment.status).toBe('unknown')
    expect((await get(many, b.id)).fulfillment.status).toBe('unknown')
    const res = await settleOver(many, a.id, 'staff-a', { outcome: 'sent', printifyId: 'pf-a-sent' })
    expect(res.status).toBe(200)
    expect((await get(many, a.id)).fulfillment).toMatchObject({ externalId: 'pf-a-sent', status: 'on-hold' })
  })

  it('copies an order event onto store A’s order only, even when a store B order carries the same Printify id', async () => {
    const twin = async () => {
      const b = await order(many, itemB, { tenant: tenantB })
      await many.payload.db.updateOne({ collection: 'orders', where: { id: { equals: b.id } }, data: { status: 'processing', fulfillment: { provider: 'manual', externalId: 'pf-twin', status: 'on-hold' } } })
      return b
    }
    const b1 = await twin()
    const a = await order(many, itemA, { tenant: tenantA })
    many.printify.state.create = () => Response.json({ id: 'pf-twin' })
    await pay(many, a.id)
    many.printify.state.create = (n) => Response.json({ id: `pf-order-${n}` })
    const b2 = await twin()
    expect((await get(many, a.id)).fulfillment.externalId).toBe('pf-twin')

    many.printify.state.orders.set('pf-twin', { id: 'pf-twin', status: 'fulfilled', external_id: String(a.id), shipments: [{ carrier: 'usps', number: 'TEST456', url: 'https://tracking.example.com/TEST456' }] })
    expect((await webhook(many, orderEvent('pf-twin'))).status).toBe(200)
    for (const b of [b1, b2]) {
      const doc = await get(many, b.id)
      expect(doc.fulfillment, 'store B’s order').toMatchObject({ provider: 'manual', status: 'on-hold' })
      expect(doc.fulfillment.shipments ?? [], 'store B’s order').toEqual([])
    }
    expect((await get(many, a.id)).fulfillment).toMatchObject({ status: 'fulfilled', shipments: [{ number: 'TEST456' }] })
  })
})

// Payload runs without transactions on a MongoDB that isn't a replica set (and when told to). Then
// nothing in the database stops two saves from both seeing the order unpaid, so the plugin's own
// conditional write has to.
let bare: Store
let bareItem: { product: string; variant: string }

describe('without database transactions', () => {
  beforeAll(async () => {
    bare = await boot(mongo, 'printify-no-transactions', null, { transactions: false })
    bareItem = await stocked(bare, null, product('pf-prod-9', 9001, 'Test Tote'))
  }, 120_000)

  /** Runs `fn` with `allowUnguardedSends` on, then turns it off again. */
  async function unguarded<T>(fn: () => Promise<T>): Promise<T> {
    bare.opts.allowUnguardedSends = true
    try {
      return await fn()
    } finally {
      bare.opts.allowUnguardedSends = false
    }
  }

  it('sends nothing and marks a paid order failed, so it can be sent once sending is allowed', async () => {
    const o = await order(bare, bareItem)
    const before = creates(bare.printify).length
    await pay(bare, o.id)
    expect(creates(bare.printify).length).toBe(before)
    const failed = (await get(bare, o.id)).fulfillment
    expect(failed).toMatchObject({ provider: 'printify', status: 'failed' })
    expect(failed.error).toMatch(/needs MongoDB transactions/)
    expect(failed.externalId ?? null).toBeNull()
    // Saving it again sends nothing either.
    await bare.payload.update({ collection: 'orders', id: o.id, data: { customerEmail: 'again@example.com' } as never })
    expect(creates(bare.printify).length).toBe(before)
    // Once the host allows it, pending then processing sends it, once.
    await unguarded(async () => {
      await bare.payload.update({ collection: 'orders', id: o.id, data: { status: 'pending' } as never })
      await pay(bare, o.id)
    })
    expect(creates(bare.printify).slice(before).map((c) => c.body!.external_id)).toEqual([String(o.id)])
    expect((await get(bare, o.id)).fulfillment).toMatchObject({ externalId: `pf-order-${before + 1}`, status: 'on-hold', error: null })
  })

  it('refuses to settle either way, without reading Printify or writing', async () => {
    const o = await order(bare, bareItem)
    await bare.payload.db.updateOne({ collection: 'orders', where: { id: { equals: o.id } }, data: { status: 'processing', fulfillment: { provider: 'printify', status: 'unknown', unknownAt: new Date(Date.now() - 3_600_000).toISOString() } } })
    const calls = bare.printify.state.calls.length
    for (const body of [{ outcome: 'resend' }, { outcome: 'sent', printifyId: 'pf-order-1' }]) {
      const answer = await withSettle(bare, RESEND, () => settleOver(bare, o.id, 'admin', body))
      expect(answer.status).toBe(500)
      expect(answer.body.error).toMatch(/needs MongoDB transactions/)
    }
    expect(bare.printify.state.calls.length).toBe(calls)
    expect((await get(bare, o.id)).fulfillment.status).toBe('unknown')
  })

  it('refuses a pushed price edit with a 409, sends nothing and keeps the price, until allowUnguardedSends is on', async () => {
    bare.printify.state.products.set('pf-prod-9', { ...product('pf-prod-9', 9001, 'Test Tote'), is_locked: false })
    const held = () => (bare.printify.state.products.get('pf-prod-9')!.variants as Doc[])[0]!.price
    await withManage(bare, () => true, async () => {
      const before = bare.printify.calls.length
      const priceBefore = (await variantDoc(bare, bareItem.variant)).priceInUSD
      const refused = await rest(bare, `/variants/${bareItem.variant}`, { method: 'PATCH', user: 'admin', body: JSON.stringify({ priceInUSD: 1750 }) })
      expect(refused.status).toBe(409)
      expect(JSON.stringify(refused.body)).toMatch(/needs a database transaction/)
      expect(bare.printify.calls.slice(before)).toEqual([])
      expect([(await variantDoc(bare, bareItem.variant)).priceInUSD, held()]).toEqual([priceBefore, 1500])
      // The host that opted out of transactions gets the push, with no protection against overlaps.
      const allowed = await unguarded(() => rest(bare, `/variants/${bareItem.variant}`, { method: 'PATCH', user: 'admin', body: JSON.stringify({ priceInUSD: 1750 }) }))
      expect(allowed.status).toBe(200)
      expect([(await variantDoc(bare, bareItem.variant)).priceInUSD, held()]).toEqual([1750, 1750])
    })
  })

  it('refuses a pushed price edit when allowUnguardedSends is anything but exactly true', async () => {
    bare.printify.state.products.set('pf-prod-9', { ...product('pf-prod-9', 9001, 'Test Tote'), is_locked: false })
    await withManage(bare, () => true, async () => {
      const priceBefore = (await variantDoc(bare, bareItem.variant)).priceInUSD
      const before = bare.printify.calls.length
      for (const almost of ['true', 'yes', 1, {}]) {
        bare.opts.allowUnguardedSends = almost as never
        try {
          const refused = await rest(bare, `/variants/${bareItem.variant}`, { method: 'PATCH', user: 'admin', body: JSON.stringify({ priceInUSD: 1990 }) })
          expect(refused.status).toBe(409)
          expect(JSON.stringify(refused.body)).toMatch(/needs a database transaction/)
        } finally {
          bare.opts.allowUnguardedSends = false
        }
      }
      expect(bare.printify.calls.slice(before)).toEqual([])
      expect((await variantDoc(bare, bareItem.variant)).priceInUSD).toBe(priceBefore)
    })
  })

  it('still pushes an unpublish and a publish before the save, as it did, when there is no transaction to hold', async () => {
    bare.printify.state.products.set('pf-prod-9', { ...product('pf-prod-9', 9001, 'Test Tote'), is_locked: false })
    await withManage(bare, () => true, async () => {
      const before = bare.printify.calls.length
      const posts = () => bare.printify.calls.slice(before).filter((c) => c.method === 'POST').map((c) => c.path)
      expect((await rest(bare, `/products/${bareItem.product}`, { method: 'PATCH', user: 'admin', body: JSON.stringify({ _status: 'draft' }) })).status).toBe(200)
      expect((await productDoc(bare, bareItem.product))._status).toBe('draft')
      expect((await rest(bare, `/products/${bareItem.product}`, { method: 'PATCH', user: 'admin', body: JSON.stringify({ _status: 'published' }) })).status).toBe(200)
      expect((await productDoc(bare, bareItem.product))._status).toBe('published')
      expect(posts()).toEqual([`/shops/${SHOP}/products/pf-prod-9/unpublish.json`, `/shops/${SHOP}/products/pf-prod-9/publish.json`])
    })
  })

  describe('with allowUnguardedSends', () => {
    it('sends a paid order exactly once when two or three saves that pay it race', async () => {
      for (let round = 0; round < 5; round++) {
        const o = await order(bare, bareItem)
        const before = creates(bare.printify).length
        await unguarded(() => Promise.allSettled([pay(bare, o.id), pay(bare, o.id), ...(round % 2 ? [pay(bare, o.id)] : [])]))
        expect(creates(bare.printify).slice(before).map((c) => c.body!.external_id)).toEqual([String(o.id)])
        expect((await get(bare, o.id)).fulfillment).toMatchObject({ externalId: `pf-order-${before + 1}`, status: 'on-hold', error: null })
      }
    })

    it('shows the order as sending while the create is out, and refuses a resend then', async () => {
      const o = await order(bare, bareItem)
      let during: Doc | undefined
      let resend: unknown
      const admin = await reqAs(bare, 'admin')
      const before = creates(bare.printify).length
      bare.printify.state.create = async (n) => {
        during = await get(bare, o.id)
        resend = await withSettle(bare, { resend: true, resendAfterMinutes: 10 }, () => settleUnknownOrder(bare.payload, { order: o.id, outcome: 'resend', req: admin })).catch((e: unknown) => e)
        return Response.json({ id: `pf-order-${n}` })
      }
      await unguarded(() => pay(bare, o.id))
      bare.printify.state.create = (n) => Response.json({ id: `pf-order-${n}` })
      expect(during!.fulfillment).toMatchObject({ provider: 'printify', status: 'sending' })
      expect(during!.fulfillment.sendingAt).toBeTruthy()
      expect(during!.fulfillment.error).toContain(`external_id ${o.id}`)
      expect(resend).toBeInstanceOf(PrintifySettleError)
      expect((resend as PrintifySettleError).status).toBe(409)
      expect(creates(bare.printify).length).toBe(before + 1)
      expect((await get(bare, o.id)).fulfillment).toMatchObject({ status: 'on-hold', error: null })
    })

    it('creates no second Printify order when a save that read the order before the send writes over its record', async () => {
      const o = await order(bare, bareItem)
      const before = creates(bare.printify).length
      slowHost.email = 'slow-bare@example.com'
      let letGo!: () => void
      slowHost.release = new Promise<void>((r) => (letGo = r))
      const reached = new Promise<void>((r) => (slowHost.reached = r))
      try {
        await unguarded(async () => {
          const slow = rest(bare, `/orders/${o.id}`, { method: 'PATCH', user: 'admin', body: JSON.stringify({ customerEmail: slowHost.email }) })
          await reached // the slow save has read the order and is paused
          await pay(bare, o.id)
          letGo()
          await slow
        })
      } finally {
        letGo()
        slowHost.email = null
        slowHost.reached = null
        slowHost.release = null
      }
      expect(creates(bare.printify).length).toBe(before + 1)
      // The save may have written back the order as it was mid-send. Pending then processing creates
      // nothing more, and a resend by staff records the Printify order made the first time.
      await unguarded(async () => {
        await bare.payload.update({ collection: 'orders', id: o.id, data: { status: 'pending' } as never })
        await pay(bare, o.id)
      })
      expect(creates(bare.printify).length).toBe(before + 1)
      if (!(await get(bare, o.id)).fulfillment.externalId) {
        await aged(bare, o.id)
        const admin = await reqAs(bare, 'admin')
        const result = await unguarded(() => withSettle(bare, RESEND, () => settleUnknownOrder(bare.payload, { order: o.id, outcome: 'resend', req: admin })))
        expect(result.foundInPrintify).toBe(true)
      }
      expect(creates(bare.printify).slice(before).map((c) => c.body!.external_id)).toEqual([String(o.id)])
      expect((await get(bare, o.id)).fulfillment).toMatchObject({ externalId: `pf-order-${before + 1}` })
    })

    it('lets exactly one of two resends at once win, and sends once', async () => {
      const o = await unguarded(() => unknownOrder(bare, bareItem))
      await aged(bare, o.id)
      const before = creates(bare.printify).length
      const admin = await reqAs(bare, 'admin')
      const results = await unguarded(() =>
        withSettle(bare, RESEND, () =>
          Promise.allSettled([
            settleUnknownOrder(bare.payload, { order: o.id, outcome: 'resend', req: admin }),
            settleUnknownOrder(bare.payload, { order: o.id, outcome: 'resend', req: admin }),
          ]),
        ),
      )
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
      expect(creates(bare.printify).length).toBe(before + 1)
    })
  })
})
