import { setTimeout as wait } from 'node:timers/promises'
import { z } from 'zod'
import { claimSchema } from '../shared/model.ts'
import { fetchJson } from '../shared/http.ts'

const responseSchema = z.object({ claim: claimSchema.nullable() }).strict()
const receiptSchema = z.object({ result: z.enum(['accepted', 'duplicate']) }).strict()
export async function workOnce(endpoint: string, worker: string, signal: AbortSignal): Promise<boolean> {
  const request = (path: string, body: unknown) => fetchJson(`${endpoint}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
  })
  const { claim } = responseSchema.parse(await request('/api/claim', { worker }))
  if (!claim) return false
  console.log(`[${worker}] Claimed ${claim.runId} / ${claim.step} / attempt ${claim.attempt}`)
  await wait(claim.workMs, undefined, { signal })
  const receipt = receiptSchema.parse(await request('/api/ack', { id: claim.runId, token: claim.token, outcome: claim.willFail ? 'error' : 'ok' }))
  console.log(`[${worker}] ${claim.step}: ${claim.willFail ? 'synthetic failure' : 'success'} (${receipt.result})`)
  return true
}
