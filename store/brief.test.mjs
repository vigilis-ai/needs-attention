// The brief an asking agent writes (0.11.0), the session marker, the Remote Control id, and the
// opt-in broker config.
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { ANSWER_THERE } from './approval.mjs'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const AQ = join(dirname(fileURLToPath(import.meta.url)), 'aq.mjs')
let dir, env
const aq = (cmd, args = {}) => JSON.parse(execFileSync('node', ['--no-warnings', AQ, cmd, JSON.stringify(args)], { env, encoding: 'utf8' }))
const BASE = { lane: 'web:Board', session: 'sess-1', cwd: '/w', kind: 'decision', title: 'Ship it?', ask: 'Ship 0.10.8?',
  blocked: 'release', continues: 'nothing', defer_consequence: 'waits', options: ['Go ahead', 'Wait'] }
const card = id => aq('list', { all: true }).requests.find(r => r.id === id)

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aq-brief-'))
  mkdirSync(join(dir, 'sessions'))
  writeFileSync(join(dir, 'sessions', '123.json'), JSON.stringify({ pid: 123, sessionId: 'sess-1', name: 'Board', bridgeSessionId: 'session_01AbC' }))
  env = { ...process.env, AQ_DB: join(dir, 'q.db'), AQ_DATA_DIR: dir, AQ_OVERLAY: join(dir, 'profile.json'), AQ_SESSIONS_DIR: join(dir, 'sessions') }
})

test('the brief is kept: labels as attrs, the situation as private text, the marker and the Remote Control id', () => {
  const { id } = aq('publish', { ...BASE, situation: 'Ledger sender built; 23 records in prod.', recommendation: 'Go ahead',
    stage: 'late', impact: 'prod', reversible: true, work_type: 'ops', confidence: 'high', marker: 'm42' })
  const c = card(id)
  assert.deepEqual(c.attrs, { stage: 'late', impact: 'prod', reversible: true, work_type: 'ops', recommendation: 'Go ahead', confidence: 'high' })
  assert.deepEqual(c.brief, { situation: 'Ledger sender built; 23 records in prod.' })
  assert.equal(c.marker, 'm42')
  assert.equal(c.remote, 'session_01AbC')
})

test('a card without a brief works as before', () => {
  const c = card(aq('publish', BASE).id)
  assert.equal(c.attrs, null)
  assert.equal(c.brief, null)
})

test('brief values are checked', () => {
  assert.match(aq('publish', { ...BASE, stage: 'done' }).error, /stage must be one of/)
  assert.match(aq('publish', { ...BASE, impact: 'huge' }).error, /impact must be one of/)
  assert.match(aq('publish', { ...BASE, reversible: 'yes' }).error, /reversible/)
  assert.match(aq('publish', { ...BASE, situation: 'x'.repeat(601) }).error, /situation/)
  assert.match(aq('publish', { ...BASE, marker: 'has space' }).error, /marker/)
  assert.match(aq('publish', { ...BASE, situation: 'Paste your password here please' }).error, /secret/)
})

test('profile broker names a connector; the sync carries the install id', () => {
  const p = { version: 1, enabled: true, name: 'Pat', preferences: [], reminders: [] }
  writeFileSync(join(dir, 'profile.json'), JSON.stringify({ ...p, broker: 'Team Broker (dev)' }))
  assert.equal(aq('overlay').profile.broker, 'Team Broker (dev)')
  writeFileSync(join(dir, 'profile.json'), JSON.stringify({ ...p, broker: 'https://x/y?z' }))
  assert.match(aq('overlay').error, /broker must be the connector name/)
  assert.match(aq('sync', { lane: 'web:Board', session: 'sess-1', cwd: '/w' }).install ?? '', /^[0-9a-f]{8}$/)
})

test('profile quiet_poll must be a boolean', () => {
  const p = { version: 1, enabled: true, name: 'Pat', preferences: [], reminders: [] }
  writeFileSync(join(dir, 'profile.json'), JSON.stringify({ ...p, quiet_poll: true }))
  assert.equal(aq('overlay').profile.quiet_poll, true)
  writeFileSync(join(dir, 'profile.json'), JSON.stringify({ ...p, quiet_poll: 1 }))
  assert.match(aq('overlay').error, /quiet_poll must be a boolean/)
})

test('broker-asks: the ledger record plus state, marker, remote, options, attrs and the private brief', () => {
  const { id } = aq('publish', { ...BASE, situation: 'Built and tested.', stage: 'late', impact: 'prod', marker: 'm7', domain: 'release-ops' })
  const L = join(dirname(fileURLToPath(import.meta.url)), 'ledger.mjs')
  const out = JSON.parse(execFileSync('node', ['--no-warnings', L, 'broker-asks', JSON.stringify({ ids: [id, 'missing'] })], { env: { ...env, AQ_LEDGER_INSTALL: 'abcd1234' }, encoding: 'utf8' }))
  assert.equal(out.records.length, 1)
  const a = out.records[0]
  assert.equal(a.id, `na-abcd1234-${id}`)
  assert.equal(a.state, 'open')
  assert.equal(a.marker, 'm7')
  assert.equal(a.remote, 'session_01AbC')
  assert.deepEqual(a.options, ['Go ahead', 'Wait'])
  assert.deepEqual(a.attrs, { stage: 'late', impact: 'prod', source: 'agent', domain: 'release-ops' })
  assert.deepEqual(a.brief, { situation: `Built and tested.\n\n${ANSWER_THERE}`, decision: 'Ship it?' })
  // The broker takes its fixed core only: no ledger-only fields.
  for (const k of ['domain', 'outcome', 'source']) assert.equal(k in a, false, k)
  assert.equal(a.recommendation, null)
  for (const k of Object.keys(a.attrs)) assert.match(k, /^[a-z][a-z0-9_]{0,31}$/)
})

test('a brief too long for the broker keeps the line that says where a yes counts', async () => {
  const { fitBrief } = await import('./ledger.mjs')
  const b = fitBrief({ situation: 'x'.repeat(5000), decision: 'Push?' }, `\n\n${ANSWER_THERE}`, 600)
  assert.ok(Buffer.byteLength(JSON.stringify(b)) <= 600)
  assert.ok(b.situation.endsWith(ANSWER_THERE))
  assert.equal(b.decision, 'Push?')
})
