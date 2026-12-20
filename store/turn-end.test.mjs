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
