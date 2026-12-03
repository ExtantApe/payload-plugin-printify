import { APIError, type CollectionConfig, type Payload, type Plugin } from 'payload'

import { clientOf, PrintifyClient } from './client'
import {
  COPIED,
  FULFILLMENT_FIELDS,
  orderFulfillmentField,
  PRODUCT_LINK,
  productContentFields,
  productPrintifyField,
  VARIANT_LINK,
  variantPrintifyField,
} from './fields'
import { canGuard, forgetBulkUpdate, inTransaction, NO_TRANSACTION_UPDATE, noteBulkUpdate, perRecordBulk } from './guard'
import { DEFAULT_LEDGER, ledgerCollection } from './ledger'
import { submitOrderHook } from './orders'
import { lockGroup } from './own'
import { productFromPriceHook, pushSavedPriceHook, pushVariantPriceHook } from './prices'
import { settleEndpoint } from './settle'
import { storeScope, syncPrintifyProduct, unpublishPrintifyProduct } from './sync'
import type { PrintifyPluginOptions, ResolvedPrintifyOptions } from './types'
import { pushSavedVisibilityHook, pushVisibilityHook } from './visibility'
import { webhookEndpoint } from './webhook'

export type { PrintifyPluginOptions, ResolvedPrintifyOptions } from './types'
export { clientOf, PrintifyClient, PrintifyError } from './client'
export type { PrintifyProduct, PrintifyShop, PrintifyOrder } from './client'
export { mapPrintifyProduct, syncPrintifyProduct, unpublishPrintifyProduct } from './sync'
export { validPrintifySignature } from './webhook'
export { PrintifySettleError, settleUnknownOrder } from './settle'
export type { SettleOutcome } from './settle'

/** Webhook topics the plugin handles. */
export const PRINTIFY_TOPICS = [
  'product:publish:started',
  'product:created',
  'product:updated',
  'product:deleted',
  'order:created',
  'order:updated',
  'order:sent-to-production',
  'order:shipment:created',
  'order:shipment:delivered',
] as const

/** What the plugin warns at start when a bulk update could keep a record Printify refused. */
export const BULK_WARNING =
  'Printify: a bulk update can keep a record whose price or visibility Printify refused, leaving the two different. Set bulkOperationsSingleTransaction: true on the MongoDB adapter so a refused record is rolled back, or set warnings: { bulkTransaction: false } in the plugin options to turn this warning off. See the plugin README, Database transactions.'

const resolve = (o: PrintifyPluginOptions): ResolvedPrintifyOptions => ({
  ...o,
  enabled: o.enabled ?? Boolean(o.apiToken && o.shopId),
  sendToProduction: o.sendToProduction ?? false,
  publishHandshake: o.publishHandshake ?? false,
  pushPrices: o.pushPrices ?? false,
  pushVisibility: o.pushVisibility ?? false,
  allowUnguardedSends: o.allowUnguardedSends === true,
  refuseLockedWrites: o.refuseLockedWrites === true,
  currency: o.currency ?? 'USD',
  shippingMethod: o.shippingMethod ?? 1,
  webhookPath: o.webhookPath ?? '/printify/webhook',
  collections: {
    products: 'products',
    variants: 'variants',
    variantTypes: 'variantTypes',
    variantOptions: 'variantOptions',
    orders: 'orders',
    sends: DEFAULT_LEDGER,
    ...o.collections,
  },
})

/**
 * Printify for Payload's ecommerce plugin: products published in Printify
 * appear in the store (with variants, prices and mockups); paid orders are
 * sent to Printify; Printify's order and shipment events update the orders.
 * Add it after `ecommercePlugin`.
 */
