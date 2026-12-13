// Local insights: reply time and depth come from the session transcript, verdicts are kept,
// reply text is not stored, and asks without a recommendation are left out of "as recommended".
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const HERE = dirname(fileURLToPath(import.meta.url))
let dir, env
const run = (file, cmd, args = {}) => JSON.parse(execFileSync('node', ['--no-warnings', join(HERE, file), cmd, JSON.stringify(args)], { env, encoding: 'utf8' }))
const aq = (cmd, args) => run('aq.mjs', cmd, args)
const ins = (cmd, args) => run('insights.mjs', cmd, args)

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aq-ins-'))
  env = { ...process.env, AQ_DB: join(dir, 'q.db'), AQ_DATA_DIR: dir, AQ_OVERLAY: join(dir, 'profile.json'), AQ_PROJECTS_DIR: join(dir, 'projects') }
  mkdirSync(join(dir, 'projects', 'repo-a'), { recursive: true })
})
const ts = ms => new Date(ms).toISOString()
function transcript(session, msgs) {
  writeFileSync(join(dir, 'projects', 'repo-a', `${session}.jsonl`), msgs.map(m => JSON.stringify(m)).join('\n'))
}
const user = (at, text) => ({ type: 'user', timestamp: ts(at), message: { role: 'user', content: text } })

test('reply time and depth come from the transcript; only the verdict is kept', () => {
  const p = aq('publish', { lane: 'acme:x', session: 'sess-1', cwd: '/w/acme-app', kind: 'decision', ask_type: 'choice', source: 'turn-end',
    title: 'Which rollout?', ask: 'Which rollout?', blocked: 'b', continues: 'c', defer_consequence: 'd', options: ['Staged', 'All'],
    recommendation: 'Staged' })
  const at = Date.now()
  transcript('sess-1', [user(at - 60_000, 'first'), user(at - 30_000, 'second'),
    { type: 'user', timestamp: ts(at + 1000), message: { content: [{ type: 'tool_result', content: 'x' }] } },
    user(at + 60_000, 'This session is being continued from a previous conversation that ran out of context.'),
    user(at + 120_000, 'staged is fine, go')])
  const pend = ins('pending', {})
  assert.equal(pend.items.length, 1)
  assert.equal(pend.items[0].recommendation, 'Staged')
  assert.equal(pend.items[0].reply, 'staged is fine, go')
  assert.equal(ins('verdict', { items: [{ id: p.id, verdict: 'as-recommended' }, { id: p.id, verdict: 'nonsense' }] }).saved, 1)
  const rep = ins('report', { days: 7 })
  assert.equal(rep.overall.asks, 1)
  assert.equal(rep.overall.asRecommended, 1)
  assert.equal(rep.byRepo[0].key, 'acme-app')
  assert.equal(rep.byDepth[0].key, 'turns 1–5')
  assert.ok(rep.overall.medianWaitMs >= 110_000 && rep.overall.medianWaitMs <= 130_000)
  const db = new DatabaseSync(join(dir, 'q.db'), { readOnly: true })
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM ask_facts').all()).includes('staged is fine'), 'reply text is not stored')
})

test('an ask with no recommendation is not counted for or against "as recommended"', () => {
  const p = aq('publish', { lane: 'acme:y', session: 'sess-2', cwd: '/w/acme-app', kind: 'decision', ask_type: 'choice', source: 'turn-end',
    title: 'Thoughts?', ask: 'Thoughts?', blocked: 'b', continues: 'c', defer_consequence: 'd' })
  transcript('sess-2', [user(Date.now() + 5000, 'do the other thing')])
  ins('pending', {})
  ins('verdict', { items: [{ id: p.id, verdict: 'changed' }] })
  const rep = ins('report', {})
  assert.equal(rep.overall.judged, 0)
  assert.equal(rep.unjudged, 0)
})
