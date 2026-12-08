import { createLocalReq, type Payload, type PayloadRequest } from 'payload'

/**
 * A local copy of `runContextLeakCheck` from @extantape/payload-plugin-whitehat (MIT, EXTANT APE), trimmed to what
 * these tests read. It makes a request the way a host would, runs `operation` with it, and compares the request's
 * `context` before and after. Any key the operation added, removed or changed would reach every later or sibling
 * operation on that request. An operation that throws is reported as `not-checked`, never as a pass.
 */
export type LeakFinding = { status: 'pass' | 'fail' | 'not-checked'; how: string }

export async function runContextLeakCheck(input: { payload: Payload; operation: (req: PayloadRequest) => Promise<unknown>; user?: unknown; ignore?: string[] }): Promise<LeakFinding[]> {
  const ignore = new Set(input.ignore ?? [])
  const req = await createLocalReq({ user: input.user as never, context: { whitehatContextProbe: true } }, input.payload)
  const before = { ...(req.context ?? {}) } as Record<string, unknown>
  try {
    await input.operation(req)
  } catch (e) {
    return [{ status: 'not-checked', how: `The operation failed: ${(e as Error)?.message ?? String(e)}` }]
  }
  const after = (req.context ?? {}) as Record<string, unknown>
  const keys = new Set([...Object.keys(before), ...Object.keys(after)])
  const changed = [...keys].filter((k) => !ignore.has(k) && (!(k in after) || !(k in before) || !Object.is(before[k], after[k]))).sort()
  if (changed.length === 0) return [{ status: 'pass', how: 'req.context was the same before and after the operation.' }]
  return [{ status: 'fail', how: `req.context changed during the operation: ${changed.join(', ')}` }]
}
