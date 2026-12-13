// diag.log, the store side: appended by any store call that carries log lines, capped by rotation.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, statSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { appendDiag, tailDiag, diagPath } from './diag.mjs'
import { open, pruneEvents } from './aq.mjs'

const AQ = join(dirname(fileURLToPath(import.meta.url)), 'aq.mjs')
const tmp = () => mkdtempSync(join(tmpdir(), 'aq-diag-'))

test('the log rotates to one older file, so both together stay near twice the cap', () => {
  const dir = tmp()
  try {
    const maxBytes = 10_000
    for (let i = 0; i < 2000; i++) appendDiag(dir, [{ at: 'x', kind: 'press', msg: `button ${i} ${'y'.repeat(40)}` }], { maxBytes })
    const p = diagPath(dir)
    assert.ok(statSync(p).size <= maxBytes, 'the current file stays under the cap')
    assert.ok(statSync(`${p}.1`).size <= maxBytes, 'one older file, also under the cap')
    assert.ok(!existsSync(`${p}.2`), 'never a third file')
    const { lines } = tailDiag(dir, 5)
    assert.equal(lines.length, 5)
    assert.match(lines.at(-1), /button 1999/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a tail spans the older file when the current one is short', () => {
  const dir = tmp()
  try {
    for (let i = 0; i < 30; i++) appendDiag(dir, [`line ${i}`], { maxBytes: 600 })
    const { lines } = tailDiag(dir, 10)
    assert.equal(lines.length, 10)
    assert.match(lines.at(-1), /line 29/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a store call carrying log lines writes it beside the queue, says so, and the command never sees it', () => {
  const dir = tmp()
  try {
    const db = join(dir, 'queue.db')
    const call = (cmd, args, lines) => JSON.parse(execFileSync('node', ['--no-warnings', AQ, cmd, JSON.stringify(args), ...(lines ? [JSON.stringify(lines)] : [])], { env: { ...process.env, AQ_DB: db } }).toString())
    const out = call('sync', { lane: 'l1', token: 't' }, [{ at: '2026-12-03T01:00:00Z', kind: 'press', msg: 'done-nk-1' }])
    assert.equal(out.ok, true)
    assert.equal(out.diag_written, 1)
    assert.match(readFileSync(join(dir, 'diag.log'), 'utf8'), /done-nk-1/)
    const plain = call('list', {})
    assert.equal(plain.diag_written, undefined, 'no lines, no diag_written')
    const tail = call('diag-tail', { n: 5 })
    assert.equal(tail.ok, true)
    assert.equal(tail.lines.length, 1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('events older than 90 days go for closed cards and lanes; open cards keep theirs', () => {
  const dir = tmp()
  try {
    const db = open(join(dir, 'queue.db'))
    const old = '2026-01-01T00:00:00.000Z', recent = new Date().toISOString(), t = old
    const req = db.prepare(`INSERT INTO requests (id, kind, title, ask, state, created_at, updated_at) VALUES (?, 'decision', 'x', 'y', ?, ?, ?)`)
    req.run('nk-open', 'awaiting_human', t, t); req.run('nk-done', 'resolved', t, t)
    const ev = db.prepare('INSERT INTO events (at, request_id, lane, type, detail) VALUES (?,?,?,?,?)')
    ev.run(old, 'nk-open', 'l', 'published', '{}')
    ev.run(old, 'nk-done', 'l', 'published', '{}')
    ev.run(old, null, 'l', 'owner', '{}')
    ev.run(recent, 'nk-done', 'l', 'state', '{}')
    assert.equal(pruneEvents(db), 2)
    const left = db.prepare('SELECT request_id, type FROM events ORDER BY seq').all().map(r => `${r.request_id}:${r.type}`)
    assert.deepEqual(left, ['nk-open:published', 'nk-done:state'])
    db.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
