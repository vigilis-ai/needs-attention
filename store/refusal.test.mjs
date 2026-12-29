// The notice that Auto mode refused an action after a card reply: shown here, answered nowhere.
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const DIR = dirname(fileURLToPath(import.meta.url))
let dir
const run = (file, cmd, args = {}, env = {}) => JSON.parse(execFileSync('node', ['--no-warnings', join(DIR, file), cmd, JSON.stringify(args)], {
  env: { ...process.env, AQ_DB: join(dir, 'q.db'), AQ_OVERLAY: join(dir, 'profile.json'), ...env }, encoding: 'utf8' }))
const aq = (cmd, args, env) => run('aq.mjs', cmd, args, env)
const me = { lane: 'web', token: 't-web', session: 's', cwd: '/w' }
const refusal = { action: 'git push origin HEAD:main', effect: 'Updates main on origin.', copy: 'approval', text: 'I approve this one action' }
const refused = (extra = {}) => aq('refused', { ...me, key: 'k1', title: 'Auto mode blocked: git push', reply_to: 'nk-1234', refusal, ...extra })
const card = id => aq('list', { all: true }).requests.find(r => r.id === id)

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'aq-refusal-')) })

test('a refusal is one local notice with its action; the same call again adds none', () => {
  const a = refused(), b = refused(), c = refused({ key: 'k2' })
  assert.equal(a.ok, true)
  assert.deepEqual([b.id, b.deduped, c.id === a.id], [a.id, true, false])
  const r = card(a.id)
  assert.deepEqual([r.kind, r.local, r.state, r.options, r.brief.refusal.reply_to], ['refusal', 1, 'awaiting_human', null, 'nk-1234'])
  assert.match(r.ask, /nk-1234/)
})

test('nothing answers, claims, delivers or withdraws it, and an agent cannot publish one', () => {
  const { id } = refused()
  for (const response of ['reply', 'ack', 'approve', 'done', 'defer']) assert.match(aq('respond', { id, rev: 1, response, text: 'yes' }).error, /typing/i)
  assert.equal(aq('resolve', { ...me, id, withdraw: true }).ok, false)
  assert.equal(aq('claim', { ...me, id }).ok, false)
  assert.deepEqual(aq('pending', { lane: 'web' }).deliveries, [])
  assert.deepEqual([card(id).state, card(id).rev, card(id).response], ['awaiting_human', 1, null])
  assert.match(aq('brief', { lane: 'web' }).text, /typing/i)
  assert.equal(aq('publish', { ...me, kind: 'refusal', title: 'x', ask: 'x', blocked: 'x', continues: 'x', defer_consequence: 'x' }).ok, false)
})

test('it never goes to the broker, the ledger or another session', () => {
  const { id } = refused()
  assert.deepEqual(run('ledger.mjs', 'broker-asks', { lane: 'web', ids: [id] }).records, [])
  aq('sync', { ...me, parked: true })
  aq('sync', { lane: 'other', token: 't-o', session: 'o', cwd: '/w' })
  assert.deepEqual(card(id).lanes.map(l => l.lane), ['web'])
})

test('the closing question joins the open notices of the lane, and none when there is none', () => {
  assert.equal(aq('refusal-question', { ...me, question: 'Do you approve?' }).attached, 0)
  const { id } = refused()
  assert.equal(aq('refusal-question', { ...me, question: 'Do you approve?' }).attached, 1)
  assert.equal(card(id).brief.refusal.question, 'Do you approve?')
  aq('dismiss', { id })
  assert.equal(aq('refusal-question', { ...me, question: 'And now?' }).attached, 0)
})

test('typing in the session closes its notices and no other lane\'s', () => {
  const { id } = refused()
  const other = refused({ lane: 'other', token: 't-o', key: 'k9' })
  assert.deepEqual(aq('refusals-close', { ...me }).closed, [id])
  assert.equal(card(id).state, 'withdrawn')
  assert.equal(card(other.id).state, 'awaiting_human')
  assert.equal(refused().deduped, false, 'refused again later: a new notice')
})

