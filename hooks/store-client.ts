// Calls into the store (store/*.mjs), each a short-lived node child, and the debug log. Every
// function here takes $ and holds no session state.
import * as trace from './trace.ts'
import * as diag from './diag.ts'

// The child resolves durable per-user defaults, independent of the installed
// plugin's version/cache path. Forward explicit overrides without changing
// the agent's environment or looking outside the plugin for runtime files.
export async function storeEnv($: any) {
  const t0 = trace.tick()
  // The sink settings are the same for every sink: the file the jsonl sink writes, and for a sink
  // that runs a tool, another path to it and the target it posts to (sinks/README.md).
  const found: Record<string, string | undefined> = {
    AQ_DB: await $.env.get('AQ_DB'),
    AQ_OVERLAY: await $.env.get('AQ_OVERLAY'),
    AQ_DATA_DIR: await $.env.get('AQ_DATA_DIR'),
    AQ_LEDGER_FILE: await $.env.get('AQ_LEDGER_FILE'),
    AQ_LEDGER_TOOL: await $.env.get('AQ_LEDGER_TOOL'),
    AQ_LEDGER_TARGET: await $.env.get('AQ_LEDGER_TARGET'),
  }
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(found)) if (v) env[k] = v
  trace.record('store env (6 env reads)', trace.tick() - t0)
  return env
}

// Why the store process died before it could answer. A Node without node:sqlite stops at the import, so
// nothing was read or written; after any other crash that is not known.
export const OLD_NODE = 'Needs Attention needs Node 22.13 or later'
function crashed(stderr: string) {
  if (/No such built-in module: node:sqlite/.test(stderr)) {
    const found = /^Node\.js (v\S+)/m.exec(stderr)?.[1]
    return {
      ok: false,
      error: `${OLD_NODE}${found ? `; this session has ${found}` : ''}. Its queue cannot be read, so no card can be shown or answered here.`,
      next: 'Nothing was recorded. Tell the user directly in your reply what you needed from them, and that this session has to be restarted from a terminal with a newer Node (node --version shows which).',
    }
  }
  const why = /^(?:\w*Error\b.*)$/m.exec(stderr)?.[0]
  return why ? { thrown: why } : null
}

export async function aq($: any, cmd: string, args: Record<string, unknown>) {
  const store = `${$.plugin.root}/store/aq.mjs`
  // Buffered diag lines ride along as a fourth argument; dropped from the buffer only once the store says it wrote them.
  const lines = diag.take()
  try {
    const env = await storeEnv($)
    trace.count('node processes started')
    const argv = ['node', '--no-warnings', store, cmd, JSON.stringify(args), ...(lines.length ? [JSON.stringify(lines)] : [])]
    const r = await trace.timed<any>(`store: ${cmd}`, () => $.process.run(argv, { timeoutMs: 20000, env }))
    if (r.exitCode !== 0) { trace.count(`store: ${cmd} exited ${r.exitCode}`); diag.note('store-error', `${cmd} exited ${r.exitCode}`, { stderr: String(r.stderr ?? '').slice(0, 300) }) }
    if (r.exitCode !== 0 && !r.stdout) {
      const why = crashed(String(r.stderr ?? ''))
      if (why && 'thrown' in why) throw why.thrown
      if (why) { if (lines.length) diag.putBack(lines); return why }
    }
    const out = JSON.parse(r.stdout)
    if (lines.length && !out?.diag_written) diag.putBack(lines)
    return out
  } catch (err) {
    if (lines.length) diag.putBack(lines)
    diag.note('store-error', `${cmd}: ${String(err).slice(0, 200)}`)
    return {
      ok: false,
      error: `store call ${cmd} failed: ${String(err).slice(0, 200)}`,
      next: 'Could not confirm whether this call completed: it was refused, timed out or returned unreadable output, and a write may still have been recorded. Do not retry blindly; call attention_status to see what is open before trying again. Tell the user directly in your reply what you needed from them; they can see the error text above.',
    }
  }
}

export async function insightsCmd($: any, cmd: string, args: Record<string, unknown>) {
  const env = await storeEnv($)
  trace.count('node processes started')
  const r = await trace.timed<any>(`insights: ${cmd}`, () => $.process.run(['node', '--no-warnings', `${$.plugin.root}/store/insights.mjs`, cmd, JSON.stringify(args)], { timeoutMs: 60000, env }))
  return JSON.parse(r.stdout)
}

// Opt-in (profile ledger: true for this build's sink, or a sink's name): send the queue's asks,
// labels and timings only, to the sink (sinks/; for this build, the intervention ledger). The
// sender keeps its own lock and pace; this only asks it to run.
let lastLedgerAt = 0
export function sendLedger($: any) {
  if (Date.now() - lastLedgerAt < 60_000) return
  lastLedgerAt = Date.now()
  void runLedgerSend($).catch(() => {})
}
async function runLedgerSend($: any) {
  const env = await storeEnv($)
  trace.count('node processes started')
  const r = await trace.timed<any>('ledger: send', () => $.process.run(['node', '--no-warnings', `${$.plugin.root}/store/ledger.mjs`, 'send'], { timeoutMs: 60000, env }))
  const out = JSON.parse(r.stdout)
  if (!out.ok) dlog($, `needs-attention: ledger send failed, will retry: ${out.error}`)
}

export async function ledger($: any, cmd: string, args: Record<string, unknown>) {
  const env = await storeEnv($)
  trace.count('node processes started')
  const r = await trace.timed<any>(`ledger: ${cmd}`, () => $.process.run(['node', '--no-warnings', `${$.plugin.root}/store/ledger.mjs`, cmd, JSON.stringify(args)], { timeoutMs: 20000, env }))
  return JSON.parse(r.stdout)
}

// --- diag.log (hooks/diag.ts, store/diag.mjs) ----------------------------------------------
// A debug line also goes to diag.log, so it outlives the session and needs no --debug.
export function dlog($: any, msg: string) {
  $.ui.log(msg, { to: 'debug' })
  diag.note('debug', msg.replace(/^needs-attention: /, ''))
}
