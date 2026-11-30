import { LEASE_MS, workflows, terminal, type Run, type Event, type Start, type Claim } from './model.ts'

function record(run: Run, now: number, type: Event['type'], message: string) {
  run.updatedAt = now
  run.events.push({ seq: run.events.length + 1, at: now, type, step: workflows[run.workflow].steps[run.stepIndex]?.key ?? null, attempt: run.attempt, message })
}
function clearLease(run: Run) { run.token = null; run.worker = null; run.leaseUntil = null }
function activate(run: Run, now: number) {
  run.attempt = 0
  run.wakeAt = null
  const step = workflows[run.workflow].steps[run.stepIndex]
  if (!step) { run.status = 'completed'; record(run, now, 'completed', 'All steps committed. Workflow complete.'); return }
  if (step.kind === 'timer') {
    run.status = 'waiting'
    run.wakeAt = now + step.delayMs
    record(run, now, 'timer-set', `${step.label}: deadline persisted for ${step.delayMs} ms from now.`)
  } else {
    run.status = 'queued'
    record(run, now, 'ready', `${step.label} is ready for a worker.`)
  }
}
function retryOrFail(run: Run, now: number) {
  clearLease(run)
  const step = workflows[run.workflow].steps[run.stepIndex]
  if (!step || step.kind !== 'task') throw new Error('Only an active task can retry.')
  if (run.attempt >= step.maxAttempts) {
    run.status = 'failed'; run.wakeAt = null
    record(run, now, 'failed', `Attempt budget exhausted (${step.maxAttempts}). No more work will be dispatched.`)
  } else {
    const delay = step.backoffMs * 2 ** (run.attempt - 1)
    run.status = 'waiting'; run.wakeAt = now + delay
    record(run, now, 'retry', `Retry deadline persisted: exponential backoff of ${delay} ms.`)
  }
}
export function createRun(id: string, input: Start, now: number): Run {
  const run: Run = {
    id, ...input, status: 'queued', stepIndex: 0, attempt: 0, createdAt: now, updatedAt: now,
    wakeAt: null, token: null, worker: null, leaseUntil: null, events: [], receipts: [],
  }
  record(run, now, 'received', 'Workflow accepted with a unique idempotency key.')
  activate(run, now)
  return run
}
export function advance(run: Run, now: number) {
  if (terminal(run)) return
  if (run.status === 'running' && run.leaseUntil !== null && run.leaseUntil <= now) {
    record(run, now, 'lease-expired', `${run.worker}'s lease expired. Its old token can no longer commit.`)
    retryOrFail(run, now)
  }
  if (run.status === 'waiting' && run.wakeAt !== null && run.wakeAt <= now) {
    run.wakeAt = null
    if (workflows[run.workflow].steps[run.stepIndex]?.kind === 'timer') {
      record(run, now, 'timer-fired', 'Persisted timer is due. Resuming the workflow.')
      run.stepIndex++
      activate(run, now)
    } else {
      run.status = 'queued'
      record(run, now, 'ready', 'Backoff elapsed. Ready for another attempt.')
    }
  }
}
export function claim(run: Run, worker: string, token: string, now: number): Claim | null {
  advance(run, now)
  const step = workflows[run.workflow].steps[run.stepIndex]
  if (run.status !== 'queued' || !step || step.kind !== 'task') return null
  run.attempt++
  run.status = 'running'; run.worker = worker; run.token = token; run.leaseUntil = now + LEASE_MS
  record(run, now, 'claimed', `${worker} acquired attempt ${run.attempt}; the lease expires in ${LEASE_MS} ms.`)
  return {
    runId: run.id, token, worker, step: step.key, attempt: run.attempt, expiresAt: run.leaseUntil, workMs: step.workMs,
    willFail: run.stepIndex === 1 && (run.fault === 'permanent' || (run.fault === 'transient' && run.attempt < 3)),
  }
}
export function acknowledge(run: Run, token: string, outcome: 'ok' | 'error', now: number): 'accepted' | 'duplicate' | 'conflict' {
  advance(run, now)
  const receipt = run.receipts.find((r) => r.token === token)
  if (receipt) return receipt.outcome === outcome ? 'duplicate' : 'conflict'
  if (run.status !== 'running' || run.token !== token) return 'conflict'
  run.receipts.push({ token, outcome })
  clearLease(run)
  if (outcome === 'error') {
    record(run, now, 'failed', 'Synthetic task reported a failure. No external service was called.')
    retryOrFail(run, now)
  } else {
    record(run, now, 'succeeded', 'Task result and acknowledgment receipt committed together.')
    run.stepIndex++
    activate(run, now)
  }
  return 'accepted'
}
export function cancel(run: Run, now: number) {
  if (terminal(run)) return
  clearLease(run); run.wakeAt = null; run.status = 'cancelled'
  record(run, now, 'cancelled', 'Cancelled by the operator. Outstanding lease tokens are fenced out.')
}
