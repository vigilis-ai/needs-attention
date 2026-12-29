#!/usr/bin/env node
// Sends the queue's asks to a sink (sinks/; the build's own is sinks/active.mjs). Opt-in: only
// when the person's profile sets `ledger` (true for this build's sink, or a sink's name such as
// "jsonl").
//
//   node ledger.mjs send [--force]   send what changed since the last send
//   node ledger.mjs preview          print the records that would be sent
//   node ledger.mjs status           the last send's result
//
// A record carries labels, timings and links only: never the title, the ask,
// a reply or anything else typed. It goes out when a card opens and again, with
// the same id, when it is answered or closes. What was last sent is kept in the
// queue (table ledger_sent), so a failed send is retried on the next run and
// nothing is sent twice. The sink only carries records; this file decides what
// a record is and when it goes.
import { createHash } from 'node:crypto'
import { closeSync, openSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { open } from './aq.mjs'
import { ANSWER_THERE, mayNeedApproval } from './approval.mjs'
import { dataPaths } from './paths.mjs'
import { loadOverlay } from './overlay.mjs'
import { installId, queueInstallId } from './install.mjs'
import { world } from '../world/active.mjs'
import { sinkFor } from '../sinks/index.mjs'
import { edge } from '../edges/active.mjs'

const BATCH = 200
// The kind each of the world's link kinds is sent as, and the ids kept from an "id title" string
// for the kinds that name one (else its first word).
const LINK_KIND = Object.fromEntries(world.kinds.filter(k => k.ledger).map(k => [k.key, k.ledger]))
const LEDGER_IDS = Object.fromEntries(world.kinds.filter(k => k.ledger && k.ledgerIds).map(k => [k.ledger, new RegExp(k.ledgerIds, 'g')]))
const LINK_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/
const SESSION_RE = /^[A-Za-z0-9_-]{6,64}$/
const ASK_TYPE_OF_KIND = { action: 'hands-on', decision: 'choice', checkin: 'check-in' }
const IN_SESSION = '(answered in the session)'

export { installId, queueInstallId }

// The server takes short labels: letters, digits, . _ / - and spaces, up to 64.
const label = s => {
  const v = String(s ?? '').replace(/:/g, '/').replace(/[^A-Za-z0-9._/ -]/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 64)
  return v || null
}

function repoOf(lane, cwd) {
  if (lane.includes(':')) return label(lane.split(':')[0])
  return label(cwd ? basename(cwd) : lane.split('-')[0])
}

// The mod keeps "id title" strings; the ledger takes ids only.
export function ledgerLinks(lanes) {
  const out = {}
  for (const l of lanes) {
    const links = typeof l.links === 'string' ? JSON.parse(l.links) : l.links
    for (const [kind, values] of Object.entries(links ?? {})) {
      const k = LINK_KIND[kind]
      if (!k) continue
      for (const v of values ?? []) {
        const ids = LEDGER_IDS[k]
          ? (String(v).match(LEDGER_IDS[k]) ?? [])
          : [String(v).trim().split(/\s+/)[0].replace(/[^A-Za-z0-9._:-]/g, '')].filter(id => LINK_RE.test(id))
        for (const id of ids) {
          out[k] ??= []
          if (!out[k].includes(id) && out[k].length < 10) out[k].push(id)
        }
      }
    }
  }
  return out
}

// An answer typed into the session, as Insights judged it against the ask (store/insights.mjs):
// went with the recommendation or picked an offered option = the same yes a card gives; changed
// the course = changed-course. Asked back or moved on decides nothing, so the outcome stays open
// to a later judgement.
const IN_SESSION_OUTCOME = { 'as-recommended': 'yes-as-is', 'other-option': 'yes-as-is', changed: 'changed-course' }

// How the wait ended. yes-as-is: done, acknowledged, Go ahead, or one of the offered options.
// `verdict` is the Insights judgement of an answer typed into the session, when there is one.
export function outcomeOf(r, verdict = null) {
  if (r.state === 'withdrawn' || r.state === 'superseded') return 'withdrawn'
  if (!r.response) return null
  if (r.response === 'defer') return 'deferred'
  if (['done', 'ack', 'approve'].includes(r.response)) return 'yes-as-is'
  if (r.response === 'deny') return 'changed-course'
  // When is known; what was said is known only once Insights has judged it.
  if (r.response_text === IN_SESSION) return IN_SESSION_OUTCOME[verdict] ?? 'answered-in-session'
  const opts = r.options ? JSON.parse(r.options) : []
  const said = String(r.response_text ?? '').trim().toLowerCase()
  return opts.some(o => String(o).trim().toLowerCase() === said) ? 'yes-as-is' : 'changed-course'
}

// A wrap-up card that closed because its items were all settled while it waited. The person decided
// nothing, so its outcome is withdrawn, with the attr closed_by to tell it from a card nobody needed.
const itemsSettled = lanes => lanes.some(l => l.outcome === 'settled')

// When the person stopped being waited on. An action's "done" counts once its check has passed,
// so a fix that failed its check and went back to the person stays open.
function answeredAt(r, lanes) {
  const closedAt = lanes.map(l => l.outcome_at).filter(Boolean).sort().at(-1) ?? r.updated_at
  if (itemsSettled(lanes)) return closedAt
  if (r.state === 'withdrawn' || r.state === 'superseded') return r.responded_at ?? closedAt
  if (!r.response) return null
  if (r.kind === 'action' && r.response === 'done' && !lanes.some(l => l.outcome === 'verified')) return null
  return r.responded_at
}

// Where the last answer was given: the session itself, else the channel its 'responded' event names.
export function answeredViaOf(db, r) {
  if (r.response_text === IN_SESSION) return 'session'
  const e = db.prepare("SELECT detail FROM events WHERE request_id = ? AND type = 'responded' ORDER BY rowid DESC LIMIT 1").get(r.id)
  try { return (e && JSON.parse(e.detail).via) || null } catch { return null }
}

// From the local Insights table (store/insights.mjs): labels and numbers only, never the reply.
// Keys follow the ledger's attr rule /^[a-z][a-z0-9_]{0,31}$/.
const VERDICT_RE = /^(as-recommended|other-option|changed|asked-back|moved-on)$/
export function factsOf(db, id) {
  try {
    const f = db.prepare('SELECT verdict, turns_before, wait_ms FROM ask_facts WHERE request_id = ?').get(id)
    if (!f) return null
    const attrs = {
      ...(f.verdict && VERDICT_RE.test(f.verdict) ? { verdict: f.verdict } : {}),
      ...(Number.isInteger(f.turns_before) ? { turns_before: f.turns_before } : {}),
      ...(Number.isInteger(f.wait_ms) && f.wait_ms >= 0 ? { wait_ms: f.wait_ms } : {}),
    }
    return Object.keys(attrs).length ? attrs : null
  } catch { return null } // no Insights table yet
}

// Where the card's links and domain came from (brief, lane, conversation; brief, agent, inferred):
// labels a ledger can judge the inference by. Null for a card that says nothing.
const ORIGIN_RE = /^(brief|lane|conversation|agent|inferred)$/
function linkOrigins(r) {
  try {
    const a = r.attrs ? JSON.parse(r.attrs) : {}
    const out = {}
    if (ORIGIN_RE.test(a.links_from ?? '')) out.links_from = a.links_from
    if (ORIGIN_RE.test(a.domain_from ?? '')) out.domain_from = a.domain_from
    return Object.keys(out).length ? out : null
  } catch { return null }
}

export function toRecord(r, lanes, install = installId(), answeredVia = null, facts = null) {
  const origin = lanes.find(l => l.lane === r.origin_lane) ?? lanes[0] ?? {}
  const lane = r.origin_lane ?? origin.lane ?? ''
  const session = origin.session && SESSION_RE.test(origin.session) ? origin.session : null
  const settled = itemsSettled(lanes) ? { closed_by: 'items-settled' } : null
  const origins = linkOrigins(r)
  const record = {
    id: `na-${install}-${r.id}`,
    askedAt: r.created_at,
    answeredAt: answeredAt(r, lanes),
    repo: repoOf(lane, origin.cwd) ?? 'unknown',
    lane: label(lane),
    domain: r.domain ?? null,
    kind: r.ask_type ?? ASK_TYPE_OF_KIND[r.kind] ?? null,
    outcome: settled ? 'withdrawn' : outcomeOf(r, facts?.verdict ?? null),
    sessionId: session,
    links: ledgerLinks(lanes),
    source: r.source === 'turn-end' ? 'needs-attention/turn-end' : 'needs-attention',
    // Left out when unknown, so records sent before it existed keep their hash and are not resent.
    ...(answeredVia ? { answeredVia } : {}),
    ...(facts || origins || settled ? { attrs: { ...origins, ...facts, ...settled } } : {}),
  }
  return record
}

// The broker's form of an ask (edges/README.md): the ledger record plus what a client needs to
// judge and answer it. Unlike the ledger record it carries the private brief text.
const BROKER_STATE = { awaiting_human: 'open', deferred: 'open', human_responded: 'answered', awaiting_verification: 'answered',
  rechecking: 'answered', resolved: 'closed', withdrawn: 'withdrawn', superseded: 'withdrawn' }
// A broker may refuse an ask whose options, recommendation or brief are too long (the edge's
// limits, edges/), and
// the edge sends the same record again every minute, so one long option kept a card out of the
// pane for good. Agents write options in their own words and nothing upstream bounds them: fit
// them here, at the one place every ask leaves for the broker, to the edge's limits. A shortened
// option keeps its full wording in brief.options, so the person still reads it whole.
const LIMITS = edge.limits ?? { optionMax: Infinity, maxOptions: Infinity, briefMax: Infinity }
export const BROKER_OPTION_MAX = LIMITS.optionMax
const BROKER_MAX_OPTIONS = LIMITS.maxOptions
const BROKER_BRIEF_MAX = LIMITS.briefMax
const oneLine = s => String(s ?? '').replace(/\s+/g, ' ').trim()
export function fitLabel(s, max = BROKER_OPTION_MAX) {
  const t = oneLine(s)
  if (t.length <= max) return t
  const cut = t.slice(0, max - 1)
  const word = cut.lastIndexOf(' ')
  return `${(word > max * 0.6 ? cut.slice(0, word) : cut).trimEnd()}…`
}
function fitOptions(full) {
  const labels = []
  for (const o of full.slice(0, BROKER_MAX_OPTIONS)) {
    let l = fitLabel(o)
    if (!l) continue
    // Two long options can shorten to the same words; the broker would merge them into one.
    for (let n = 2; labels.includes(l); n++) l = `${fitLabel(o, BROKER_OPTION_MAX - 4)} (${n})`
    labels.push(l)
  }
  return labels
}
// `note` ends the situation, and is never what is cut.
export function fitBrief(brief, note = '', max = BROKER_BRIEF_MAX) {
  const b = { ...brief, situation: `${brief.situation ?? ''}${note}` }
  const size = o => Buffer.byteLength(JSON.stringify(o))
  if (size(b) <= max) return b
  const out = { ...b }
  if (out.options) out.options = out.options.map(({ label }) => ({ label }))
  for (const k of ['situation', 'decision']) {
    const over = size(out) - max
    if (over <= 0 || !out[k]) continue
    const tail = k === 'situation' ? note : ''
    const text = out[k].slice(0, out[k].length - tail.length)
    out[k] = `${text.slice(0, Math.max(0, text.length - over - 3))}…${tail}`
  }
  return out
}
export function toBrokerAsk(r, lanes, install = installId()) {
  const rec = toRecord(r, lanes, install)
  // The broker takes a fixed core and refuses anything else: domain and source ride in attrs,
  // recommendation (an option label) is core, and the ledger-only outcome stays off.
  const { domain, outcome, source, answeredVia, attrs: _ledgerAttrs, ...core } = rec
  const { recommendation = null, ...rest } = r.attrs ? JSON.parse(r.attrs) : {}
  const elsewhere = mayNeedApproval({ ...r, attrs: rest, options: r.options ? JSON.parse(r.options) : null }) ? `\n\n${ANSWER_THERE}` : ''
  const attrs = { ...rest, source: r.source ?? 'agent', ...(r.domain ? { domain: r.domain } : {}), ...(itemsSettled(lanes) ? { closed_by: 'items-settled' } : {}) }
  const brief = r.brief ? JSON.parse(r.brief) : {}
  const full = (r.options ? JSON.parse(r.options) : r.ask_type === 'go-ahead' ? ['Go ahead'] : []).map(oneLine).filter(Boolean)
  const options = fitOptions(full)
  const shortened = full.some((o, i) => options[i] !== undefined && options[i] !== o)
  // A recommendation that names an option becomes that option's label, so the pane still marks it.
  const ri = recommendation ? full.indexOf(oneLine(recommendation)) : -1
  const rec1 = ri >= 0 && options[ri] ? options[ri] : recommendation ? fitLabel(recommendation) || null : null
  return {
    ...core,
    recommendation: rec1,
    state: BROKER_STATE[r.state] ?? 'open',
    closedAt: ['resolved', 'withdrawn', 'superseded'].includes(r.state) ? r.updated_at : null,
    // A broker may require one; a card raised without a position in the conversation has its own.
    marker: r.marker ?? `c:${r.id}`,
    remote: r.remote ?? null,
    options,
    attrs,
    brief: fitBrief({
      situation: brief.situation ?? r.ask, decision: r.title,
      ...(shortened ? { options: options.map((label, i) => (label === full[i] ? { label } : { label, consequence: `In full: ${full[i]}` })) } : {}),
    }, elsewhere),
  }
}
export function brokerAsks(db, ids, install = queueInstallId(db)) {
  const out = []
  for (const id of ids) {
    const r = db.prepare("SELECT * FROM requests WHERE id = ? AND kind != 'approval' AND COALESCE(local, 0) = 0").get(id)
    if (!r) continue
    out.push(toBrokerAsk(r, db.prepare('SELECT * FROM request_lanes WHERE request_id = ? ORDER BY joined_at').all(id), install))
  }
  return out
}

const hash = rec => createHash('sha256').update(JSON.stringify(rec)).digest('hex').slice(0, 16)

// ledger_sent.install: the id an ask was first sent under. The ask keeps it, so a change of id
// never puts a second copy of an ask on the ledger. Rows sent before the column existed have none
// and take the queue's id.
function ensureTable(db) {
  db.exec('CREATE TABLE IF NOT EXISTS ledger_sent (request_id TEXT PRIMARY KEY, hash TEXT NOT NULL, sent_at TEXT NOT NULL)')
  if (!db.prepare('PRAGMA table_info(ledger_sent)').all().some(c => c.name === 'install'))
    db.exec('ALTER TABLE ledger_sent ADD COLUMN install TEXT')
}

// Records whose ledger form changed since it was last sent (or never was).
export function pendingRecords(db, install = queueInstallId(db)) {
  ensureTable(db)
  const rows = db.prepare('SELECT request_id, hash, install FROM ledger_sent').all()
  const sent = Object.fromEntries(rows.map(s => [s.request_id, s.hash]))
  const pinned = Object.fromEntries(rows.filter(s => s.install).map(s => [s.request_id, s.install]))
  const out = []
  // A local ask (raised while its session was paused) is never sent.
  for (const r of db.prepare("SELECT * FROM requests WHERE kind != 'approval' AND COALESCE(local, 0) = 0 ORDER BY created_at").all()) {
    const lanes = db.prepare('SELECT * FROM request_lanes WHERE request_id = ? ORDER BY joined_at').all(r.id)
    const as = pinned[r.id] ?? install
    const record = toRecord(r, lanes, as, answeredViaOf(db, r), factsOf(db, r.id))
    const h = hash(record)
    if (sent[r.id] !== h) out.push({ request_id: r.id, hash: h, record, install: as })
  }
  return out
}

export function markSent(db, items) {
  ensureTable(db)
  const t = new Date().toISOString()
  // An ask's install is set once, on its first send; an older copy's upsert leaves it alone.
  const stmt = db.prepare('INSERT INTO ledger_sent (request_id, hash, sent_at, install) VALUES (?,?,?,?) ON CONFLICT(request_id) DO UPDATE SET hash = excluded.hash, sent_at = excluded.sent_at, install = COALESCE(ledger_sent.install, excluded.install)')
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const i of items) stmt.run(i.request_id, i.hash, t, i.install ?? null)
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

function writeStatus(status) {
  try { writeFileSync(join(dataPaths().dataDir, 'ledger-status.json'), JSON.stringify(status, null, 2) + '\n') } catch { /* best effort */ }
}

// Many sessions call this; one runs at a time, at most once a minute unless forced.
function claimRun(force, env = process.env) {
  const dir = dataPaths().dataDir
  const stamp = join(dir, 'ledger-last-run')
  const lock = join(dir, 'ledger.lock')
  const gap = Number(env.AQ_LEDGER_MIN_GAP_MS ?? 60000)
  try { if (!force && Date.now() - statSync(stamp).mtimeMs < gap) return null } catch { /* first run */ }
  try { if (Date.now() - statSync(lock).mtimeMs > 120000) rmSync(lock, { force: true }) } catch { /* no lock */ }
  let fd
  try { fd = openSync(lock, 'wx') } catch { return null }
  closeSync(fd)
  try { writeFileSync(stamp, ''); utimesSync(stamp, new Date(), new Date()) } catch { /* best effort */ }
  return () => rmSync(lock, { force: true })
}

// The sink the profile names; `--force` without one uses this build's own.
function chosenSink(force) {
  const ov = loadOverlay()
  const setting = ov.ok && ov.active ? ov.profile?.ledger : undefined
  if (setting === undefined || setting === false) return force ? sinkFor(true) : undefined
  return sinkFor(setting)
}

export function send({ force = false, post, env = process.env } = {}) {
  if (!post) {
    const sink = chosenSink(force)
    if (sink === undefined) return { ok: true, skipped: 'ledger is off in the profile' }
    if (!sink) return { ok: true, skipped: 'no sink: this build reports nowhere, or the profile names an unknown one' }
    post = sink.post
  } else if (!force) {
    const ov = loadOverlay()
    if (!ov.ok || !ov.active || !ov.profile?.ledger) return { ok: true, skipped: 'ledger is off in the profile' }
  }
  const release = claimRun(force, env)
  if (!release) return { ok: true, skipped: 'another send ran within the last minute' }
  const db = open()
  try {
    const items = pendingRecords(db)
    let sent = 0
    for (let i = 0; i < items.length; i += BATCH) {
      const chunk = items.slice(i, i + BATCH)
      try {
        post(chunk.map(c => c.record), env)
      } catch (err) {
        const status = { ok: false, at: new Date().toISOString(), sent, waiting: items.length - sent, error: err.message }
        writeStatus(status)
        return status
      }
      markSent(db, chunk)
      sent += chunk.length
    }
    const status = { ok: true, at: new Date().toISOString(), sent, waiting: 0 }
    if (sent > 0 || force) writeStatus(status)
    return status
  } finally {
    db.close()
    release()
  }
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  const cmd = process.argv[2]
  let out
  try {
    if (cmd === 'send') out = send({ force: process.argv.includes('--force') })
    else if (cmd === 'preview') {
      const db = open()
      try { out = { ok: true, records: pendingRecords(db).map(p => p.record) } } finally { db.close() }
    } else if (cmd === 'broker-asks') {
      const a = JSON.parse(process.argv[3] ?? '{}')
      const db = open()
      try { out = { ok: true, records: brokerAsks(db, Array.isArray(a.ids) ? a.ids.map(String) : []) } } finally { db.close() }
    } else if (cmd === 'status') {
      try { out = JSON.parse(readFileSync(join(dataPaths().dataDir, 'ledger-status.json'), 'utf8')) } catch { out = { ok: true, never: true } }
    } else out = { ok: false, error: 'usage: ledger.mjs send [--force] | preview | status | broker-asks {ids}' }
  } catch (err) {
    out = { ok: false, error: String(err?.message ?? err) }
  }
  process.stdout.write(JSON.stringify(out) + '\n')
}
