// Acceptance tests for the attention store. Each call is a separate `node aq.mjs`
// process against one SQLite file, so persistence across processes ("restart")
// and the concurrency guards are exercised the way lanes and the pane use them.
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { existsSync, statSync } from 'node:fs'
import { DatabaseSync as DatabaseSync } from 'node:sqlite'

const AQ = join(dirname(fileURLToPath(import.meta.url)), 'aq.mjs')
let db

function aq(cmd, args = {}, env = {}) {
  const out = execFileSync('node', ['--no-warnings', AQ, cmd, JSON.stringify(args)], {
    env: { ...process.env, AQ_DB: db, ...env },
    encoding: 'utf8',
  })
  return JSON.parse(out)
}
const aqAsync = (cmd, args, env = {}) =>
  promisify(execFile)('node', ['--no-warnings', AQ, cmd, JSON.stringify(args)], {
    env: { ...process.env, AQ_DB: db, ...env },
  }).then(r => JSON.parse(r.stdout))

function readLane(lane) {
  const ro = new DatabaseSync(db, { readOnly: true })
  try { return ro.prepare('SELECT * FROM lanes WHERE lane = ?').get(lane) } finally { ro.close() }
}

const MFA = {
  kind: 'action',
  title: 'AWS MFA session expired (profile demo)',
  ask: 'Refresh MFA for profile demo in your own terminal. Do not paste any code here.',
  blocked: 'S3 deploy checks',
  continues: 'unit tests and docs',
  defer_consequence: 'release checks stay blocked',
  dedupe_key: 'aws-mfa:demo',
  verify_command: 'fake-aws sts get-caller-identity',
}
// An empty backoff list turns the recheck grace period off (aq-voc.16).
const NO_GRACE = { AQ_RECHECK_BACKOFF_MS: '' }
const pub = (lane, req = MFA, extra = {}) =>
  aq('publish', { lane, session: `s-${lane}`, cwd: `/w/${lane}`, ...req, ...extra })
const get = id => aq('list', { all: true }).requests.find(r => r.id === id)

beforeEach(() => {
  db = join(mkdtempSync(join(tmpdir(), 'aq-')), 'q.db')
})

test('publish creates an awaiting-human card with origin lane, task and verify hint', () => {
  const r = pub('a', MFA, { task_ref: 'aq-voc.2' })
  assert.equal(r.ok, true)
  assert.equal(r.deduped, false)
  const card = get(r.id)
  assert.equal(card.state, 'awaiting_human')
  assert.equal(card.kind, 'action')
  assert.deepEqual(card.lanes.map(l => [l.lane, l.task_ref]), [['a', 'aq-voc.2']])
  assert.equal(card.verify_command, MFA.verify_command)
  assert.ok(card.updated_at)
})

test('shared blocker dedupes: one card, several affected lanes', () => {
  const a = pub('a')
  const b = pub('b')
  assert.equal(b.id, a.id)
  assert.equal(b.deduped, true)
  assert.deepEqual(get(a.id).lanes.map(l => l.lane).sort(), ['a', 'b'])
  assert.equal(aq('list', {}).requests.length, 1)
})

test('Done — recheck delivers only to affected lanes; a click is not verification', () => {
  const { id } = pub('a')
  pub('b')
  pub('c', { ...MFA, dedupe_key: 'other', title: 'other' })
  const card = get(id)
  const r = aq('respond', { id, rev: card.rev, response: 'done' })
  assert.equal(r.ok, true)
  assert.equal(get(id).state, 'human_responded')
  const pa = aq('pending', { lane: 'a' }).deliveries
  const pc = aq('pending', { lane: 'c' }).deliveries
  assert.equal(pa.length, 1)
  assert.equal(pa[0].id, id)
  assert.match(pa[0].message, /fake-aws sts get-caller-identity/)
  assert.equal(pc.length, 0)
  // Not resolved by the click alone
  assert.notEqual(get(id).state, 'resolved')
})

test('stale and duplicate responses are rejected', () => {
  const { id } = pub('a')
  const { rev } = get(id)
  assert.equal(aq('respond', { id, rev, response: 'done' }).ok, true)
  const dup = aq('respond', { id, rev, response: 'done' })
  assert.equal(dup.ok, false)
  assert.equal(dup.error, 'stale')
  const wrongRev = aq('respond', { id, rev: rev + 5, response: 'reply', text: 'x' })
  assert.equal(wrongRev.ok, false)
})

test('concurrent responders: exactly one of twenty identical clicks wins, the rest are told stale (never locked)', async () => {
  for (let round = 0; round < 6; round++) {
    const { id } = pub('a', { ...MFA, dedupe_key: `race-${round}` })
    const { rev } = get(id)
    const results = await Promise.all(
      Array.from({ length: 20 }, () => aqAsync('respond', { id, rev, response: 'done' })),
    )
    assert.equal(results.filter(r => r.ok).length, 1)
    assert.deepEqual(results.filter(r => !r.ok && r.error !== 'stale'), [])
  }
})

