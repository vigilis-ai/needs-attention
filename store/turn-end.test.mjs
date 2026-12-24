// Go-ahead cards and cards the mod posts from the end of a turn (source turn-end).
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const AQ = join(dirname(fileURLToPath(import.meta.url)), 'aq.mjs')
let db, dir

const aq = (cmd, args = {}, env = {}) => JSON.parse(execFileSync('node', ['--no-warnings', AQ, cmd, JSON.stringify(args)], {
  env: { ...process.env, AQ_DB: db, AQ_OVERLAY: join(dir, 'profile.json'), ...env },
  encoding: 'utf8',
}))
const TURN_END = {
  kind: 'decision', ask_type: 'go-ahead', source: 'turn-end', title: 'Should I go ahead?', ask: 'Step 3 next. Should I go ahead?',
  blocked: 'this conversation', continues: 'nothing', defer_consequence: 'paused',
}
const pub = (extra = {}) => aq('publish', { lane: 'web', session: 's', cwd: '/w', ...TURN_END, ...extra })
const card = id => aq('list', { all: true }).requests.find(r => r.id === id)

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'aq-turn-')); db = join(dir, 'q.db') })

test('a go-ahead card gets a one-press Go ahead option and records how it was asked', () => {
  const c = card(pub().id)
  assert.deepEqual(c.options, ['Go ahead'])
  assert.equal(c.ask_type, 'go-ahead')
  assert.equal(c.source, 'turn-end')
})

test('an agent card records its ask type from its kind and its source as agent', () => {
  const c = card(aq('publish', { lane: 'web', kind: 'checkin', title: 't', ask: 'a', blocked: 'b', continues: 'c', defer_consequence: 'd' }).id)
  assert.equal(c.ask_type, 'check-in')
  assert.equal(c.source, 'agent')
})

test('go-ahead is only for decisions; unknown ask types and sources are refused', () => {
  assert.match(pub({ kind: 'checkin' }).error, /go-ahead is a decision/)
  assert.match(pub({ ask_type: 'nudge' }).error, /ask_type must be one of/)
  assert.match(pub({ source: 'cron' }).error, /source must be one of/)
})

test('answered from the queue: delivered as the answer to the question, then closed without the agent resolving it', () => {
  const { id } = pub()
  assert.equal(aq('respond', { id, rev: 1, response: 'reply', text: 'Go ahead' }).ok, true)
  const [d] = aq('pending', { lane: 'web' }).deliveries
  assert.match(d.message, /answered, from their queue, the question you ended a turn with/)
  assert.match(d.message, /"Go ahead"/)
  assert.match(d.message, /no need to call attention_resolve/)
  aq('delivered', { id, lane: 'web', rev: d.rev, session: 's' })
  assert.equal(card(id).state, 'resolved')
})

test('a deferred turn-end card stays open after delivery', () => {
  const { id } = pub()
  aq('respond', { id, rev: 1, response: 'defer' })
  const [d] = aq('pending', { lane: 'web' }).deliveries
  aq('delivered', { id, lane: 'web', rev: d.rev, session: 's' })
  assert.equal(card(id).state, 'deferred')
})

test('answered in the session: open turn-end cards of the lane close with the time, not the text', () => {
  const a = pub()
  const other = aq('publish', { lane: 'api', session: 's2', cwd: '/w', ...TURN_END })
  const agent = aq('publish', { lane: 'web', kind: 'checkin', title: 't', ask: 'a', blocked: 'b', continues: 'c', defer_consequence: 'd' })
  const r = aq('answered-here', { lane: 'web' })
  assert.deepEqual(r.closed, [a.id])
  const c = card(a.id)
  assert.equal(c.state, 'resolved')
  assert.equal(c.response_text, '(answered in the session)')
  assert.ok(c.responded_at)
  assert.equal(aq('pending', { lane: 'web' }).deliveries.length, 0, 'nothing is delivered back into the session')
  assert.equal(card(other.id).state, 'awaiting_human')
  assert.equal(card(agent.id).state, 'awaiting_human')
})

test('a reply that settles one card leaves the others open, aside, and answerable from the queue', () => {
  const a = pub({ title: 'Export as CSV?' }).id, b = pub({ title: 'Delete the old branches?' }).id
  assert.deepEqual(aq('answered-here', { lane: 'web', ids: [b] }).closed, [b])
  assert.equal(card(b).state, 'resolved')
  assert.equal(card(a).state, 'awaiting_human')
  assert.equal(card(a).aside, true)
  assert.equal(aq('respond', { id: a, rev: card(a).rev, response: 'reply', text: 'CSV is fine' }).ok, true)
  assert.match(aq('pending', { lane: 'web' }).deliveries[0].message, /CSV is fine/)
})

