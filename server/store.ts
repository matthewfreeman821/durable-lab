import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { advance, acknowledge, cancel, claim, createRun } from '../shared/engine.ts'
import { MAX_RUNS, runSchema, terminal, type Run, type Start } from '../shared/model.ts'

export class HttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}
export class Store {
  private readonly db: DatabaseSync
  private readonly clock: () => number
  constructor(database: string, clock: () => number = Date.now) {
    this.clock = clock
    this.db = new DatabaseSync(database)
    this.db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, key TEXT UNIQUE NOT NULL, json TEXT NOT NULL)')
  }
  close() { if (this.db.isOpen) this.db.close() }
  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try { const result = operation(); this.db.exec('COMMIT'); return result }
    catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  private load(): Run[] {
    return this.db.prepare('SELECT json FROM runs ORDER BY rowid ASC').all().map((row) => runSchema.parse(JSON.parse(String(row.json))))
  }
  private save(run: Run) {
    const json = JSON.stringify(runSchema.parse(run))
    this.db.prepare('INSERT INTO runs VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET json=excluded.json').run(run.id, run.key, json)
  }
  private reconcile(): Run[] {
    const runs = this.load()
    for (const run of runs) {
      const count = run.events.length
      advance(run, Math.max(this.clock(), run.updatedAt))
      if (run.events.length !== count) this.save(run)
    }
    return runs
  }
  list() {
    return this.transaction(() => {
      const runs = this.reconcile().reverse()
      return { version: 1 as const, now: Math.max(this.clock(), ...runs.map((r) => r.updatedAt)), runs }
    })
  }
  start(input: Start) {
    return this.transaction(() => {
      const runs = this.load()
      const existing = runs.find((r) => r.key === input.key)
      if (existing) {
        if (existing.workflow !== input.workflow || existing.fault !== input.fault) throw new HttpError(409, 'Idempotency key already belongs to a different request.')
        return { run: existing, reused: true }
      }
      if (runs.length >= MAX_RUNS) throw new HttpError(409, 'Engine is full (100 workflows). Delete a terminal workflow to make room.')
      const run = createRun(randomUUID(), input, this.clock())
      this.save(run)
      return { run, reused: false }
    })
  }
  claim(worker: string) {
    return this.transaction(() => {
      const run = this.reconcile().find((r) => r.status === 'queued')
      if (!run) return null
      const leased = claim(run, worker, randomUUID(), Math.max(this.clock(), run.updatedAt))
      this.save(run)
      return leased
    })
  }
  acknowledge(id: string, token: string, outcome: 'ok' | 'error') {
    return this.transaction(() => {
      const run = this.load().find((r) => r.id === id)
      if (!run) throw new HttpError(404, 'Workflow not found.')
      const result = acknowledge(run, token, outcome, Math.max(this.clock(), run.updatedAt))
      this.save(run)
      return result
    })
  }
  cancel(id: string) {
    return this.transaction(() => {
      const run = this.load().find((r) => r.id === id)
      if (!run) throw new HttpError(404, 'Workflow not found.')
      cancel(run, Math.max(this.clock(), run.updatedAt))
      this.save(run)
      return run
    })
  }
  delete(id: string) {
    this.transaction(() => {
      const run = this.load().find((r) => r.id === id)
      if (!run) throw new HttpError(404, 'Workflow not found.')
      if (!terminal(run)) throw new HttpError(409, 'Cancel the workflow before deleting it.')
      this.db.prepare('DELETE FROM runs WHERE id = ?').run(id)
    })
  }
}
