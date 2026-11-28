import { describe, expect, it } from 'vitest'

import { asPlugin, endOwnWrite, holds, lockGroup, ownValues, ownWrite } from '../src/own'

const values = { status: 'submitted', externalId: 'pf-1' }

describe('the plugin’s own-write grant', () => {
  it('counts only for its collection, its document and exactly its values', () => {
    expect(ownValues(ownWrite('orders', 'ord-2', values), 'orders', 'ord-1', values)).toBeNull()
    expect(ownValues(ownWrite('products', 'ord-1', values), 'orders', 'ord-1', values)).toBeNull()
    expect(ownValues(ownWrite('orders', undefined, values), 'orders', 'ord-1', values)).toBeNull() // a create's grant isn't an update's
    expect(ownValues(ownWrite('orders', 'ord-1', values), 'orders', undefined, values)).toBeNull()
    const context = ownWrite('orders', 'ord-1', values)
    expect(ownValues(context, 'orders', 'ord-1', { status: 'x', externalId: 'pf-1' })).toBeNull()
    expect(ownValues(context, 'orders', 'ord-1', undefined)).toBeNull()
    expect(ownValues(context, 'orders', 'ord-1', { ...values, extra: 1 })).toBe(values)
    // A write with other values doesn't use it up.
    expect(ownValues(context, 'orders', 'ord-1', values)).toBe(values)
    expect(context.printify).toBe(true) // the plain flag stays for the push hooks' skip
  })

  it('ends when the plugin’s write ends, for copies of the context too', async () => {
    const context = ownWrite('orders', 'ord-1', values)
    const copy = { ...context } // as Payload copies context into a nested request
    endOwnWrite(context)
    expect(ownValues(context, 'orders', 'ord-1', values)).toBeNull()
    expect(ownValues(copy, 'orders', 'ord-1', values)).toBeNull()
    let kept: unknown
    const out = await asPlugin({ collection: 'orders', id: 'ord-1', field: 'fulfillment', values }, async (c) => ((kept = c), { fulfillment: { ...values, id: 'x' } }))
    expect(out.saved).toBe(true)
    expect(ownValues(kept as never, 'orders', 'ord-1', values)).toBeNull()
    expect((await asPlugin({ collection: 'orders', id: 'ord-1', field: 'fulfillment', values }, async () => ({ fulfillment: { status: 'sending' } }))).saved).toBe(false)
  })

  it('is not made by anything a caller can put in context', () => {
    const forged: unknown[] = [
      undefined,
      {},
      { printify: true },
      { printify: { collection: 'orders', id: 'ord-1' } },
      { [Symbol('printify.ownWrite')]: { collection: 'orders', id: 'ord-1', values } },
      JSON.parse(JSON.stringify(ownWrite('orders', 'ord-1', values))),
    ]
    for (const context of forged) expect(ownValues(context as never, 'orders', 'ord-1', values)).toBeNull()
  })

  it('compares saved values the way Payload returns them', () => {
    expect(holds({ at: '2026-11-28T10:00:00.000Z', n: null, rows: [{ id: 'r', a: 1 }] }, { at: new Date('2026-11-28T10:00:00Z'), n: undefined, rows: [{ a: 1 }] })).toBe(true)
    expect(holds({ rows: [] }, { rows: [{ a: 1 }] })).toBe(false)
    expect(holds({ a: 2 }, { a: 1 })).toBe(false)
    expect(holds(null, {})).toBe(false)
  })
})

describe('lockGroup', () => {
  const lock = lockGroup({ collection: 'orders', field: 'fulfillment', names: ['status', 'externalId'], arrays: ['shipments'], onCreate: (from) => (from?.status === 'copied' ? { status: 'copied' } : {}) })
  const call = async (args: Record<string, unknown>) => (await lock({ context: {}, ...args } as never)) as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

  it('keeps what is stored on an update that is not the plugin’s own, writing every subfield', async () => {
    const originalDoc = { id: 'ord-1', fulfillment: { status: 'unknown', shipments: [{ id: 'r1', number: '1Z' }] } }
    const data = await call({ operation: 'update', originalDoc, data: { fulfillment: { status: 'submitted', externalId: 'pf-x', shipments: [] } } })
    expect(data.fulfillment).toEqual({ status: 'unknown', externalId: null, shipments: [{ id: 'r1', number: '1Z' }] })
    // Nothing sent at all (a version restore whose version had no fulfillment): still written out.
    expect((await call({ operation: 'update', originalDoc, data: {} })).fulfillment).toEqual({ status: 'unknown', externalId: null, shipments: [{ id: 'r1', number: '1Z' }] })
  })

  it('starts a create empty, or copied when it duplicates an order', async () => {
    expect((await call({ operation: 'create', originalDoc: {}, data: { fulfillment: { status: 'submitted', externalId: 'pf-x' } } })).fulfillment).toEqual({ status: null, externalId: null, shipments: [] })
    expect((await call({ operation: 'create', originalDoc: { fulfillment: { status: 'copied' } }, data: {} })).fulfillment).toEqual({ status: 'copied', externalId: null, shipments: [] })
  })

  it('writes exactly the granted values for the plugin’s own write, over what is stored', async () => {
    const context = ownWrite('orders', 'ord-1', values)
    const originalDoc = { id: 'ord-1', fulfillment: { status: 'sending', shipments: [{ number: '1Z' }] } }
    expect((await call({ operation: 'update', originalDoc, data: { fulfillment: { ...values } }, context })).fulfillment).toEqual({ status: 'submitted', externalId: 'pf-1', shipments: [{ number: '1Z' }] })
    // Another write on the same context, with other values, is locked and leaves the grant for the plugin's.
    expect((await call({ operation: 'update', originalDoc, data: { fulfillment: { status: 'x' } }, context })).fulfillment.status).toBe('sending')
    expect((await call({ operation: 'update', originalDoc, data: {}, context })).fulfillment.status).toBe('sending')
    expect((await call({ operation: 'update', originalDoc, data: { fulfillment: { ...values } }, context })).fulfillment.externalId).toBe('pf-1')
  })
})
