// Open items (docs/scenarios.md, Open items): work a session leaves open that is not a decision.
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
  env: { ...process.env, AQ_DB: db, AQ_OVERLAY: join(dir, 'profile.json'), ...env }, encoding: 'utf8',
}))
const raise = (raise, again = [], lane = 'web') => aq('items-raise', { lane, token: `t-${lane}`, session: 's', cwd: '/w', raise, again })
const item = id => aq('items', { all: true, closed: true }).items.find(i => i.id === id)

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'aq-items-')); db = join(dir, 'q.db') })

test('raised items are open in their lane; one raised again is counted, not added', () => {
  const [a, b] = raise(['Update the toolkit', 'File the resume gap']).raised
  assert.match(a, /^it-[0-9a-f]{6}$/)
  assert.deepEqual(aq('items', { lane: 'web' }).items.map(i => i.text), ['Update the toolkit', 'File the resume gap'])
  assert.deepEqual(aq('items', { lane: 'other' }).items, [])
  raise([], [a])
  assert.equal(item(a).reraised, 1)
  assert.equal(aq('items', { lane: 'web' }).items.length, 2)
  aq('items-carried', { lane: 'web' })
  assert.equal(item(b).turns_carried, 1)
})

test('the agent settles an item done or filed; only the person drops one; a settled item stays settled', () => {
  const [a, b, c] = raise(['Update the toolkit', 'File the resume gap', 'Tidy the notes']).raised
  assert.equal(aq('item-settle', { id: a, lane: 'web', state: 'dropped' }).ok, false)
  assert.match(aq('item-settle', { id: b, lane: 'web', state: 'filed' }).error, /filed_as/)
  assert.equal(aq('item-settle', { id: a, lane: 'other', state: 'done' }).ok, false, 'another lane cannot settle it')
  assert.equal(aq('item-settle', { id: a, lane: 'web', state: 'done' }).ok, true)
  assert.equal(aq('item-settle', { id: b, lane: 'web', state: 'filed', filed_as: 'PROJ-12' }).ok, true)
  assert.equal(aq('item-settle', { id: c, state: 'dropped', by: 'person' }).ok, true)
  assert.deepEqual([item(a), item(b), item(c)].map(i => [i.state, i.settled_by, i.filed_as]),
    [['done', 'agent', null], ['filed', 'agent', 'PROJ-12'], ['dropped', 'person', null]])
  assert.equal(aq('item-settle', { id: a, lane: 'web', state: 'filed', filed_as: 'X-1' }).already, true)
  assert.deepEqual(aq('items', { lane: 'web' }).items, [])
})

test('empty, credential-looking and surplus items are not kept, and long ones are cut', () => {
  const r = raise(['', '   ', 'export TOKEN=ghp_' + 'a'.repeat(36), 'x'.repeat(300), ...Array.from({ length: 12 }, (_, i) => `Step ${i}`)])
  const texts = aq('items', { lane: 'web' }).items.map(i => i.text)
  assert.equal(texts.some(t => /ghp_/.test(t)), false)
  assert.equal(texts[0].length, 200)
  assert.equal(r.raised.length, 7, 'ten considered: three dropped, seven kept')
})

test('a sync tells the lane how many items it has open', () => {
  raise(['Update the toolkit'])
  assert.equal(aq('sync', { lane: 'web', token: 't', session: 's', cwd: '/w' }).items, 1)
})

// --- wrap-up cards ------------------------------------------------------------------------------
const PROFILE = { version: 1, enabled: true, name: 'Pat', preferences: [], reminders: [] }
const itemsOn = (on = true) => writeFileSync(join(dir, 'profile.json'), JSON.stringify({ ...PROFILE, open_items: on }))
const card = id => aq('list', { all: true }).requests.find(r => r.id === id)
const cards = () => aq('list', {}).requests.filter(r => r.source === 'wrap-up')
const live = (lane, cwd = '/w', busy = false) => aq('sync', { lane, token: `t-${lane}`, session: `s-${lane}`, cwd, busy })
// A session that ended: its lane last seen an hour ago.
const gone = async lane => {
  const { DatabaseSync } = await import('node:sqlite')
  const d = new DatabaseSync(db)
  d.prepare('UPDATE lanes SET last_seen = ? WHERE lane = ?').run(new Date(Date.now() - 36e5).toISOString(), lane)
  d.close()
}
const QUIET = { AQ_WRAPUP_QUIET_MS: '0' }

test('the session ends: one wrap-up card lists its items with the proposals; accepting drops the proposed drops and agrees the rest', async () => {
  itemsOn()
  live('web')
  const [a, b, c] = aq('items-raise', { lane: 'web', token: 't-web', session: 's-web', cwd: '/w',
    raise: [{ text: 'Update the toolkit', proposal: 'do' }, { text: 'Rename the helper', proposal: 'drop' }, 'File the resume gap'] }).raised
  const { id } = aq('wrapup', { lane: 'web', token: 't-web', ended: true })
  const r = card(id)
  assert.equal(r.source, 'wrap-up')
  assert.equal(r.title, '3 open items left in web')
  assert.deepEqual(r.options, ['Accept the proposals', 'Keep them all open'])
  assert.match(r.ask, new RegExp(`${a}: Update the toolkit \\(proposed: do it now\\)`))
  assert.match(r.ask, new RegExp(`${c}: File the resume gap \\(no proposal\\)`))
  assert.equal(aq('wrapup', { lane: 'web', token: 't-web' }).id, null, 'nothing new since: no second card')
  // Answered seconds after the session ended: it let go of its lane, so the card closes now.
  aq('respond', { id, rev: r.rev, response: 'reply', text: 'Accept the proposals' })
  assert.deepEqual([item(a), item(b), item(c)].map(i => [i.state, i.accepted]), [['open', 1], ['dropped', 0], ['open', 0]], 'no proposal: nothing to accept')
  assert.equal(item(b).settled_by, 'person')
  assert.equal(card(id).state, 'resolved', 'the ended session cannot take the answer: the card closes')
})