test('superseded request rejects responses and is hidden', () => {
  const old = pub('a', { ...MFA, dedupe_key: 'k1' })
  const neu = pub('a', { ...MFA, dedupe_key: 'k2', title: 'revised ask', supersedes: old.id })
  const stale = aq('respond', { id: old.id, rev: get(old.id).rev, response: 'done' })
  assert.equal(stale.ok, false)
  assert.equal(stale.error, 'stale')
  assert.equal(get(old.id).state, 'superseded')
  assert.deepEqual(aq('list', {}).requests.map(r => r.id), [neu.id])
})

test('unavailable lane: delivery is retained until that lane pulls it (survives restarts)', () => {
  const { id } = pub('a')
  pub('b')
  aq('respond', { id, rev: get(id).rev, response: 'done' })
  const [da] = aq('pending', { lane: 'a' }).deliveries
  aq('delivered', { id, lane: 'a', rev: da.rev, session: 's-a' })
  // lane b is offline for a while; nothing drops it
  assert.equal(get(id).lanes.find(l => l.lane === 'b').delivery, 'pending')
  assert.equal(aq('pending', { lane: 'a' }).deliveries.length, 0)
  const [db2] = aq('pending', { lane: 'b' }).deliveries
  assert.equal(db2.id, id)
  assert.equal(get(id).state, 'human_responded')
})

test('action resolves only after an observed successful verification in each lane', () => {
  const { id } = pub('a')
  pub('b')
  aq('respond', { id, rev: get(id).rev, response: 'done' })
  for (const lane of ['a', 'b']) {
    const [d] = aq('pending', { lane }).deliveries
    aq('delivered', { id, lane, rev: d.rev, session: `s-${lane}` })
  }
  assert.equal(get(id).state, 'awaiting_verification')
  const early = aq('resolve', { id, lane: 'a' })
  assert.equal(early.ok, false)
  assert.match(early.error, /verif/)
  aq('observe', { lane: 'a', command: 'fake-aws  sts get-caller-identity ', ok: true })
  assert.equal(aq('resolve', { id, lane: 'a' }).ok, true)
  assert.equal(get(id).state, 'awaiting_verification')
  aq('observe', { lane: 'b', command: 'fake-aws sts get-caller-identity', ok: true })
  assert.equal(aq('resolve', { id, lane: 'b' }).ok, true)
  assert.equal(get(id).state, 'resolved')
  assert.equal(aq('list', {}).requests.length, 0)
})

test('with no recheck grace configured, failed verification reopens the card for the human with the reason; old rev is stale', () => {
  const { id } = pub('a')
  const rev0 = get(id).rev
  aq('respond', { id, rev: rev0, response: 'done' })
  const [d] = aq('pending', { lane: 'a' }).deliveries
  aq('delivered', { id, lane: 'a', rev: d.rev, session: 's-a' })
  aq('observe', { lane: 'a', command: 'fake-aws sts get-caller-identity', ok: false }, NO_GRACE)
  const card = get(id)
  assert.equal(card.state, 'awaiting_human')
  assert.match(card.note, /verification failed in lane a/)
  assert.equal(aq('respond', { id, rev: d.rev, response: 'done' }).ok, false)
  assert.equal(aq('respond', { id, rev: card.rev, response: 'done' }).ok, true)
})

test('observations only record success/failure, never command output', () => {
  const { id } = pub('a')
  aq('respond', { id, rev: get(id).rev, response: 'done' })
  const [d] = aq('pending', { lane: 'a' }).deliveries
  aq('delivered', { id, lane: 'a', rev: d.rev, session: 's-a' })
  aq('observe', { lane: 'a', command: 'fake-aws sts get-caller-identity', ok: true, output: 'SECRET-ish' })
  const ev = aq('events', { id }).events
  assert.ok(ev.some(e => e.type === 'verified'))
  assert.ok(!JSON.stringify(ev).includes('SECRET-ish'))
})

test('observing an unrelated command or before delivery verifies nothing', () => {
  const { id } = pub('a')
  aq('observe', { lane: 'a', command: 'fake-aws sts get-caller-identity', ok: true }) // before any response
  aq('respond', { id, rev: get(id).rev, response: 'done' })
  const [d] = aq('pending', { lane: 'a' }).deliveries
  aq('delivered', { id, lane: 'a', rev: d.rev, session: 's-a' })
  aq('observe', { lane: 'a', command: 'ls', ok: true })
  assert.equal(aq('resolve', { id, lane: 'a' }).ok, false)
})

test('decision preserves the answer and resolves on agent acknowledgement', () => {
  const { id } = pub('a', {
    kind: 'decision', title: 'Which region?', ask: 'Pick region', blocked: 'infra plan',
    continues: 'code', defer_consequence: 'plan waits', options: ['us-east-1', 'eu-west-1'],
  })
  aq('respond', { id, rev: get(id).rev, response: 'reply', text: 'eu-west-1, keep us-east-1 as DR' })
  const [d] = aq('pending', { lane: 'a' }).deliveries
  assert.match(d.message, /eu-west-1, keep us-east-1 as DR/)
  aq('delivered', { id, lane: 'a', rev: d.rev, session: 's-a' })
  assert.equal(aq('resolve', { id, lane: 'a' }).ok, true)
  assert.equal(get(id).state, 'resolved')
  assert.equal(get(id).response_text, 'eu-west-1, keep us-east-1 as DR')
})

