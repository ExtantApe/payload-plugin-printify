import type { CollectionConfig, Field } from 'payload'

const ro = { readOnly: true }
/** Whether a field exists at the top level of the data (looking inside rows, collapsibles and unnamed tabs). */
const hasField = (fields: Field[], name: string): boolean =>
  fields.some((f) =>
    'name' in f && f.name
      ? f.name === name
      : ('fields' in f && hasField(f.fields, name)) ||
        (f.type === 'tabs' && f.tabs.some((t) => !('name' in t && t.name) && hasField(t.fields, name))),
  )
const has = (c: CollectionConfig, name: string) => hasField(c.fields, name)

/** Fields a synced product needs; added only where the collection lacks them. */
export const productContentFields = (c: CollectionConfig): Field[] =>
  [
    !has(c, 'title') && ({ name: 'title', type: 'text', required: true } satisfies Field),
    !has(c, 'slug') && ({ name: 'slug', type: 'text', index: true } satisfies Field),
    !has(c, 'description') && ({ name: 'description', type: 'textarea' } satisfies Field),
    !has(c, 'images') &&
      ({
        name: 'images',
        type: 'array',
        fields: [
          { name: 'url', type: 'text', required: true },
          { name: 'alt', type: 'text' },
          { name: 'variantIds', type: 'number', hasMany: true },
          { name: 'isDefault', type: 'checkbox', defaultValue: false },
        ],
      } satisfies Field),
  ].filter(Boolean) as Field[]

/** No one writes it through the REST, GraphQL or admin API (or the Local API with `overrideAccess: false`). */
const pluginOnly = { create: () => false, update: () => false }

/** A duplicated product or variant starts unlinked, so two records never claim one Printify product. */
const unlink = () => null
const unlinkGroup = () => ({})

/** Synced from Printify. Only the sync writes it; any other write keeps what is stored (see own.ts). */
export const PRODUCT_LINK = ['productId', 'shopId', 'blueprintId', 'printProviderId', 'syncedAt'] as const
export const productPrintifyField: Field = {
  name: 'printify',
  type: 'group',
  access: pluginOnly,
  hooks: { beforeDuplicate: [unlinkGroup] },
  admin: { position: 'sidebar', description: 'Set by the Printify sync; edit the product in Printify.' },
  fields: [
    { name: 'productId', type: 'text', index: true, access: pluginOnly, admin: ro },
    { name: 'shopId', type: 'text', access: pluginOnly, admin: ro },
    { name: 'blueprintId', type: 'number', access: pluginOnly, admin: ro },
    { name: 'printProviderId', type: 'number', access: pluginOnly, admin: ro },
    { name: 'syncedAt', type: 'date', access: pluginOnly, admin: ro },
  ],
}

/**
 * The Printify product and variant an order line is sent as. Only the sync writes them; an order
 * line is sent only when `productId` is also the variant's product's Printify product. `sku` is
 * shown, never used.
 */
export const VARIANT_LINK = ['variantId', 'productId'] as const
export const variantPrintifyField: Field = {
  name: 'printify',
  type: 'group',
  admin: { position: 'sidebar' },
  fields: [
    {
      name: 'variantId',
      type: 'number',
      index: true,
      access: pluginOnly,
      hooks: { beforeDuplicate: [unlink] },
      admin: { ...ro, description: 'Set by the Printify sync.' },
    },
    {
      name: 'productId',
      type: 'text',
      index: true,
      access: pluginOnly,
      hooks: { beforeDuplicate: [unlink] },
      admin: { ...ro, description: 'The Printify product this variant belongs to. Set by the Printify sync.' },
    },
    { name: 'sku', type: 'text', admin: ro },
  ],
}

/** An order made by duplicating another. The plugin never sends it to Printify. */
export const COPIED = 'copied'
export const FULFILLMENT_FIELDS = ['provider', 'externalId', 'status', 'error', 'submittedAt', 'sendingAt', 'unknownAt'] as const

/**
 * The order's Printify state. Only the plugin writes it: field access refuses it to every API
 * caller, and the orders lock hook (see own.ts) puts it back on any other write, Local API, version
 * restores and duplicates included. Staff change it only through settling. A duplicate starts as
 * `copied`, which is never sent.
 */
export const orderFulfillmentField: Field = {
  name: 'fulfillment',
  type: 'group',
  access: pluginOnly,
  hooks: { beforeDuplicate: [() => ({ status: COPIED })] },
  admin: { position: 'sidebar', description: 'Written by the Printify plugin. Orders with an unknown outcome are settled with POST /api/printify/orders/<id>/settle.' },
  fields: [
    { name: 'provider', type: 'select', admin: ro, options: ['printify', 'manual'].map((v) => ({ label: v[0]!.toUpperCase() + v.slice(1), value: v })) },
    { name: 'externalId', type: 'text', index: true, access: pluginOnly, admin: { ...ro, description: 'Printify order ID.' } },
    {
      name: 'status',
      type: 'text',
      access: pluginOnly,
      admin: {
        ...ro,
        description:
          '"copied": made by duplicating an order, never sent. "sending": the create is out. "unknown": it may or may not have reached Printify. Look for this order id in Printify, then settle it (POST /api/printify/orders/<id>/settle).',
      },
    },
    { name: 'error', type: 'textarea', access: pluginOnly, admin: ro },
    { name: 'submittedAt', type: 'date', access: pluginOnly, admin: ro },
    { name: 'sendingAt', type: 'date', access: pluginOnly, admin: { ...ro, description: 'When the plugin last started sending this order to Printify.' } },
    { name: 'unknownAt', type: 'date', access: pluginOnly, admin: { ...ro, description: 'When the outcome became unknown.' } },
    {
      name: 'shipments',
      type: 'array',
      access: pluginOnly,
      admin: ro,
      fields: [
        { name: 'carrier', type: 'text' },
        { name: 'number', type: 'text' },
        { name: 'url', type: 'text' },
        { name: 'deliveredAt', type: 'date' },
      ],
    },
  ],
}
