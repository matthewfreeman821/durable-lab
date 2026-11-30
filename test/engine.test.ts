import { describe, expect, it } from 'vitest'
import { acknowledge, advance, cancel, claim, createRun } from '../shared/engine.ts'
import { LEASE_MS, runSchema } from '../shared/model.ts'
import { initialSimulation, tickSimulation, toggleWorker } from '../shared/simulation.ts'

const fresh = () => createRun('run-one', { key: 'key-one', workflow: 'packet', fault: 'none' }, 0)
describe('Durable transition semantics', () => {
  it('fences an expired worker and accepts only the replacement lease', () => {
    const run = fresh()
    const old = claim(run, 'A', 'old-token', 0)!
    advance(run, LEASE_MS)
    expect(run.status).toBe('waiting')
    expect(claim(run, 'B', 'too-early', LEASE_MS + 799)).toBeNull()
    const replacement = claim(run, 'B', 'new-token', LEASE_MS + 800)!
    expect(replacement.attempt).toBe(2)
    expect(acknowledge(run, old.token, 'ok', LEASE_MS + 900)).toBe('conflict')
    expect(run.stepIndex).toBe(0)
    expect(acknowledge(run, replacement.token, 'ok', LEASE_MS + 1000)).toBe('accepted')
    expect(run.stepIndex).toBe(1)
    expect(() => runSchema.parse(run)).not.toThrow()
  })

  it('makes repeated acknowledgments idempotent even after the next step starts', () => {
    const run = fresh()
    claim(run, 'A', 'first', 0)
    acknowledge(run, 'first', 'ok', 10)
    claim(run, 'B', 'second', 20)
    const events = run.events.length
    expect(acknowledge(run, 'first', 'ok', 30)).toBe('duplicate')
    expect(acknowledge(run, 'first', 'error', 30)).toBe('conflict')
    expect(run.events).toHaveLength(events)
    expect(run.token).toBe('second')
  })

  it('waits until the exact persisted timer deadline without leasing the timer', () => {
    const run = fresh()
    claim(run, 'A', 'one', 0); acknowledge(run, 'one', 'ok', 10)
    claim(run, 'A', 'two', 10); acknowledge(run, 'two', 'ok', 20)
    expect(run.wakeAt).toBe(1820)
    expect(claim(run, 'A', 'early', 1819)).toBeNull()
    expect(claim(run, 'A', 'due', 1820)?.step).toBe('deliver')
    expect(run.events.filter((e) => e.type === 'timer-fired')).toHaveLength(1)
  })

  it('bounds failure retries and includes worker loss in the attempt budget', () => {
    const run = fresh()
    claim(run, 'A', 'one', 0)
    acknowledge(run, 'one', 'error', 10)
    expect(run.wakeAt).toBe(810)
    claim(run, 'B', 'two', 810)
    acknowledge(run, 'two', 'error', 820)
    expect(run.wakeAt).toBe(2420)
    claim(run, 'C', 'three', 2420)
    advance(run, 2420 + LEASE_MS)
    expect(run.status).toBe('failed')
    expect(claim(run, 'D', 'four', 100000)).toBeNull()
    expect(run.attempt).toBe(3)
  })

  it('cancellation rejects a late result and never resumes a timer', () => {
    const run = fresh()
    claim(run, 'A', 'token', 0)
    cancel(run, 50)
    expect(acknowledge(run, 'token', 'ok', 60)).toBe('conflict')
    advance(run, 100000)
    expect(run.status).toBe('cancelled')
    expect(run.token).toBeNull()
    expect(() => runSchema.parse(run)).not.toThrow()
  })

  it('uses the same engine for deterministic browser recovery after a simulated crash', () => {
    let state = tickSimulation(initialSimulation(), 100)
    state = toggleWorker(state, 'worker-A')
    const paused = structuredClone(state)
    for (let i = 0; i < 30; i++) state = tickSimulation(state, 1000)
    let replay = paused
    for (let i = 0; i < 30; i++) replay = tickSimulation(replay, 1000)
    expect(state).toEqual(replay)
    expect(state.runs[0]!.status).toBe('completed')
    expect(state.runs[0]!.events.some((e) => e.type === 'lease-expired')).toBe(true)
    expect(state.runs[0]!.events.filter((e) => e.type === 'retry')).toHaveLength(3)
    expect(() => runSchema.parse(state.runs[0])).not.toThrow()
  })
})
