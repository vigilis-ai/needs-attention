// The Codex hooks, run the way Codex runs them: `node codex/hook.mjs <event>` with Codex's JSON on
// stdin, against a queue of their own. The MCP server and the person's side (answers) go to the
// same queue, as they do in use.
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { tokenOf } from './lane.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const HOOK = join(HERE, 'hook.mjs')
const SERVER = join(HERE, 'mcp.mjs')
const AQ = join(HERE, '..', 'store', 'aq.mjs')
const THREAD = 'thread-h'
const CWD = '/work/demo'
let dir, env, servers

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'na-codex-hook-'))
  env = { ...process.env, AQ_DATA_DIR: dir, AQ_DB: join(dir, 'queue.db'), AQ_OVERLAY: join(dir, 'profile.json'), AQ_CODEX_RECORD_WAIT_MS: '300' }
  delete env.AQ_LANE
  servers = []
})
afterEach(() => {
  for (const s of servers) s.kill()
  rmSync(dir, { recursive: true, force: true })
})

const aq = (cmd, args = {}) => JSON.parse(execFileSync('node', ['--no-warnings', AQ, cmd, JSON.stringify(args)], { env, encoding: 'utf8' }))
const hook = (event, input = {}) => {
  const out = execFileSync('node', ['--no-warnings', HOOK, event], { env, encoding: 'utf8', input: JSON.stringify({ session_id: THREAD, cwd: CWD, turn_id: 'turn-1', ...input }) })
  return out ? JSON.parse(out) : null
}
const profile = p => writeFileSync(env.AQ_OVERLAY, JSON.stringify({ version: 1, enabled: true, name: 'Tester', context: 'Testing.', preferences: ['Keep it short.'], reminders: [], ...p }))
const ctx = out => out?.hookSpecificOutput?.additionalContext ?? ''
const card = id => aq('list', { all: true }).requests.find(r => r.id === id)

function server() {
  const p = spawn('node', ['--no-warnings', SERVER], { env, stdio: ['pipe', 'pipe', 'inherit'] })
  servers.push(p)
  const waiting = new Map()
  createInterface({ input: p.stdout }).on('line', l => { const m = JSON.parse(l); waiting.get(m.id)?.(m); waiting.delete(m.id) })
  let next = 1
  return (name, args = {}, turn = 'turn-1') => new Promise(resolve => {
    const id = next++
    waiting.set(id, m => resolve(JSON.parse(m.result.content[0].text)))
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args, _meta: { threadId: THREAD, 'x-codex-turn-metadata': { thread_id: THREAD, turn_id: turn, workspaces: { [CWD]: {} } } } } }) + '\n')
  })
}

const DECISION = { kind: 'decision', title: 'Pick the export format', ask: 'CSV or JSON?', blocked: 'export', continues: 'tests', defer_consequence: 'export waits' }
const ACTION = { kind: 'action', title: 'Login expired', ask: 'Log in again.', blocked: 'deploy', continues: 'tests', defer_consequence: 'deploy waits', verify_command: 'gh auth status' }
const answer = (id, response = 'reply', text = 'JSON') => aq('respond', { id, rev: card(id).rev, response, ...(text ? { text } : {}), via: 'pane' })

test('the hooks and the MCP server act for one thread as one lane', async () => {
  const call = server()
  const pub = await call('attention_publish', DECISION)
  assert.equal(pub.ok, true, JSON.stringify(pub))
  answer(pub.id)
  const out = hook('prompt', { prompt: 'carry on' })
  assert.match(ctx(out), /\[needs-attention nk-\w+ rev 2\].*"JSON"/s, 'the hook, not the server, delivered it')
  assert.equal(card(pub.id).lanes[0].delivery, 'delivered')
  const res = await call('attention_resolve', { id: pub.id })
  assert.equal(res.ok, true, JSON.stringify(res))
})

test('session start gives the open requests and a waiting answer; nothing at all when there is nothing', async () => {
  assert.equal(hook('session-start', { source: 'startup' }), null)
  const call = server()
  const pub = await call('attention_publish', DECISION)
  answer(pub.id, 'reply', 'CSV')
  const text = ctx(hook('session-start', { source: 'resume' }))
  assert.match(text, /still has open:[\s\S]*Pick the export format/)
  assert.match(text, /"CSV"/)
})