test('approval publishing is disabled even with exact scope', () => {
 const result=pub('a',{kind:'approval',title:'Synthetic',ask:'Approve fixture',blocked:'fixture',continues:'docs',defer_consequence:'fixture waits',scope:'Synthetic only'})
 assert.equal(result.ok,false);assert.match(result.error,/approval.*disabled/i)
 assert.equal(aq('list',{}).requests.length,0)
})
test('approval requires a scope; action requires a verify command', () => {
  const noScope = aq('publish', { lane: 'a', kind: 'approval', title: 't', ask: 'a', blocked: 'b', continues: 'c', defer_consequence: 'd' })
  assert.equal(noScope.ok, false)
  const noVerify = aq('publish', { lane: 'a', ...MFA, verify_command: undefined })
  assert.equal(noVerify.ok, false)
})

test('cards never carry secrets: secret-looking content and code requests are refused', () => {
  const key = aq('publish', { lane: 'a', ...MFA, ask: 'use ' + 'AKIA' + 'ABCDEFGHIJKLMNOP' })
  assert.equal(key.ok, false)
  const code = aq('publish', { lane: 'a', ...MFA, ask: 'Please paste your MFA code here' })
  assert.equal(code.ok, false)
})

test('defer is delivered as information and the card stays answerable', () => {
  const { id } = pub('a')
  aq('respond', { id, rev: get(id).rev, response: 'defer', text: 'after lunch' })
  assert.equal(get(id).state, 'deferred')
  const [d] = aq('pending', { lane: 'a' }).deliveries
  assert.match(d.message, /deferred/i)
  assert.match(d.message, /continue independent work/i)
  aq('delivered', { id, lane: 'a', rev: d.rev, session: 's-a' })
  assert.equal(get(id).state, 'deferred')
  assert.equal(aq('respond', { id, rev: get(id).rev, response: 'done' }).ok, true)
  assert.equal(aq('pending', { lane: 'a' }).deliveries.length, 1)
})

test('/clear: delivered-but-unresolved responses are redelivered to the fresh context', () => {
  const { id } = pub('a')
  aq('respond', { id, rev: get(id).rev, response: 'done' })
  const [d] = aq('pending', { lane: 'a' }).deliveries
  aq('delivered', { id, lane: 'a', rev: d.rev, session: 's-a' })
  assert.equal(aq('pending', { lane: 'a' }).deliveries.length, 0)
  aq('lane-reset', { lane: 'a' })
  assert.equal(aq('pending', { lane: 'a' }).deliveries.length, 1)
})

test('a late joiner to an already-answered shared blocker receives the answer', () => {
  const { id } = pub('a')
  aq('respond', { id, rev: get(id).rev, response: 'done' })
  const j = pub('b')
  assert.equal(j.id, id)
  assert.equal(aq('pending', { lane: 'b' }).deliveries.length, 1)
})

test('delivered marks are idempotent and refuse a superseded rev', () => {
  const { id } = pub('a')
  aq('respond', { id, rev: get(id).rev, response: 'defer' })
  const [d] = aq('pending', { lane: 'a' }).deliveries
  aq('respond', { id, rev: get(id).rev, response: 'done' }) // newer response before delivery lands
  const late = aq('delivered', { id, lane: 'a', rev: d.rev, session: 's-a' })
  assert.equal(late.ok, false)
  assert.equal(aq('pending', { lane: 'a' }).deliveries.length, 1)
})

test('lane briefing lists what this lane is still waiting on', () => {
  const { id } = pub('a')
  const b = aq('brief', { lane: 'a' })
  assert.match(b.text, new RegExp(id))
  assert.equal(aq('brief', { lane: 'zzz' }).text, '')
})

test("a shared card keeps each lane's own blocked work and delivers it to that lane", () => {
  const { id } = pub('a', { ...MFA, blocked: 'deploy-check.txt' })
  pub('b', { ...MFA, blocked: 'backup-check.txt' })
  const lanes = get(id).lanes
  assert.equal(lanes.find(l => l.lane === 'a').blocked, 'deploy-check.txt')
  assert.equal(lanes.find(l => l.lane === 'b').blocked, 'backup-check.txt')
  aq('respond', { id, rev: get(id).rev, response: 'done' })
  const [d] = aq('pending', { lane: 'b' }).deliveries
  assert.match(d.message, /backup-check\.txt/)
  assert.doesNotMatch(d.message, /deploy-check\.txt/)
})

test('bug: withdrawing a deferred request from every lane resolves it (no orphan card for Kev)', () => {
  const { id } = pub('a')
  aq('respond', { id, rev: get(id).rev, response: 'defer' })
  const r = aq('resolve', { id, lane: 'a', withdraw: true })
  assert.equal(r.state, 'withdrawn') // terminal, distinct from resolved-as-fixed (aq-voc.10)
  assert.equal(aq('list', {}).requests.length, 0)
})

test('withdrawing one lane of a shared card leaves it open for the others', () => {
  const { id } = pub('a')
  pub('b')
  assert.equal(aq('resolve', { id, lane: 'a', withdraw: true }).state, 'awaiting_human')
})