test('an older card is aside once a later one is answered or closed anywhere, and deferring it keeps it aside', () => {
  for (const close of [id => aq('respond', { id, rev: 1, response: 'reply', text: 'yes' }), id => aq('not-a-question', { id, rev: 1 }), id => aq('dismiss', { id })]) {
    const a = pub({ title: 'Export as CSV?' }).id, b = pub({ title: 'Delete the old branches?' }).id
    assert.equal(card(a).aside, false)
    assert.equal(close(b).ok, true)
    assert.equal(card(a).aside, true)
    aq('respond', { id: a, rev: card(a).rev, response: 'defer' })
    assert.equal(card(a).aside, true)
    aq('dismiss', { id: a })
  }
})

test('profile auto_cards must be a boolean and is returned with the profile', () => {
  const profile = { version: 1, enabled: true, name: 'Pat', preferences: [], reminders: [] }
  writeFileSync(join(dir, 'profile.json'), JSON.stringify({ ...profile, auto_cards: true }))
  assert.equal(aq('overlay').profile.auto_cards, true)
  writeFileSync(join(dir, 'profile.json'), JSON.stringify({ ...profile, auto_cards: 'yes' }))
  assert.match(aq('overlay').error, /auto_cards must be a boolean/)
})

test('not a question: the turn-end card closes for every lane, nothing is delivered, its ending is kept as an example', () => {
  const { id } = pub()
  assert.equal(aq('ending', { id, text: 'Done.\n\n**Public?** No, it is private.' }).ok, true)
  const res = aq('not-a-question', { id, rev: card(id).rev })
  assert.equal(res.ok, true)
  assert.equal(res.kept, true)
  const c = card(id)
  assert.equal(c.state, 'withdrawn')
  assert.equal(c.note, 'not a question')
  assert.deepEqual(aq('pending', { lane: 'web' }).deliveries, [])
  const [cand] = aq('corpus-candidates').candidates
  assert.equal(cand.id, id)
  assert.equal(cand.label, 'none')
  assert.match(cand.text, /Public\?/)
  assert.equal(aq('corpus-exported', { ids: [id] }).exported, 1)
  assert.deepEqual(aq('corpus-candidates').candidates, [])
})

test('not a question is refused for an agent card and for a stale rev', () => {
  const agent = aq('publish', { lane: 'web', kind: 'decision', title: 't', ask: 'a', blocked: 'b', continues: 'c', defer_consequence: 'd' })
  assert.match(aq('not-a-question', { id: agent.id, rev: 1 }).error, /only an end-of-turn card/)
  const { id } = pub()
  assert.equal(aq('not-a-question', { id, rev: 99 }).error, 'stale')
})

test('a missed example is kept with its label; an unlabelled ending is not a corpus candidate', () => {
  const a = pub().id
  const b = pub({ title: 'Other?', ask: 'Other?', supersedes: a }).id
  aq('ending', { id: a, text: 'Plain reply.' })
  aq('ending', { id: b, text: 'Tell me which one you want.', label: 'card' })
  assert.deepEqual(aq('corpus-candidates').candidates.map(c => [c.id, c.label]), [[b, 'card']])
  assert.match(aq('ending', { id: b, text: 'x', label: 'maybe' }).error, /label must be/)
})

test('a conversation copied under a new session id joins the open cards of the one it came from (S14)', () => {
  aq('identify', { session: 's', cwd: '/w' })
  const lane = aq('identify', { session: 's', cwd: '/w' }).lane
  const open = aq('publish', { lane, session: 's', cwd: '/w', ...TURN_END, title: 'Delete the old branches?' }).id
  const done = aq('publish', { lane, session: 's', cwd: '/w', ...TURN_END, title: 'Export as CSV?' }).id
  aq('answered-here', { lane, ids: [done] })
  const copy = aq('identify', { session: 's2', cwd: '/w' }).lane
  assert.notEqual(copy, lane)
  // Only from a session the store knows, in the same folder.
  assert.equal(aq('carry', { lane: copy, session: 's2', cwd: '/elsewhere', from_lane: lane, from_session: 's' }).ok, false)
  assert.equal(aq('carry', { lane: copy, session: 's2', cwd: '/w', from_lane: 'other', from_session: 's' }).ok, false)
  assert.deepEqual(aq('carry', { lane: copy, session: 's2', cwd: '/w', from_lane: lane, from_session: 's' }).carried, [open])
  assert.deepEqual(aq('carry', { lane: copy, session: 's2', cwd: '/w', from_lane: lane, from_session: 's' }).carried, [])
  assert.deepEqual(card(open).lanes.map(l => l.lane).sort(), [copy, lane].sort())
  // Answered in the copy, it closes for both.
  assert.deepEqual(aq('answered-here', { lane: copy, ids: [open] }).closed, [open])
  assert.equal(card(open).state, 'resolved')
})

