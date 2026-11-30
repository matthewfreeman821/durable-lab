import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../server/store.ts'
import { LEASE_MS, MAX_RUNS } from '../shared/model.ts'

let directory: string
let store: Store
let clock: number
const start = { key: 'request-one', workflow: 'packet', fault: 'none' } as const
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'durable-lab-test-'))
  clock = 10000
  store = new Store(join(directory, 'engine.sqlite'), () => clock)
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

describe('Transactional SQLite execution', () => {
  it('preserves an in-flight lease through restart, then recovers it without accepting the old result', () => {
    const id = store.start(start).run.id
    const old = store.claim('A')!
    store.close()
    store = new Store(join(directory, 'engine.sqlite'), () => clock)
    expect(store.claim('B')).toBeNull()
    clock += LEASE_MS
    expect(store.list().runs[0]!.status).toBe('waiting')
    clock += 800
    const next = store.claim('B')!
    expect(next.runId).toBe(id)
    expect(store.acknowledge(id, old.token, 'ok')).toBe('conflict')
    expect(store.acknowledge(id, next.token, 'ok')).toBe('accepted')
    expect(store.list().runs[0]!.stepIndex).toBe(1)
  })

  it('preserves a timer and completed steps through restart without re-running them', () => {
    const id = store.start(start).run.id
    for (let i = 0; i < 2; i++) store.acknowledge(id, store.claim('A')!.token, 'ok')
    const due = store.list().runs[0]!.wakeAt!
    store.close()
    store = new Store(join(directory, 'engine.sqlite'), () => clock)
    clock = due - 1
    expect(store.claim('B')).toBeNull()
    clock = due
    const final = store.claim('B')!
    expect(final.step).toBe('deliver')
    store.acknowledge(id, final.token, 'ok')
    const run = store.list().runs[0]!
    expect(run.status).toBe('completed')
    expect(run.events.filter((e) => e.type === 'succeeded')).toHaveLength(3)
  })

  it('allows only one claim across two independent database connections', () => {
    store.start(start)
    const other = new Store(join(directory, 'engine.sqlite'), () => clock)
    try {
      expect(store.claim('A')).not.toBeNull()
      expect(other.claim('B')).toBeNull()
      expect(other.list().runs[0]!.worker).toBe('A')
    } finally { other.close() }
  })

  it('deduplicates submissions and acknowledgments durably and rejects key conflicts', () => {
    const id = store.start(start).run.id
    const lease = store.claim('A')!
    store.acknowledge(id, lease.token, 'ok')
    store.close()
    store = new Store(join(directory, 'engine.sqlite'), () => clock)
    expect(store.start(start)).toMatchObject({ reused: true, run: { id, stepIndex: 1 } })
    expect(store.acknowledge(id, lease.token, 'ok')).toBe('duplicate')
    expect(() => store.start({ ...start, fault: 'permanent' })).toThrow('different request')
    expect(store.list().runs).toHaveLength(1)
  })

  it('enforces the 100-run limit without eviction and refuses to delete active work', () => {
    const first = store.start(start).run.id
    for (let i = 1; i < MAX_RUNS; i++) store.start({ ...start, key: `key-${i}` })
    expect(store.list().runs).toHaveLength(100)
    expect(() => store.start({ ...start, key: 'overflow' })).toThrow('full')
    expect(() => store.delete(first)).toThrow('Cancel')
    store.cancel(first); store.delete(first)
    expect(store.start({ ...start, key: 'overflow' }).reused).toBe(false)
  })
})