// ---- review round 1 (aq-voc.9–13) ------------------------------------------
const CHECK = 'fake-aws sts get-caller-identity'
function deliveredTo(lane, id) {
  const [d] = aq('pending', { lane }).deliveries.filter(x => x.id === id)
  aq('delivered', { id, lane, rev: d.rev, session: `s-${lane}` })
  return d
}
const laneOf = (id, lane) => get(id).lanes.find(l => l.lane === lane)

test('aq-voc.9: a verify_command must be one simple command (no operators, wrappers or env prefixes)', () => {
  for (const bad of [
    `${CHECK} || true`, `${CHECK} | cat`, `${CHECK}; true`, `${CHECK} && true`, `${CHECK} # note`,
    `bash -c "${CHECK}"`, `sh -c '${CHECK}'`, `echo ${CHECK}`, `env X=1 ${CHECK}`, `X=1 ${CHECK}`,
    `${CHECK} $(true)`, `${CHECK} \`true\``, `${CHECK} > /dev/null`, `true`, `sudo ${CHECK}`, `${CHECK}\ntrue`,
  ]) {
    const r = aq('publish', { lane: 'a', ...MFA, dedupe_key: `k-${bad.length}`, verify_command: bad })
    assert.equal(r.ok, false, `accepted: ${bad}`)
  }
  assert.equal(aq('publish', { lane: 'a', ...MFA, verify_command: `${CHECK} --query 'Account'` }).ok, true)
})

test('aq-voc.9: only the exact check, not quoted, commented, ||-true, piped or wrapped text, verifies', () => {
  const { id } = pub('a')
  aq('respond', { id, rev: get(id).rev, response: 'done' })
  deliveredTo('a', id)
  for (const cmd of [
    `echo "${CHECK}"`, `# ${CHECK}`, `${CHECK} # rerun`, `${CHECK} || true`, `${CHECK} | cat`,
    `bash -c "${CHECK}"`, `sh -c '${CHECK}'`, `cd /tmp && ${CHECK}`, `true; ${CHECK}`, `${CHECK} --profile other`,
  ]) {
    assert.deepEqual(aq('observe', { lane: 'a', command: cmd, ok: true }).matched, [], `credited: ${cmd}`)
  }
  assert.equal(laneOf(id, 'a').outcome, 'open')
  assert.deepEqual(aq('observe', { lane: 'a', command: `  ${CHECK}  `, ok: true }).matched, [id])
  assert.equal(laneOf(id, 'a').outcome, 'verified')
})

test("aq-voc.13: dedupe keeps each lane's own check; one lane's check does not verify another", () => {
  const { id } = pub('a')
  const j = pub('b', { ...MFA, verify_command: `${CHECK} --profile b` })
  assert.equal(j.id, id)
  assert.equal(laneOf(id, 'b').verify_command, `${CHECK} --profile b`)
  aq('respond', { id, rev: get(id).rev, response: 'done' })
  const db_ = deliveredTo('b', id)
  assert.match(db_.message, /--profile b/)
  deliveredTo('a', id)
  assert.deepEqual(aq('observe', { lane: 'b', command: CHECK, ok: true }).matched, [])
  assert.deepEqual(aq('observe', { lane: 'b', command: `${CHECK} --profile b`, ok: true }).matched, [id])
  assert.equal(laneOf(id, 'a').outcome, 'open')
})

test('aq-voc.13: dedupe refuses a different kind and disabled approval joins', () => {
  const { id } = pub('a')
  const kind = aq('publish', { lane: 'b', kind: 'decision', title: 't', ask: 'a', blocked: 'b', continues: 'c', defer_consequence: 'd', dedupe_key: MFA.dedupe_key })
  assert.equal(kind.ok, false)
  assert.match(kind.error, /kind/)
  const refused = pub('b', { kind: 'approval', title: 'Synthetic', ask: 'Approve fixture', blocked: 'fixture', continues: 'docs', defer_consequence: 'fixture waits', scope: 'Synthetic only', dedupe_key: MFA.dedupe_key })
  assert.equal(refused.ok, false)
  assert.match(refused.error, /approval.*disabled/i)
  assert.deepEqual(get(id).lanes.map(l => l.lane), ['a'])
})

test('aq-voc.10: a reply on an action is informational; closing needs verification; withdrawal is distinct', () => {
  const { id } = pub('a')
  aq('respond', { id, rev: get(id).rev, response: 'reply', text: 'Refreshed it; please continue' })
  const d = deliveredTo('a', id)
  assert.match(d.message, /not (proof|confirmation)/i)
  assert.equal(aq('resolve', { id, lane: 'a' }).ok, false)
  aq('observe', { lane: 'a', command: CHECK, ok: true })
  assert.equal(aq('resolve', { id, lane: 'a' }).ok, true)
  assert.equal(get(id).state, 'resolved')

  const w = pub('a', { ...MFA, dedupe_key: 'w' })
  aq('respond', { id: w.id, rev: get(w.id).rev, response: 'reply', text: 'not doing this' })
  deliveredTo('a', w.id)
  assert.equal(aq('resolve', { id: w.id, lane: 'a', withdraw: true }).state, 'withdrawn')
  assert.equal(laneOf(w.id, 'a').outcome, 'withdrawn')
  assert.ok(!aq('list', {}).requests.some(r => r.id === w.id))
})