test('a card a copy joined is aside once the copy answers a later question of its own', () => {
  const lane = aq('identify', { session: 's', cwd: '/w' }).lane
  const old = aq('publish', { lane, session: 's', cwd: '/w', ...TURN_END, title: 'Delete the old branches?' }).id
  const copy = aq('identify', { session: 's2', cwd: '/w' }).lane
  aq('carry', { lane: copy, session: 's2', cwd: '/w', from_lane: lane, from_session: 's' })
  assert.equal(card(old).aside, false)
  const mine = aq('publish', { lane: copy, session: 's2', cwd: '/w', ...TURN_END, title: 'Export as CSV?' }).id
  aq('answered-here', { lane: copy, ids: [mine] })
  assert.equal(card(old).aside, true)
})

// --- the original of a conversation sent to the background (S14) ---------------------------------
// It runs on and keeps its lane, but has no session: it says so with each sync (parked).
const sync = (lane, extra = {}, env = {}) => aq('sync', { lane, token: `t-${lane}`, session: `s-${lane}`, cwd: '/w', ...extra }, env)
const copied = (title = 'Delete the old branches?') => {
  sync('web')
  const id = aq('publish', { lane: 'web', token: 't-web', session: 's-web', cwd: '/w', ...TURN_END, title }).id
  sync('copy')
  aq('carry', { lane: 'copy', token: 't-copy', session: 's-copy', cwd: '/w', from_lane: 'web', from_session: 's-web' })
  return id
}
const shape = id => [card(id).origin_lane, card(id).state, card(id).lanes.map(l => l.lane)]

test('a session left without one hands its cards to the copy of its conversation, which answers for them alone', () => {
  const id = copied()
  aq('broker-sent', { sent: [{ id, state: 'open' }] })
  assert.deepEqual(shape(id), ['web', 'awaiting_human', ['web', 'copy']])
  sync('web', { parked: true })
  assert.deepEqual(shape(id), ['copy', 'awaiting_human', ['copy']], 'at the very sync that says so')
  const ledger = JSON.parse(execFileSync('node', ['--no-warnings', join(dirname(AQ), 'ledger.mjs'), 'broker-asks', JSON.stringify({ ids: [id] })], { env: { ...process.env, AQ_DB: db }, encoding: 'utf8' })).records[0]
  assert.deepEqual([ledger.lane, ledger.sessionId, ledger.state], ['copy', 's-copy', 'open'], 'what the broker is sent names the copy')
  // Answered from the pane or the broker: the copy takes it, and nothing waits on the original.
  aq('respond', { id, rev: card(id).rev, response: 'reply', text: 'Yes', via: 'duet' })
  assert.deepEqual(aq('pending', { lane: 'web' }).deliveries, [])
  const [d] = aq('pending', { lane: 'copy' }).deliveries
  aq('delivered', { id, lane: 'copy', token: 't-copy', rev: d.rev })
  assert.equal(card(id).state, 'resolved')
  assert.deepEqual(sync('copy').broker_left, [id], 'and closes it at the broker')
})

test('a card already answered, waiting on a session that has none, closes on the copy\'s word', () => {
  const id = copied()
  aq('respond', { id, rev: card(id).rev, response: 'reply', text: 'Yes' })
  const [d] = aq('pending', { lane: 'copy' }).deliveries
  aq('delivered', { id, lane: 'copy', token: 't-copy', rev: d.rev })
  assert.equal(card(id).state, 'human_responded', 'the original has yet to take it')
  sync('web', { parked: true })
  assert.deepEqual(shape(id), ['copy', 'resolved', ['copy']])
})

test('only a process that says it has no session hands over: a lapsed lease, as after sleep, moves nothing', async () => {
  const id = copied()
  const { DatabaseSync } = await import('node:sqlite')
  const d = new DatabaseSync(db)
  d.prepare("UPDATE lanes SET last_seen = ? WHERE lane = 'web'").run(new Date(Date.now() - 36e5).toISOString())
  d.close()
  sync('copy')
  assert.deepEqual(shape(id), ['web', 'awaiting_human', ['web', 'copy']])
  // It says so, then has a session again: what moved stays with the copy, and it is itself again.
  sync('web', { parked: true })
  assert.equal(card(id).origin_lane, 'copy')
  const mine = aq('publish', { lane: 'web', token: 't-web', session: 's-web', cwd: '/w', ...TURN_END, title: 'Export as CSV?' }).id
  sync('web')
  sync('copy')
  assert.deepEqual([card(id).origin_lane, card(mine).origin_lane], ['copy', 'web'])
})

