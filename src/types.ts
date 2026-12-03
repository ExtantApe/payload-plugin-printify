import type { Payload, PayloadRequest } from 'payload'

export type ManageAction = 'settle' | 'price' | 'visibility'
export type ManageArgs = {
  req: PayloadRequest
  user: PayloadRequest['user']
  action: ManageAction
  id?: number | string
  doc?: Record<string, unknown>
  data?: Record<string, unknown>
  site: number | string | null
}

export type PrintifyPluginOptions = {
  /** Turn the integration off without removing the plugin (fields stay). Default: on when apiToken and shopId are set. */
  enabled?: boolean
  /** Personal access token (Printify → My Profile → Connections). Keep it in an environment variable. */
  apiToken?: string
  /** The Printify shop to sync (`listPrintifyShops` shows the ids). */
  shopId?: string
  /** Shared secret Printify signs webhook requests with (`openssl rand -hex 20`). */
  webhookSecret?: string
  /** Paid orders go straight to production; otherwise they wait in Printify for approval. Default false. */
  sendToProduction?: boolean
  /**
   * Price edits made in Payload (on a synced variant) are written back to the
   * Printify product, so both stay the same. Default false: Printify's prices
   * win and edits are overwritten by the next sync. A pushed edit needs a
   * database transaction (see `allowUnguardedSends`). Inside one, the price is
   * sent after Payload has checked and saved the variant and before the
   * transaction commits, so a save Payload refuses sends nothing and a refusal
   * by Printify rolls the save back. Of two edits that overlap on one Printify
   * product, the later is refused with a 409 before it sends anything. A bulk
   * update (an update by query, or the admin's Edit many) that would change the
   * price of a synced variant is refused with a 400 before anything is saved
   * or sent: edit one variant at a time.
   */
  pushPrices?: boolean
  /**
   * Publishing or unpublishing a synced product in Payload publishes or
   * unpublishes it in Printify too (Printify's own `visible` flag is
   * read-only; it follows). Default false: Printify's visibility wins and is
   * copied on each sync. Inside a database transaction the change is sent
   * after Payload has checked and saved the product and before the
   * transaction commits, and one that overlaps another save of the product is
   * refused with a 409 before it sends anything. Without a transaction it is
   * sent before the save. A bulk update (an update by query, or the admin's
   * Edit many, Publish many and Unpublish many) that would publish or unpublish
   * a synced product is refused with a 400 before anything is saved or sent:
   * publish or unpublish one product at a time.
   */
  pushVisibility?: boolean
  /**
   * The shop's sales channel is Printify's "API" channel and this store is it:
   * answer Printify's publish events (publishing_succeeded / _failed with the
   * product URL). Leave off for shops on other channels (Pop-Up Store, Etsy,
   * Shopify ...); their products are copied without answering. Default false.
   */
  publishHandshake?: boolean
  /** Store currency; prices live in the ecommerce plugin's `priceIn<currency>` fields. Default USD. */
  currency?: string
  /** Printify shipping method for new orders: 1 standard, 2 priority, 3 Printify Express, 4 economy. Default 1. */
  shippingMethod?: number
  /**
   * Collection slugs (defaults: the official ecommerce plugin's). `sends` is the plugin's own hidden
   * collection that records every order it has started sending (default `printify-sends`).
   */
  collections?: Partial<Record<'products' | 'variants' | 'variantTypes' | 'variantOptions' | 'orders' | 'sends', string>>
  /**
   * Multi-tenant setups: which tenant owns the synced products, and the name of
   * the tenant field on store collections. Omit for single-site stores.
   */
  tenant?: { field?: string; resolve: (payload: Payload) => Promise<number | string | null> }
  /**
   * Called right before the plugin changes anything in Printify: sending an
   * order (it costs money), pushing a price or a publish/unpublish. Throw to
   * block it. A blocked order is marked "held" with the error message; a
   * blocked price or visibility change is refused with a 403 and a fixed
   * message; what you threw goes to the server log only. For a price or
   * visibility change, `doc` is the stored record and `data` is what the
   * request would change, and it is asked before Payload checks and saves the
   * record. Use it to keep staging/test copies away from a real shop.
   */
  beforePrintifyWrite?: (args: { action: 'order' | 'price' | 'visibility'; doc: Record<string, unknown>; data?: Record<string, unknown>; req: PayloadRequest }) => void | Promise<void>
  /**
   * Who may change anything in Printify or settle an order, on every path a person can reach: settling
   * an order whose Printify create had an unclear outcome (`settleUnknownOrder` and its endpoint), a
   * variant price edit that is pushed to Printify, and a publish or unpublish that is pushed to Printify.
   * Called with `{ req, user, action, id, doc, data, site }` before the plugin reads Printify or
   * writes anything. Only a result of exactly `true` passes: a missing callback, a query, a truthy
   * value, a rejected promise or an error is a no, and nothing changes. There is no default that allows.
   * `action` is `'settle'`, `'price'` or `'visibility'`. `id` and `doc` are the variant or product as it is stored, and `data` is what the
   * request would change; owner fields (id, product, tenant) always come from the stored record, never from
   * the request body (not given for `'settle'`; use `id`, which is the order id from the URL). With `tenant`, a site that
   * throws or resolves to nothing is refused before this is called; `site` is null only without `tenant`.
   * Settling also needs the orders collection's own `update` access for that order (see the README).
   * Writes the plugin makes itself (the sync, webhooks, sending a paid order) don't call it.
   */
  access?: { manage?: (args: ManageArgs) => unknown }
  /**
   * Refuse, instead of silently keeping, a write that tries to change a field only the plugin
   * writes (an order's `fulfillment`, a product's or variant's `printify` link). The write is refused
   * with a 409 and nothing is saved. Default false: such a write is saved with those fields as they
   * were stored. Version restores that would change them are refused too when this is on.
   */
  refuseLockedWrites?: boolean
  /**
   * Send and settle orders without the database transaction the plugin otherwise requires. Default
   * false: the plugin sends or settles only inside a MongoDB transaction (a replica set, with
   * Payload's `transactionOptions` left on), refuses order updates made outside one, and on any other
   * database sends nothing. Turning this on drops that guarantee: an order saved by anyone while it
   * is being sent can lose its Printify record, and setting it back to pending, then to processing,
   * can then create a second Printify order. Price pushes also go out without a transaction, before
   * the save, so two price edits for one product at the same moment, or a save Payload refuses after
   * the push, can leave Printify and Payload with different prices. Bulk price and visibility
   * edits are let through too, and one can keep a record whose push Printify refused, with an
   * error that says so. Only exactly `true` turns it on.
   * See the README before turning it on.
   */
  allowUnguardedSends?: boolean
  /** Settling orders whose Printify create had an unclear outcome. */
  settle?: {
    /**
     * Allow the `resend` outcome. Default false: staff find the order in Printify and settle it as
     * `sent`. When on, a resend first pages through the shop's Printify orders for one carrying the
     * order id as `external_id`, and records that one instead of creating a second.
     */
    resend?: boolean
    /** How long an order must have been unknown before it can be resent, in minutes. Default 30, at least 10. */
    resendAfterMinutes?: number
  }
  /** Public URL of a product page, reported to Printify after publishing. */
  productURL?: (product: { id: string; slug: string }) => string
  /** Endpoint path under /api (default /printify/webhook). */
  webhookPath?: string
  /** User-Agent sent to Printify (it asks integrations to identify themselves). */
  userAgent?: string
  /** fetch implementation (tests). */
  fetch?: typeof fetch
}

export type ResolvedPrintifyOptions = Required<
  Pick<PrintifyPluginOptions, 'sendToProduction' | 'publishHandshake' | 'pushPrices' | 'pushVisibility' | 'currency' | 'shippingMethod' | 'webhookPath'>
> &
  Omit<PrintifyPluginOptions, 'collections'> & {
    enabled: boolean
    collections: Required<NonNullable<PrintifyPluginOptions['collections']>>
  }