test('aq-voc.10: a failed check after a reply reopens the card for Kev', () => {
  const { id } = pub('a')
  aq('respond', { id, rev: get(id).rev, response: 'reply', text: 'try now' })
  deliveredTo('a', id)
  aq('observe', { lane: 'a', command: CHECK, ok: false }, NO_GRACE)
  assert.equal(get(id).state, 'awaiting_human')
  assert.match(get(id).note, /verification failed/)
})

const LEASE = { AQ_LEASE_MS: '300' }
const sleep = ms => new Promise(r => setTimeout(r, ms))
const sync = (lane, token, session) => aq('sync', { lane, token, session, cwd: `/w/${lane}` }, LEASE)

test('aq-voc.12: lane ownership is exclusive while the owner is alive and atomic under contention', async () => {
  const results = await Promise.all(
    Array.from({ length: 12 }, (_, i) => aqAsync('sync', { lane: 'x', token: `t${i}`, session: `s${i}` }, LEASE)),
  )
  assert.equal(results.filter(r => r.owner).length, 1)
  const winner = results.findIndex(r => r.owner)
  const loser = (winner + 1) % 12
  assert.equal(sync('x', `t${loser}`, `s${loser}`).owner, false)
  assert.equal(sync('x', `t${winner}`, `s${winner}`).owner, true)
  // a non-owner cannot act for the lane
  const p = aq('publish', { lane: 'x', token: `t${loser}`, session: 'sX', ...MFA }, LEASE)
  assert.equal(p.ok, false)
  assert.match(p.error, /owned/)
})

test('aq-voc.12: process death after delivery, before verification: the next owner gets the actual answer again', async () => {
  const { id } = pub('a', { ...MFA, kind: 'decision', verify_command: undefined, options: ['7', '30'] })
  assert.equal(sync('a', 'old', 's-old').owner, true)
  aq('respond', { id, rev: get(id).rev, response: 'reply', text: '30 days, revisit Q1' })
  const [d] = sync('a', 'old', 's-old').pending
  aq('delivered', { id, lane: 'a', rev: d.rev, session: 's-old', token: 'old' }, LEASE)
  assert.equal(sync('a', 'new', 's-new').owner, false) // old owner still alive
  await sleep(450) // old owner died: its lease lapses
  const s = sync('a', 'new', 's-new')
  assert.equal(s.owner, true)
  assert.equal(s.pending.length, 1)
  assert.match(s.pending[0].message, /30 days, revisit Q1/)
  assert.match(s.pending[0].message, /REDELIVERY/)
  // the dead owner's late acknowledgement is refused
  assert.equal(aq('delivered', { id, lane: 'a', rev: d.rev, session: 's-old', token: 'old' }, LEASE).ok, false)
  assert.match(aq('brief', { lane: 'a' }).text, /30 days, revisit Q1/)
})

test('aq-voc.12: process death after injection but before acknowledgement: still pending for the next owner', async () => {
  const { id } = pub('a')
  sync('a', 'old', 's-old')
  aq('respond', { id, rev: get(id).rev, response: 'done' })
  assert.equal(sync('a', 'old', 's-old').pending.length, 1) // injected, ack never sent
  await sleep(450)
  const s = sync('a', 'new', 's-new')
  assert.equal(s.pending.length, 1)
  assert.match(s.pending[0].message, /fake-aws sts get-caller-identity/)
})

test('aq-voc.11: approval claims remain disabled until participant binding is fixed', () => {
 const r=aq('claim',{id:'synthetic-legacy',lane:'a'})
 assert.equal(r.ok,false);assert.match(r.error,/approval.*disabled/i)
})
test('aq-voc.12: /clear handover in the same process keeps ownership (same token, new session)', () => {
  assert.equal(sync('c', 'tok', 's1').owner, true)
  assert.equal(sync('c', 'tok', 's2').owner, true)
  assert.equal(sync('c', 'other', 's3').owner, false)
})

test('aq-voc.11/12: each redelivery has its own marker, so a resumed conversation is prompted again', async () => {
  const { id } = pub('a')
  sync('a', 'one', 's1')
  aq('respond', { id, rev: get(id).rev, response: 'done' })
  const [first] = sync('a', 'one', 's1').pending
  aq('delivered', { id, lane: 'a', rev: first.rev, session: 's1', token: 'one' }, LEASE)
  await sleep(450)
  const [second] = sync('a', 'two', 's1').pending // same session id resumed by a new process
  assert.notEqual(second.marker, first.marker)
  assert.ok(second.message.startsWith(second.marker))
})

// --- aq-voc.16: recheck grace period and self-check guidance -------------------
const DUE_NOW = { AQ_RECHECK_BACKOFF_MS: '0,0' }
const LATER = { AQ_RECHECK_BACKOFF_MS: '600000' }
const fail = (lane, env) => aq('observe', { lane, command: CHECK, ok: false }, env)