test('after /clear an answer delivered but never closed is sent again', async () => {
  const call = server()
  const pub = await call('attention_publish', DECISION)
  answer(pub.id)
  assert.match(ctx(hook('prompt', { prompt: 'go' })), /"JSON"/)
  assert.equal(ctx(hook('prompt', { prompt: 'again' })), '', 'once')
  assert.match(ctx(hook('session-start', { source: 'clear' })), /REDELIVERY/)
})

test('a passing check closes the action; a failing one schedules a retry; one still running does not count', async () => {
  const call = server()
  const pub = await call('attention_publish', ACTION)
  answer(pub.id, 'done', null)
  hook('prompt', { prompt: 'go' })
  const transcript = join(dir, 'rollout.jsonl')
  const record = (id, exit_code) => appendFileSync(transcript, JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', id, status: exit_code ? 'failed' : 'completed', exit_code } } }) + '\n')
  writeFileSync(transcript, '')
  hook('post-tool', { tool_name: 'Bash', tool_input: { command: 'gh auth status' }, tool_response: '', tool_use_id: 'call-running', transcript_path: transcript })
  assert.equal(card(pub.id).lanes[0].outcome, 'open', 'no record: not a check')
  record('call-fail', 1)
  hook('post-tool', { tool_name: 'Bash', tool_input: { command: 'gh auth status' }, tool_response: 'not logged in', tool_use_id: 'call-fail', transcript_path: transcript })
  assert.equal(card(pub.id).lanes[0].delivery, 'recheck')
  record('call-pass', 0)
  hook('post-tool', { tool_name: 'Bash', tool_input: { command: 'gh   auth status' }, tool_response: 'Logged in', tool_use_id: 'call-pass', transcript_path: transcript })
  assert.equal(card(pub.id).lanes[0].outcome, 'verified')
  assert.equal(card(pub.id).state, 'resolved')
})

test('an answer that arrives mid-turn goes in after the next tool call, or keeps the turn going at its end', async () => {
  const call = server()
  const a = await call('attention_publish', DECISION)
  const b = await call('attention_publish', { ...DECISION, title: 'Pick a name' })
  answer(a.id)
  assert.match(ctx(hook('post-tool', { tool_name: 'mcp__docs__read' })), /"JSON"/)
  answer(b.id, 'reply', 'Atlas')
  const stop = hook('stop', { last_assistant_message: 'Done.', stop_hook_active: false })
  assert.equal(stop.decision, 'block')
  assert.match(stop.reason, /"Atlas"/)
  assert.equal(hook('stop', { last_assistant_message: 'Done.', stop_hook_active: true }), null, 'nothing left: the turn ends')
})

test('a credential failure gets the publish hint', () => {
  const out = hook('post-tool', { tool_name: 'Bash', tool_input: { command: 'aws s3 ls' }, tool_response: 'An error occurred (ExpiredToken) when calling the ListBuckets operation' })
  assert.match(ctx(out), /call attention_publish as your next tool call/)
  assert.equal(aq('list').requests.length, 0, 'automatic cards are off')
})

test('an expired AWS session posts a card at the failed tool, can be answered at the next tool, and verifies', () => {
  profile({ auto_cards: true })
  const aws = {
    tool_name: 'Bash',
    tool_input: { command: "aws sts get-caller-identity --query 'Account' --profile=demo 2>&1 | tail -5" },
    tool_response: { content: [{ type: 'text', text: 'Shell output:\nAn error occurred (ExpiredToken) when calling the GetCallerIdentity operation: expiry details' }] },
  }
  const out = ctx(hook('post-tool', aws))
  const [posted] = aq('list').requests
  assert.match(out, new RegExp(`action card ${posted.id} is open`))
  assert.equal(posted.kind, 'action')
  assert.equal(posted.verify_command, 'aws sts get-caller-identity --profile demo')
  assert.equal(JSON.stringify(posted).includes('expiry details'), false)
  hook('post-tool', aws)
  assert.equal(aq('list').requests.length, 1, 'repeating the failure keeps one open card')

  answer(posted.id, 'done', null)
  const followup = ctx(hook('post-tool', { tool_name: 'apply_patch' }))
  assert.match(followup, /RECHECK.*aws sts get-caller-identity --profile demo/s)
  assert.equal(card(posted.id).lanes[0].delivery, 'delivered')

  const transcript = join(dir, 'rollout.jsonl')
  writeFileSync(transcript, JSON.stringify({
    type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', id: 'check', exit_code: 0 } },
  }))
  hook('post-tool', { tool_name: 'Bash', tool_input: { command: posted.verify_command }, tool_use_id: 'check', transcript_path: transcript })
  assert.equal(card(posted.id).state, 'resolved')

  hook('post-tool', aws)
  const [newCard] = aq('list').requests
  assert.notEqual(newCard.id, posted.id, 'a later expiry gets a fresh card')
  hook('stop', { last_assistant_message: 'Should I use JSON for the export?' })
  assert.ok(aq('list').requests.some(r => r.source === 'turn-end'), 'a later decision still gets its own card')
})

test('an AWS error reported by a script asks for immediate publication from the agent', () => {
  profile({ auto_cards: true })
  const out = hook('post-tool', {
    tool_name: 'Bash', tool_input: { command: 'node check-buckets.mjs' },
    tool_response: '{\n  "message": "Unable to read buckets: ExpiredTokenException"\n}',
  })
  assert.match(ctx(out), /call attention_publish as your next tool call/)
  assert.equal(aq('list').requests.length, 0, 'the hook does not infer credentials from a shell script')
})

test('with auto_cards, a turn ending on a question becomes a card; typing in the session closes it', () => {
  profile({ auto_cards: true })
  assert.match(ctx(hook('session-start', { source: 'startup' })), /\*\*Decision needed:\*\*/, 'the decision block is asked for')
  hook('stop', { last_assistant_message: 'The build is ready.\n\nShould I deploy it to staging now?', stop_hook_active: false })
  const posted = aq('list').requests.filter(r => r.source === 'turn-end')
  assert.equal(posted.length, 1)
  assert.match(posted[0].title, /deploy it to staging/)
  hook('prompt', { prompt: 'yes, go ahead' })
  assert.equal(card(posted[0].id).state, 'resolved')
})

test('no turn-end card without auto_cards, for a shell line, or when the agent published this turn', async () => {
  const q = { last_assistant_message: 'Should I deploy it to staging now?', stop_hook_active: false }
  hook('stop', q)
  assert.equal(aq('list').requests.length, 0, 'auto_cards is off by default')
  profile({ auto_cards: true })
  const call = server()
  await call('attention_publish', DECISION, 'turn-9')
  hook('stop', { ...q, turn_id: 'turn-9' })
  assert.equal(aq('list').requests.filter(r => r.source === 'turn-end').length, 0)
  hook('stop', { ...q, turn_id: 'turn-10' })
  const t = aq('list').requests.find(r => r.source === 'turn-end')
  hook('prompt', { prompt: 'git status' })
  assert.equal(card(t.id).state, 'awaiting_human', 'a shell line is not a reply')
  hook('prompt', { prompt: '/compact focus on the tests' })
  assert.equal(card(t.id).state, 'awaiting_human', 'a slash command is not a reply')
})

test('a paused lane gets no answers until it resumes', async () => {
  const call = server()
  const pub = await call('attention_publish', DECISION)
  const lane = card(pub.id).lanes[0].lane
  assert.equal(aq('pause', { lane, token: tokenOf(THREAD), paused: true }).ok, true)
  answer(pub.id)
  assert.equal(hook('prompt', { prompt: 'go' }), null)
  assert.equal(hook('stop', { last_assistant_message: 'Done.' }), null)
  assert.equal(card(pub.id).lanes[0].delivery, 'pending')
  aq('pause', { lane, token: tokenOf(THREAD), paused: false })
  assert.match(ctx(hook('prompt', { prompt: 'go' })), /"JSON"/)
})

test('a paused lane can raise a local AWS card without taking an answer', async () => {
  profile({ auto_cards: true })
  const call = server()
  const pub = await call('attention_publish', DECISION)
  const [participant] = card(pub.id).lanes
  assert.equal(aq('pause', { lane: participant.lane, token: tokenOf(THREAD), paused: true }).ok, true)
  answer(pub.id)
  const result = ctx(hook('post-tool', {
    tool_name: 'Bash',
    tool_input: { command: 'aws s3 ls' },
    tool_response: 'An error occurred (ExpiredToken) when calling the ListBuckets operation',
  }))
  const local = aq('list').requests.find(r => r.kind === 'action')
  assert.equal(local.local, 1)
  assert.match(result, new RegExp(`action card ${local.id} is open`))
  assert.equal(card(pub.id).lanes[0].delivery, 'pending')
})

test('only_in keeps the hooks out of other folders', async () => {
  const call = server()
  const pub = await call('attention_publish', DECISION)
  answer(pub.id)
  profile({ only_in: ['/elsewhere'] })
  assert.equal(hook('prompt', { prompt: 'go' }), null)
  assert.equal(card(pub.id).lanes[0].delivery, 'pending')
})

test('an answer two processes of one thread both see goes in once', async () => {
  const call = server()
  const pub = await call('attention_publish', DECISION)
  answer(pub.id)
  const pending = aq('sync', { lane: card(pub.id).lanes[0].lane, token: tokenOf(THREAD), session: THREAD, cwd: CWD }).pending
  assert.equal(pending.length, 1)
  const { deliver } = await import('./lane.mjs')
  process.env.AQ_DB = env.AQ_DB; process.env.AQ_DATA_DIR = env.AQ_DATA_DIR; process.env.AQ_OVERLAY = env.AQ_OVERLAY
  const l = { lane: card(pub.id).lanes[0].lane, token: tokenOf(THREAD), session: THREAD }
  assert.equal(deliver(l, pending).length, 1, 'the first process hands it over')
  assert.equal(deliver(l, pending).length, 0, 'the second, holding the same list, does not')
})

test('with open_items, a turn\'s Open line is kept as items, given back with the next message and settled by the agent; the card is as before', async () => {
  const call0 = server()
  const listed = async on => { profile({ auto_cards: true, open_items: on }); return (await call0('attention_status')).ok }
  await listed(false)
  hook('stop', { last_assistant_message: 'Merged.\n\n**Open:** Update the toolkit; File the resume gap', stop_hook_active: false })
  assert.equal(aq('items', { all: true }).items.length, 0, 'off: no items')
  profile({ auto_cards: true, open_items: true })
  assert.match(ctx(hook('session-start', { source: 'startup' })), /\*\*Open items, waiting for your go-ahead:\*\*/, 'the open items block is asked for')
  hook('stop', { last_assistant_message: 'Merged.\n\n**Open:** Update the toolkit; File the resume gap', stop_hook_active: false, turn_id: 'turn-2' })
  const its = aq('items', { all: true }).items
  assert.deepEqual(its.map(i => i.text), ['Update the toolkit', 'File the resume gap'])
  assert.equal(aq('list').requests.filter(r => r.source === 'turn-end').length, 0, 'an Open line is not a question')
  hook('stop', { last_assistant_message: 'Tests pass.\n\nShould I deploy it to staging now?\n\n**Open:** update the toolkit [file]', stop_hook_active: false, turn_id: 'turn-3' })
  assert.equal(aq('items', { all: true }).items.length, 2, 'raised again, not added')
  assert.equal(aq('items', { all: true }).items[0].proposal, 'file', 'with the proposal written after it')
  assert.match(aq('list').requests.find(r => r.source === 'turn-end').title, /deploy it to staging/)
  const told = ctx(hook('prompt', { prompt: 'what is left?' }))
  assert.match(told, new RegExp(`${its[0].id}: Update the toolkit`))
  const call = server()
  const done = await call('attention_item', { id: its[1].id, state: 'filed', filed_as: 'PROJ-7' })
  assert.equal(done.ok, true)
  assert.deepEqual(aq('items', { all: true }).items.map(i => i.id), [its[0].id])
})

test('Codex keeps a turn\'s items even when an answer is waiting, and marks the thread busy while a turn runs', async () => {
  profile({ auto_cards: true, open_items: true })
  hook('prompt', { prompt: 'go on' })
  const { DatabaseSync } = await import('node:sqlite')
  const busy = () => { const d = new DatabaseSync(env.AQ_DB); const r = d.prepare('SELECT busy FROM lanes').get(); d.close(); return r.busy }
  assert.equal(busy(), 1, 'a turn is running')
  const pub = await server()('attention_publish', DECISION)
  answer(pub.id)
  const out = hook('stop', { last_assistant_message: 'Half done.\n\n**Open:** Write the migration [do]', stop_hook_active: false, turn_id: 'turn-9' })
  assert.equal(out?.decision, 'block', 'the answer goes in first')
  assert.deepEqual(aq('items', { all: true }).items.map(i => [i.text, i.proposal]), [['Write the migration', 'do']])
  assert.equal(busy(), 0, 'the turn ended')
})

test('Codex holds a turn open once when its block leaves an open item off it; the card of that turn stands', async () => {
  profile({ auto_cards: true, open_items: true })
  const stop = (text, turn, held = false) => hook('stop', { last_assistant_message: text, stop_hook_active: held, turn_id: turn })
  const items = () => aq('items', { all: true, closed: true }).items
  assert.equal(stop('Planned.\n\n**Open:** Build the map view; Check the camera lens', 'turn-1'), null, 'nothing left off')
  const out = stop('Built.\n\nShould I publish the help articles now?\n\n**Open:** Check the camera lens', 'turn-2')
  assert.equal(out?.decision, 'block')
  assert.match(out.reason, /leaves off an item that is still open/)
  assert.match(out.reason, /- it-[0-9a-f]{6}: Build the map view/)
  assert.doesNotMatch(out.reason, /camera lens/)
  const cards = () => aq('list', {}).requests.filter(r => r.source === 'turn-end')
  assert.deepEqual(cards().map(r => r.title), ['Should I publish the help articles now?'], 'the card is made before the turn is held')
  const counted = items().map(i => i.unlisted)
  assert.equal(stop('Settled it as done.', 'turn-2', true), null, 'held once: the turn ends')
  assert.deepEqual(items().map(i => i.unlisted), counted, 'the one-line reply is not a turn that went by')
  assert.equal(cards().length, 1)
  assert.equal(stop('Done.\n\n**Open:** Check the camera lens', 'turn-3'), null, 'not asked about twice')
  assert.match(ctx(hook('prompt', { prompt: 'what is left?' })), /Build the map view \(left off your last open items block\)/)
})

test('an answer that arrives as a Codex turn ends takes the question about a left-off item with it, without asking for a one-line reply', async () => {
  profile({ auto_cards: true, open_items: true })
  hook('prompt', { prompt: 'go on' })
  hook('stop', { last_assistant_message: 'Planned.\n\n**Open:** Build the map view; Check the camera lens', stop_hook_active: false, turn_id: 'turn-1' })
  hook('prompt', { prompt: 'go on' })
  const pub = await server()('attention_publish', DECISION)
  answer(pub.id)
  const out = hook('stop', { last_assistant_message: 'Built.\n\n**Open:** Check the camera lens', stop_hook_active: false, turn_id: 'turn-2' })
  assert.equal(out?.decision, 'block')
  assert.match(out.reason, new RegExp(`\\[needs-attention ${pub.id} `), 'the answer')
  assert.match(out.reason, /leaves off an item that is still open/)
  assert.match(out.reason, /- it-[0-9a-f]{6}: Build the map view/)
  assert.match(out.reason, /then act on the answer above/)
  assert.doesNotMatch(out.reason, /reply in one line|has not typed anything/)
})

test('Codex counts the turns that end without naming an open item, and the agent closes one that repeats another', async () => {
  profile({ auto_cards: true, open_items: true })
  const stop = (text, turn) => hook('stop', { last_assistant_message: text, stop_hook_active: false, turn_id: turn })
  const items = () => aq('items', { all: true, closed: true }).items
  stop('Nothing is left.', 'turn-1')
  stop('Sent for review.\n\n**Open:** Apply your comments once you have been through the list', 'turn-2')
  stop('It is the second file.', 'turn-3')
  stop('Posted.\n\n**Open:** Apply review comments from the thread', 'turn-4')
  stop('Yes.', 'turn-5')
  assert.deepEqual(items().map(i => i.unlisted), [3, 1], 'also turns with no items block')
  const told = ctx(hook('prompt', { prompt: 'what is left?' }))
  assert.match(told, /once you have been through the list \(not listed at the end of your last 3 turns\)/)
  const [old, kept] = items()
  const res = await server()('attention_item', { id: old.id, state: 'duplicate', duplicate_of: kept.id })
  assert.deepEqual([res.ok, res.kept, res.open_items], [true, kept.id, 1])
  assert.deepEqual(items().map(i => i.state), ['duplicate', 'open'])
})

test('the MCP server lists attention_item only when open_items is on', async () => {
  const list = () => JSON.parse(execFileSync('node', ['--no-warnings', SERVER], { env, encoding: 'utf8', input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n' })).result.tools.map(t => t.name)
  profile({ open_items: false })
  assert.equal(list().includes('attention_item'), false)
  profile({ open_items: true })
  assert.equal(list().includes('attention_item'), true)
})
