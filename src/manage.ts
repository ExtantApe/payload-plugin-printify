import type { PayloadRequest } from 'payload'

import type { ManageAction, ResolvedPrintifyOptions } from './types'

/** What a refused change says. */
export const NOT_MANAGER = 'You can’t manage Printify here.'

/**
 * Asks the host's `access.manage` whether this request may do `action`. Only an answer of exactly
 * `true` allows it. A missing callback, an error, a query, a promise that rejects and any other
 * value all refuse. Called before the plugin reads Printify or writes anything for that action.
 *
 * `id` and `doc` are the stored record, never values from the request body: the caller passes the
 * stored document (`originalDoc`) and its id. `data` is what the request would change and is not to
 * be trusted for who owns the record. When the host runs several sites (`tenant`), a site that
 * throws or resolves to nothing refuses here, before the callback is asked.
 */
export async function mayManage(
  opts: Pick<ResolvedPrintifyOptions, 'access' | 'tenant'>,
  args: { req: PayloadRequest; action: ManageAction; id?: number | string | null; doc?: Record<string, unknown>; data?: Record<string, unknown> },
): Promise<boolean> {
  const manage = opts.access?.manage
  if (typeof manage !== 'function') return false
  try {
    // The site the store belongs to, when the host runs several. A site that can't be found refuses.
    let site: number | string | null = null
    if (opts.tenant) {
      const resolved = await opts.tenant.resolve(args.req.payload)
      if (resolved == null || resolved === '') return false
      site = resolved
    }
    const answer = await manage({
      req: args.req,
      user: args.req.user ?? null,
      action: args.action,
      id: args.id ?? undefined,
      doc: args.doc ? { ...args.doc } : undefined,
      data: args.data ? { ...args.data } : undefined,
      site,
    } as never)
    return answer === true
  } catch {
    return false
  }
}