test('aq-voc.16 (nk-19a8): with the default grace, the first failed rerun right after Done does not reopen the card', () => {
  const { id } = pub('a')
  aq('respond', { id, rev: get(id).rev, response: 'done' })
  deliveredTo('a', id)
  fail('a') // default backoff
  const card = get(id)
  assert.equal(card.state, 'rechecking')
  assert.equal(card.response, 'done')
  assert.equal(card.note, null)
  const l = laneOf(id, 'a')
  assert.equal(l.recheck_failures, 1)
  assert.ok(Date.parse(l.recheck_at) > Date.now(), 'the retry is scheduled after a backoff')
  assert.equal(aq('respond', { id, rev: card.rev, response: 'done' }).error, 'stale') // not answerable meanwhile
  assert.equal(aq('pending', { lane: 'a' }).deliveries.length, 0) // not due yet
  assert.equal(l.recheck_retries, 4)
})

test('aq-voc.16: a due retry is delivered with its own marker and the check; a pass then resolves the card', () => {
  const { id } = pub('a')
  aq('respond', { id, rev: get(id).rev, response: 'done' })
  const first = deliveredTo('a', id)
  fail('a', DUE_NOW)
  const [retry] = aq('pending', { lane: 'a' }).deliveries
  assert.equal(retry.id, id)
  assert.notEqual(retry.marker, first.marker)
  assert.match(retry.marker, /recheck 1/)
  assert.ok(retry.message.startsWith(retry.marker))
  assert.ok(retry.message.includes(CHECK))
  assert.match(retry.message, /retry 1 of 2/i)
  assert.equal(aq('delivered', { id, lane: 'a', rev: retry.rev, session: 's-a' }).ok, true)
  assert.equal(get(id).state, 'rechecking')
  aq('observe', { lane: 'a', command: CHECK, ok: true }, DUE_NOW)
  assert.equal(laneOf(id, 'a').outcome, 'verified')
  assert.equal(get(id).state, 'resolved')
})

test('aq-voc.16: the card reopens only after every retry failed, naming the attempts and the latest reply', () => {
  const { id } = pub('a')
  aq('respond', { id, rev: get(id).rev, response: 'reply', text: 'phone is on office wifi now' })
  deliveredTo('a', id)
  fail('a', DUE_NOW)
  deliveredTo('a', id)
  fail('a', DUE_NOW)
  assert.equal(get(id).state, 'rechecking')
  const second = deliveredTo('a', id)
  assert.match(second.message, /retry 2 of 2/i)
  fail('a', DUE_NOW)
  const card = get(id)
  assert.equal(card.state, 'awaiting_human')
  assert.match(card.note, /3 checks failed/)
  assert.match(card.note, /phone is on office wifi now/)
  assert.equal(laneOf(id, 'a').recheck_failures, 0)
  assert.equal(aq('pending', { lane: 'a' }).deliveries.length, 0)
  assert.equal(aq('respond', { id, rev: card.rev, response: 'done' }).ok, true)
  assert.equal(get(id).state, 'human_responded')
})

test('aq-voc.16: a pass the agent runs before the retry is due resolves the card and cancels the retry prompt', () => {
  const { id } = pub('a')
  aq('respond', { id, rev: get(id).rev, response: 'done' })
  deliveredTo('a', id)
  fail('a', LATER)
  aq('observe', { lane: 'a', command: CHECK, ok: true }, LATER)
  assert.equal(get(id).state, 'resolved')
  assert.equal(aq('pending', { lane: 'a' }, { AQ_RECHECK_BACKOFF_MS: '0' }).deliveries.length, 0)
})

test('aq-voc.16: on a shared card one lane retrying keeps the card rechecking; another lane passing does not resolve it', () => {
  const { id } = pub('a')
  pub('b')
  aq('respond', { id, rev: get(id).rev, response: 'done' })
  deliveredTo('a', id)
  deliveredTo('b', id)
  fail('a', LATER)
  aq('observe', { lane: 'b', command: CHECK, ok: true }, LATER)
  assert.equal(laneOf(id, 'b').outcome, 'verified')
  assert.equal(get(id).state, 'rechecking')
})

test('aq-voc.16: a pending retry survives a lane takeover as a redelivery', async () => {
  const { id } = pub('a')
  sync('a', 'one', 's1')
  aq('respond', { id, rev: get(id).rev, response: 'done' })
  const [d] = sync('a', 'one', 's1').pending
  aq('delivered', { id, lane: 'a', rev: d.rev, session: 's1', token: 'one' }, LEASE)
  aq('observe', { lane: 'a', token: 'one', command: CHECK, ok: false }, { ...LEASE, ...DUE_NOW })
  const [retry] = sync('a', 'one', 's1').pending
  aq('delivered', { id, lane: 'a', rev: retry.rev, session: 's1', token: 'one' }, LEASE)
  await sleep(450)
  const [again] = sync('a', 'two', 's2').pending
  assert.notEqual(again.marker, retry.marker)
  assert.match(again.marker, /recheck 1/)
  assert.match(again.message, /REDELIVERY/)
})

