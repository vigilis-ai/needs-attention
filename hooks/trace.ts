// /needs-attention trace: where this mod spends time in this session.
//
// The mod runs in Claude Code's hooks worker, so its own code never blocks the terminal. What can
// make a session feel slow is what Claude Code waits on: session.start before the session is
// ready, prompt.submit before every prompt goes out, the band's render before the prompt redraws,
// and the node child process each store call starts (one every 2 s per session for the poll).
// So every one of those is timed here, in memory only, from when this copy of the module loaded:
//   - a startup timeline: each step session.start takes, measured from the hook's start;
//   - per-operation stats: count, failures, average, p50, p95, max, total and the last few calls;
//   - the slowest calls (over SLOW_MS), newest first.
// Nothing is written to disk or sent anywhere; a hot reload starts it over.

export const SLOW_MS = 500
const SAMPLES = 200
const SLOW_KEPT = 30
const TIMELINE_KEPT = 60

// A monotonic clock where the worker has one; Date.now otherwise.
const perf: { now(): number } | undefined = (globalThis as any).performance
export const tick = (): number => (perf && typeof perf.now === 'function' ? perf.now() : Date.now())

export type OpStats = { count: number; failed: number; totalMs: number; maxMs: number; lastMs: number; lastAt: number; samples: number[] }
export type TimelineStep = { atMs: number; ms: number | null; step: string; detail?: string }
export type SlowCall = { at: number; op: string; ms: number; detail?: string }

export const moduleLoadedAt = Date.now()
const moduleLoadedTick = tick()

const ops = new Map<string, OpStats>()
const slow: SlowCall[] = []
let timeline: TimelineStep[] = []
let startupAt = 0
const counters = new Map<string, number>()

export function record(op: string, ms: number, ok = true, detail?: string) {
  let s = ops.get(op)
  if (!s) ops.set(op, (s = { count: 0, failed: 0, totalMs: 0, maxMs: 0, lastMs: 0, lastAt: 0, samples: [] }))
  s.count++
  if (!ok) s.failed++
  s.totalMs += ms
  s.maxMs = Math.max(s.maxMs, ms)
  s.lastMs = ms
  s.lastAt = Date.now()
  s.samples.push(ms)
  if (s.samples.length > SAMPLES) s.samples.shift()
  if (ms >= SLOW_MS) {
    slow.unshift({ at: s.lastAt, op, ms, ...(detail ? { detail } : {}) })
    if (slow.length > SLOW_KEPT) slow.pop()
  }
}

// Times an async call under `op`; a rejection counts as failed and is rethrown.
export async function timed<T>(op: string, fn: () => Promise<T>, detail?: string): Promise<T> {
  const t0 = tick()
  try {
    const v = await fn()
    record(op, tick() - t0, true, detail)
    return v
  } catch (err) {
    record(op, tick() - t0, false, detail ?? String(err).slice(0, 120))
    throw err
  }
}

export const count = (name: string, by = 1) => counters.set(name, (counters.get(name) ?? 0) + by)

// Startup: session.start opens it, each step after is stamped with its offset and own duration.
export function startupBegin(detail?: string) {
  startupAt = tick()
  timeline = [{ atMs: 0, ms: null, step: 'session.start entered', detail: detail ?? `${Math.round(startupAt - moduleLoadedTick)} ms after the module loaded` }]
}
export function startupStep(step: string, ms: number | null = null, detail?: string) {
  if (!startupAt || timeline.length >= TIMELINE_KEPT) return
  timeline.push({ atMs: tick() - startupAt, ms, step, ...(detail ? { detail } : {}) })
}
// Times one startup step and stamps it on the timeline (and in the op stats under `op`).
export async function startupTimed<T>(step: string, fn: () => Promise<T>, op = `startup: ${step}`): Promise<T> {
  const t0 = tick()
  let ok = true
  try {
    return await fn()
  } catch (err) {
    ok = false
    throw err
  } finally {
    const ms = tick() - t0
    record(op, ms, ok)
    startupStep(step, ms, ok ? undefined : 'failed')
  }
}

export function reset() {
  ops.clear()
  slow.length = 0
  counters.clear()
}

const pct = (xs: number[], p: number) => {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]
}

