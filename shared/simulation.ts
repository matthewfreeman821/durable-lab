import { acknowledge, advance, claim, createRun, cancel } from './engine.ts'
import { type Run, type Claim, type Start } from './model.ts'

export type SimWorker = { id: string; online: boolean; task: { claim: Claim; due: number } | null }
export type Simulation = { now: number; sequence: number; runs: Run[]; workers: SimWorker[] }
export function initialSimulation(): Simulation {
  const state: Simulation = { now: 0, sequence: 0, runs: [], workers: [{ id: 'worker-A', online: true, task: null }, { id: 'worker-B', online: true, task: null }] }
  return launchSimulation(state, 'packet', 'transient')
}
export function launchSimulation(input: Simulation, workflow: Start['workflow'], fault: Start['fault']): Simulation {
  if (input.runs.length >= 20) throw new Error('The browser demo holds 20 runs. Reset the simulation to start over.')
  const state = structuredClone(input)
  const id = `sim-${++state.sequence}`
  state.runs.unshift(createRun(id, { key: id, workflow, fault }, state.now))
  return state
}
export function tickSimulation(input: Simulation, milliseconds: number): Simulation {
  if (!Number.isInteger(milliseconds) || milliseconds < 0 || milliseconds > 1000) throw new Error('Simulation ticks must be between 0 and 1000 ms.')
  const state = structuredClone(input)
  const target = state.now + milliseconds
  while (state.now < target) {
    state.now = Math.min(target, state.now + 100)
    for (const run of state.runs) advance(run, state.now)
    for (const worker of state.workers) {
      if (!worker.online) continue
      if (worker.task && worker.task.due <= state.now) {
        const task = worker.task
        const run = state.runs.find((r) => r.id === task.claim.runId)
        if (!run) throw new Error('A simulated worker lost its workflow.')
        acknowledge(run, task.claim.token, task.claim.willFail ? 'error' : 'ok', state.now)
        worker.task = null
      }
      if (!worker.task) {
        const ready = [...state.runs].reverse().find((r) => r.status === 'queued')
        if (ready) {
          const leased = claim(ready, worker.id, `lease-${++state.sequence}`, state.now)
          if (leased) worker.task = { claim: leased, due: state.now + leased.workMs }
        }
      }
    }
  }
  return state
}
export function toggleWorker(input: Simulation, id: string): Simulation {
  const state = structuredClone(input)
  const worker = state.workers.find((w) => w.id === id)
  if (!worker) throw new Error('Unknown simulated worker.')
  worker.online = !worker.online
  if (!worker.online) worker.task = null
  return state
}
export function cancelSimulation(input: Simulation, id: string): Simulation {
  const state = structuredClone(input)
  const run = state.runs.find((r) => r.id === id)
  if (!run) throw new Error('Unknown simulated workflow.')
  cancel(run, state.now)
  return state
}
