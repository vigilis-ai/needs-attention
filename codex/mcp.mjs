#!/usr/bin/env node
// The Codex host's MCP server: the agent tools of Needs Attention for Codex sessions. Codex starts
// it from .codex-plugin/plugin.json (codex/mcp.json) and speaks MCP to it over stdio, one JSON-RPC
// message per line. It holds no state of its own: every call goes to the same store (store/aq.mjs)
// the Claude Code host uses, so a Codex card shows in every Claude Code pane and is answered there
// (or through a broker), and the answer comes back to the Codex lane that asked.
//
// Which session is calling: Codex puts the thread id and its workspace in every tools/call
// (params._meta: threadId, x-codex-turn-metadata.workspaces), not in the server's environment.
// One server can serve several threads, so each thread is a lane of its own, with its own lease.
//
// What reaches the agent: with no hooks, a tool result is the only way in. Every tool result
// carries the answers waiting for the calling lane (marked delivered as they go out), and
// attention_status is the call for collecting them. An action closes only after its check was
// seen to pass, which needs the Codex hooks; until then an action is withdrawn, not resolved.
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { run } from '../store/aq.mjs'
import { publishSchema } from '../store/tools.mjs'
import { world } from '../world/active.mjs'

const VERSION = '1.1.0'
const PROTOCOL = '2025-06-18'
// Renewed well inside the store's lease (AQ_LEASE_MS, 15 s) so the lane stays held, and shown as
// online in the pane, while the Codex session runs.
const HEARTBEAT_MS = () => Number(process.env.AQ_CODEX_HEARTBEAT_MS || 5000)
const started = Date.now()

const RESULT_NEXT = 'Continue independent work now. Do not wait or poll in a loop; call attention_status at the start of your next turn, and before you finish, to collect answers.'

export const TOOLS = [
  {
    name: 'attention_publish',
    description:
      `Publish a genuine human dependency to the user's "Needs Attention" queue, as soon as you discover it, then keep doing independent work. ` +
      `Use it only for something the user must do or decide (expired MFA/SSO, a product decision); approval cards are disabled pending participant binding. ` +
      `Do not use it for external waits nobody can act on (e.g. app store review). Never ask for secrets or codes. ` +
      `Use dedupe_key for blockers other lanes may share. The user answers from their queue; answers reach you in the result of your next Needs Attention call, ` +
      `each starting "[needs-attention <id> rev N…]": call attention_status at the start of each turn and before you finish while a request is open.`,
    inputSchema: publishSchema(world),
  },
  {
    name: 'attention_status',
    description:
      "List this lane's open Needs Attention requests and the user's answers so far, and collect any answer waiting for you. " +
      'Call it at the start of each turn and before you finish while you have an open request. Act on each answer it returns.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'attention_resolve',
    description:
      'Close your side of a Needs Attention request after its answer reached you and you acted on it (decisions and check-ins). ' +
      'An action closes only after its check was seen to pass, which this Codex build cannot see yet: once the blocker is handled, or if the request is no longer needed, ' +
      'pass withdraw: true (recorded as withdrawn, not as fixed). Approval cards are disabled; they can only be withdrawn.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, note: { type: 'string' }, withdraw: { type: 'boolean' } } },
  },
]

// --- lanes ----------------------------------------------------------------------------
// threadId → { lane, token, cwd, session }. A lane is held while this process runs.
const lanes = new Map()

// The calling thread and its workspace, from the call's _meta.
export function callerOf(meta = {}) {
  const turn = meta['x-codex-turn-metadata'] ?? {}
  const thread = String(meta.threadId ?? turn.thread_id ?? meta.sessionId ?? turn.session_id ?? '').trim()
  const roots = Object.keys(turn.workspaces ?? {})
  // Codex names the workspace only when it is a git repository; otherwise the folder Codex was
  // started in (PWD, passed through by codex/mcp.json), never this server's own folder.
  const cwd = roots[0] || process.env.PWD || ''
  const turnId = String(turn.turn_id ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 58)
  return { thread, cwd, marker: turnId ? `t:${turnId}` : undefined }
}

function store(cmd, args) {
  return run(cmd, args)
}

// Takes or renews the lane for a thread. Returns the lane, or an error the agent can act on.
function laneFor(caller) {
  if (!caller.thread) return { error: 'Codex did not say which thread is calling (no threadId in the call); Needs Attention cannot tell your lane apart. Tell the user directly.' }
  // No folder at all: the lane is named for Codex (codex-<thread>), and only_in cannot apply.
  if (!caller.cwd) caller = { ...caller, cwd: 'codex' }
  const scope = caller.cwd === 'codex' ? { ok: true } : store('scope', { cwd: caller.cwd })
  if (scope.ok && scope.active === false)
    return { error: `Needs Attention is off in ${caller.cwd}: ${scope.reason}. Tell the user directly instead.` }
  let l = lanes.get(caller.thread)
  if (!l) {
    // AQ_LANE names one lane: the first thread's. A lane has one owner, so a later thread of
    // the same server gets a lane of its own rather than being locked out of a shared one.
    const named = process.env.AQ_LANE
    let lane = named && ![...lanes.values()].some(x => x.lane === named) ? named : ''
    if (!lane) {
      const id = store('identify', { session: caller.thread, cwd: caller.cwd, name: '' })
      if (!id.ok) return { error: `Needs Attention could not identify this lane: ${id.error}` }
      lane = id.lane
    }
    l = { lane, token: randomUUID(), cwd: caller.cwd, session: caller.thread }
    lanes.set(caller.thread, l)
  }
  // The lane keeps its name; its folder follows the thread's latest call.
  l.cwd = caller.cwd
  const s = sync(l)
  if (!s.ok) return { error: `Needs Attention store failed: ${s.error}` }
  if (!s.owner) return { error: `lane "${l.lane}" is held by another live session; this session cannot act for it. Tell the user directly.` }
  return { l, pending: s.pending ?? [] }
}