export type TraceSnapshot = {
  moduleLoadedAt: string
  uptimeMs: number
  timeline: TimelineStep[]
  ops: { op: string; count: number; failed: number; avgMs: number; p50Ms: number; p95Ms: number; maxMs: number; totalMs: number; lastMs: number; perMin: number }[]
  counters: Record<string, number>
  slow: { at: string; op: string; ms: number; detail?: string }[]
}

export function snapshotTrace(): TraceSnapshot {
  const uptimeMs = Date.now() - moduleLoadedAt
  const minutes = Math.max(uptimeMs / 60_000, 1 / 60)
  const r1 = (n: number) => Math.round(n * 10) / 10
  return {
    moduleLoadedAt: new Date(moduleLoadedAt).toISOString(),
    uptimeMs,
    timeline: timeline.map(t => ({ ...t, atMs: r1(t.atMs), ms: t.ms === null ? null : r1(t.ms) })),
    ops: [...ops.entries()]
      .map(([op, s]) => ({
        op, count: s.count, failed: s.failed,
        avgMs: r1(s.totalMs / s.count), p50Ms: r1(pct(s.samples, 50)), p95Ms: r1(pct(s.samples, 95)),
        maxMs: r1(s.maxMs), totalMs: Math.round(s.totalMs), lastMs: r1(s.lastMs), perMin: r1(s.count / minutes),
      }))
      .sort((a, b) => b.totalMs - a.totalMs),
    counters: Object.fromEntries(counters),
    slow: slow.map(s => ({ ...s, at: new Date(s.at).toISOString(), ms: Math.round(s.ms) })),
  }
}

const fmtMs = (ms: number) => (ms >= 10_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`)

// Plain text: the command's answer is shown in the terminal, the pane, Duet and mobile alike.
export function renderTrace(t: TraceSnapshot, extra: string[] = []): string {
  const out: string[] = []
  const mins = t.uptimeMs / 60_000
  out.push(`Needs Attention trace — module loaded ${t.moduleLoadedAt} (${mins < 1 ? `${Math.round(t.uptimeMs / 1000)}s` : `${Math.round(mins)}m`} ago)`)
  out.push('')
  out.push('Startup (session.start; offsets from when the hook started):')
  if (!t.timeline.length) out.push('  (no session.start seen by this copy of the module)')
  for (const s of t.timeline)
    out.push(`  +${fmtMs(s.atMs).padStart(7)}  ${s.step}${s.ms !== null ? ` (${fmtMs(s.ms)})` : ''}${s.detail ? ` · ${s.detail}` : ''}`)
  out.push('')
  out.push('Where the time goes (most total time first):')
  if (!t.ops.length) out.push('  (nothing timed yet)')
  else {
    const w = Math.min(34, Math.max(...t.ops.map(o => o.op.length)))
    out.push(`  ${'operation'.padEnd(w)}  ${'count'.padStart(6)} ${'/min'.padStart(6)} ${'avg'.padStart(7)} ${'p50'.padStart(7)} ${'p95'.padStart(7)} ${'max'.padStart(7)} ${'total'.padStart(8)}  fail`)
    for (const o of t.ops)
      out.push(`  ${o.op.slice(0, w).padEnd(w)}  ${String(o.count).padStart(6)} ${String(o.perMin).padStart(6)} ${fmtMs(o.avgMs).padStart(7)} ${fmtMs(o.p50Ms).padStart(7)} ${fmtMs(o.p95Ms).padStart(7)} ${fmtMs(o.maxMs).padStart(7)} ${fmtMs(o.totalMs).padStart(8)}  ${o.failed || ''}`)
  }
  const cs = Object.entries(t.counters)
  if (cs.length) {
    out.push('')
    out.push('Counters:')
    for (const [k, v] of cs.sort()) out.push(`  ${k}: ${v}`)
  }
  out.push('')
  out.push(`Slow calls (≥ ${SLOW_MS}ms, newest first):`)
  if (!t.slow.length) out.push('  none')
  for (const s of t.slow.slice(0, 15)) out.push(`  ${s.at.slice(11, 19)}  ${fmtMs(s.ms).padStart(7)}  ${s.op}${s.detail ? ` · ${s.detail}` : ''}`)
  if (extra.length) out.push('', ...extra)
  out.push('', 'Times are wall clock inside the mod, so they include waiting on Claude Code and child processes. --probe times a bare node start against a store call; --json for the raw numbers; --reset clears the stats.')
  return out.join('\n')
}