test('of two copies of the conversation, the card goes to the one still running, not to one that has ended', async () => {
  const id = copied()
  sync('copy2')
  aq('carry', { lane: 'copy2', token: 't-copy2', session: 's-copy2', cwd: '/w', from_lane: 'web', from_session: 's-web' })
  const { DatabaseSync } = await import('node:sqlite')
  const stale = lane => { const d = new DatabaseSync(db); d.prepare('UPDATE lanes SET last_seen = ? WHERE lane = ?').run(new Date(Date.now() - 36e5).toISOString(), lane); d.close() }
  stale('copy')
  sync('web', { parked: true })
  assert.deepEqual(shape(id), ['copy2', 'awaiting_human', ['copy', 'copy2']])
})

test('with no copy running, the card goes to the one that joined last', async () => {
  const id = copied()
  sync('copy2')
  aq('carry', { lane: 'copy2', token: 't-copy2', session: 's-copy2', cwd: '/w', from_lane: 'web', from_session: 's-web' })
  const { DatabaseSync } = await import('node:sqlite')
  const d = new DatabaseSync(db)
  d.prepare("UPDATE lanes SET last_seen = ? WHERE lane IN ('copy', 'copy2')").run(new Date(Date.now() - 36e5).toISOString())
  d.close()
  sync('web', { parked: true })
  assert.equal(card(id).origin_lane, 'copy2')
})

test('a card goes only to the copy of that conversation, never to another session that shares it', () => {
  sync('web')
  const SHARED = { kind: 'action', title: 'Sign in again', ask: 'Sign in again in your own terminal.', blocked: 'the deploy', continues: 'tests', defer_consequence: 'the deploy waits', dedupe_key: 'sso:demo', verify_command: 'aws sts get-caller-identity --profile demo' }
  const id = aq('publish', { lane: 'web', token: 't-web', session: 's-web', cwd: '/w', ...SHARED }).id
  sync('api')
  assert.equal(aq('publish', { lane: 'api', token: 't-api', session: 's-api', cwd: '/w', ...SHARED }).id, id)
  sync('web', { parked: true })
  sync('api')
  assert.deepEqual(shape(id), ['web', 'awaiting_human', ['web', 'api']], 'api is not its copy')
  sync('copy')
  assert.deepEqual(aq('carry', { lane: 'copy', token: 't-copy', session: 's-copy', cwd: '/w', from_lane: 'web', from_session: 's-web' }).cards_moved, [id], 'a copy made after it said so takes them as it joins')
  assert.deepEqual(shape(id), ['copy', 'awaiting_human', ['api', 'copy']])
})

test('a session without one is not given the stand-in, and its closed cards are closed at the broker by any session', async () => {
  sync('web')
  const id = aq('publish', { lane: 'web', token: 't-web', session: 's-web', cwd: '/w', ...TURN_END, title: 'Delete the old branches?' }).id
  aq('broker-sent', { sent: [{ id, state: 'open' }] })
  aq('answered-here', { lane: 'web', token: 't-web', ids: [id] })
  assert.deepEqual(sync('other').broker_left, [], 'its own session is running, and closes it there')
  sync('web', { parked: true })
  assert.deepEqual(sync('other').broker_left, [id])
  assert.equal(sync('web', { parked: true, stand_in: true }, { AQ_STAND_IN: '1' }).stand_in.length, 0)
  const { DatabaseSync } = await import('node:sqlite')
  const parkedAt = () => { const d = new DatabaseSync(db); const r = d.prepare("SELECT parked_at FROM lanes WHERE lane = 'web'").get(); d.close(); return r.parked_at }
  assert.ok(parkedAt())
  sync('web')
  assert.equal(parkedAt(), null, 'cleared the moment it stops saying so')
})

test('list reads a queue from before cards had a source, which it opens read-only and never migrates', async () => {
  const id = pub().id
  const { DatabaseSync } = await import('node:sqlite')
  const d = new DatabaseSync(db)
  d.exec('ALTER TABLE requests DROP COLUMN source')
  d.close()
  const r = aq('list', { all: true })
  assert.equal(r.ok, true)
  assert.equal(r.requests.find(x => x.id === id).aside, false)
})

test('profile open_items must be a boolean', () => {
  const profile = { version: 1, enabled: true, name: 'Pat', preferences: [], reminders: [] }
  writeFileSync(join(dir, 'profile.json'), JSON.stringify({ ...profile, open_items: true }))
  assert.equal(aq('overlay').profile.open_items, true)
  writeFileSync(join(dir, 'profile.json'), JSON.stringify({ ...profile, open_items: 'yes' }))
  assert.match(aq('overlay').error, /open_items must be a boolean/)
})
