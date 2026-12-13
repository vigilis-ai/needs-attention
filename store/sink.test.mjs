// Sending asks through a sink, with the jsonl sink that every build has: a record goes out when
// a card opens and again when it is answered, carries nothing typed, and nothing goes out unless
// the profile turns it on.
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
let dir, env
const run = (file, ...args) => JSON.parse(execFileSync('node', ['--no-warnings', join(HERE, file), ...args], { env, encoding: 'utf8' }))
const aq = (cmd, args = {}) => run('aq.mjs', cmd, JSON.stringify(args))
const ledger = (...args) => run('ledger.mjs', ...args)
const profile = extra => writeFileSync(join(dir, 'profile.json'), JSON.stringify({ version: 1, enabled: true, name: 'Pat', preferences: [], reminders: [], ...extra }))
const lines = () => existsSync(join(dir, 'ledger.jsonl')) ? readFileSync(join(dir, 'ledger.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []
const pub = () => {
  const r = aq('publish', { lane: 'web:Board', cwd: '/work/web', kind: 'decision', title: 'Rollout?', ask: 'ZEBRA private text', blocked: 'the release',
    continues: 'tests', defer_consequence: 'waits', options: ['Staged', 'All at once'], domain: 'release-ops' })
  assert.ok(r.ok, JSON.stringify(r))
  return r
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aq-sink-'))
  env = { ...process.env, AQ_DB: join(dir, 'q.db'), AQ_DATA_DIR: dir, AQ_OVERLAY: join(dir, 'profile.json'), AQ_LEDGER_MIN_GAP_MS: '0', AQ_LEDGER_INSTALL: 'feedbeef' }
  profile({ ledger: 'jsonl' })
})

test('a record goes out when a card opens and again, under the same id, when it is answered', () => {
  const { id } = pub()
  assert.equal(ledger('send').sent, 1)
  assert.equal(ledger('send').sent, 0, 'nothing changed, nothing sent')
  aq('respond', { id, rev: 1, response: 'reply', text: 'Staged' })
  assert.equal(ledger('send').sent, 1)
  const [opened, answered] = lines()
  assert.equal(opened.id, `na-feedbeef-${id}`)
  assert.equal(answered.id, opened.id)
  assert.equal(opened.outcome, null)
  assert.equal(answered.outcome, 'yes-as-is', 'one of the offered options')
  assert.equal(answered.domain, 'release-ops')
  for (const typed of ['Rollout', 'ZEBRA', 'the release', 'Staged']) assert.ok(!JSON.stringify(lines()).includes(typed), `"${typed}" stays on this machine`)
})

test('off unless the profile names a sink; an unknown name sends nothing and says so', () => {
  pub()
  profile({})
  assert.match(ledger('send').skipped, /off/)
  profile({ ledger: false })
  assert.match(ledger('send').skipped, /off/)
  profile({ ledger: 'nowhere' })
  assert.match(ledger('send').skipped, /no sink/)
  assert.deepEqual(lines(), [])
})
