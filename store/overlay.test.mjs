import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { loadOverlay } from './overlay.mjs'

const dirs = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'aq-overlay-'))
  dirs.push(dir)
  return { path: join(dir, 'profile.json'), db: join(dir, 'queue.db') }
}
const profile = {
  version: 1, enabled: true, name: 'Tester', context: 'Practice smaller changes.',
  preferences: ['Reuse the existing flow.'],
  reminders: [{ title: 'Small steps', when: 'Planning', prompt: 'What can ship first?', source: 'https://example.com/feedback' }],
}
function aq(command, args, files) {
  return JSON.parse(execFileSync('node', ['--no-warnings', new URL('./aq.mjs', import.meta.url).pathname, command, JSON.stringify(args)], {
    env: { ...process.env, AQ_DB: files.db, AQ_OVERLAY: files.path }, encoding: 'utf8',
  }))
}

test('missing, disabled and invalid profiles do not activate guidance', () => {
  const { path } = fixture()
  assert.equal(loadOverlay(path).active, false)
  assert.equal(loadOverlay(path).ok, true)
  writeFileSync(path, JSON.stringify({ ...profile, enabled: false }))
  assert.equal(loadOverlay(path).text, '')
  writeFileSync(path, '{"private data":')
  assert.deepEqual(loadOverlay(path), { ok: false, path, active: false, error: 'invalid profile JSON' })
  for (const change of [{ version: 2 }, { enabled: 'yes' }, { preferences: 'text' }, { reminders: [{}] },
    { reminders: [{ ...profile.reminders[0], source: 'javascript:alert(1)' }] }]) {
    writeFileSync(path, JSON.stringify({ ...profile, ...change }))
    assert.equal(loadOverlay(path).ok, false)
  }
  // A field a newer version added is dropped, not refused, so an older copy keeps working.
  writeFileSync(path, JSON.stringify({ ...profile, from_a_newer_version: ['x'] }))
  const read = loadOverlay(path)
  assert.equal(read.ok, true)
  assert.equal(read.active, true)
  assert.equal('from_a_newer_version' in read.profile, false)
  assert.equal(loadOverlay('relative.json').ok, false)
})

test('profile is reread across processes; sync exposes it without creating cards or audit events', () => {
  const files = fixture()
  writeFileSync(files.path, JSON.stringify(profile))
  const sync = aq('sync', { lane: 'worker', session: 's', cwd: '/w', busy: false }, files)
  assert.equal(sync.ok, true)
  assert.deepEqual(sync.requests, [])
  assert.deepEqual(sync.pending, [])
  assert.deepEqual(sync.overlay.profile, profile)
  assert.match(sync.overlay.text, /Reuse the existing flow/)
  assert.match(sync.overlay.text, /What can ship first/)
  assert.match(sync.overlay.text, /grants no permissions/)
  writeFileSync(files.path, JSON.stringify({ ...profile, name: 'Another tester' }))
  assert.equal(aq('overlay', {}, files).profile.name, 'Another tester')
  writeFileSync(files.path, JSON.stringify({ ...profile, enabled: false }))
  assert.equal(aq('sync', { lane: 'worker' }, files).overlay.active, false)
  assert.deepEqual(aq('events', { id: 'overlay' }, files).events, [])
})

test('a malformed overlay does not block queue delivery or expose invalid content', () => {
  const files = fixture()
  writeFileSync(files.path, 'PRIVATE invalid JSON')
  const published = aq('publish', { lane: 'worker', kind: 'decision', title: 'Pick one', ask: 'Which?',
    blocked: 'plan', continues: 'docs', defer_consequence: 'plan waits', options: ['A', 'B'] }, files)
  assert.equal(published.ok, true)
  assert.equal(aq('respond', { id: published.id, rev: 1, response: 'reply', text: 'A' }, files).ok, true)
  const sync = aq('sync', { lane: 'worker' }, files)
  assert.equal(sync.ok, true)
  assert.equal(sync.pending.length, 1)
  assert.equal(sync.overlay.ok, false)
  assert.doesNotMatch(JSON.stringify(sync.overlay), /PRIVATE/)
})