const sync = l => store('sync', { lane: l.lane, token: l.token, started, session: l.session, cwd: l.cwd, busy: false })

// This host sees no shell commands yet, so an action is never closed by its check here.
const CODEX_ACTION = ' (In Codex the check is not observed: once it passes, call attention_resolve with withdraw: true.)'
const textOf = d => d.kind === 'action' ? d.message + CODEX_ACTION : d.message

// Hands the waiting answers to the agent, marking each delivered. `before` is what was waiting
// when the call came in: if the call itself closed or replaced one of those requests (a withdraw,
// a publish with supersedes), the store no longer takes the delivery, but the answer is still
// the person's and is passed on, flagged, rather than lost. Anything else the store refuses stays
// pending for the next call.
function deliver(l, before, after) {
  const seen = new Set()
  const out = []
  for (const d of [...before, ...after]) {
    const key = `${d.id}@${d.rev}`
    if (seen.has(key)) continue
    seen.add(key)
    const ack = store('delivered', { id: d.id, lane: l.lane, rev: d.rev, session: l.session, token: l.token, via: 'codex-tool-result' })
    if (ack.ok) out.push(textOf(d))
    else if (before.includes(d)) out.push(`${textOf(d)} (This answer arrived before your last call closed or replaced the request.)`)
  }
  return out
}

// --- tools ----------------------------------------------------------------------------
export function callTool(name, args = {}, meta = {}) {
  const caller = callerOf(meta)
  const got = laneFor(caller)
  if (got.error) return { ok: false, error: got.error }
  const { l } = got
  let res
  if (name === 'attention_publish') {
    const { tool, tool_use_id, lane, token, session, cwd, marker, source, ...fields } = args ?? {}
    res = store('publish', { ...fields, lane: l.lane, token: l.token, session: l.session, cwd: l.cwd, marker: caller.marker })
    if (res.ok) res = { ...res, next: RESULT_NEXT }
  } else if (name === 'attention_resolve') {
    res = store('resolve', { id: args?.id, lane: l.lane, token: l.token, note: args?.note, withdraw: args?.withdraw })
    if (!res.ok && /^not verified/.test(String(res.error)))
      res = { ...res, error: 'not verified: an action closes only after its check is seen to pass, which this Codex build cannot see. Rerun the check to confirm the blocker is handled, then call attention_resolve with withdraw: true.' }
  } else if (name === 'attention_status') {
    const b = store('brief', { lane: l.lane, token: l.token })
    res = b.ok ? { ok: true, lane: l.lane, open: b.text || 'No open Needs Attention requests for this lane.' } : { ok: false, lane: l.lane, error: b.error }
  } else {
    return { ok: false, error: `unknown tool ${name}` }
  }
  // A failed call changed nothing: the waiting answers stay waiting for the next call.
  if (res.ok === false) return res
  // Answers waiting when the call came in, and any that arrived meanwhile.
  const answers = deliver(l, got.pending, name === 'attention_status' ? [] : sync(l).pending ?? [])
  return answers.length ? { ...res, answers, answers_next: 'Act on each answer now: these are the user\'s responses from their Needs Attention queue.' } : res
}

function heartbeat() {
  for (const l of lanes.values()) {
    try { sync(l) } catch { /* the next call reports a store failure */ }
  }
}

// --- MCP over stdio -------------------------------------------------------------------
export function handle(msg) {
  const { id, method, params } = msg ?? {}
  const reply = result => ({ jsonrpc: '2.0', id, result })
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } })
  if (method === 'initialize')
    return reply({ protocolVersion: params?.protocolVersion || PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: 'needs-attention', version: VERSION } })
  if (method === 'ping') return reply({})
  if (method === 'tools/list') return reply({ tools: TOOLS })
  if (method === 'tools/call') {
    let data
    try {
      data = callTool(params?.name, params?.arguments ?? {}, params?._meta ?? {})
    } catch (err) {
      data = { ok: false, error: `Needs Attention store failed: ${String(err?.message ?? err)}. Tell the user directly in your reply.` }
    }
    return reply({ content: [{ type: 'text', text: JSON.stringify(data) }], isError: data?.ok === false })
  }
  if (id === undefined || id === null) return null // a notification
  return fail(-32601, `method not found: ${method}`)
}

function main() {
  const send = o => { if (o) process.stdout.write(JSON.stringify(o) + '\n') }
  const timer = setInterval(heartbeat, HEARTBEAT_MS())
  timer.unref()
  const rl = createInterface({ input: process.stdin })
  rl.on('line', line => {
    if (!line.trim()) return
    let msg
    try { msg = JSON.parse(line) } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }) }
    send(handle(msg))
  })
  rl.on('close', () => process.exit(0))
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) main()
