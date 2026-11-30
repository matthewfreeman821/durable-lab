import { useEffect, useReducer, useRef, useState } from 'react'
import { workflows, workflowIds, runSchema, stateSchema, terminal, LEASE_MS, type EngineState, type Run, type Start } from '../shared/model'
import { initialSimulation, launchSimulation, tickSimulation, toggleWorker, cancelSimulation, type Simulation } from '../shared/simulation'
import { fetchJson, localOrigin } from '../shared/http'
import './App.css'

type Action = { type: 'tick'; ms: number } | { type: 'launch'; workflow: Start['workflow']; fault: Start['fault'] } |
  { type: 'worker' | 'cancel'; id: string } | { type: 'reset' }
function reducer(state: Simulation, action: Action): Simulation {
  switch (action.type) {
    case 'tick': return tickSimulation(state, action.ms)
    case 'launch': return launchSimulation(state, action.workflow, action.fault)
    case 'worker': return toggleWorker(state, action.id)
    case 'cancel': return cancelSimulation(state, action.id)
    case 'reset': return initialSimulation()
  }
}
const seconds = (ms: number) => `${(Math.max(0, ms) / 1000).toFixed(1)}s`
const message = (reason: unknown) => reason instanceof Error ? reason.message : String(reason)
function stepStatus(run: Run, index: number) {
  if (index < run.stepIndex) return 'committed'
  if (index > run.stepIndex) return 'not reached'
  return run.status
}