export const printifyPlugin =
  (options: PrintifyPluginOptions): Plugin =>
  (config) => {
    const opts = resolve(options)
    const { products, variants, orders } = opts.collections
    const refuse = opts.refuseLockedWrites === true
    // The lock hooks run after the host's own beforeChange hooks, so what is saved is what they decide.
    const lockProduct = lockGroup({ collection: products, field: 'printify', names: PRODUCT_LINK, refuse })
    const lockVariant = lockGroup({ collection: variants, field: 'printify', names: VARIANT_LINK, refuse })
    const lockOrder = lockGroup({
      collection: orders,
      field: 'fulfillment',
      names: FULFILLMENT_FIELDS,
      refuse,
      arrays: ['shipments'],
      onCreate: (from) => (from?.status === COPIED ? { status: COPIED } : {}),
      // Where the plugin sends inside transactions, an order update outside one (Local API with
      // disableTransaction) is refused: it could write an older copy of the order over a send.
      onUpdate: async (req) => {
        if (opts.enabled && opts.allowUnguardedSends !== true && canGuard(req.payload) && !(await inTransaction(req)))
          throw new APIError(NO_TRANSACTION_UPDATE, 409, null, true)
      },
    })
    const extend = (c: CollectionConfig): CollectionConfig => {
      if (c.slug === opts.collections.products)
        return {
          ...c,
          fields: [...productContentFields(c), ...c.fields, productPrintifyField],
          hooks: {
            ...c.hooks,
            beforeOperation: [...(c.hooks?.beforeOperation ?? []), noteBulkUpdate],
            afterOperation: [...(c.hooks?.afterOperation ?? []), forgetBulkUpdate],
            beforeChange: [...(c.hooks?.beforeChange ?? []), lockProduct, pushVisibilityHook(opts)],
            // Last, so the push goes out only after every hook before it has passed.
            afterChange: [...(c.hooks?.afterChange ?? []), pushSavedVisibilityHook(opts)],
          },
        }
      if (c.slug === opts.collections.variants)
        return {
          ...c,
          fields: [...c.fields, variantPrintifyField],
          hooks: {
            ...c.hooks,
            beforeOperation: [...(c.hooks?.beforeOperation ?? []), noteBulkUpdate],
            afterOperation: [...(c.hooks?.afterOperation ?? []), forgetBulkUpdate],
            beforeChange: [...(c.hooks?.beforeChange ?? []), lockVariant, pushVariantPriceHook(opts)],
            // The push last, so it goes out only after every hook before it has passed.
            afterChange: [...(c.hooks?.afterChange ?? []), productFromPriceHook(opts), pushSavedPriceHook(opts)],
          },
        }
      if (c.slug === opts.collections.orders)
        return {
          ...c,
          fields: [...c.fields, orderFulfillmentField],
          hooks: {
            ...c.hooks,
            beforeChange: [...(c.hooks?.beforeChange ?? []), lockOrder],
            afterChange: [...(c.hooks?.afterChange ?? []), submitOrderHook(opts)],
          },
        }
      return c
    }
    return {
      ...config,
      collections: [...(config.collections ?? []).map(extend), ledgerCollection(opts.collections.sends)],
      endpoints: [...(config.endpoints ?? []), webhookEndpoint(opts), settleEndpoint()],
      custom: { ...config.custom, printify: opts },
      onInit: async (payload) => {
        await config.onInit?.(payload)
        if (opts.enabled && opts.allowUnguardedSends !== true && !canGuard(payload))
          payload.logger.error(
            'Printify: paid orders will NOT be sent and settling is refused. Sending needs MongoDB with transactions (a replica set, with transactionOptions left on). See the plugin README, Database transactions.',
          )
        // Pushes go out after the save only where the plugin can rely on transactions, so only there can a bulk update keep a refused record.
        if (opts.enabled && (opts.pushPrices || opts.pushVisibility) && opts.warnings?.bulkTransaction !== false && canGuard(payload) && !perRecordBulk(payload))
          payload.logger.warn(BULK_WARNING)
      },
    }
  }

const optionsOf = (payload: Payload) => {
  const opts = payload.config.custom?.printify as ResolvedPrintifyOptions | undefined
  if (!opts?.enabled || !opts.apiToken || !opts.shopId) throw new Error('Printify is not configured (apiToken and shopId)')
  return opts
}

/** The shops a token can see (to choose `shopId`). */
export const listPrintifyShops = (apiToken: string) => new PrintifyClient(apiToken).shops()

/** Import or refresh every product of the shop; products gone from Printify become drafts. */
export async function syncPrintifyShop(payload: Payload) {
  const opts = optionsOf(payload)
  const tenantId = opts.tenant ? await opts.tenant.resolve(payload) : null
  const products = await clientOf(opts).allProducts(opts.shopId!)
  const synced: { title: string; slug: string; visible: boolean }[] = []
  for (const p of products) {
    const ours = await syncPrintifyProduct(payload, opts, tenantId, p)
    synced.push({ title: p.title, slug: ours.slug, visible: p.visible !== false })
  }
  const { scoped, c } = storeScope(payload, opts, tenantId)
  const local = await payload.find({ collection: c('products'), where: scoped({ 'printify.productId': { exists: true } }), limit: 5000, depth: 0, draft: true, overrideAccess: true })
  const present = new Set(products.map((p) => p.id))
  let removed = 0
  for (const d of local.docs as { printify?: { productId?: string | null } }[])
    if (d.printify?.productId && !present.has(d.printify.productId) && (await unpublishPrintifyProduct(payload, opts, tenantId, d.printify.productId))) removed++
  return { synced, removed }
}

/** (Re-)register the plugin's webhooks at `${origin}/api${webhookPath}`; other hosts' registrations are left alone. */
export async function registerPrintifyWebhooks(payload: Payload, origin: string) {
  const opts = optionsOf(payload)
  if (!opts.webhookSecret) throw new Error('Set webhookSecret before registering webhooks')
  const client = clientOf(opts)
  const url = `${origin.replace(/\/$/, '')}${payload.config.routes.api}${opts.webhookPath}`
  const host = new URL(url).host
  for (const w of await client.webhooks(opts.shopId!)) if (new URL(w.url).host === host) await client.deleteWebhook(opts.shopId!, w.id, host)
  for (const topic of PRINTIFY_TOPICS) await client.createWebhook(opts.shopId!, topic, url, opts.webhookSecret)
  return { url, topics: PRINTIFY_TOPICS.length }
}
