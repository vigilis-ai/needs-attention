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

test('the answer to a live session\'s wrap-up card names what it has the go-ahead for, so the turn it starts does the work', () => {
  itemsOn()
  live('web')
  const [a, b, c, d] = aq('items-raise', { lane: 'web', token: 't-web', session: 's-web', cwd: '/w',
    raise: [{ text: 'Homepage map cards', proposal: 'do' }, { text: 'The paper size bug', proposal: 'file' }, { text: 'Rename the helper', proposal: 'drop' }, 'Check the camera lens'] }).raised
  const { id } = aq('wrapup', { lane: 'web', token: 't-web' }) // not ended: the session keeps its lane and takes the answer
  aq('respond', { id, rev: card(id).rev, response: 'reply', text: 'Accept the proposals' })
  const said = () => aq('pending', { lane: 'web' }).deliveries.find(x => x.id === id)?.message
  assert.match(said(), /the user answered the wrap-up of this session's open items: "Accept the proposals"/)
  assert.match(said(), /go-ahead for these: start now, in this turn/)
  assert.ok(said().includes(`- ${a}: Homepage map cards (do it)\n- ${b}: The paper size bug (file it)\n`))
  assert.doesNotMatch(said(), /Rename the helper/, 'dropped: closed, and not named')
  assert.ok(said().includes(`Still open, with no go-ahead: ${d}.`), 'no proposal: nothing was accepted for it')
  assert.doesNotMatch(said(), /next message/)
  // Settled before the answer is taken: no longer on it.
  aq('item-settle', { id: a, lane: 'web', token: 't-web', state: 'done' })
  assert.match(said(), /go-ahead for this one/)
  assert.doesNotMatch(said(), /Homepage map cards/)
  assert.equal(item(c).state, 'dropped')
})

test('a wrap-up card kept open, or answered with drops alone, starts nothing', () => {
  itemsOn()
  live('web')
  const [a, b] = aq('items-raise', { lane: 'web', token: 't-web', session: 's-web', cwd: '/w',
    raise: [{ text: 'Homepage map cards', proposal: 'do' }, { text: 'Rename the helper', proposal: 'drop' }] }).raised
  const { id } = aq('wrapup', { lane: 'web', token: 't-web' }) // not ended: the session keeps its lane and takes the answer
  aq('respond', { id, rev: card(id).rev, response: 'reply', text: 'Keep them all open' })
  const said = aq('pending', { lane: 'web' }).deliveries.find(x => x.id === id).message
  assert.match(said, /They gave no go-ahead with this answer\. Still open, with no go-ahead: /)
  assert.ok(said.includes(a) && said.includes(b))
  assert.match(said, /Nothing new to start/)
  assert.doesNotMatch(said, /start now, in this turn/)
})

test('an item agreed to on an earlier card and listed again is no go-ahead from the later card', () => {
  itemsOn()
  live('web')
  const [a, b] = aq('items-raise', { lane: 'web', token: 't-web', session: 's-web', cwd: '/w',
    raise: [{ text: 'Homepage map cards', proposal: 'do' }, { text: 'Phone filter sheet', proposal: 'do' }] }).raised
  const first = aq('wrapup', { lane: 'web', token: 't-web' }).id
  aq('respond', { id: first, rev: card(first).rev, response: 'reply', text: `do ${a}, keep ${b}` })
  const take = id => { const d = aq('pending', { lane: 'web' }).deliveries.find(x => x.id === id); aq('delivered', { id, lane: 'web', rev: d.rev, session: 's-web', token: 't-web' }); return d.message }
  assert.ok(take(first).includes(`- ${a}: Homepage map cards (do it)`))
  assert.equal(item(a).agreed_on, first)
  // The session goes on, the person types, and both items are still open when it goes quiet again.
  aq('items-carried', { lane: 'web', token: 't-web', typed: 'what is left?' })
  const second = aq('wrapup', { lane: 'web', token: 't-web' }).id
  assert.ok(second && second !== first)
  assert.match(card(second).ask, new RegExp(`${a}: Homepage map cards`), 'the agreed item is listed again')
  aq('respond', { id: second, rev: card(second).rev, response: 'reply', text: 'Keep them all open' })
  const kept = take(second)
  assert.doesNotMatch(kept, /start now, in this turn/, 'keeping a card open starts nothing')
  assert.ok(kept.includes(`Still open, with no go-ahead: ${b}.`))
  assert.ok(kept.includes(`Agreed to earlier, and still open: ${a}.`))
  assert.equal(item(a).accepted, 1, 'the earlier agreement stands')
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

// --- items settled while their card waits -------------------------------------------------------
const settle = (id, lane = 'web', state = 'done') => aq('item-settle', { id, lane, token: `t-${lane}`, state })
const ledger = (cmd, args = {}) => JSON.parse(execFileSync('node', ['--no-warnings', join(dirname(AQ), 'ledger.mjs'), cmd, JSON.stringify(args)], { env: { ...process.env, AQ_DB: db, AQ_OVERLAY: join(dir, 'profile.json') }, encoding: 'utf8' })).records

test('settling the last open item closes the wrap-up card that lists it', () => {
  itemsOn()
  live('web')
  const [a, b] = raise(['Update the toolkit', 'File the resume gap']).raised
  const { id } = aq('wrapup', { lane: 'web', token: 't-web' })
  settle(a)
  settle(b)
  assert.equal(card(id).state, 'resolved', 'nothing on it is open')
  assert.deepEqual(cards(), [])
})

test('settling some items leaves the card listing only what is still open, with the right count', () => {
  itemsOn()
  live('web')
  const [a, b] = raise(['Update the toolkit', 'File the resume gap']).raised
  const { id } = aq('wrapup', { lane: 'web', token: 't-web' })
  settle(a)
  const r = card(id)
  assert.equal(r.state, 'awaiting_human')
  assert.equal(r.title, '1 open item left in web')
  assert.doesNotMatch(r.ask, new RegExp(a))
  assert.match(r.ask, new RegExp(b))
})

test('accepting applies the proposals the card showed, not ones changed since', () => {
  itemsOn()
  live('web')
  const [a] = raise([{ text: 'File the resume gap', proposal: 'file' }]).raised
  const { id, rev } = card(aq('wrapup', { lane: 'web', token: 't-web' }).id)
  raise([], [{ id: a, proposal: 'drop' }])
  aq('respond', { id, rev, response: 'reply', text: 'Accept the proposals' })
  assert.equal(item(a).state, 'open', 'the card said: file it')
})

test('attention_item says what became of the card, and how many items are open', () => {
  itemsOn()
  live('web')
  const [a, b] = raise(['Update the toolkit', 'File the resume gap']).raised
  const { id } = aq('wrapup', { lane: 'web', token: 't-web' })
  const [c] = raise(['Tidy the notes']).raised
  assert.deepEqual(settle(a), { ok: true, id: a, state: 'done', card: { id, state: 'waiting', open: 1 }, open_items: 2 })
  assert.deepEqual(settle(b).card, { id, state: 'closed' })
  assert.deepEqual(settle(b), { ok: true, already: true, id: b, state: 'done', card: { id, state: 'closed' }, open_items: 1 })
  assert.deepEqual(settle(c), { ok: true, id: c, state: 'done', open_items: 0 }, 'never on a card')
  const r = card(id)
  assert.equal(r.note, 'its items were settled: 2 done')
  assert.deepEqual(r.lanes.map(l => l.outcome), ['settled'])
})

test('an answer given before the last item is settled is kept and delivered', () => {
  itemsOn()
  live('web')
  const [a] = raise([{ text: 'Update the toolkit', proposal: 'do' }]).raised
  const { id } = aq('wrapup', { lane: 'web', token: 't-web' })
  aq('respond', { id, rev: 1, response: 'reply', text: 'Accept the proposals' })
  assert.equal(settle(a).card.state, 'answered')
  assert.equal(aq('pending', { lane: 'web' }).deliveries.length, 1)
})

test('an answer to the longer list applies to what is left; after the last one it is refused with the reason', () => {
  itemsOn()
  live('web')
  const [a, b] = raise([{ text: 'Update the toolkit', proposal: 'do' }, { text: 'Rename the helper', proposal: 'drop' }]).raised
  const one = aq('wrapup', { lane: 'web', token: 't-web' }).id
  settle(a)
  const res = aq('respond', { id: one, rev: 1, response: 'reply', text: 'Accept the proposals', shown: [a, b] })
  assert.equal(res.ok, true)
  assert.deepEqual(res.already_settled, [{ id: a, state: 'done' }])
  assert.equal(item(b).state, 'dropped')
  const [c] = raise(['File the resume gap']).raised
  const two = aq('wrapup', { lane: 'web', token: 't-web' }).id
  settle(c)
  const late = aq('respond', { id: two, rev: 1, response: 'reply', text: 'not yet' })
  assert.equal(late.ok, false)
  assert.equal(late.closed, true)
  assert.match(late.detail, /closed by itself: its items were settled: 1 done/)
})

const digest = async () => {
  itemsOn()
  for (const l of ['old1', 'old2']) { live(l); aq('items-raise', { lane: l, token: `t-${l}`, session: `s-${l}`, cwd: '/w', raise: [`Step for ${l}`] }); await gone(l) }
  aq('sync', { lane: 'watcher', token: 't-w', session: 's-w', cwd: '/x' }, QUIET)
  return { id: cards()[0].id, its: aq('items', { all: true }).items }
}

test('one card for several ended sessions shrinks across them, and closes for all, deferred or not', async () => {
  const { id, its } = await digest()
  aq('respond', { id, rev: 1, response: 'defer' })
  aq('item-settle', { id: its[0].id, by: 'person', state: 'done' })
  assert.equal(card(id).title, '1 open item left in w by 1 ended session')
  assert.equal(card(id).state, 'deferred')
  assert.deepEqual(aq('item-settle', { id: its[1].id, by: 'person', state: 'dropped' }).card, { id, state: 'closed' })
  assert.deepEqual([card(id).state, ...card(id).lanes.map(l => l.outcome)], ['resolved', 'settled', 'settled'])
})

test('a deferred card of ended sessions can be dismissed, also one 1.7.0 left with its lanes closed', async () => {
  const { id } = await digest()
  aq('respond', { id, rev: 1, response: 'defer' })
  const { DatabaseSync } = await import('node:sqlite')
  const d = new DatabaseSync(db)
  d.prepare("UPDATE request_lanes SET outcome = 'acknowledged' WHERE request_id = ?").run(id)
  d.close()
  assert.equal(aq('dismiss', { id }).state, 'withdrawn')
})

test('a sync closes cards an older version left waiting on settled items, and only those, whatever the switch says', async () => {
  itemsOn()
  const made = {}
  for (const l of ['all', 'some', 'none']) {
    live(l)
    const raised = aq('items-raise', { lane: l, token: `t-${l}`, session: `s-${l}`, cwd: '/w', raise: ['One', 'Two'] }).raised
    made[l] = { raised, id: aq('wrapup', { lane: l, token: `t-${l}` }).id }
  }
  const { DatabaseSync } = await import('node:sqlite')
  const d = new DatabaseSync(db)
  for (const i of [...made.all.raised, made.some.raised[0]]) d.prepare("UPDATE items SET state = 'done' WHERE id = ?").run(i)
  d.close()
  const before = card(made.none.id)
  itemsOn(false)
  live('watcher', '/x')
  assert.equal(card(made.all.id).state, 'resolved')
  assert.deepEqual([card(made.some.id).state, card(made.some.id).title], ['awaiting_human', '1 open item left in some'])
  const after = card(made.none.id)
  assert.deepEqual([after.state, after.rev, after.ask, after.updated_at], [before.state, before.rev, before.ask, before.updated_at])
})

test('an item settled and raised again is a new item on a new card; one that moves to a newer card leaves the old one', () => {
  itemsOn()
  live('web')
  const [a, b] = raise(['Update the toolkit', 'File the resume gap']).raised
  const first = aq('wrapup', { lane: 'web', token: 't-web' }).id
  raise([], [a])
  const second = aq('wrapup', { lane: 'web', token: 't-web' }).id
  assert.doesNotMatch(card(first).ask, new RegExp(a))
  assert.match(card(first).ask, new RegExp(b))
  settle(a); settle(b)
  const [again] = raise(['Update the toolkit']).raised
  const third = aq('wrapup', { lane: 'web', token: 't-web' }).id
  assert.notEqual(again, a)
  assert.deepEqual([first, second, third].map(i => card(i).state), ['resolved', 'resolved', 'awaiting_human'])
})

test('a wrap-up card goes with its items to the copy of a conversation: the copy is named, sends it and closes it', () => {
  itemsOn()
  live('web')
  aq('items-carried', { lane: 'web', token: 't-web', typed: 'thanks' })
  const [a, b] = raise(['Update the toolkit', 'File the resume gap']).raised
  const { id } = aq('wrapup', { lane: 'web', token: 't-web' })
  const { rev } = card(id)
  live('copy')
  const r = aq('carry', { lane: 'copy', token: 't-copy', session: 's-copy', cwd: '/w', from_lane: 'web', from_session: 's-web' })
  assert.deepEqual([r.carried, r.items_moved, r.cards_moved], [[id], 2, [id]])
  // The original is still running, as the one of a conversation sent to the background is.
  assert.equal(live('web').owner, true)
  const c = card(id)
  assert.deepEqual([c.origin_lane, c.title, c.rev, c.lanes.map(l => l.lane)], ['copy', '2 open items left in copy', rev, ['copy']])
  assert.deepEqual([ledger('broker-asks', { ids: [id] })[0]].map(x => [x.lane, x.sessionId, x.state]), [['copy', 's-copy', 'open']], 'what the broker is sent names the copy')
  assert.equal(aq('carry', { lane: 'copy', token: 't-copy', session: 's-copy', cwd: '/w', from_lane: 'web', from_session: 's-web' }).cards_moved, undefined, 'once')
  settle(a, 'copy')
  assert.equal(card(id).title, '1 open item left in copy')
  assert.deepEqual(settle(b, 'copy').card, { id, state: 'closed' })
  assert.deepEqual([card(id).state, ...card(id).lanes.map(l => l.outcome)], ['resolved', 'settled'])
})

test('the copy takes the answer to the card it now has; the session it came from is not waited on', () => {
  itemsOn()
  live('web')
  const [a] = raise([{ text: 'File the resume gap', proposal: 'file' }]).raised
  const { id } = aq('wrapup', { lane: 'web', token: 't-web' })
  live('copy')
  aq('carry', { lane: 'copy', token: 't-copy', session: 's-copy', cwd: '/w', from_lane: 'web', from_session: 's-web' })
  aq('respond', { id, rev: card(id).rev, response: 'reply', text: 'Accept the proposals', via: 'duet' })
  assert.deepEqual(aq('pending', { lane: 'web' }).deliveries, [])
  const [d] = aq('pending', { lane: 'copy' }).deliveries
  aq('delivered', { id, lane: 'copy', token: 't-copy', rev: d.rev })
  assert.equal(card(id).state, 'resolved')
  assert.equal(item(a).accepted, 1)
})

test('an answered card stays with both sessions: its answer is on its way', () => {
  itemsOn()
  live('web')
  raise(['Update the toolkit'])
  const { id } = aq('wrapup', { lane: 'web', token: 't-web' })
  aq('respond', { id, rev: card(id).rev, response: 'reply', text: 'Keep them all open' })
  live('copy')
  const r = aq('carry', { lane: 'copy', token: 't-copy', session: 's-copy', cwd: '/w', from_lane: 'web', from_session: 's-web' })
  assert.deepEqual([r.carried, r.cards_moved, card(id).origin_lane], [[id], undefined, 'web'])
  assert.deepEqual(card(id).lanes.map(l => l.lane), ['web', 'copy'])
})

test('one card for several ended sessions moves to a copy only once all it still lists is there', async () => {
  // Two ended sessions on one card, one of them resumed as a copy: the other still has an item on it.
  const { id } = await digest()
  aq('sync', { lane: 'again', token: 't-again', session: 's-again', cwd: '/w' })
  const c = aq('carry', { lane: 'again', token: 't-again', session: 's-again', cwd: '/w', from_lane: 'old1', from_session: 's-old1' })
  assert.deepEqual([c.items_moved, c.cards_moved, card(id).origin_lane], [1, undefined, 'old1'])
  const left = aq('items', { all: true }).items.find(i => i.lane === 'old2')
  assert.deepEqual(aq('item-settle', { id: left.id, by: 'person', state: 'done' }).card, { id, state: 'waiting', open: 1 })
  aq('sync', { lane: 'watcher', token: 't-w', session: 's-w', cwd: '/x' })
  assert.deepEqual([card(id).origin_lane, card(id).title], ['again', '1 open item left in again'])
  assert.deepEqual(card(id).lanes.map(l => l.lane), ['old2', 'again'], 'the session it left is off it; the other ended one closes with it')
})

test('a sync moves a card that a copy made by an older version left with the session it came from', async () => {
  itemsOn()
  live('web')
  const [a] = raise(['Update the toolkit']).raised
  const { id } = aq('wrapup', { lane: 'web', token: 't-web' })
  live('copy')
  // What 1.9.0 left: the copy on the card and the item with it, the card still the original's.
  const { DatabaseSync } = await import('node:sqlite')
  const d = new DatabaseSync(db)
  d.prepare("INSERT INTO request_lanes (request_id, lane, session, cwd, joined_at) VALUES (?, 'copy', 's-copy', '/w', ?)").run(id, new Date(Date.now() + 1000).toISOString())
  d.prepare("UPDATE items SET lane = 'copy', session = 's-copy' WHERE id = ?").run(a)
  d.close()
  assert.equal(card(id).origin_lane, 'web')
  aq('sync', { lane: 'other', token: 't-other', session: 's-other', cwd: '/x' })
  assert.deepEqual([card(id).origin_lane, card(id).title, card(id).lanes.map(l => l.lane)], ['copy', '1 open item left in copy', ['copy']])
  assert.equal(aq('events', { id }).events.filter(e => e.type === 'moved').length, 1)
  aq('sync', { lane: 'other', token: 't-other', session: 's-other', cwd: '/x' })
  assert.equal(aq('events', { id }).events.filter(e => e.type === 'moved').length, 1, 'once')
})

test('a card that closed while the broker holds it open is closed there by the copy too, the original being unable to', () => {
  itemsOn()
  live('web')
  raise(['Update the toolkit'])
  const { id } = aq('wrapup', { lane: 'web', token: 't-web' })
  aq('broker-sent', { sent: [{ id, state: 'open' }] })
  aq('respond', { id, rev: card(id).rev, response: 'reply', text: 'Keep them all open' })
  live('copy')
  aq('carry', { lane: 'copy', token: 't-copy', session: 's-copy', cwd: '/w', from_lane: 'web', from_session: 's-web' })
  assert.deepEqual(live('copy').broker_left, [], 'still open')
  for (const lane of ['web', 'copy']) aq('delivered', { id, lane, token: `t-${lane}`, rev: aq('pending', { lane }).deliveries[0].rev })
  assert.equal(card(id).state, 'resolved')
  assert.deepEqual([live('web').broker_left, live('copy').broker_left, live('other').broker_left], [[id], [id], []])
  aq('broker-sent', { sent: [{ id, state: 'closed' }] })
  assert.deepEqual([live('web').broker_left, live('copy').broker_left], [[], []], 'once')
})

test('what the person typed goes with the items to the copy, so a drop asked for before it was made still counts', () => {
  live('web')
  const [a] = raise(['Test on a phone']).raised
  aq('items-carried', { lane: 'web', token: 't-web', typed: 'forget the phone test' })
  live('copy')
  aq('carry', { lane: 'copy', token: 't-copy', session: 's-copy', cwd: '/w', from_lane: 'web', from_session: 's-web' })
  assert.equal(aq('item-settle', { id: a, lane: 'copy', token: 't-copy', state: 'dropped', quote: 'forget the phone test' }).ok, true)
  assert.deepEqual([item(a).state, item(a).settled_by], ['dropped', 'person'])
})

test('items a reply passes over come back on a card; kept ones after a week, agreed ones never', async () => {
  itemsOn()
  live('web')
  const [a, b, c] = raise(['Update the toolkit', 'Rename the helper', 'File the resume gap']).raised
  const { id } = aq('wrapup', { lane: 'web', token: 't-web' })
  await gone('web')
  aq('respond', { id, rev: 1, response: 'reply', text: `keep ${a}, do ${b}` })
  const sweep = env => aq('sync', { lane: 'watcher', token: 't-w', session: 's-w', cwd: '/x' }, env)
  sweep({})
  assert.deepEqual(cards(), [], 'not before it is quiet again')
  sweep(QUIET)
  assert.equal(cards().length, 1)
  assert.match(cards()[0].ask, new RegExp(c))
  assert.doesNotMatch(cards()[0].ask, new RegExp(`${a}|${b}`))
  aq('respond', { id: cards()[0].id, rev: 1, response: 'reply', text: `done ${c}` })
  sweep({ ...QUIET, AQ_WRAPUP_KEPT_MS: '0' })
  assert.equal(cards().length, 1)
  assert.match(cards()[0].ask, new RegExp(a))
  assert.doesNotMatch(cards()[0].ask, new RegExp(b))
})

test('a drop asked for in chat needs the person\'s own words from this session, and is recorded as theirs', () => {
  live('web')
  aq('items-carried', { lane: 'web', token: 't-web', typed: 'drop the old one' })
  const [a, b] = raise(['Test on a phone', 'Rename the helper']).raised
  const drop = (id, quote, lane = 'web') => aq('item-settle', { id, lane, token: `t-${lane}`, state: 'dropped', ...(quote ? { quote } : {}) })
  assert.match(drop(a).error, /pass quote/)
  assert.match(drop(a, 'drop the old one').error, /since the item was raised/)
  aq('items-carried', { lane: 'web', token: 't-web', typed: 'Thanks. Please drop those two — they aren’t worth it.' })
  assert.equal(drop(a, 'drop those three').ok, false)
  assert.equal(drop(a, 'drop').ok, false, 'one word of a longer message')
  assert.equal(drop(a, 'drop those two').ok, true)
  assert.equal(drop(b, "they aren't worth it").ok, true)
  assert.deepEqual([item(a), item(b)].map(i => [i.state, i.settled_by, i.settled_where]), [['dropped', 'person', 'chat'], ['dropped', 'person', 'chat']])
})

test('a settled card goes to the ledger as withdrawn with closed_by, and to the broker as closed; every wrap-up has a marker', () => {
  itemsOn()
  live('web')
  const [a] = raise(['Update the toolkit']).raised
  const { id } = aq('wrapup', { lane: 'web', token: 't-web' })
  assert.equal(ledger('broker-asks', { ids: [id] })[0].marker, `c:${id}`)
  aq('broker-sent', { sent: [{ id, state: 'open' }] })
  settle(a)
  const [rec] = ledger('preview')
  assert.deepEqual([rec.outcome, rec.attrs.closed_by, !!rec.answeredAt], ['withdrawn', 'items-settled', true])
  assert.equal(ledger('broker-asks', { ids: [id] })[0].state, 'closed')
  assert.deepEqual(live('other').broker_left, [], 'its own session is running, and closes it there')
  assert.deepEqual(live('web').broker_left, [id])
  aq('broker-sent', { sent: [{ id, state: 'closed' }] })
  assert.deepEqual(live('web').broker_left, [])
})

test('a card closed after its session ended is left for any session to close at the broker', async () => {
  const { id, its } = await digest()
  aq('broker-sent', { sent: [{ id, state: 'open' }] })
  for (const i of its) aq('item-settle', { id: i.id, by: 'person', state: 'done' })
  assert.deepEqual(live('other').broker_left, [id])
})

test('a reply can accept or keep the rest and say otherwise for the items it names', () => {
  itemsOn()
  const answer = (lane, text) => {
    live(lane)
    const its = aq('items-raise', { lane, token: `t-${lane}`, session: `s-${lane}`, cwd: '/w', raise: ['One', 'Two', 'Three'].map(t => ({ text: t, proposal: 'drop' })) }).raised
    aq('respond', { id: aq('wrapup', { lane, token: `t-${lane}` }).id, rev: 1, response: 'reply', text: text(...its) })
    return its.map(i => item(i).state)
  }
  assert.deepEqual(answer('a', (x, y) => `Accept all but ${y}`), ['dropped', 'open', 'dropped'])
  assert.deepEqual(answer('b', (x, y) => `keep ${x}, drop ${y}`), ['open', 'dropped', 'open'])
  assert.deepEqual(answer('c', (x, y) => `don’t drop ${x}. drop ${y}`), ['open', 'dropped', 'open'])
  assert.deepEqual(answer('d', (x, y) => `keep all, done ${y}`), ['open', 'done', 'open'])
  assert.deepEqual(answer('e', (x, y) => `not now, drop ${y}`), ['open', 'dropped', 'open'])
  assert.deepEqual(answer('f', (x, y) => `drop ${x}, not ${y}`), ['dropped', 'open', 'open'])
  assert.deepEqual(answer('g', (x, y) => `don't drop ${x}, ${y}`), ['open', 'open', 'open'])
})

test('an answer still on its way to the session survives a new card for the items it passed over', () => {
  itemsOn()
  live('web')
  const [a, b] = raise(['Update the toolkit', 'Rename the helper']).raised
  const { id } = aq('wrapup', { lane: 'web', token: 't-web' })
  aq('respond', { id, rev: 1, response: 'reply', text: `done ${a}` })
  aq('sync', { lane: 'watcher', token: 't-w', session: 's-w', cwd: '/x' }, QUIET)
  assert.equal(cards().filter(r => r.id !== id && r.ask.includes(b)).length, 1, 'the item passed over is on a new card')
  assert.notEqual(card(id).state, 'superseded')
  const d = aq('pending', { lane: 'web' }).deliveries.find(x => x.id === id)
  assert.match(d?.message ?? '', /answered the wrap-up/)
  aq('delivered', { id, lane: 'web', token: 't-web', rev: d.rev })
  assert.equal(card(id).state, 'resolved')
})

test('cards another running session will close at the broker do not hide this session\'s own', async () => {
  itemsOn()
  live('busy')
  live('web')
  const { DatabaseSync } = await import('node:sqlite')
  const d = new DatabaseSync(db)
  const add = (id, lane, at) => {
    d.prepare("INSERT INTO requests (id, kind, title, ask, origin_lane, state, created_at, updated_at) VALUES (?, 'decision', 't', 'a', ?, 'resolved', ?, ?)").run(id, lane, at, at)
    d.prepare('INSERT INTO broker_sent (request_id, sent_at) VALUES (?, ?)').run(id, at)
  }
  for (let i = 0; i < 20; i++) add(`nk-b${i}`, 'busy', '2026-01-01T00:00:00.000Z')
  add('nk-mine', 'web', '2026-01-02T00:00:00.000Z')
  d.close()
  assert.deepEqual(live('web').broker_left, ['nk-mine'])
})

const BROKER = { AQ_STAND_IN: '1' }
test('one running session at a time stands in at the broker for the wrap-up cards of ended ones', async () => {
  itemsOn()
  const end = async (lane, session = `sess-${lane}`) => {
    aq('sync', { lane, token: `t-${lane}`, session, cwd: '/w' })
    aq('items-raise', { lane, token: `t-${lane}`, session, cwd: '/w', raise: ['Step'] })
    return aq('wrapup', { lane, token: `t-${lane}`, ended: true }).id
  }
  const sync = (lane, stand_in = true) => aq('sync', { lane, token: `t-${lane}`, session: `sess-${lane}`, cwd: '/x', ...(stand_in ? { stand_in } : {}) }, BROKER).stand_in
  const a = await end('old1')
  assert.equal(aq('sync', { lane: 'one', token: 't-one', session: 'sess-one', cwd: '/x', stand_in: true }, { AQ_STAND_IN: '0' }).stand_in, null, 'only where the broker takes such calls')
  assert.deepEqual(sync('one', false), [], 'only a session that can reach the broker')
  assert.deepEqual(sync('one'), [{ id: a, session: 'sess-old1' }])
  assert.deepEqual(sync('two'), [], 'one at a time')
  const b = await end('old2')
  assert.deepEqual(sync('one').map(c => c.id).sort(), [a, b].sort(), 'and it keeps them')
  assert.deepEqual(sync('one', false), [])
  assert.equal(sync('two').length, 2, 'when the first can no longer reach the broker, the next takes over')
  aq('sync', { lane: 'old1', token: 't-new', session: 'sess-old1', cwd: '/w' })
  assert.deepEqual(sync('two').map(c => c.id), [b], 'a resumed session speaks for itself again')
  aq('sync', { lane: 'old1', token: 't-new', session: 'sess-old1', cwd: '/w', parked: true })
  assert.equal(sync('two').length, 2, 'unless it runs on with no session, and so cannot reach the broker')
  aq('sync', { lane: 'old1', token: 't-new', session: 'sess-old1', cwd: '/w' })
  aq('sync', { lane: 'old1', token: 't-new', session: 'sess-other', cwd: '/w' })
  assert.equal(sync('two').length, 2, 'a different session under the same name does not')
  aq('respond', { id: b, rev: 1, response: 'reply', text: 'Accept the proposals', via: 'duet' })
  assert.deepEqual(sync('two').map(c => c.id), [a])
  assert.equal(card(b).state, 'resolved', 'its answer needs nothing from the ended session')
})

test('every card of an ended session is stood in for, however many there are', async () => {
  itemsOn()
  live('web')
  const { DatabaseSync } = await import('node:sqlite')
  const d = new DatabaseSync(db)
  for (let i = 0; i < 25; i++) {
    d.prepare("INSERT INTO requests (id, kind, title, ask, origin_lane, source, state, created_at, updated_at) VALUES (?, 'decision', 't', 'a', ?, 'wrap-up', 'awaiting_human', ?, ?)").run(`nk-${i}`, `old${i}`, new Date().toISOString(), new Date().toISOString())
    d.prepare('INSERT INTO request_lanes (request_id, lane, session, joined_at) VALUES (?, ?, ?, ?)').run(`nk-${i}`, `old${i}`, `sess-old${i}`, new Date().toISOString())
  }
  d.close()
  assert.equal(aq('sync', { lane: 'web', token: 't-web', session: 's-web', cwd: '/w', stand_in: true }, BROKER).stand_in.length, 25)
})

test('the stand-in passes to another session when it stops, and never takes a card kept on this machine', async () => {
  itemsOn()
  const { DatabaseSync } = await import('node:sqlite')
  const write = (sql, ...v) => { const d = new DatabaseSync(db); d.prepare(sql).run(...v); d.close() }
  aq('sync', { lane: 'old', token: 't-old', session: 'sess-old', cwd: '/w' })
  aq('items-raise', { lane: 'old', token: 't-old', session: 'sess-old', cwd: '/w', raise: ['Step'] })
  const { id } = aq('wrapup', { lane: 'old', token: 't-old', ended: true })
  const sync = lane => aq('sync', { lane, token: `t-${lane}`, session: `sess-${lane}`, cwd: '/x', stand_in: true }, BROKER).stand_in.length
  assert.deepEqual([sync('one'), sync('two')], [1, 0])
  write('UPDATE stand_in SET until = ?', new Date(Date.now() - 1000).toISOString())
  assert.deepEqual([sync('two'), sync('one')], [1, 0])
  write('UPDATE requests SET local = 1 WHERE id = ?', id)
  assert.equal(sync('two'), 0)
  write('UPDATE requests SET local = 0, created_at = ? WHERE id = ?', new Date(Date.now() - 8 * 864e5).toISOString(), id)
  assert.equal(sync('two'), 0, 'older than a broker keeps an ask')
})

// --- the same work named twice, and items the agent stopped naming -------------------------------
const dup = (id, of, lane = 'web') => aq('item-settle', { id, lane, token: `t-${lane}`, state: 'duplicate', ...(of ? { duplicate_of: of } : {}) })

test('the agent closes an item as a duplicate only of another open item of its session, which stays open', () => {
  itemsOn()
  live('web')
  live('other')
  const [a, b, c] = raise(['Apply your comments once you have been through the list', 'Apply review comments from the thread', 'Tidy the notes']).raised
  const [x] = raise(['Step elsewhere'], [], 'other').raised
  assert.match(dup(a).error, /duplicate_of/)
  assert.match(dup(a, a).error, /not a duplicate of itself/)
  assert.match(dup(a, x).error, /not an open item of this session/)
  assert.match(dup(a, 'it-000000').error, /not an open item of this session/)
  assert.match(aq('item-settle', { id: a, by: 'person', state: 'duplicate', duplicate_of: b }).error, /the person settles an item as done or dropped/)
  settle(c)
  assert.match(dup(a, c).error, /stays open/, 'not of one already settled: nothing would be left on the list')
  assert.deepEqual(dup(a, b), { ok: true, id: a, state: 'duplicate', kept: b, open_items: 1 })
  assert.deepEqual([item(a).state, item(a).settled_by, item(a).duplicate_of, item(b).state], ['duplicate', 'agent', b, 'open'])
  assert.equal(dup(a, b).already, true)
})

test('a duplicate leaves its card, which closes saying so; the item kept takes what the person agreed to', () => {
  itemsOn()
  live('web')
  const [a, b] = raise([{ text: 'Apply your comments', proposal: 'do' }, { text: 'Apply further comments', proposal: 'do' }]).raised
  const { id } = aq('wrapup', { lane: 'web', token: 't-web' })
  const [c] = raise(['Apply review comments from the thread']).raised
  assert.deepEqual(dup(a, c).card, { id, state: 'waiting', open: 1 })
  assert.equal(card(id).title, '1 open item left in web')
  assert.deepEqual(dup(b, c), { ok: true, id: b, state: 'duplicate', kept: c, card: { id, state: 'closed' }, open_items: 1 })
  assert.equal(card(id).note, 'its items were settled: 2 duplicate')
  assert.equal(item(c).accepted, 0)
  // Agreed on a card, then found to repeat another: the agreement is not asked for again.
  const [d] = raise([{ text: 'File the resume gap', proposal: 'file' }]).raised
  const w = aq('wrapup', { lane: 'web', token: 't-web' }).id
  aq('respond', { id: w, rev: card(w).rev, response: 'reply', text: `file ${d}, keep ${c}` })
  const [e] = raise(['File the gap in resuming']).raised
  dup(d, e)
  assert.deepEqual([item(e).accepted, item(e).proposal, item(e).state], [1, 'file', 'open'])
})

test('turns that end without naming an open item are counted, and the list given back points it out', async () => {
  const { itemsText, ITEM_UNLISTED_TURNS } = await import('./tools.mjs')
  live('web')
  const [a, b] = raise(['Apply your comments', 'Tidy the notes']).raised
  assert.deepEqual([item(a).unlisted, item(b).unlisted], [0, 0])
  for (let i = 0; i < ITEM_UNLISTED_TURNS - 1; i++) raise([], [b])
  assert.doesNotMatch(itemsText(aq('items', { lane: 'web' }).items, 'web'), /not listed/)
  const [c] = raise(['Apply review comments from the thread'], [b]).raised
  raise([], [], 'web') // a turn that ends with no block at all counts too
  assert.deepEqual([item(a).unlisted, item(b).unlisted, item(c).unlisted], [ITEM_UNLISTED_TURNS + 1, 1, 1])
  const text = itemsText(aq('items', { lane: 'web' }).items, 'web')
  assert.match(text, new RegExp(`- ${a}: Apply your comments \\(not listed at the end of your last ${ITEM_UNLISTED_TURNS + 1} turns\\)`))
  assert.doesNotMatch(text, new RegExp(`${b}: Tidy the notes \\(`))
  assert.match(text, /settle it as duplicate with duplicate_of/)
  assert.equal(item(a).state, 'open', 'counting closes nothing')
  raise([], [a, b, c])
  assert.equal(item(a).unlisted, 0, 'named again')
  assert.doesNotMatch(itemsText(aq('items', { lane: 'web' }).items, 'web'), /not listed|left off|duplicate/)
})

test('a block that leaves an open item off it hands the item over once, and the list given back says so until it is listed or settled', async () => {
  const { itemsText, leftOutText, LEFT_OUT_HEAD } = await import('./tools.mjs')
  live('web')
  const [a, b] = raise(['Build the map view', 'Check the camera lens']).raised
  assert.deepEqual(raise([], [a, b]).left_out, [], 'both listed')
  assert.deepEqual(raise([], []).left_out, [], 'a turn with no block is not a list: nothing is asked')
  // The agent finished the map and wrote a block without it.
  const first = raise(['Phone filter sheet'], [b])
  const [c] = first.raised
  assert.deepEqual(first.left_out, [{ id: a, text: 'Build the map view' }])
  assert.deepEqual(raise([], [b, c]).left_out, [], 'handed over with the block that first left it off, not again')
  assert.equal(item(a).left_out, 1)
  const left = raise(['Save as image'], [c]).left_out
  assert.deepEqual(left, [{ id: b, text: 'Check the camera lens' }], 'only the one newly left off')
  const ask = leftOutText(left)
  assert.ok(ask.startsWith(LEFT_OUT_HEAD))
  assert.match(ask, new RegExp(`- ${b}: Check the camera lens`))
  assert.match(ask, /attention_item with done/)
  assert.match(ask, /no closing block and no question/)
  const text = itemsText(aq('items', { lane: 'web' }).items, 'web')
  assert.match(text, new RegExp(`${a}: Build the map view \\(not listed at the end of your last 4 turns\\)`), 'after three turns the count says more')
  assert.match(text, new RegExp(`${b}: Check the camera lens \\(left off your last open items block\\)`))
  assert.doesNotMatch(text, new RegExp(`${c}: Phone filter sheet \\(`))
  assert.match(text, /settle it done or filed if it is finished/)
  assert.equal(item(a).state, 'open', 'being left off closes nothing')
  // Listed again: no longer marked, and asked about again if a later block leaves it off.
  const all = aq('items', { lane: 'web' }).items.map(i => i.id)
  assert.deepEqual(raise([], all).left_out, [])
  assert.equal(item(b).left_out, 0)
  assert.deepEqual(raise([], all.filter(id => id !== b)).left_out.map(i => i.id), [b])
  // Settled: off the list, so nothing more is said of it.
  assert.equal(aq('item-settle', { id: a, lane: 'web', token: 't-web', state: 'done' }).ok, true)
  assert.doesNotMatch(itemsText(aq('items', { lane: 'web' }).items, 'web'), /Build the map view/)
})

test('another lane\'s items are not left off a block of this one', () => {
  live('web'); live('api')
  raise(['Update the toolkit'])
  const [x] = raise(['Tidy the notes'], [], 'api').raised
  assert.deepEqual(raise(['File the resume gap'], [], 'api').left_out, [{ id: x, text: 'Tidy the notes' }])
  assert.equal(aq('items', { lane: 'web' }).items[0].left_out, 0)
})

test('a store written before items could be duplicates gets the columns', async () => {
  live('web')
  const { DatabaseSync } = await import('node:sqlite')
  const d = new DatabaseSync(db)
  d.exec('ALTER TABLE items DROP COLUMN unlisted; ALTER TABLE items DROP COLUMN duplicate_of; ALTER TABLE items DROP COLUMN left_out; PRAGMA user_version=4')
  d.prepare("INSERT INTO items (id, lane, session, cwd, text, raised_at) VALUES ('it-aaaaaa', 'web', 's', '/w', 'Old item', ?)").run(new Date().toISOString())
  d.close()
  assert.equal(aq('items', { lane: 'web' }).items[0].unlisted, undefined, 'read as it is')
  const [b] = raise(['New item']).raised
  assert.deepEqual([item('it-aaaaaa').unlisted, item('it-aaaaaa').left_out, dup('it-aaaaaa', b).ok], [1, 1, true])
})