export default function App() {
  const [sim, dispatch] = useReducer(reducer, undefined, initialSimulation)
  const [mode, setMode] = useState<'simulation' | 'local'>('simulation')
  const [playing, setPlaying] = useState(false)
  const [workflow, setWorkflow] = useState<Start['workflow']>('packet')
  const [fault, setFault] = useState<Start['fault']>('transient')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [focusedStep, setFocusedStep] = useState<number | null>(null)
  const [remote, setRemote] = useState<EngineState>({ version: 1, now: 0, runs: [] })
  const [address, setAddress] = useState('http://127.0.0.1:8789')
  const [endpoint, setEndpoint] = useState<string | null>(null)
  const [connection, setConnection] = useState('Disconnected')
  const [error, setError] = useState('')
  const [connectionError, setConnectionError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const connecting = useRef<AbortController | null>(null)
  const runs = mode === 'simulation' ? sim.runs : remote.runs
  const now = mode === 'simulation' ? sim.now : remote.now
  const run = runs.find((r) => r.id === selectedId) ?? runs[0]
  const definition = run ? workflows[run.workflow] : null
  const stepIndex = focusedStep ?? Math.min(run?.stepIndex ?? 0, 3)
  const step = definition?.steps[stepIndex]
  const leaseRemaining = run?.leaseUntil === null || !run ? 0 : Math.max(0, run.leaseUntil - now)
  const allEvents = runs.flatMap((r) => r.events)
  const active = runs.filter((r) => r.status === 'running')

  useEffect(() => {
    if (!playing || mode !== 'simulation') return
    const timer = setInterval(() => dispatch({ type: 'tick', ms: 100 }), 100)
    return () => clearInterval(timer)
  }, [playing, mode])
  useEffect(() => {
    const pause = () => { if (document.hidden) setPlaying(false) }
    document.addEventListener('visibilitychange', pause)
    return () => { document.removeEventListener('visibilitychange', pause); connecting.current?.abort() }
  }, [])
  useEffect(() => {
    if (!endpoint || mode !== 'local') return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const data = stateSchema.parse(await fetchJson(`${endpoint}/api/state`, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]) }))
        if (controller.signal.aborted) return
        setRemote(data); setConnection('Connected'); setConnectionError('')
      } catch (reason) {
        if (controller.signal.aborted) return
        setConnection('Connection lost')
        setConnectionError(`${message(reason)} Showing the last snapshot. Retrying every second; check your server and browser local-network permission.`)
      } finally { if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 1000) }
    }
    void poll()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [endpoint, mode])

  function source(next: 'simulation' | 'local') {
    setMode(next); setPlaying(false); setSelectedId(null); setFocusedStep(null); setError(''); setConnectionError(''); setNotice('')
  }
  async function connect() {
    const controller = new AbortController()
    connecting.current = controller
    setBusy(true); setError(''); setConnectionError('')
    try {
      const url = localOrigin(address)
      const health = await fetchJson(`${url}/health`, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]) })
      if (!health || typeof health !== 'object' || !('service' in health) || health.service !== 'durable-lab' || !('version' in health) || health.version !== 1) throw new Error('This is not a compatible DurableLab engine.')
      if (!controller.signal.aborted) { setEndpoint(url); setConnection('Connected'); setRemote({ version: 1, now: 0, runs: [] }) }
    } catch (reason) { if (!controller.signal.aborted) setError(message(reason)) }
    finally { setBusy(false); connecting.current = null }
  }
  async function mutate(path: string, body: unknown, method = 'POST') {
    if (!endpoint) throw new Error('Connect the local engine first.')
    return fetchJson(`${endpoint}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  }
  async function launch() {
    setError(''); setNotice(''); setFocusedStep(null)
    if (mode === 'simulation') {
      if (sim.runs.length >= 20) { setError('The browser demo holds 20 runs. Reset the simulation to start over.'); return }
      dispatch({ type: 'launch', workflow, fault }); setSelectedId(null); setPlaying(true)
      return
    }
    setBusy(true)
    try {
      const result = await mutate('/api/runs', { key: crypto.randomUUID(), workflow, fault })
      if (!result || typeof result !== 'object' || !('run' in result)) throw new Error('Engine returned an invalid workflow response.')
      const created = runSchema.parse(result.run)
      setRemote((value) => ({ ...value, runs: [created, ...value.runs.filter((r) => r.id !== created.id)] }))
      setSelectedId(created.id)
      setNotice('Workflow persisted. A local worker will claim its first task.')
    } catch (reason) { setError(message(reason)) } finally { setBusy(false) }
  }
  async function actOnRun(action: 'cancel' | 'delete') {
    if (!run || !window.confirm(`${action === 'cancel' ? 'Cancel' : 'Permanently delete'} this ${mode === 'simulation' ? 'simulated' : 'local'} workflow?`)) return
    setError(''); setBusy(true)
    try {
      if (mode === 'simulation') dispatch({ type: 'cancel', id: run.id })
      else {
        await mutate(`/api/runs/${run.id}${action === 'cancel' ? '/cancel' : ''}`, {}, action === 'delete' ? 'DELETE' : 'POST')
        if (action === 'delete') setRemote((value) => ({ ...value, runs: value.runs.filter((r) => r.id !== run.id) }))
      }
      setNotice(action === 'cancel' ? 'Cancelled. An outstanding task may still execute, but its result cannot commit.' : 'Workflow and its idempotency history deleted.')
    } catch (reason) { setError(message(reason)) } finally { setBusy(false) }
  }
  function exportEvidence() {
    if (!run) return
    const evidence = { version: 1, source: mode === 'simulation' ? 'browser-simulation-not-persisted' : 'local-sqlite-engine', id: run.id, workflow: run.workflow, fault: run.fault, status: run.status, events: run.events, guarantee: 'At-least-once attempts; fenced and idempotent state transitions. Not exactly-once external effects.' }
    const url = URL.createObjectURL(new Blob([JSON.stringify(evidence, null, 2)], { type: 'application/json' }))
    const link = document.createElement('a')
    link.href = url; link.download = `${run.id}-evidence.json`; link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    setNotice('Event evidence exported with its source labeled. Lease tokens and idempotency keys were omitted.')
  }
  return (
    <div className="shell">
      <aside className="rail">
        <a className="brand" href="./"><span className="brand-mark" aria-hidden="true">D<span>+</span></span><span>DURABLE<span className="brand-light">LAB</span><small>THE WORKFLOW ENGINEERING LAB</small></span></a>
        <span className="rail-label">CONTROL PLANE</span>
        <nav className="source-tabs" aria-label="Execution source">
          <button disabled={busy} className={mode === 'simulation' ? 'selected' : ''} aria-pressed={mode === 'simulation'} onClick={() => source('simulation')}><span>01</span> Browser simulator <b>DEMO</b></button>
          <button disabled={busy} className={mode === 'local' ? 'selected' : ''} aria-pressed={mode === 'local'} onClick={() => source('local')}><span>02</span> Local SQLite engine</button>
        </nav>
        <section className="launch-panel" aria-labelledby="launch-title">
          <span className="rail-label">DISPATCH A WORKFLOW</span><h2 id="launch-title">Make work happen.</h2>
          <label htmlFor="workflow">Workflow template</label>
          <select id="workflow" value={workflow} onChange={(e) => setWorkflow(e.target.value === 'packet' ? 'packet' : 'release')}>
            {workflowIds.map((id) => <option key={id} value={id}>{workflows[id].name}</option>)}
          </select>
          <p>{workflows[workflow].description}</p>
          <label htmlFor="fault">Fault policy / second task</label>
          <select id="fault" value={fault} onChange={(e) => setFault(e.target.value === 'transient' ? 'transient' : e.target.value === 'permanent' ? 'permanent' : 'none')}>
            <option value="none">No injected failures</option><option value="transient">Fail twice, then recover</option><option value="permanent">Always fail / exhaust retries</option>
          </select>
          <button className="primary launch" disabled={busy || (mode === 'local' && !endpoint)} onClick={() => void launch()}>+ Launch workflow</button>
        </section>
        {mode === 'local' && <section className="local-setup">
          <span className="rail-label">LOOPBACK CONNECTION</span>
          <form onSubmit={(e) => { e.preventDefault(); void connect() }}>
            <label htmlFor="address">Engine origin</label><input id="address" value={address} onChange={(e) => setAddress(e.target.value)} disabled={!!endpoint || busy} />
            {endpoint ? <button type="button" onClick={() => { setEndpoint(null); setConnection('Disconnected'); setRemote({ version: 1, now: 0, runs: [] }); setError(''); setConnectionError('') }}>Disconnect</button> : <button disabled={busy}>{busy ? 'Connecting...' : 'Connect locally'}</button>}
          </form><p className="connection"><i className={connection === 'Connected' ? 'green' : ''} />{connection}</p>
        </section>}
        <div className="rail-bottom"><span className="free-icon" aria-hidden="true">0</span><div><strong>No infrastructure bill.</strong><p>No paid APIs. No cloud worker.<br />Your machine is enough.</p></div></div>
        <a className="repo-link" href="https://github.com/matthewfreeman821/durable-lab">Source & documentation &#8599;</a>
      </aside>
      <main>
        <header className="masthead"><span>ENGINEERING / RELIABILITY / RECOVERY</span><span className={`mode-badge ${mode}`}>{mode === 'simulation' ? 'BROWSER SIMULATION' : 'LOCAL SQLITE ENGINE'}</span></header>
        <section className="hero"><div><span className="eyebrow">PERSIST THE INTENT. RECOVER THE WORK.</span><h1>Work survives.<br /><span>Workers don't have to.</span></h1><p>A small workflow engine with a very deliberate memory.<br />Stop a worker. Miss an acknowledgment. Watch the system recover.</p></div><div className="hero-stamp" aria-hidden="true"><span>AT LEAST</span><strong>ONCE.</strong><small>HONEST GUARANTEES</small></div></section>
        <div className="source-note"><i aria-hidden="true" />{mode === 'simulation' ? <p><strong>A simulator, not a hosted backend.</strong> Virtual time and in-memory workers share the real engine's transition logic. Reloading clears the demo.</p> : <p><strong>Real local persistence.</strong> SQLite holds workflow state, deadlines, and acknowledgment receipts. Polling once per second; the hosted page never stores your database.</p>}</div>
        {(error || connectionError) && <div role="alert" className="alert">{error || connectionError}</div>}
        {notice && <div role="status" className="notice">{notice}</div>}
        <section className="stats" aria-label="Engine totals">
          <div><span>Workflow runs</span><strong>{runs.length.toString().padStart(2, '0')}</strong><small>{runs.filter((r) => r.status === 'completed').length} completed</small></div>
          <div><span>Active leases</span><strong>{active.length.toString().padStart(2, '0')}</strong><small>{LEASE_MS / 1000}s expiry / fenced tokens</small></div>
          <div><span>Expired leases</span><strong>{allEvents.filter((e) => e.type === 'lease-expired').length.toString().padStart(2, '0')}</strong><small>Retried within attempt budget</small></div>
          <div><span>Committed tasks</span><strong>{allEvents.filter((e) => e.type === 'succeeded').length.toString().padStart(2, '0')}</strong><small>Durable in local-engine mode</small></div>
        </section>
        <section className="runtime" aria-labelledby="runtime-title">
          <div className="section-heading"><div><span className="eyebrow">THE EXECUTION LAYER</span><h2 id="runtime-title">{mode === 'simulation' ? 'Two workers. One shared queue.' : 'Workers are separate processes.'}</h2></div>{mode === 'simulation' && <span className="clock">T + {seconds(sim.now)}</span>}</div>
          {mode === 'simulation' ? <>
            <div className="clock-controls"><button className="primary" onClick={() => setPlaying(!playing)}>{playing ? 'Pause clock' : 'Resume clock'}</button><button disabled={playing} onClick={() => dispatch({ type: 'tick', ms: 1000 })}>Advance 1s</button><button className="quiet" onClick={() => { if (window.confirm('Reset all simulated workflows? Local SQLite data is not affected.')) { dispatch({ type: 'reset' }); setSelectedId(null); setFocusedStep(null); setPlaying(false); setError(''); setNotice('') } }}>Reset demo</button><span>Stop a busy worker to test lease recovery.</span></div>
            <div className="workers">{sim.workers.map((worker) => <article className={`worker ${worker.online ? '' : 'offline'}`} key={worker.id}><div className="worker-icon" aria-hidden="true">W</div><div><h3>{worker.id}</h3><p>{!worker.online ? 'Stopped / no more acknowledgments' : worker.task ? `${worker.task.claim.step} / attempt ${worker.task.claim.attempt}` : 'Online / polling the queue'}</p></div><button onClick={() => dispatch({ type: 'worker', id: worker.id })}>{worker.online ? 'Stop' : 'Start'} {worker.id}</button></article>)}</div>
          </> : <div className="local-instructions"><div><span>TERMINAL 1 / ENGINE</span><code>pnpm server</code></div><div><span>TERMINAL 2 / WORKER</span><code>pnpm worker</code></div><p>Stop a worker with Ctrl+C; start another to recover expired work. Stop and restart the server to test SQLite recovery. These buttons never control your OS processes.</p></div>}
        </section>
        <div className="execution-grid" id="execution">
          <section className="panel run-panel" aria-labelledby="runs-title"><div className="section-heading"><div><span className="eyebrow">PERSISTED INTENT</span><h2 id="runs-title">Workflow runs <small>{runs.length}</small></h2></div></div>
            <div className="run-list">{runs.map((item) => <button className={`run-card ${run?.id === item.id ? 'active' : ''}`} key={item.id} aria-pressed={run?.id === item.id} onClick={() => { setSelectedId(item.id); setFocusedStep(null) }}><span className={`status ${item.status}`}>{item.status}</span><strong>{workflows[item.workflow].name}</strong><small>{item.id.slice(0, 18)}</small><div className="mini-track">{workflows[item.workflow].steps.map((s, i) => <i key={s.key} className={stepStatus(item, i)} />)}</div><span className="run-meta">{Math.min(item.stepIndex, 4)}/4 steps committed <b>{seconds((terminal(item) ? item.updatedAt : now) - item.createdAt)}</b></span></button>)}{runs.length === 0 && <p className="empty">Connect your local engine, launch a workflow, and start a worker.</p>}</div>
          </section>
          <section className="panel execution-panel" aria-labelledby="execution-title">
            <div className="section-heading"><div><span className="eyebrow">STEP-BY-STEP EXECUTION</span><h2 id="execution-title">{definition?.name ?? 'Ready when you are.'}</h2></div>{run && <span className={`status ${run.status}`}>{run.status}</span>}</div>
            {run && definition ? <>
              <div className="run-toolbar"><span>{run.id}</span><button className="quiet" onClick={exportEvidence}>Export evidence &#8599;</button>{!terminal(run) && <button className="danger" disabled={busy} onClick={() => void actOnRun('cancel')}>Cancel run</button>}{mode === 'local' && terminal(run) && <button className="danger" disabled={busy} onClick={() => void actOnRun('delete')}>Delete run</button>}</div>
              <div className="flow" aria-label="Workflow steps">{definition.steps.map((item, i) => <button key={item.key} className={`flow-step ${stepStatus(run, i)} ${stepIndex === i ? 'focused' : ''}`} aria-label={`${item.label}, ${stepStatus(run, i)}`} aria-pressed={stepIndex === i} onClick={() => setFocusedStep(i)}><span className="step-index">{String(i + 1).padStart(2, '0')}</span><strong>{item.label}</strong><small>{item.kind === 'timer' ? 'DURABLE TIMER' : 'WORKER TASK'}</small><span className="step-state">{stepStatus(run, i)}</span></button>)}</div>
              {run.status === 'running' && <div className="lease-strip"><div><strong>{run.worker} owns the current lease</strong><span>{seconds(leaseRemaining)} remaining</span></div><div className="lease-meter"><i style={{ width: `${leaseRemaining / LEASE_MS * 100}%` }} /></div><p>An expired token cannot commit, even if its worker comes back.</p></div>}
              {run.status === 'waiting' && <div className="waiting-strip"><strong>{definition.steps[run.stepIndex]?.kind === 'timer' ? 'A timer, not a sleeping worker.' : 'Backing off, not giving up.'}</strong><span>Eligible in {seconds((run.wakeAt ?? now) - now)}. The deadline {mode === 'local' ? 'is stored in SQLite' : 'is simulated in browser memory'}.</span></div>}
              {step && <div className="contract"><div><span className="eyebrow">SELECTED STEP / CONTRACT</span><h3>{step.label}</h3><p>{step.kind === 'timer' ? 'No worker holds this step. A persisted deadline makes it resumable after a server restart.' : 'Each attempt needs an exclusive, time-bounded lease. Failed or lost attempts consume the same retry budget.'}</p></div><dl>{step.kind === 'timer' ? <div><dt>Delay</dt><dd>{seconds(step.delayMs)}</dd></div> : <><div><dt>Attempt limit</dt><dd>{step.maxAttempts}</dd></div><div><dt>Backoff</dt><dd>{seconds(step.backoffMs)} / 2x</dd></div><div><dt>Work</dt><dd>Synthetic / {seconds(step.workMs)}</dd></div></>}</dl></div>}
            </> : <div className="empty-execution"><span aria-hidden="true">[ &gt;_ ]</span><p>No local workflow selected. Your database stays on your machine.</p></div>}
          </section>
        </div>
        <section className="panel journal" id="history" aria-labelledby="history-title"><div className="section-heading"><div><span className="eyebrow">THE RECEIPTS, NOT THE PROMISES</span><h2 id="history-title">Execution journal</h2></div><span className="journal-count">{run?.events.length ?? 0} recorded transitions</span></div><div className="journal-rows">
          {run && [...run.events].reverse().map((event) => <div className={`event ${event.type}`} key={event.seq}><span className="event-seq">{String(event.seq).padStart(2, '0')}</span><time>+{seconds(event.at - run.createdAt)}</time><span className="event-type">{event.type}</span><p>{event.message}</p></div>)}
          {!run && <p className="empty">Events appear here after a workflow is accepted.</p>}
        </div></section>
        <section className="guarantees" id="guarantees"><article><span>01 / PERSISTENCE</span><h3>State is the checkpoint.</h3><p>Local mode commits transitions and acknowledgment receipts atomically in SQLite. Browser mode is intentionally ephemeral.</p></article><article><span>02 / DELIVERY</span><h3>At least once. Not magic.</h3><p>After a crash, an attempt may execute again. A fencing token protects state; external side effects still need their own idempotency.</p></article><article><span>03 / BOUNDARIES</span><h3>A lab with honest limits.</h3><p>Two fixed, synthetic workflows. Three attempts per task. No arbitrary code, paid service, or production-grade orchestration claim.</p></article></section>
        <footer><span>DURABLELAB / BUILT TO EXPLAIN THE FAILURE PATH.</span><span>Static demo. Local engine. Zero paid services.</span></footer>
      </main>
    </div>
  )
}
