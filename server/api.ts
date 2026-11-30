import Fastify from 'fastify'
import { z } from 'zod'
import { idSchema, startSchema, outcomeSchema } from '../shared/model.ts'
import { HttpError, Store } from './store.ts'

const origins = new Set(['http://localhost:5176', 'http://127.0.0.1:5176', 'https://matthewfreeman821.github.io'])
const workerSchema = z.object({ worker: idSchema }).strict()
const acknowledgmentSchema = z.object({ id: idSchema, token: idSchema, outcome: outcomeSchema }).strict()
function body<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) throw new HttpError(400, 'Invalid request. Supply only the documented fields and valid identifiers.')
  return result.data
}
export async function createServer(options: { database: string; port?: number; clock?: () => number }) {
  const store = new Store(options.database, options.clock)
  const app = Fastify({ logger: false, bodyLimit: 16 * 1024 })
  app.addHook('onClose', async () => { store.close() })
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HttpError) return reply.code(error.status).send({ error: error.message })
    if (error instanceof Error && 'statusCode' in error && (error.statusCode === 413 || error.statusCode === 400 || error.statusCode === 415)) {
      return reply.code(error.statusCode).send({ error: 'Request must be valid JSON no larger than 16 KiB.' })
    }
    console.error('DurableLab engine failure:', error)
    return reply.code(500).send({ error: 'Engine failed to persist or read state. Inspect the local server terminal.' })
  })
  app.addHook('onRequest', async (request, reply) => {
    let host: string
    try { host = new URL(`http://${request.headers.host}`).hostname } catch { throw new HttpError(403, 'Invalid Host header.') }
    if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) throw new HttpError(403, 'Only loopback hosts are allowed.')
    const origin = request.headers.origin
    if (origin && !origins.has(origin)) throw new HttpError(403, 'Browser origin is not allowed.')
    reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff')
    if (origin) reply.header('Access-Control-Allow-Origin', origin).header('Vary', 'Origin')
      .header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS').header('Access-Control-Allow-Headers', 'Content-Type')
      .header('Access-Control-Allow-Private-Network', 'true')
  })
  app.options('*', async (_request, reply) => reply.code(204).send())
  app.get('/health', async () => ({ service: 'durable-lab', version: 1 }))
  app.get('/api/state', async () => store.list())
  app.post('/api/runs', async (request, reply) => {
    const result = store.start(body(startSchema, request.body))
    return reply.code(result.reused ? 200 : 201).send(result)
  })
  app.post('/api/claim', async (request) => ({ claim: store.claim(body(workerSchema, request.body).worker) }))
  app.post('/api/ack', async (request) => {
    const input = body(acknowledgmentSchema, request.body)
    const result = store.acknowledge(input.id, input.token, input.outcome)
    if (result === 'conflict') throw new HttpError(409, 'Expired, cancelled, stale, or conflicting lease result. It was not applied.')
    return { result }
  })
  app.post<{ Params: { id: string } }>('/api/runs/:id/cancel', async (request) => store.cancel(body(idSchema, request.params.id)))
  app.delete<{ Params: { id: string } }>('/api/runs/:id', async (request) => {
    store.delete(body(idSchema, request.params.id))
    return { deleted: true }
  })
  try {
    const url = await app.listen({ host: '127.0.0.1', port: options.port ?? 8789 })
    return { app, url, close: () => app.close() }
  } catch (error) { await app.close(); throw error }
}
