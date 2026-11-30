# DurableLab

**Work survives. Workers don't have to.**

A small workflow engineering lab with a real local SQLite engine and a clearly labeled browser simulator. Explore worker loss, fenced leases, bounded retries, durable timers, and idempotent acknowledgments.

[Interactive demo](https://matthewfreeman821.github.io/durable-lab/) | [Source](https://github.com/matthewfreeman821/durable-lab)

**No paid APIs, cloud workers, billing setup, or hosted database are required.** All jobs are synthetic. They sleep and return success/failure; they do not send messages, deploy releases, call models, or access your documents.

## Two modes, one transition model

| | Browser simulator | Local engine |
| --- | --- | --- |
| Storage | Tab memory; cleared on reload | SQLite on your computer |
| Clock | Virtual; pause or advance manually | Server wall clock |
| Workers | Simulated in the browser | Separate Node processes |
| Failure experiment | Stop a simulated worker | Stop a worker process with Ctrl+C |
| Hosting | Static GitHub Pages | Loopback HTTP only |

Both use [the same transition logic](shared/engine.ts). Browser behavior demonstrates that logic; it is **not evidence of browser disk durability**. The tests also exercise actual SQLite files, independent database connections, and the HTTP worker protocol.

## Quick start

Requirements: **Node.js 22.18+** and **pnpm 12.23.0**. Node 22 may print an experimental SQLite warning. No separate database installation is needed.

From the project directory:

```powershell
pnpm install --frozen-lockfile
pnpm dev
```

Open `http://localhost:5176`. Choose **Resume clock**, or **Advance 1s** while paused. Stop a busy simulated worker and let the other recover its lease. Try the permanent-failure policy to exhaust the three-attempt budget.

For real local execution, open two more terminals in the project directory:

```powershell
# Terminal 2
pnpm server
```

```powershell
# Terminal 3
pnpm worker
```

Choose **Local SQLite engine > Connect locally**, then launch a workflow. Start another worker in a fourth terminal to process multiple workflows concurrently. Each workflow's steps remain sequential.

Stop a busy worker with Ctrl+C. Its unacknowledged lease expires after five seconds and another worker can retry it after backoff. Restart the server against the same database to resume stored workflows rather than re-running completed steps.

### Local configuration

| Variable | Process | Default |
| --- | --- | --- |
| `PORT` | Server | `8789` |
| `DURABLE_DB` | Server | `data/durable.sqlite` |
| `DURABLE_URL` | Worker | `http://127.0.0.1:8789` |
| `WORKER_ID` | Worker | Generated process label |

Set variables in the terminal that launches that process. Worker labels are not authentication identities.

```powershell
$env:WORKER_ID = 'worker-B'
pnpm worker
```

## How recovery works

1. A submission's idempotency key identifies its configuration. An identical retry returns the original run; a conflicting request returns `409`.
2. A worker claims a ready task. SQLite atomically records its attempt number, unique lease token, owner, expiration, and event.
3. The worker executes outside the database transaction.
4. Acknowledgment is accepted only for the current, unexpired token. Result, next workflow state, and acknowledgment receipt commit together.
5. Repeating an accepted acknowledgment has no additional effect, even after the next step starts. A conflicting result is rejected.
6. Worker loss expires the lease. A new attempt gets a new token. The former worker cannot later advance the workflow.
7. Timers and retry deadlines are stored timestamps, not sleeping worker processes. On the next worker claim or dashboard read, the engine reconciles elapsed deadlines.

All read-modify-write operations use `BEGIN IMMEDIATE` transactions, WAL mode, and SQLite `synchronous=FULL`. Claims are tested across two independent database connections. Durability still depends on the filesystem and hardware honoring writes; there is no replication.

**Delivery is at least once, not exactly once.** A worker may perform work and lose its acknowledgment. Fencing prevents a stale worker from committing engine state; it cannot undo or deduplicate an external side effect. This version intentionally has no external side effects. A real integration would need its own idempotency keys and a suitable outbox/inbox design.

## Deliberate limits

- Two fixed workflows: document delivery and release rehearsal, each with three synthetic tasks and one timer.
- Three attempts per task, including expired leases. Retry delays are 800 ms then 1,600 ms. The second task can succeed normally, fail its first two attempts, or always fail.
- Five-second leases; synthetic tasks take at most 1.6 seconds. There is no lease heartbeat or support for arbitrarily long activities.
- Deadlines are reconciled on requests, not guaranteed to fire at the exact scheduled millisecond. They will not fire early; an offline engine resumes them when it is next observed.
- At most **100 local runs**, with no automatic eviction, and **20 simulated runs**. Deleting a terminal run also deletes its idempotency history. Cancel before deleting active work.
- Request bodies are limited to **16 KiB**. Responses are bounded and validated in the dashboard.
- Cancellation fences results; it cannot physically stop a task already running in another process.
- Engine format version 1 has no migration or workflow-definition versioning system. Do not change existing definitions against a database containing old runs; back up the database and use a fresh database for incompatible changes.
- This is not a Temporal replacement: no arbitrary workflow code, DAG editor, signals, child workflows, distributed database, leader election, or production SLA.

## Local API

| Method | Route | Purpose |
| --- | --- | --- |
| GET | `/health` | Service name and format version |
| GET | `/api/state` | Reconcile deadlines and return bounded run state |
| POST | `/api/runs` | `{ "key": "request-1", "workflow": "packet", "fault": "none" }` |
| POST | `/api/claim` | `{ "worker": "worker-A" }`; returns a lease or `null` |
| POST | `/api/ack` | `{ "id": "...", "token": "...", "outcome": "ok" }` |
| POST | `/api/runs/:id/cancel` | Fence outstanding results and cancel |
| DELETE | `/api/runs/:id` | Delete a terminal workflow and its receipts |

Identifiers are 1-80 ASCII letters, digits, underscores, or hyphens. The [shared model](shared/model.ts) defines request and response contracts. Invalid requests return `400`, unknown runs `404`, stale/conflicting operations or capacity limits `409`, and oversized bodies `413`. Unexpected storage failures are logged and return `500`, not success-shaped fallback state.

## Trust and cost boundaries

The engine binds to `127.0.0.1`, validates Host headers, and allows browser origins only from `http://localhost:5176`, `http://127.0.0.1:5176`, and `https://matthewfreeman821.github.io`. It has **no authentication** and trusts local processes. Do not expose it to a network, forward its port, or use it with untrusted users.

Connecting the hosted demo to loopback may require browser local-network permission. If blocked, use the development dashboard on port 5176. No cloud proxy or paid service is needed.

Database and environment files are ignored by Git. Do not put secrets or private information in worker labels or idempotency keys. **Export evidence** labels its source and omits lease tokens and idempotency keys; it is an explanatory event report, not a database backup or an import format. Review reports before sharing.

The app includes no analytics, remote fonts, AI model integration, or external task execution. Public GitHub Pages and standard public-repository GitHub Actions host the static demo; no custom secrets or paid larger runners are needed.

## Verification and layout

```powershell
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

- [shared](shared): contracts, transitions, deterministic simulator, bounded HTTP reads.
- [server](server): transactional SQLite store and loopback API.
- [worker](worker): real HTTP polling worker and synthetic activities.
- [src](src): workflow dashboard, failure controls, step contracts, and journal.
- [test](test): stale-token rejection, exact deadlines, retry budgets, restart recovery, idempotency, capacity, independent connections, and HTTP worker tests.

For a Pages-style production preview, keep the same base path for both commands:

```powershell
$env:BASE_PATH = '/durable-lab/'
pnpm build
pnpm preview --host 127.0.0.1 --port 4176 --strictPort
```

Open `http://127.0.0.1:4176/durable-lab/`. The preview port is intentionally not on the local engine's origin allowlist. Use the development dashboard for local-engine interaction.

The [workflow](.github/workflows/ci.yml) verifies types, lint, tests, and build before deploying `main`. Enable GitHub Actions as the Pages source in the public repository. GitHub supplies short-lived workflow credentials; no credentials belong in source control.
