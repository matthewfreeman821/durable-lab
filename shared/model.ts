import { z } from 'zod'

export type Step = { key: string; label: string } & (
  { kind: 'task'; workMs: number; maxAttempts: number; backoffMs: number } |
  { kind: 'timer'; delayMs: number }
)
export const workflowIds = ['packet', 'release'] as const
export type WorkflowId = typeof workflowIds[number]
export const workflows: Record<WorkflowId, { name: string; description: string; steps: Step[] }> = {
  packet: {
    name: 'Document delivery',
    description: 'Validate a packet, assemble it, wait, and deliver a synthetic receipt.',
    steps: [
      { key: 'validate', label: 'Validate packet', kind: 'task', workMs: 500, maxAttempts: 3, backoffMs: 800 },
      { key: 'assemble', label: 'Assemble document', kind: 'task', workMs: 1600, maxAttempts: 3, backoffMs: 800 },
      { key: 'cooldown', label: 'Durable cooldown', kind: 'timer', delayMs: 1800 },
      { key: 'deliver', label: 'Deliver receipt', kind: 'task', workMs: 700, maxAttempts: 3, backoffMs: 800 },
    ],
  },
  release: {
    name: 'Release rehearsal',
    description: 'Inspect a fictional release, run synthetic checks, wait, and archive its result.',
    steps: [
      { key: 'inspect', label: 'Inspect manifest', kind: 'task', workMs: 600, maxAttempts: 3, backoffMs: 800 },
      { key: 'check', label: 'Run synthetic checks', kind: 'task', workMs: 1200, maxAttempts: 3, backoffMs: 800 },
      { key: 'hold', label: 'Durable hold', kind: 'timer', delayMs: 1500 },
      { key: 'archive', label: 'Archive result', kind: 'task', workMs: 900, maxAttempts: 3, backoffMs: 800 },
    ],
  },
}
export const LEASE_MS = 5000
export const MAX_RUNS = 100
export const idSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/)
export const faultSchema = z.enum(['none', 'transient', 'permanent'])
export const startSchema = z.object({ key: idSchema, workflow: z.enum(workflowIds), fault: faultSchema }).strict()
export type Start = z.infer<typeof startSchema>
export const outcomeSchema = z.enum(['ok', 'error'])
const time = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const eventSchema = z.object({
  seq: z.number().int().positive(), at: time,
  type: z.enum(['received', 'ready', 'claimed', 'retry', 'timer-set', 'timer-fired', 'succeeded', 'failed', 'lease-expired', 'completed', 'cancelled']),
  step: z.string().max(64).nullable(), attempt: z.number().int().min(0).max(3),
  message: z.string().max(240),
}).strict()
export const runSchema = z.object({
  id: idSchema, key: idSchema, workflow: z.enum(workflowIds), fault: faultSchema,
  status: z.enum(['queued', 'running', 'waiting', 'completed', 'failed', 'cancelled']),
  stepIndex: z.number().int().min(0).max(4), attempt: z.number().int().min(0).max(3),
  createdAt: time, updatedAt: time, wakeAt: time.nullable(),
  token: idSchema.nullable(), worker: idSchema.nullable(), leaseUntil: time.nullable(),
  events: z.array(eventSchema).min(1).max(128),
  receipts: z.array(z.object({ token: idSchema, outcome: outcomeSchema }).strict()).max(12),
}).strict().superRefine((run, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: 'custom', message })
  const leased = run.token !== null && run.worker !== null && run.leaseUntil !== null
  if (run.status === 'running' ? !leased : run.token !== null || run.worker !== null || run.leaseUntil !== null) issue('Lease fields must agree with running status.')
  if ((run.status === 'waiting') !== (run.wakeAt !== null)) issue('Waiting status requires a persisted deadline.')
  if (run.status === 'completed' ? run.stepIndex !== 4 : run.stepIndex >= 4) issue('Workflow position and status disagree.')
  if (run.status === 'running' && workflows[run.workflow].steps[run.stepIndex]?.kind !== 'task') issue('Only tasks may hold a lease.')
  if (run.updatedAt < run.createdAt) issue('Run time moved backwards.')
  if (new Set(run.receipts.map((r) => r.token)).size !== run.receipts.length) issue('Acknowledgment receipts must be unique.')
  for (const [index, event] of run.events.entries()) {
    if (event.seq !== index + 1 || event.at < (run.events[index - 1]?.at ?? run.createdAt) || event.at > run.updatedAt) issue('Event sequence or timing is inconsistent.')
  }
})
export type Run = z.infer<typeof runSchema>
export type Event = Run['events'][number]
export const claimSchema = z.object({
  runId: idSchema, token: idSchema, worker: idSchema, step: z.string().max(64),
  attempt: z.number().int().min(1).max(3), expiresAt: time, workMs: z.number().int().positive().max(2000), willFail: z.boolean(),
}).strict()
export type Claim = z.infer<typeof claimSchema>
export const stateSchema = z.object({ version: z.literal(1), now: time, runs: z.array(runSchema).max(MAX_RUNS) }).strict()
export type EngineState = z.infer<typeof stateSchema>
export const terminal = (run: Run) => ['completed', 'failed', 'cancelled'].includes(run.status)
