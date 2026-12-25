#!/usr/bin/env node
// The Codex host's MCP server: the agent tools of Needs Attention for Codex sessions. Codex starts
// it from .codex-plugin/plugin.json (codex/mcp.json) and speaks MCP to it over stdio, one JSON-RPC
// message per line. It holds no state of its own: every call goes to the same store (store/aq.mjs)
// the Claude Code host uses, so a Codex card shows in every Claude Code pane and is answered there
// (or through a broker), and the answer comes back to the Codex lane that asked.
//
// Which session is calling: Codex puts the thread id and its workspace in every tools/call
// (params._meta: threadId, x-codex-turn-metadata.workspaces), not in the server's environment.
// One server can serve several threads, so each thread is a lane of its own (codex/lane.mjs, shared
// with the hooks), with a lease this server renews while it runs.
//
// What reaches the agent: every tool result carries the answers waiting for the calling lane,
// marked delivered as they go out. With the hooks (codex/hook.mjs) trusted, answers also arrive at
// the start of a turn and before it ends, and an action closes when its check is seen to pass.
import { createInterface } from 'node:readline'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { run } from '../store/aq.mjs'
import { publishSchema, ITEM_SCHEMA, ITEM_TOOL_DESCRIPTION } from '../store/tools.mjs'
import { world } from '../world/active.mjs'
import { claim, deliver, resync } from './lane.mjs'

const VERSION = '1.10.0'
const PROTOCOL = '2025-06-18'
// Renewed well inside the store's lease (AQ_LEASE_MS, 15 s) so the lane stays held, and shown as
// online in the pane, while the Codex session runs.
const HEARTBEAT_MS = () => Number(process.env.AQ_CODEX_HEARTBEAT_MS || 5000)
const started = Date.now()

const RESULT_NEXT = 'Continue only independent work already part of the request. Keep the blocked work paused. With trusted hooks, the answer can arrive after a tool call. If nothing can proceed, yield the turn.'

export const TOOLS = [
  {
    name: 'attention_publish',
    description:
      `Publish a genuine human dependency to the user's "Needs Attention" queue as soon as you discover it, before attempting workarounds or changing tasks. ` +
      `Use it only for something the user must do or decide (expired MFA/SSO, a product decision); approval cards are disabled pending participant binding. ` +
      `Do not use it for external waits nobody can act on (e.g. app store review). Never ask for secrets or codes. ` +
      `Use dedupe_key for blockers other lanes may share. The user answers from their queue; each answer reaches you as a message starting "[needs-attention <id> rev N…]", ` +
      `after a tool call with trusted hooks or in the result of your next Needs Attention call.`,
    inputSchema: publishSchema(world),
  },
  {
    name: 'attention_status',
    description:
      "List this lane's open Needs Attention requests and the user's answers so far, and collect any answer waiting for you. Act on each answer it returns.",
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'attention_resolve',
    description:
      'Close your side of a Needs Attention request after its answer reached you and you acted on it (decisions and check-ins). ' +
      'An action closes only after its check was seen to pass: rerun the check alone in the foreground with your shell tool. ' +
      'Pass withdraw: true if the request is no longer needed (recorded as withdrawn, not as fixed). Approval cards are disabled; they can only be withdrawn.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, note: { type: 'string' }, withdraw: { type: 'boolean' } } },
  },
]
// Listed only where the profile asks for open items (open_items), so other sessions see no new tool.
const ITEM_TOOL = { name: 'attention_item', description: ITEM_TOOL_DESCRIPTION, inputSchema: ITEM_SCHEMA }
const itemsOn = () => { try { const o = run('overlay'); return !!(o?.ok && o.active && o.profile?.open_items === true) } catch { return false } }

// --- lanes ----------------------------------------------------------------------------
// threadId → the lane it holds, renewed by the heartbeat while this process runs.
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

// --- tools ----------------------------------------------------------------------------
export function callTool(name, args = {}, meta = {}) {
  const caller = callerOf(meta)
  const l = claim({ thread: caller.thread, cwd: caller.cwd, started })
  if (!l.ok) return { ok: false, error: l.error }
  if (l.off) return { ok: false, error: `Needs Attention is off here: ${l.off}. Tell the user directly instead.` }
  lanes.set(caller.thread, l)
  const before = l.sync.pending ?? []
  let res
  if (name === 'attention_publish') {
    const { tool, tool_use_id, lane, token, session, cwd, marker, source, ...fields } = args ?? {}
    res = run('publish', { ...fields, lane: l.lane, token: l.token, session: l.session, cwd: l.cwd, marker: caller.marker })
    if (res.ok) res = { ...res, next: RESULT_NEXT }
  } else if (name === 'attention_resolve') {
    res = run('resolve', { id: args?.id, lane: l.lane, token: l.token, note: args?.note, withdraw: args?.withdraw })
    if (!res.ok && /^not verified/.test(String(res.error)))
      res = { ...res, error: `${res.error} In Codex a passing run closes it only while the Needs Attention hooks are trusted; if it stays open after a passing run, call attention_resolve with withdraw: true.` }
  } else if (name === 'attention_item') {
    res = run('item-settle', { id: args?.id, lane: l.lane, token: l.token, state: args?.state, filed_as: args?.filed_as, duplicate_of: args?.duplicate_of, quote: args?.quote, by: 'agent', where: 'session' })
  } else if (name === 'attention_status') {
    const b = run('brief', { lane: l.lane, token: l.token })
    res = b.ok ? { ok: true, lane: l.lane, open: b.text || 'No open Needs Attention requests for this lane.' } : { ok: false, lane: l.lane, error: b.error }
  } else {
    return { ok: false, error: `unknown tool ${name}` }
  }
  // A failed call changed nothing: the waiting answers stay waiting for the next call.
  if (res.ok === false) return res
  const changed = name !== 'attention_status'
  const answers = deliver(l, before, changed ? resync(l).pending ?? [] : [], { changed })
  return answers.length ? { ...res, answers, answers_next: 'Act on each answer now: these are the user\'s responses from their Needs Attention queue.' } : res
}

function heartbeat() {
  for (const l of lanes.values()) {
    try { resync(l) } catch { /* the next call reports a store failure */ }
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
  if (method === 'tools/list') return reply({ tools: itemsOn() ? [...TOOLS, ITEM_TOOL] : TOOLS })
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