test('a reply settles items one by one; agreed items of an ended session go to the next session in that folder', async () => {
  itemsOn()
  live('web')
  const [a, b, c] = raise(['Update the toolkit', 'Rename the helper', 'File the resume gap']).raised
  const { id } = aq('wrapup', { lane: 'web', token: 't-web' })
  await gone('web')
  aq('respond', { id, rev: card(id).rev, response: 'reply', text: `drop ${b}, done ${c}. do ${a}` })
  assert.deepEqual([item(a), item(b), item(c)].map(i => i.state), ['open', 'dropped', 'done'])
  live('next')
  const next = aq('items', { lane: 'next', cwd: '/w' }).items
  assert.deepEqual(next.map(i => i.id), [a], 'the agreed item, for the next session here')
  assert.deepEqual(aq('items', { lane: 'next', cwd: '/elsewhere' }).items, [])
  assert.equal(live('next').items, 1, 'counted in the next session\'s status')
  aq('items-raise', { lane: 'next', token: 't-next', session: 's-next', cwd: '/w', again: [{ id: a, proposal: 'file' }] })
  assert.equal(item(a).reraised, 1, 'named again by the next session: counted, not added')
  assert.equal(aq('items-raise', { lane: 'other', token: 't-other', cwd: '/elsewhere', again: [a] }).ok, true)
  assert.equal(item(a).reraised, 1, 'not from another folder')
  assert.equal(aq('item-settle', { id: a, lane: 'next', token: 't-next', state: 'done' }).ok, true)
})

test('a conversation continued under a new session takes its open items with it', () => {
  live('web')
  const [a] = raise(['Update the toolkit']).raised
  live('copy')
  const r = aq('carry', { lane: 'copy', token: 't-copy', session: 's-copy', cwd: '/w', from_lane: 'web', from_session: 's-web' })
  assert.equal(r.items_moved, 1)
  assert.deepEqual(aq('items', { lane: 'copy' }).items.map(i => i.id), [a])
  assert.deepEqual(aq('items', { lane: 'web' }).items, [])
})

test('a live session answering its wrap-up gets the answer; the card closes when it arrives', () => {
  itemsOn()
  live('web')
  raise(['Update the toolkit'])
  const { id } = aq('wrapup', { lane: 'web', token: 't-web' })
  aq('respond', { id, rev: card(id).rev, response: 'reply', text: 'Keep them all open' })
  const [d] = aq('pending', { lane: 'web' }).deliveries
  assert.match(d.message, /answered the wrap-up/)
  aq('delivered', { id, lane: 'web', token: 't-web', rev: d.rev })
  assert.equal(card(id).state, 'resolved')
  assert.equal(aq('items', { lane: 'web' }).items.length, 1, 'kept open')
})

test('items quiet for half an hour get a card from any running session: a live one its own, ended ones one per folder', async () => {
  itemsOn()
  for (const l of ['web', 'busy', 'old1', 'old2', 'far']) live(l, l === 'far' ? '/far' : '/w', l === 'busy')
  for (const l of ['web', 'busy', 'old1', 'old2', 'far']) aq('items-raise', { lane: l, token: `t-${l}`, session: `s-${l}`, cwd: l === 'far' ? '/far' : '/w', raise: [`Step for ${l}`] })
  for (const l of ['old1', 'old2', 'far']) await gone(l)
  live('web', '/w')
  live('busy', '/w', true)
  aq('sync', { lane: 'watcher', token: 't-w', session: 's-w', cwd: '/x' }, QUIET)
  const titles = cards().map(r => r.title).sort()
  assert.deepEqual(titles, ['1 open item left in far', '1 open item left in web', '2 open items left in w by 2 ended sessions'])
  aq('sync', { lane: 'watcher', token: 't-w', session: 's-w', cwd: '/x' }, QUIET)
  assert.equal(cards().length, 3, 'no second card until the items are touched again')
})

test('with open_items off, quiet items raise no card', () => {
  itemsOn(false)
  live('web')
  raise(['Update the toolkit'])
  aq('sync', { lane: 'watcher', token: 't-w', session: 's-w', cwd: '/x' }, QUIET)
  assert.deepEqual(cards(), [])
})

test('a new wrap-up for the same session replaces the earlier one only when it covers all its open items', () => {
  itemsOn()
  live('web')
  raise(['Update the toolkit'])
  const first = aq('wrapup', { lane: 'web', token: 't-web' }).id
  raise(['Rename the helper'])
  const second = aq('wrapup', { lane: 'web', token: 't-web' }).id
  assert.notEqual(second, first)
  assert.equal(card(first).state, 'awaiting_human', 'its item is still only on the first card')
})

test('a store written before open items gets the items table', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  aq('list', {})
  aq('heartbeat', { lane: 'x' })
  const d = new DatabaseSync(db)
  d.exec('DROP TABLE items'); d.exec('PRAGMA user_version=1')
  d.close()
  assert.equal(raise(['Update the toolkit']).raised.length, 1)
})
