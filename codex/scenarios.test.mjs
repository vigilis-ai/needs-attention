// The scenarios (tests/samples/scenarios.mjs) through the Codex hooks and the real store.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import scenarios from '../tests/samples/scenarios.mjs'
import endings from '../tests/samples/turn-endings.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))

for (const s of scenarios.filter(s => !s.not?.codex)) test(`${s.id} ${s.name}`, () => {
  const dir = mkdtempSync(join(tmpdir(), 'na-scenario-'))
  try {
    const env = { ...process.env, AQ_DATA_DIR: dir, AQ_DB: join(dir, 'queue.db'), AQ_OVERLAY: join(dir, 'profile.json') }
    delete env.AQ_LANE
    writeFileSync(env.AQ_OVERLAY, JSON.stringify({ version: 1, enabled: true, name: 'Tester', preferences: [], reminders: [], auto_cards: true }))
    const node = (file, args, input) => execFileSync('node', ['--no-warnings', file, ...args], { env, encoding: 'utf8', input })
    const aq = (cmd, args = {}) => JSON.parse(node(join(HERE, '..', 'store', 'aq.mjs'), [cmd, JSON.stringify(args)]))
    let turn = 0, told = ''
    const hook = (event, input) => node(join(HERE, 'hook.mjs'), [event], JSON.stringify({ session_id: 'thread-s', cwd: '/work/demo', turn_id: `turn-${turn}`, ...input }))
    const open = () => aq('list').requests.filter(r => !r.response || r.response === 'defer')
    for (const [who, a, b] of s.steps) {
      if (who === 'agent') { turn++; hook('stop', { last_assistant_message: a, stop_hook_active: false }) }
      if (who === 'you') told = hook('prompt', { prompt: a })
      if (who === 'clear') hook('session-start', { source: 'clear' })
      if (who === 'pane') { const r = open().find(x => x.title === a); assert.equal(aq('respond', { id: r.id, rev: r.rev, response: 'reply', text: b, via: 'pane' }).ok, true) }
    }
    assert.deepEqual(open().map(r => r.title), s.open)
    for (const t of s.told ?? []) assert.ok(told.includes(t), `the agent is told of "${t}"`)
    if (!s.told) assert.doesNotMatch(told, /has not answered these earlier questions/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// A copy of the plugin that keeps the document elsewhere checks it there.
const DOC = join(HERE, '..', 'docs', 'scenarios.md')
test('the document and the samples name the same scenarios', { skip: !existsSync(DOC) && 'docs/scenarios.md is not in this copy' }, () => {
  const doc = readFileSync(DOC, 'utf8')
  const rows = [...doc.matchAll(/^\| (S\d+) \|.*\| ([^|]+) \|$/gm)].map(m => ({ id: m[1], status: m[2].trim() }))
  const played = new Set(scenarios.map(s => s.id))
  assert.deepEqual(rows.filter(r => r.status !== 'No test yet').map(r => r.id), rows.map(r => r.id).filter(id => played.has(id)))
  for (const id of played) assert.ok(rows.some(r => r.id === id), `${id} is in docs/scenarios.md`)
  // A scenario with a gap says so in the document, and only such a one does.
  for (const r of rows.filter(r => played.has(r.id))) assert.equal(r.status === 'Gap', scenarios.some(s => s.id === r.id && s.gap), `${r.id}: ${r.status}`)
})

test('no sample carries anything that points at a real person, place or tracker', () => {
  const REAL = [/[\w.+-]+@[\w-]+\.\w+/, /https?:\/\/(?!example\.(com|org)\b)/, /\b[A-Z]{2,}-\d+\b/, /\/(Users|home)\//, /\b(nk|na)-[0-9a-f]{4}\b/, /\b[0-9a-f]{8}-[0-9a-f]{4}-/]
  for (const t of [...scenarios.flatMap(s => s.steps.flat()), ...endings.map(e => e.text)]) for (const re of REAL) assert.doesNotMatch(t, re)
})
