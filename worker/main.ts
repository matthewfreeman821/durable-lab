import { setTimeout as wait } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { idSchema } from '../shared/model.ts'
import { localOrigin } from '../shared/http.ts'
import { workOnce } from './worker.ts'

const endpoint = localOrigin(process.env.DURABLE_URL ?? 'http://127.0.0.1:8789')
const worker = idSchema.parse(process.env.WORKER_ID ?? `worker-${randomUUID().slice(0, 8)}`)
const controller = new AbortController()
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => controller.abort())
console.log(`${worker} polling ${endpoint}. Only synthetic work is executed. Ctrl+C stops this worker; outstanding leases expire naturally.`)
while (!controller.signal.aborted) {
  try {
    if (!await workOnce(endpoint, worker, controller.signal)) await wait(250, undefined, { signal: controller.signal })
  } catch (error) {
    if (controller.signal.aborted) break
    console.error(`[${worker}] Request or task failed; unacknowledged work will recover after lease expiry:`, error)
    await wait(1000)
  }
}