test('aq-voc.16: a card can carry self-check guidance for the human; it is secret-checked and filled by a joiner', () => {
  const hint = "YouTube working doesn't prove backend reachability; open ipv4.google.com"
  const { id } = pub('a', MFA, { self_check: hint })
  assert.equal(get(id).self_check, hint)
  const bare = pub('c', { ...MFA, dedupe_key: 'bare' })
  pub('d', { ...MFA, dedupe_key: 'bare' }, { self_check: hint })
  assert.equal(get(bare.id).self_check, hint)
  const bad = pub('e', { ...MFA, dedupe_key: 'x' }, { self_check: 'then paste the MFA code here' })
  assert.equal(bad.ok, false)
  assert.match(bad.error, /self_check/)
})

test('global launch: distinct conversations in the same directory get distinct stable identities', () => {
  const a = aq('identify', { session: 'session-a', cwd: '/work/project' })
  const b = aq('identify', { session: 'session-b', cwd: '/work/project' })
  assert.equal(a.ok, true)
  assert.notEqual(a.lane, b.lane)
  assert.equal(aq('identify', { session: 'session-a', cwd: '/work/project' }).lane, a.lane)
  assert.equal(aq('identify', { session: 'session-a', cwd: '/moved/project' }).lane, a.lane)
})

test('global launch: resume adopts an existing named wrapper lane and retains historical mappings', () => {
  aq('sync', { lane: 'release', session: 'known-session', token: 'release-owner', cwd: '/work/release' })
  assert.equal(aq('identify', { session: 'known-session', cwd: '/work/release' }).lane, 'release')
  aq('sync', { lane: 'release', session: 'after-clear', token: 'release-owner', cwd: '/work/release' })
  assert.equal(aq('identify', { session: 'after-clear', cwd: '/work/release' }).lane, 'release')
  assert.equal(aq('identify', { session: 'known-session', cwd: '/work/release' }).lane, 'release')
})

test('global launch: historical lanes recorded before identity mapping are adopted on resume', () => {
  aq('heartbeat', { lane: 'capture', session: 'legacy-session', cwd: '/work/capture' })
  assert.equal(aq('identify', { session: 'legacy-session', cwd: '/work/capture' }).lane, 'capture')
})

test('first open of a fresh queue never fails with "database is locked" when many processes race (aq-voc.18)', async () => {
  const ROUNDS = 50, PROCS = 8
  const failures = []
  for (let r = 0; r < ROUNDS; r++) {
    const fresh = join(mkdtempSync(join(tmpdir(), 'aq-fresh-')), 'queue.db')
    const results = await Promise.all(Array.from({ length: PROCS }, () =>
      aqAsync('identify', { session: 's', cwd: '/work/project' }, { AQ_DB: fresh })
        .then(r => (r.ok ? 'ok' : String(r.error)), e => String(e.stderr || e.message).split('\n').find(l => /Error|locked/.test(l)) || 'fail')))
    failures.push(...results.filter(x => x !== 'ok'))
    rmSync(dirname(fresh), { recursive: true, force: true })
  }
  assert.deepEqual(failures, [], `${failures.length} of ${ROUNDS * PROCS} first-open calls failed`)
})

test('global launch: concurrent identity lookup is atomic, and a refused owner cannot rebind an identity', async () => {
  const results = await Promise.all(Array.from({ length: 8 }, () => aqAsync('identify', { session: 'same-session', cwd: '/work/project' })))
  assert.ok(results.every(r => r.ok && r.lane === results[0].lane))
  aq('sync', { lane: 'release', session: 'rightful-session', token: 'rightful', cwd: '/work/release' })
  const refused = aq('sync', { lane: 'release', session: 'other-session', token: 'other', cwd: '/work/release' })
  assert.equal(refused.owner, false)
  assert.notEqual(aq('identify', { session: 'other-session', cwd: '/work/release' }).lane, 'release')
})

test('brief reports lane ownership for the caller token without taking or changing the lease', () => {
  assert.equal(aq('sync', { lane: 'a', token: 'tok-a', session: 's-a', cwd: '/x', busy: false }).owner, true)
  assert.equal(aq('brief', { lane: 'a', token: 'tok-a' }).owner, true)
  const other = aq('brief', { lane: 'a', token: 'tok-other' })
  assert.equal(other.ok, true)
  assert.equal(other.owner, false)
  // the read did not hand the lane to the other token
  assert.equal(aq('brief', { lane: 'a', token: 'tok-a' }).owner, true)
})

test('brief reports owner only for an active lease held by the caller token: missing and expired leases are not ownership', async () => {
  // no lane row at all
  assert.equal(aq('brief', { lane: 'never-synced', token: 'tok-a' }).owner, false)
  // the lease lapsed: nobody holds the lane, so the caller does not either
  assert.equal(aq('sync', { lane: 'lapsing', token: 'tok-a', session: 's-a', cwd: '/x' }, LEASE).owner, true)
  assert.equal(aq('brief', { lane: 'lapsing', token: 'tok-a' }, LEASE).owner, true)
  await new Promise(r => setTimeout(r, 400))
  assert.equal(aq('brief', { lane: 'lapsing', token: 'tok-a' }, LEASE).owner, false)
  assert.equal(aq('brief', { lane: 'lapsing', token: 'tok-b' }, LEASE).owner, false)
})

