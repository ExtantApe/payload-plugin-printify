import { APIError, type CollectionConfig, type CollectionSlug, type Payload, type Where } from 'payload'

/**
 * The send ledger: one record per order the plugin has started sending to Printify, keyed by the
 * order id. It is written straight to the database outside any transaction the request is in, so
 * it stays even when the save that paid the order is rolled back or the order is later saved over.
 *
 * Before calling Printify the plugin creates the order's record (or, for an order whose last send
 * definitely failed, takes it over by its attempt number). Only the caller that does so sends. Any
 * later attempt finds the record: one with a Printify id is recorded on the order again, without a
 * new create; one without (sending, or an unclear outcome) leaves the order unknown, for staff to
 * settle. Records are kept for good.
 */

export const DEFAULT_LEDGER = 'printify-sends'

/** What the ledger knows about an order. */
export type LedgerEntry = {
  id: string
  status: 'sending' | 'unknown' | 'failed' | 'sent'
  attempt: number
  externalId?: string | null
  printifyStatus?: string | null
  sendingAt?: string | null
  updatedAt?: string | null
}

/** Hidden collection for the ledger. Only the plugin writes it, straight to the database. */
export const ledgerCollection = (slug: string): CollectionConfig => ({
  slug,
  admin: { hidden: true },
  access: { read: () => false, create: () => false, update: () => false, delete: () => false },
  hooks: {
    // Payload's own operations (Local API included) can't change it; the plugin writes with payload.db.
    beforeOperation: [
      ({ operation, args }) => {
        if (operation === 'create' || operation === 'update' || operation === 'delete')
          throw new APIError('The Printify send ledger is written only by the Printify plugin.', 403, null, true)
        return args
      },
    ],
  },
  fields: [
    { name: 'id', type: 'text', required: true },
    { name: 'status', type: 'text' },
    { name: 'attempt', type: 'number' },
    { name: 'externalId', type: 'text' },
    { name: 'printifyStatus', type: 'text' },
    { name: 'sendingAt', type: 'date' },
  ],
})

const where = (id: string, more: Where[] = []): Where => ({ and: [{ id: { equals: id } }, ...more] })

/** The ledger record for an order, read outside any transaction. */
export async function readLedger(payload: Payload, slug: string, id: string): Promise<LedgerEntry | null> {
  return ((await payload.db.findOne({ collection: slug as CollectionSlug, where: where(id) })) as LedgerEntry | null) ?? null
}

export type LedgerClaim = { ok: true; attempt: number } | { ok: false; entry: LedgerEntry }

/**
 * Claim the right to call Printify's create for this order. A first send creates the record. An
 * order whose last send definitely failed, or (with `resend`) one whose outcome is unclear, is taken
 * over by its attempt number, so of two callers only one wins. Throws when the ledger can't be
 * written or read: the caller then sends nothing.
 */
export async function claimLedger(payload: Payload, slug: string, id: string, resend: boolean): Promise<LedgerClaim> {
  const now = new Date().toISOString()
  try {
    await payload.db.create({ collection: slug as CollectionSlug, data: { id, status: 'sending', attempt: 1, sendingAt: now } })
    return { ok: true, attempt: 1 }
  } catch (error) {
    const entry = await readLedger(payload, slug, id)
    if (!entry) throw error
    if (entry.externalId) return { ok: false, entry }
    const takeOver = entry.status === 'failed' || (resend && (entry.status === 'unknown' || entry.status === 'sending'))
    if (!takeOver) return { ok: false, entry }
    const attempt = Number(entry.attempt) || 1
    const won = await payload.db.updateOne({
      collection: slug as CollectionSlug,
      where: where(id, [{ attempt: { equals: attempt } }, { status: { equals: entry.status } }, { externalId: { exists: false } }]),
      data: { status: 'sending', attempt: attempt + 1, sendingAt: now },
    })
    if (won) return { ok: true, attempt: attempt + 1 }
    const now2 = await readLedger(payload, slug, id)
    if (!now2) throw error
    return { ok: false, entry: now2 }
  }
}

/** Record how this attempt ended. Never throws: a record left `sending` keeps the order from being sent again. */
export async function noteLedger(
  payload: Payload,
  slug: string,
  id: string,
  attempt: number,
  result: { status: LedgerEntry['status']; externalId?: string; printifyStatus?: string | null },
): Promise<void> {
  try {
    const data: Record<string, unknown> = { status: result.status }
    if (result.externalId) data.externalId = result.externalId
    if (result.printifyStatus) data.printifyStatus = result.printifyStatus
    const done = await payload.db.updateOne({ collection: slug as CollectionSlug, where: where(id, [{ attempt: { equals: attempt } }]), data })
    if (!done) payload.logger.error({ order: id }, 'Printify send ledger not updated: the record moved on. Check the order against Printify.')
  } catch (error) {
    payload.logger.error({ order: id }, `Printify send ledger not updated: ${(error as Error).message}`)
  }
}

/** Record a Printify order settled onto an order (by staff or Printify's event). Never throws. */
export async function noteSettled(payload: Payload, slug: string, id: string, externalId: string, printifyStatus?: string | null): Promise<void> {
  const data: Record<string, unknown> = { status: 'sent', externalId, ...(printifyStatus ? { printifyStatus } : {}) }
  try {
    const done = await payload.db.updateOne({ collection: slug as CollectionSlug, where: where(id), data })
    if (!done) await payload.db.create({ collection: slug as CollectionSlug, data: { id, attempt: 1, ...data } })
  } catch (error) {
    payload.logger.error({ order: id }, `Printify send ledger not updated: ${(error as Error).message}`)
  }
}