test('another session cannot raise, change or close this lane\'s notices', () => {
  aq('sync', me)
  const { id } = refused()
  const them = { ...me, token: 'someone-else' }
  for (const r of [refused({ token: 'someone-else', key: 'k3' }), aq('refusal-question', { ...them, question: 'x' }), aq('refusals-close', them)]) assert.equal(r.ok, false)
  assert.equal(card(id).state, 'awaiting_human')
})

test('text that looks like a credential is not kept', () => {
  const r = refused({ refusal: { ...refusal, action: 'curl -H ghp_' + 'a'.repeat(36) } })
  assert.equal(r.ok, false)
  assert.equal(aq('list', { all: true }).requests.length, 0)
})

test('open items are not put on a card while the lane has a notice, and are once it closes', () => {
  aq('items-raise', { ...me, raise: ['Push 1234abc28 once approved'], again: [] })
  refused()
  assert.equal(aq('wrapup', { ...me }).id, null)
  assert.equal(aq('items', { lane: 'web' }).items.length, 1, 'the item itself stays')
  aq('refusals-close', { ...me })
  assert.match(aq('wrapup', { ...me }).id, /^nk-/)
})

test('ending the session closes the notice without putting the same work on a card', () => {
  aq('items-raise', { ...me, raise: ['Push 1234abc28 once approved'], again: [] })
  const { id } = refused()
  assert.equal(aq('wrapup', { ...me, ended: true }).id, null)
  assert.equal(card(id).state, 'withdrawn')
})

test('the same call with a changed target replaces the older notice', () => {
  const a = refused({ key: 'call:one' }), b = refused({ key: 'call:two' }), c = refused({ key: 'other:one' })
  assert.deepEqual([card(a.id).state, card(b.id).state, card(c.id).state], ['withdrawn', 'awaiting_human', 'awaiting_human'])
})

test('a question is put only on the notices it is about', () => {
  const a = refused({ key: 'k1' }), b = refused({ key: 'k2' })
  assert.equal(aq('refusal-question', { ...me, ids: [b.id], question: 'Do you approve?' }).attached, 1)
  assert.deepEqual([card(a.id).brief.refusal.question, card(b.id).brief.refusal.question], [undefined, 'Do you approve?'])
})

test('an agent cannot close a notice by posting a card that supersedes it', () => {
  aq('sync', me)
  const { id } = refused()
  const p = aq('publish', { ...me, kind: 'action', title: 'Run it', ask: 'Run it yourself', blocked: 'x', continues: 'x', defer_consequence: 'x', verify_command: 'git status', supersedes: id })
  assert.equal(p.ok, true)
  assert.equal(card(id).state, 'awaiting_human')
})

test('a session that died with a notice open does not keep its items from the person', async () => {
  writeFileSync(join(dir, 'profile.json'), JSON.stringify({ version: 1, enabled: true, name: 'Pat', preferences: [], reminders: [], open_items: true }))
  aq('sync', me)
  aq('items-raise', { ...me, raise: ['Push 1234abc28 once approved'], again: [] })
  const { id } = refused()
  const wrapups = () => {
    aq('sync', { lane: 'other', token: 't-o', session: 'o', cwd: '/x' }, { AQ_WRAPUP_QUIET_MS: '0', AQ_LEASE_MS: '600000' })
    return aq('list', {}).requests.filter(r => r.source === 'wrap-up').length
  }
  assert.equal(wrapups(), 0, 'still running: the items wait')
  assert.equal(card(id).state, 'awaiting_human')
  const { DatabaseSync } = await import('node:sqlite')
  const d = new DatabaseSync(join(dir, 'q.db'))
  d.prepare("UPDATE lanes SET last_seen = ? WHERE lane = 'web'").run(new Date(Date.now() - 36e5).toISOString())
  d.close()
  assert.equal(wrapups(), 1, 'gone: they reach the person')
  assert.equal(card(id).state, 'withdrawn')
})