test('one conversation in two processes: the newer process takes the lane, the older one yields', () => {
  const s = (token, session, started) => aq('sync', { lane: 'dup', token, session, started, cwd: '/w/dup' }, { AQ_LEASE_MS: '60000' })
  assert.equal(s('old', 'conv-1', 1000).owner, true)
  // another conversation cannot take a live lane, however new it is
  const other = s('stranger', 'conv-2', 9000)
  assert.equal(other.owner, false)
  assert.equal(other.same_session, false)
  // the same conversation resumed in a newer process takes it, and the older one then yields
  const fresh = s('new', 'conv-1', 2000)
  assert.equal(fresh.owner, true)
  assert.equal(fresh.took_over, true)
  const old = s('old', 'conv-1', 1000)
  assert.equal(old.owner, false)
  assert.equal(old.same_session, true)
  assert.equal(s('new', 'conv-1', 2000).owner, true)
  // a process that sends no start time (an older version) never takes a live lane
  assert.equal(s('legacy', 'conv-1', undefined).owner, false)
})

test('dismiss closes a card for every lane as withdrawn and delivers nothing; approvals refuse', () => {
  const r = pub('a', MFA)
  pub('b', MFA)
  const d = aq('dismiss', { id: r.id })
  assert.equal(d.ok, true)
  const card = get(r.id)
  assert.equal(card.state, 'withdrawn')
  assert.deepEqual(card.lanes.map(l => [l.lane, l.outcome, l.delivery]), [['a', 'withdrawn', 'none'], ['b', 'withdrawn', 'none']])
  assert.equal(aq('dismiss', { id: r.id }).error, 'stale')
  assert.equal(aq('dismiss', { id: 'nk-none' }).ok, false)
})

// Filesystem churn (0.13.5): dozens of sessions each start a store process every few seconds.
test('the WAL and shared-memory files outlive each store process instead of being deleted and recreated', () => {
  pub('a')
  assert.ok(existsSync(`${db}-wal`) && existsSync(`${db}-shm`), 'a writer leaves the WAL in place')
  const ino = statSync(`${db}-wal`).ino
  for (let i = 0; i < 3; i++) { aq('sync', { lane: 'a', token: 'tok', session: 's', cwd: '/w/a' }); aq('list') }
  pub('b', { ...MFA, dedupe_key: 'aws-mfa:other' })
  assert.equal(statSync(`${db}-wal`).ino, ino, 'the same WAL file, never removed in between')
  assert.equal(aq('list').requests.length, 2, 'everything written is read back by a fresh process')
})

test('sync renews the heartbeat only when it is stale or something about the lane changed', async () => {
  const lastSeen = () => readLane('h')?.last_seen
  const s = (extra = {}) => aq('sync', { lane: 'h', token: 'tok', session: 'sess', cwd: '/w/h', started: 1, ...extra })
  assert.equal(s().owner, true)
  const first = lastSeen()
  await sleep(20)
  assert.equal(s().owner, true)
  assert.equal(lastSeen(), first, 'a fresh, unchanged lane is not rewritten')
  assert.equal(s({ busy: true }).owner, true)
  assert.notEqual(lastSeen(), first, 'a change (busy) is written at once')
  // A short lease makes the heartbeat stale quickly: it is renewed before the lease lapses.
  const short = { AQ_LEASE_MS: '300' }
  const t = aq('sync', { lane: 'h', token: 'tok', session: 'sess', cwd: '/w/h', started: 1, busy: true }, short)
  assert.equal(t.owner, true)
  const before = lastSeen()
  await sleep(150)
  aq('sync', { lane: 'h', token: 'tok', session: 'sess', cwd: '/w/h', started: 1, busy: true }, short)
  assert.notEqual(lastSeen(), before, 'renewed once older than a third of the lease')
  // Another token never rides the skip: it is refused while the lease is live.
  assert.equal(aq('sync', { lane: 'h', token: 'other', session: 'sess2', cwd: '/w/h' }).owner, false)
})

test('the schema check runs once: a current store records its schema version', () => {
  pub('a')
  const ro = new DatabaseSync(db, { readOnly: true })
  try { assert.ok(Number(ro.prepare('PRAGMA user_version').get().user_version) >= 1) } finally { ro.close() }
})

// Designed for one person running 50 to 100 sessions on one machine, each with its own lane.
test('100 sessions syncing at once all hold their lanes, and a second round rewrites almost none of them', async () => {
  const round = () => Promise.all(Array.from({ length: 100 }, (_, i) =>
    aqAsync('sync', { lane: `lane-${i}`, token: `tok-${i}`, session: `sess-${i}`, cwd: `/w/${i}`, started: 1 })))
  const first = await round()
  assert.ok(first.every(r => r.ok && r.owner), first.find(r => !r.ok || !r.owner)?.error)
  const seen = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [i, readLane(`lane-${i}`).last_seen]))
  const ino = statSync(`${db}-wal`).ino
  const second = await round()
  assert.ok(second.every(r => r.ok && r.owner))
  const rewritten = Array.from({ length: 100 }, (_, i) => i).filter(i => readLane(`lane-${i}`).last_seen !== seen[i])
  // A slow machine may let a few age past the refresh window; most must be skipped.
  assert.ok(rewritten.length < 10, `${rewritten.length} heartbeats rewritten`)
  assert.equal(statSync(`${db}-wal`).ino, ino, 'the WAL survived 200 store processes')
})
