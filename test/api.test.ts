import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createServer } from '../server/api.ts'
import { workOnce } from '../worker/worker.ts'

let server: Awaited<ReturnType<typeof createServer>>
beforeEach(async () => { server = await createServer({ database: ':memory:', port: 0 }) })
afterEach(async () => { await server.close() })
const post = (url: string, payload: unknown) => server.app.inject({ method: 'POST', url, headers: { 'Content-Type': 'application/json' }, payload: JSON.stringify(payload) })

describe('Loopback engine and actual worker protocol', () => {
  it('runs a synthetic task through the HTTP worker and leaves a persisted result', async () => {
    await post('/api/runs', { key: 'http-test', workflow: 'packet', fault: 'none' })
    expect(await workOnce(server.url, 'http-worker', new AbortController().signal)).toBe(true)
    const response = await server.app.inject('/api/state')
    expect(response.json().runs[0]).toMatchObject({ stepIndex: 1, status: 'queued' })
    expect(response.json().runs[0].receipts).toHaveLength(1)
  })
  it('surfaces invalid requests, stale results and missing records with explicit status codes', async () => {
    expect((await post('/api/runs', { arbitrary: true })).statusCode).toBe(400)
    expect((await post('/api/runs', { key: 'too-large', padding: 'x'.repeat(16384) })).statusCode).toBe(413)
    const run = (await post('/api/runs', { key: 'valid', workflow: 'packet', fault: 'none' })).json().run
    expect((await post('/api/ack', { id: run.id, token: 'stale', outcome: 'ok' })).statusCode).toBe(409)
    expect((await post('/api/runs/missing/cancel', {})).statusCode).toBe(404)
    expect((await server.app.inject({ method: 'DELETE', url: `/api/runs/${run.id}` })).statusCode).toBe(409)
  })
  it('rejects foreign browser origins and Host headers but allows the approved dashboard', async () => {
    expect((await server.app.inject({ url: '/health', headers: { origin: 'https://foreign.example' } })).statusCode).toBe(403)
    expect((await server.app.inject({ url: '/health', headers: { host: 'foreign.example' } })).statusCode).toBe(403)
    const allowed = await server.app.inject({ method: 'OPTIONS', url: '/api/claim', headers: { origin: 'https://matthewfreeman821.github.io' } })
    expect(allowed.statusCode).toBe(204)
    expect(allowed.headers['access-control-allow-origin']).toBe('https://matthewfreeman821.github.io')
  })
})
