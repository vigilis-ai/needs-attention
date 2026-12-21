// A Codex thread's lane, shared by the MCP server (codex/mcp.mjs) and the hooks (codex/hook.mjs).
// They run as separate processes, so they hold the lane with one token, worked out from the thread
// id. The token decides which session holds a lane (one at a time, store/aq.mjs); it is not a
// secret: the queue file is the user's own and any of their processes can write it.
// One token per thread also means a resumed thread keeps its lane without a takeover, so answers it
// already received are not sent again: unlike a new Claude Code session, a resumed Codex thread
// still has them in its conversation. After /clear they are (session-start, lane-reset).
import { createHash } from 'node:crypto'
import { run } from '../store/aq.mjs'

export const tokenOf = thread => `codex-${createHash('sha256').update(`needs-attention codex lane ${thread}`).digest('hex').slice(0, 32)}`

// The lane for a thread, taken or renewed, with what the store's sync returns (pending answers,
// checks to watch, the queue, the profile). `cwd` is the thread's folder ('' when Codex gave none).
// { ok: false, error } when the agent should be told; { ok: true, off: reason } when only_in
// leaves the mod off in this folder.
// busy: a turn is running (from the person's message to the turn's end), so its items are not quiet.
export function claim({ thread, cwd, started = Date.now(), busy = false, env = process.env }) {
  if (!thread) return { ok: false, error: 'Codex did not say which thread is calling; Needs Attention cannot tell your lane apart. Tell the user directly.' }
  const folder = cwd || 'codex'
  if (cwd) {
    const scope = run('scope', { cwd })
    if (scope.ok && scope.active === false) return { ok: true, off: scope.reason ?? `off in ${cwd}` }
  }
  const token = tokenOf(thread)
  const base = { token, started, session: thread, cwd: folder, busy }
  // AQ_LANE names a lane while no other thread holds it; a later thread gets a lane of its own.
  if (env.AQ_LANE) {
    const s = run('sync', { ...base, lane: env.AQ_LANE })
    if (s.ok && s.owner) return { ok: true, lane: env.AQ_LANE, ...base, sync: s }
  }
  const id = run('identify', { session: thread, cwd: folder, name: '' })
  if (!id.ok) return { ok: false, error: `Needs Attention could not identify this lane: ${id.error}` }
  const s = run('sync', { ...base, lane: id.lane })
  if (!s.ok) return { ok: false, error: `Needs Attention store failed: ${s.error}` }
  if (!s.owner) return { ok: false, error: `lane "${id.lane}" is held by another live session; this session cannot act for it. Tell the user directly.` }
  return { ok: true, lane: id.lane, ...base, sync: s }
}

export const resync = l => run('sync', { lane: l.lane, token: l.token, started: l.started, session: l.session, cwd: l.cwd, busy: !!l.busy })

// The answers waiting for the lane, handed over and marked delivered. One the store refuses stays
// pending, except, when the call changed the queue (`changed`), one listed in `before` (waiting when
// the call came in) whose request the call itself closed or replaced: that answer is still the
// person's, so it is passed on, flagged.
export const CODEX_ACTION =
  ' (In Codex: rerun the check alone in the foreground with your shell tool. With the Needs Attention hooks trusted, a passing run closes this card; ' +
  'if attention_status still lists it afterwards, the hooks are not running: call attention_resolve with withdraw: true.)'
const textOf = d => d.kind === 'action' ? d.message + CODEX_ACTION : d.message

export function deliver(l, before, after = [], { via = 'codex-tool-result', changed = false } = {}) {
  const seen = new Set()
  const out = []
  for (const d of [...before, ...after]) {
    const key = `${d.id}@${d.rev}`
    if (seen.has(key)) continue
    seen.add(key)
    const ack = run('delivered', { id: d.id, lane: l.lane, rev: d.rev, session: l.session, token: l.token, via })
    // Already handed over (another process of the same thread got there first): not again.
    if (ack.ok && ack.already) continue
    if (ack.ok) out.push(textOf(d))
    else if (changed && before.includes(d)) out.push(`${textOf(d)} (This answer arrived before your last call closed or replaced the request.)`)
  }
  return out
}
