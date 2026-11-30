import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { createServer } from './api.ts'

const database = resolve(process.env.DURABLE_DB ?? 'data/durable.sqlite')
const port = Number(process.env.PORT ?? 8789)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be an integer from 1 to 65535.')
mkdirSync(dirname(database), { recursive: true })
const server = await createServer({ database, port })
console.log(`DurableLab engine: ${server.url}\nSQLite: ${database}\nLoopback only. Start pnpm worker in another terminal. All jobs are synthetic and free.`)
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => { void server.close().catch((error: unknown) => { console.error(error); process.exitCode = 1 }) })
}
