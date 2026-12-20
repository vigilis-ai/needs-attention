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
const aq = (cmd, args = {}) => JSON.parse(execFileSync('node', ['--no-warnings', AQ, cmd, JSON.stringify(args)], {
  env: { ...process.env, AQ_DB: db, AQ_OVERLAY: join(dir, 'profile.json') }, encoding: 'utf8',
}))
const raise = (raise, again = [], lane = 'web') => aq('items-raise', { lane, session: 's', cwd: '/w', raise, again })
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
