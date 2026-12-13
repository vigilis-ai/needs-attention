// The Codex host's MCP server, driven the way Codex drives it: a child process spoken to over
// stdio, one JSON-RPC message per line, each tools/call carrying the thread in _meta. The person's
// side (answering a card) goes straight to the store, as the Claude Code pane does.
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SERVER = join(HERE, 'mcp.mjs')
const AQ = join(HERE, '..', 'store', 'aq.mjs')
let dir, env, servers

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'na-codex-'))
  env = { ...process.env, AQ_DATA_DIR: dir, AQ_DB: join(dir, 'queue.db'), AQ_OVERLAY: join(dir, 'profile.json'), AQ_LANE: '' }
  delete env.AQ_LANE
  servers = []
})
afterEach(() => {
  for (const s of servers) s.kill()
  rmSync(dir, { recursive: true, force: true })
})

const aq = (cmd, args = {}) => JSON.parse(execFileSync('node', ['--no-warnings', AQ, cmd, JSON.stringify(args)], { env, encoding: 'utf8' }))

function server(extra = {}) {
  const p = spawn('node', ['--no-warnings', SERVER], { env: { ...env, ...extra }, stdio: ['pipe', 'pipe', 'inherit'] })
  servers.push(p)
  const waiting = new Map()
  createInterface({ input: p.stdout }).on('line', l => {
    const m = JSON.parse(l)
    waiting.get(m.id)?.(m)
    waiting.delete(m.id)
  })
  let next = 1
  const rpc = (method, params) => new Promise(resolve => {
    const id = next++
    waiting.set(id, resolve)
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  const call = async (name, args = {}, thread = 'thread-a', cwd = '/work/demo') => {
    const m = await rpc('tools/call', {
      name, arguments: args,
      _meta: { threadId: thread, 'x-codex-turn-metadata': { thread_id: thread, turn_id: 'turn-1', workspaces: { [cwd]: { has_changes: false } } } },
    })
    return { data: JSON.parse(m.result.content[0].text), isError: m.result.isError }
  }
  return { rpc, call, proc: p }
}

const DECISION = {
  kind: 'decision', title: 'Pick the export format', ask: 'CSV or JSON?', blocked: 'the export step',
  continues: 'the parser tests', defer_consequence: 'the export waits', options: ['CSV', 'JSON'],
}

test('initialize, list the tools, refuse an unknown method', async () => {
  const s = server()
  const init = await s.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test' } })
  assert.equal(init.result.serverInfo.name, 'needs-attention')
  assert.equal(init.result.protocolVersion, '2025-06-18')
  const list = await s.rpc('tools/list', {})
  assert.deepEqual(list.result.tools.map(t => t.name), ['attention_publish', 'attention_status', 'attention_resolve'])
  assert.deepEqual(list.result.tools[0].inputSchema.required, ['kind', 'title', 'ask', 'blocked', 'continues', 'defer_consequence'])
  const other = await s.rpc('server/discover', {})
  assert.equal(other.error.code, -32601)
})

test('a published card is in the shared queue under the thread\'s lane', async () => {
  const s = server()
  const { data } = await s.call('attention_publish', DECISION)
  assert.equal(data.ok, true, JSON.stringify(data))
  const card = aq('list').requests.find(r => r.id === data.id)
  assert.equal(card.title, 'Pick the export format')
  assert.equal(card.lanes[0].lane, 'demo-thread-a')
  assert.equal(card.lanes[0].session, 'thread-a')
  assert.equal(card.marker, 't:turn-1')
})

test('an answer reaches the lane in its next tool result, once, and the card then resolves', async () => {
  const s = server()
  const { data: pub } = await s.call('attention_publish', DECISION)
  const card = aq('list').requests.find(r => r.id === pub.id)
  assert.equal(aq('respond', { id: pub.id, rev: card.rev, response: 'reply', text: 'JSON', via: 'pane' }).ok, true)
  const first = await s.call('attention_status')
  assert.equal(first.data.answers?.length, 1, JSON.stringify(first.data))
  assert.match(first.data.answers[0], /^\[needs-attention nk-\w+ rev \d+\] .*"JSON"/)
  const second = await s.call('attention_status')
  assert.equal(second.data.answers, undefined, 'delivered once')
  const done = await s.call('attention_resolve', { id: pub.id })
  assert.equal(done.data.ok, true, JSON.stringify(done.data))
  assert.equal(aq('list', { all: true }).requests.find(r => r.id === pub.id).state, 'resolved')
})

test('an action cannot be resolved as fixed here, only withdrawn', async () => {
  const s = server()
  const { data: pub } = await s.call('attention_publish', {
    kind: 'action', title: 'Login expired', ask: 'Log in again in your own terminal.', blocked: 'deploy',
    continues: 'tests', defer_consequence: 'deploy waits', verify_command: 'gh auth status',
  })
  assert.equal(pub.ok, true, JSON.stringify(pub))
  const card = aq('list').requests.find(r => r.id === pub.id)
  aq('respond', { id: pub.id, rev: card.rev, response: 'done', via: 'pane' })
  await s.call('attention_status')
  const res = await s.call('attention_resolve', { id: pub.id })
  assert.equal(res.isError, true)
  assert.match(res.data.error, /withdraw: true/)
  const w = await s.call('attention_resolve', { id: pub.id, withdraw: true })
  assert.equal(w.data.ok, true, JSON.stringify(w.data))
})

test('two threads of one server are two lanes, and neither sees the other\'s answers', async () => {
  const s = server()
  const a = await s.call('attention_publish', DECISION, 'thread-a')
  const b = await s.call('attention_publish', { ...DECISION, title: 'Pick a name' }, 'thread-b')
  const ra = aq('list').requests.find(r => r.id === a.data.id)
  aq('respond', { id: a.data.id, rev: ra.rev, response: 'reply', text: 'CSV', via: 'pane' })
  const sb = await s.call('attention_status', {}, 'thread-b')
  assert.equal(sb.data.answers, undefined)
  assert.match(sb.data.open, /Pick a name/)
  const sa = await s.call('attention_status', {}, 'thread-a')
  assert.equal(sa.data.answers.length, 1)
  assert.notEqual(a.data.id, b.data.id)
})

test('the agent cannot pose as the turn-end source or another lane', async () => {
  const s = server()
  const { data } = await s.call('attention_publish', { ...DECISION, source: 'turn-end', lane: 'someone-else' })
  assert.equal(data.ok, true, JSON.stringify(data))
  const card = aq('list').requests.find(r => r.id === data.id)
  assert.equal(card.source, 'agent')
  assert.equal(card.lanes[0].lane, 'demo-thread-a')
})

test('a call without a thread is refused', async () => {
  const s = server()
  const m = await s.rpc('tools/call', { name: 'attention_status', arguments: {}, _meta: {} })
  const data = JSON.parse(m.result.content[0].text)
  assert.equal(m.result.isError, true)
  assert.match(data.error, /which thread/)
})

test('AQ_LANE names the lane', async () => {
  const s = server({ AQ_LANE: 'codex-demo' })
  const { data } = await s.call('attention_publish', DECISION)
  assert.equal(aq('list').requests.find(r => r.id === data.id).lanes[0].lane, 'codex-demo')
})

test('the server holds the lane while it runs, and lets it go when it exits', async () => {
  env.AQ_LEASE_MS = '600'
  const s = server({ AQ_CODEX_HEARTBEAT_MS: '100' })
  await s.call('attention_publish', DECISION)
  await new Promise(r => setTimeout(r, 1200))
  const other = { lane: 'demo-thread-a', token: 'another-session', started: Date.now(), session: 'thread-z', cwd: '/work/demo' }
  assert.equal(aq('sync', other).owner, false, 'still held after two leases')
  s.proc.kill()
  await new Promise(r => setTimeout(r, 900))
  assert.equal(aq('sync', other).owner, true, 'taken over once the lease lapsed')
})

test('without a git workspace the lane takes the folder Codex started in', async () => {
  const s = server({ PWD: '/work/plain-folder' })
  const m = await s.rpc('tools/call', { name: 'attention_publish', arguments: DECISION, _meta: { threadId: 'thread-p', 'x-codex-turn-metadata': { thread_id: 'thread-p' } } })
  const data = JSON.parse(m.result.content[0].text)
  const lane = aq('list').requests.find(r => r.id === data.id).lanes[0]
  assert.equal(lane.lane, 'plain-folder-thread-p')
  assert.equal(lane.cwd, '/work/plain-folder')
})
