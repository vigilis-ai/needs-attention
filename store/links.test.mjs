// What a card's waiting work belongs to (links), what kind of work it is (domain),
// and lanes named after the conversation's /name. All optional: a card without
// them behaves as before.
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const AQ = join(dirname(fileURLToPath(import.meta.url)), 'aq.mjs')
let db, sessions

const aq = (cmd, args = {}) => JSON.parse(execFileSync('node', ['--no-warnings', AQ, cmd, JSON.stringify(args)], {
  env: { ...process.env, AQ_DB: db, AQ_SESSIONS_DIR: sessions },
  encoding: 'utf8',
}))
const DECISION = {
  kind: 'decision', title: 'Which chart?', ask: 'Pick one', blocked: 'the page', continues: 'tests',
  defer_consequence: 'page waits', options: ['bar', 'line'], dedupe_key: 'chart-choice',
}
const pub = (lane, extra = {}) => aq('publish', { lane, session: `s-${lane}`, cwd: `/w/${lane}`, ...DECISION, ...extra })
const card = id => aq('list', { all: true }).requests.find(r => r.id === id)
const claudeSession = (pid, sessionId, name, nameSource = 'user') =>
  writeFileSync(join(sessions, `${pid}.json`), JSON.stringify({ pid, sessionId, name, nameSource, cwd: '/w' }))

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-links-'))
  db = join(dir, 'q.db')
  sessions = join(dir, 'sessions')
  mkdirSync(sessions)
})

test('a card without links or domain reads them as null', () => {
  const c = card(pub('web').id)
  assert.equal(c.domain, null)
  assert.equal(c.lanes[0].links, null)
})

test('a named conversation gets a lane named after its repo and /name', () => {
  claudeSession(101, 'sess-1', 'Board')
  assert.equal(aq('identify', { session: 'sess-1', cwd: '/dev/acme-web' }).lane, 'acme-web:Board')
  // stable on resume
  assert.equal(aq('identify', { session: 'sess-1', cwd: '/dev/acme-web' }).lane, 'acme-web:Board')
})

test('an unnamed or auto-named conversation keeps the repo-and-session lane', () => {
  claudeSession(102, 'sess-2', 'fix the thing', 'derived')
  assert.equal(aq('identify', { session: 'sess-2', cwd: '/dev/acme-web' }).lane, 'acme-web-sess-2')
  assert.equal(aq('identify', { session: 'sess-3', cwd: '/dev/acme-web' }).lane, 'acme-web-sess-3')
})

test('two conversations with one name never share a lane', () => {
  claudeSession(103, 'sess-a', 'Release')
  claudeSession(104, 'sess-b', 'Release')
  assert.equal(aq('identify', { session: 'sess-a', cwd: '/dev/api' }).lane, 'api:Release')
  assert.equal(aq('identify', { session: 'sess-b', cwd: '/dev/api' }).lane, 'api-sess-b')
})

test('a conversation named later moves to its name only while nothing waits under the old lane', () => {
  assert.equal(aq('identify', { session: 'sess-4', cwd: '/dev/web' }).lane, 'web-sess-4')
  claudeSession(105, 'sess-4', 'Board Slot!')
  assert.equal(aq('identify', { session: 'sess-4', cwd: '/dev/web' }).lane, 'web:Board-Slot')

  assert.equal(aq('identify', { session: 'sess-5', cwd: '/dev/web' }).lane, 'web-sess-5')
  aq('publish', { lane: 'web-sess-5', session: 'sess-5', cwd: '/dev/web', ...DECISION })
  claudeSession(106, 'sess-5', 'Later')
  assert.equal(aq('identify', { session: 'sess-5', cwd: '/dev/web' }).lane, 'web-sess-5')
})
