// An answer given in the pane of the session that asked (hooks/answer-here.ts): respond hands that
// session what it needs to submit the answer itself, and the queue still delivers it if that fails.
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const AQ = join(dirname(fileURLToPath(import.meta.url)), 'aq.mjs')
let db
const run = script => (cmd, args = {}) => JSON.parse(execFileSync('node', ['--no-warnings', script, cmd, JSON.stringify(args)], { env: { ...process.env, AQ_DB: db }, encoding: 'utf8' }))
const aq = run(AQ), ledger = run(join(dirname(AQ), 'ledger.mjs'))
beforeEach(() => {
  db = join(mkdtempSync(join(tmpdir(), 'aq-')), 'q.db')
  for (const l of ['web', 'api']) aq('sync', { lane: l, token: `t-${l}`, session: `s-${l}`, cwd: `/w/${l}` })
})
const ask = (extra = {}) => aq('publish', { lane: 'web', token: 't-web', session: 's-web', cwd: '/w/web', kind: 'decision', ask_type: 'go-ahead',
  title: 'Push to main?', ask: 'Push the fix to main.', blocked: 'the push', continues: 'nothing', defer_consequence: 'it waits', ...extra }).id
const here = { lane: 'web', token: 't-web' }
const pending = lane => aq('pending', { lane }).deliveries

test('the asking session gets the marker and what to do next, and the answer stays pending until it is delivered', () => {
  const id = ask()
  const r = aq('respond', { id, rev: 1, response: 'reply', text: 'Go ahead', via: 'pane', here })
  assert.equal(r.here.marker, `[needs-attention ${id} rev 2]`)
  assert.match(r.here.next, new RegExp(`attention_resolve with id ${id}`))
  assert.deepEqual(pending('web').map(d => d.marker), [r.here.marker])
  assert.equal(aq('delivered', { id, lane: 'web', token: 't-web', rev: 2, session: 's-web', via: 'pane-press' }).ok, true)
  assert.deepEqual(pending('web'), [])
  assert.equal(aq('resolve', { id, lane: 'web', token: 't-web' }).ok, true)
})

test('an end-of-turn answer needs no resolve, and an action reply still asks for its check', () => {
  const turnEnd = aq('respond', { id: ask({ source: 'turn-end' }), rev: 1, response: 'reply', text: 'Yes', here })
  assert.match(turnEnd.here.next, /no need to call attention_resolve/)
  const action = ask({ kind: 'action', ask_type: undefined, verify_command: 'aws sts get-caller-identity' })
  assert.match(aq('respond', { id: action, rev: 1, response: 'reply', text: 'refreshed', here }).here.next, /rerun exactly this check.*`aws sts get-caller-identity`/)
})

test('nothing is handed over to a session that did not ask, has lost the lane, or names no session', () => {
  for (const h of [{ lane: 'api', token: 't-api' }, { lane: 'web', token: 'someone-else' }, undefined]) {
    const id = ask()
    const r = aq('respond', { id, rev: 1, response: 'reply', text: 'Go ahead', here: h })
    assert.equal(r.ok, true)
    assert.equal(r.here, undefined)
    assert.ok(pending('web').some(d => d.id === id))
  }
})

test('a refused answer hands nothing over', () => {
  const id = ask()
  assert.equal(aq('respond', { id, rev: 7, response: 'reply', text: 'Go ahead', here }).here, undefined)
  const secret = aq('respond', { id, rev: 1, response: 'reply', text: `use AKIA${'ABCDEFGH12345678'}`, here })
  assert.equal(secret.ok, false)
  assert.equal(secret.here, undefined)
})

test('the copy a broker shows says where a yes counts as approval, only when the card may need one', () => {
  const NOTE = /To approve a push or another action Auto mode checks, answer in the terminal of the session that asked/
  const sent = id => ledger('broker-asks', { lane: 'web', ids: [id] }).records[0].brief.situation
  assert.match(sent(ask()), NOTE)
  assert.match(sent(ask({ ask_type: undefined, title: 'Which?', ask: 'Deploy now or later?', options: ['Now', 'Later'] })), NOTE)
  assert.doesNotMatch(sent(ask({ ask_type: undefined, title: 'Blue or green?', ask: 'Which header color?', options: ['Blue', 'Green'] })), NOTE)
})
