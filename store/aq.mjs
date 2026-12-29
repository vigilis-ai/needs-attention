#!/usr/bin/env node
// aq — the Needs Attention store. One SQLite file shared by every lane and
// the pane. Usage: node aq.mjs <command> '<json args>'  → prints JSON.
//
// Guarantees, each covered by store/aq.test.mjs:
// - Every write runs in BEGIN IMMEDIATE, so lanes and pane clicks serialize.
// - A response carries the card's `rev`: a stale, duplicate or superseded click is refused.
// - A lane is owned by one live session at a time (a lease renewed by `sync`);
//   a crashed owner's lease lapses and the next session takes over, getting every
//   answer the dead one received but did not close (marked REDELIVERY).
// - An action closes as fixed only after the lane's own check, a single simple
//   command, was observed to succeed; replies are information; withdrawal is separate.
// - Approval publishing, responses, delivery and claims are disabled until participant binding is fixed.
// - A failed check is retried after a backoff (the lane is prompted again) before the
//   card reopens for the human, since a fix may still be settling (aq-voc.16).
import { SECRET_PATTERNS } from './secrets.mjs'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { basename, dirname, join } from 'node:path'
import { dataPaths } from './paths.mjs'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { loadOverlay, scopeOf } from './overlay.mjs'
import { queueInstallId } from './install.mjs'
import { appendDiag, tailDiag } from './diag.mjs'
import { world } from '../world/active.mjs'
import { edge } from '../edges/active.mjs'

const KINDS = ['action', 'decision', 'checkin']
// Optional labels for reporting how often, and for how long, work waits on a person.
const DOMAINS = ['development', 'release-ops', 'product-design', 'security', 'comms', 'business']
// What a lane's waiting work belongs to, recorded as it stands when the lane asks: the world's kinds.
const LINK_KINDS = world.kinds.map(k => k.key)
// How the person is asked. go-ahead is a decision whose usual answer is "yes, as proposed".
const ASK_TYPES = ['go-ahead', 'choice', 'hands-on', 'check-in']
const ASK_TYPE_OF_KIND = { action: 'hands-on', decision: 'choice', checkin: 'check-in' }
// agent: the agent called attention_publish. turn-end: the mod posted the question
// a turn ended on (opt-in, profile auto_cards); it closes itself when answered.
const SOURCES = ['agent', 'turn-end', 'wrap-up']
// refusal: Auto mode refused an action after a card reply (hooks/refusal-card.tsx). A notice, not a
// request: no answer from any queue clears it, so it takes none, and it stays on this machine.
const REFUSAL_ONLY_TYPED = 'Auto mode blocked this after a card reply, and a card reply cannot clear it: only the user typing in the session can. It closes when they do.'
const refusalOnlyTyped = () => ({ ok: false, error: REFUSAL_ONLY_TYPED })
// The brief an asking agent writes while it still holds the context (0.11.0). Labels go to
// the text-free ledger and broker attrs; situation is private text.
const STAGES = ['early', 'mid', 'late']
const IMPACTS = ['local', 'repo', 'prod', 'customer']
const WORK_TYPES = ['bugfix', 'feature', 'design', 'ops', 'security', 'research', 'docs']
// Where a card's links and domain came from: the brief line, the agent's publish call, or the
// mod reading the lane and the conversation. Kept as attrs so the ledger can judge the inference.
const LINKS_FROM = ['brief', 'lane', 'conversation']
const DOMAIN_FROM = ['brief', 'agent', 'inferred']
const CONFIDENCE = ['low', 'med', 'high']
const APPROVAL_DISABLED = 'Approval cards are disabled until participant binding is fixed. Use native tool permissions; do not act on prior queue approvals.'
const disabledApproval = () => ({ ok: false, error: APPROVAL_DISABLED })
const RESPONSES = {
  action: ['done', 'reply', 'defer'],
  decision: ['reply', 'defer'],
  approval: ['approve', 'deny', 'reply', 'defer'],
  checkin: ['ack', 'reply', 'defer'],
}
const ENDING_LABELS = ['card', 'none']
const OPEN = "state NOT IN ('resolved','superseded','withdrawn')"
const LEASE_MS = () => Number(process.env.AQ_LEASE_MS || 15000)
// sync rewrites the lane's heartbeat only when it is older than this, well inside the lease and the
// pane's 10 s "online" window, or when something about the lane changed.
const HEARTBEAT_REFRESH_MS = () => Math.min(5000, LEASE_MS() / 3)
// Pause before each retry of a failed check; an empty list reopens on the first failure.
const RECHECK_BACKOFF_MS = () =>
  (process.env.AQ_RECHECK_BACKOFF_MS ?? '5000,10000,20000,30000').split(',').map(s => s.trim()).filter(Boolean).map(Number)

// SQLite does not run the busy handler for the rollback-to-WAL switch, so
// busy_timeout alone leaves "database is locked" when several processes open a
// fresh queue at once (aq-voc.18). Read the mode first (an initialized queue is
// already WAL: no write, no lock), and retry the one-time switch until the
// winner has finished; the retry then reads 'wal' and stops.
function enableWal(db, budgetMs = 15000) {
  const deadline = Date.now() + budgetMs
  for (;;) {
    try {
      if (String(db.prepare('PRAGMA journal_mode').get().journal_mode).toLowerCase() === 'wal') return
      db.exec('PRAGMA journal_mode=WAL')
      return
    } catch (err) {
      if (!/locked|busy/i.test(String(err?.message)) || Date.now() > deadline) throw err
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 + Math.floor(Math.random() * 20))
    }
  }
}

// Bump with every change to the tables or migrations below. A store already at this version (or a
// newer one, written by a newer copy of the mod) skips the schema check and its write lock.
export const SCHEMA_VERSION = 7

// Every session starts a store process every few seconds. node:sqlite has no
// SQLITE_FCNTL_PERSIST_WAL, so the last connection to close checkpointed the WAL and deleted
// queue.db-wal and -shm, and the next process created them again: hundreds of file creations and
// deletions a minute across sessions, all of it work for fseventsd. A read-only connection never
// deletes them, so a writer closes while one is open, then that one closes: the files stay.
function keepWalOnClose(db, path) {
  const close = db.close.bind(db)
  db.close = () => {
    let guard = null
    try { guard = new DatabaseSync(path, { readOnly: true }); guard.prepare('SELECT 1').get() } catch { guard = null }
    try { close() } finally { try { guard?.close() } catch { /* already closed */ } }
  }
  return db
}

// readOnly: for commands that only read. No schema check, no lock; a missing store opens as usual.
export function open(path = dataPaths().db, { readOnly = false } = {}) {
  if (readOnly && existsSync(path)) {
    const db = new DatabaseSync(path, { readOnly: true })
    db.exec('PRAGMA busy_timeout=15000')
    return db
  }
  mkdirSync(dirname(path), { recursive: true })
  const db = keepWalOnClose(new DatabaseSync(path), path)
  // busy_timeout first: every later statement, the WAL switch included, then
  // waits for a concurrent writer instead of failing with "database is locked".
  db.exec('PRAGMA busy_timeout=15000')
  // The WAL now outlives each process: a checkpoint trims it back to this size.
  db.exec('PRAGMA journal_size_limit=4194304')
  enableWal(db)
  if (Number(db.prepare('PRAGMA user_version').get().user_version) >= SCHEMA_VERSION) return db
  db.exec(`
    CREATE TABLE IF NOT EXISTS requests (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, ask TEXT NOT NULL,
      blocked TEXT, continues TEXT, defer_consequence TEXT, dedupe_key TEXT,
      verify_command TEXT, scope TEXT, options TEXT, origin_lane TEXT,
      state TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 1, note TEXT,
      response TEXT, response_text TEXT, responded_at TEXT,
      superseded_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS request_lanes (
      request_id TEXT NOT NULL, lane TEXT NOT NULL, task_ref TEXT, session TEXT, cwd TEXT,
      joined_at TEXT NOT NULL, delivery TEXT NOT NULL DEFAULT 'none', delivery_rev INTEGER,
      delivered_at TEXT, delivered_session TEXT,
      outcome TEXT NOT NULL DEFAULT 'open', outcome_at TEXT,
      PRIMARY KEY (request_id, lane));
    CREATE TABLE IF NOT EXISTS lanes (
      lane TEXT PRIMARY KEY, session TEXT, cwd TEXT, last_seen TEXT, busy INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS session_lanes (
      session TEXT PRIMARY KEY, lane TEXT NOT NULL, cwd TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS items (
      id TEXT PRIMARY KEY, lane TEXT NOT NULL, session TEXT, cwd TEXT, text TEXT NOT NULL,
      raised_at TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'open', settled_at TEXT, settled_by TEXT,
      settled_where TEXT, filed_as TEXT, turns_carried INTEGER NOT NULL DEFAULT 0, reraised INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, request_id TEXT,
      lane TEXT, type TEXT NOT NULL, detail TEXT);
  `)
  // Migrations for stores made by earlier versions.
  const add = (table, col, type = 'TEXT') => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name)
    if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`)
  }
  // Several globally loaded sessions may be the first to open a fresh queue.
  // Serialize schema checks with their ALTERs so they cannot race each other.
  tx(db, () => {
    add('request_lanes', 'blocked'); add('request_lanes', 'continues'); add('request_lanes', 'verify_command')
    add('request_lanes', 'redelivered', 'INTEGER DEFAULT 0'); add('request_lanes', 'claimed_at'); add('request_lanes', 'claimed_session')
    add('lanes', 'owner_token')
    // When the owning process started (0.12.3): of two processes on one conversation, the newer holds the lane.
    add('lanes', 'owner_started', 'INTEGER')
    add('requests', 'self_check')
    add('request_lanes', 'recheck_failures', 'INTEGER DEFAULT 0'); add('request_lanes', 'recheck_at'); add('request_lanes', 'recheck_failed_at'); add('request_lanes', 'recheck_retries', 'INTEGER')
    add('requests', 'domain'); add('request_lanes', 'links')
    add('requests', 'ask_type'); add('requests', 'source')
    add('requests', 'attrs'); add('requests', 'brief'); add('requests', 'marker'); add('requests', 'remote')
    // /needs-attention pause (0.12.8): while a lane is paused, its new asks are local, and a local ask
    // never goes to the broker or the ledger, then or after resume.
    add('lanes', 'paused_at'); add('requests', 'local', 'INTEGER DEFAULT 0')
    // The tail of the reply an end-of-turn card came from (0.11.12). Local only: no record sent to
    // the broker or the ledger reads this table.
    db.exec(`CREATE TABLE IF NOT EXISTS turn_endings (
      request_id TEXT PRIMARY KEY, text TEXT NOT NULL, kept_at TEXT NOT NULL,
      label TEXT, label_at TEXT, exported_at TEXT)`)
    // Open items (2): what the agent proposes for each, when the session last touched it, and the
    // wrap-up card it went to. accepted: the person agreed to the proposal (do now, or file).
    add('items', 'proposal'); add('items', 'touched_at'); add('items', 'wrapup_id'); add('items', 'wrapped_at')
    add('items', 'accepted', 'INTEGER DEFAULT 0')
    // What the person typed while the lane had open items (3), so a drop they asked for in chat can be
    // checked against their own words (item-settle). Local only, like turn_endings: kept for a day,
    // and only while the lane has open items.
    db.exec('CREATE TABLE IF NOT EXISTS typed (lane TEXT NOT NULL, at TEXT NOT NULL, text TEXT NOT NULL)')
    // Cards the broker holds open (3), so a card whose session has ended can still
    // be closed there by another session (hooks/broker.ts).
    db.exec('CREATE TABLE IF NOT EXISTS broker_sent (request_id TEXT PRIMARY KEY, sent_at TEXT NOT NULL)')
    // The one session that stands in at the broker for those that have ended (4), until its lease runs out.
    db.exec('CREATE TABLE IF NOT EXISTS stand_in (id INTEGER PRIMARY KEY CHECK (id = 1), token TEXT NOT NULL, until TEXT NOT NULL)')
    // Open items (5). unlisted: how many turns in a row ended without the agent naming the item, so
    // one it stopped naming is pointed out to it. duplicate_of: the open item it was closed as
    // repeating, when the agent named the same work twice in other words.
    add('items', 'unlisted', 'INTEGER DEFAULT 0'); add('items', 'duplicate_of')
    // Since when the lane's process has had no session (6): the original of a conversation sent to
    // the background runs on and keeps its lane, but can neither reach a broker nor take an answer.
    // It says so itself with each sync; cleared the moment it stops saying so.
    add('lanes', 'parked_at')
    // Open items (7). left_out: the last open items block the agent wrote did not name the item. A
    // block is the agent's own list of what is open, so the item is finished, reworded or forgotten,
    // and the agent is asked which at once (items-raise), not after turns of silence.
    add('items', 'left_out', 'INTEGER DEFAULT 0')
    // agreed_on: the wrap-up card whose answer agreed to the item. `accepted` outlives that card, and
    // a later card can list the item again, so the answer to each card says only what it agreed to.
    add('items', 'agreed_on')
    if (Number(db.prepare('PRAGMA user_version').get().user_version) < SCHEMA_VERSION) db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`)
  })
  return db
}

const now = () => new Date().toISOString()

function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const r = fn()
    db.exec('COMMIT')
    return r
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

// Events of closed cards (and lane events) older than this are deleted. Open cards keep theirs.
export const EVENT_RETENTION_DAYS = 90
export function pruneEvents(db, at = Date.now()) {
  const cutoff = new Date(at - EVENT_RETENTION_DAYS * 864e5).toISOString()
  return Number(db.prepare(`DELETE FROM events WHERE at < ? AND (request_id IS NULL OR request_id IN
    (SELECT id FROM requests WHERE state IN ('resolved','superseded','withdrawn')))`).run(cutoff).changes)
}

function event(db, request_id, lane, type, detail = {}) {
  db.prepare('INSERT INTO events (at, request_id, lane, type, detail) VALUES (?,?,?,?,?)').run(
    now(), request_id ?? null, lane ?? null, type, JSON.stringify(detail),
  )
}

const isPaused = (db, lane) => !!db.prepare('SELECT paused_at FROM lanes WHERE lane = ?').get(lane)?.paused_at

const getReq = (db, id) => db.prepare('SELECT * FROM requests WHERE id = ?').get(id)
const getLane = (db, id, lane) => db.prepare('SELECT * FROM request_lanes WHERE request_id = ? AND lane = ?').get(id, lane)
const reqLanes = (db, id) => db.prepare('SELECT * FROM request_lanes WHERE request_id = ? ORDER BY joined_at').all(id)

// The card's state follows from its response and its lanes; stored so the pane
// and lanes read one value, recomputed after every change.
function recompute(db, id) {
  const r = getReq(db, id)
  if (r.state === 'superseded') return r.state
  const lanes = reqLanes(db, id)
  let state
  if (lanes.length > 0 && lanes.every(l => l.outcome === 'withdrawn')) state = 'withdrawn'
  // A wrap-up card whose items were all settled while it waited: closed without an answer.
  else if (lanes.some(l => l.outcome === 'settled') && lanes.every(l => l.outcome !== 'open')) state = 'resolved'
  else if (!r.response) state = 'awaiting_human'
  else if (r.response === 'defer') state = 'deferred'
  else if (lanes.every(l => l.outcome !== 'open')) state = 'resolved'
  else if (lanes.some(l => l.outcome === 'open' && l.recheck_failures > 0)) state = 'rechecking'
  else if (lanes.some(l => l.outcome === 'open' && l.delivery === 'pending')) state = 'human_responded'
  else state = 'awaiting_verification'
  if (state !== r.state) {
    db.prepare('UPDATE requests SET state = ?, updated_at = ? WHERE id = ?').run(state, now(), id)
    event(db, id, null, 'state', { from: r.state, to: state })
  }
  return state
}

// --- lane ownership ---------------------------------------------------------
// A lane is held by one token: one session process (it survives /clear and hot
// reloads). Read inside the caller's transaction, so taking a lane is atomic.
function laneOwner(db, lane) {
  const row = db.prepare('SELECT * FROM lanes WHERE lane = ?').get(lane)
  if (!row || !row.owner_token) return null
  return Date.now() - Date.parse(row.last_seen) < LEASE_MS() ? row : null
}
function ownershipProblem(db, lane, token) {
  const owner = laneOwner(db, lane)
  if (owner && owner.owner_token !== token)
    return `lane ${lane} is owned by live session ${owner.session} (seen ${owner.last_seen}); use a different AQ_LANE`
  return null
}

// --- check commands -----------------------------------------------------------
// A check must be one simple command, so the Bash call's exit status is the
// check's own: no operators, redirections, expansions, comments, env prefixes,
// or wrappers that run something else.
const SHELL_SYNTAX = /[;&|<>$`\\()#\n\r{}]/
const NOT_A_CHECK = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'eval', 'exec', 'env', 'command', 'builtin',
  'time', 'nohup', 'xargs', 'echo', 'printf', 'true', 'false', ':', 'test', '[', 'sudo', 'doas', 'timeout', 'watch',
  'nice', 'source', '.', 'node', 'python', 'python3', 'perl', 'ruby', 'osascript', 'script', 'cat'])
export const normalizeCommand = c => String(c ?? '').trim().replace(/[ \t]+/g, ' ')
function checkProblem(cmd) {
  const c = normalizeCommand(cmd)
  if (!c) return 'verify_command is empty'
  if (SHELL_SYNTAX.test(c)) return 'verify_command must be one simple command: no ; & | < > $ ` \\ ( ) # { } or newlines'
  const first = c.split(' ')[0]
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) return 'verify_command must not start with an environment assignment'
  if (NOT_A_CHECK.has(first.replace(/^.*\//, ''))) return `verify_command must run the check itself, not "${first}"`
  return null
}

// --- secrets guard -----------------------------------------------------------
const ASKS_FOR_SECRET =
  /\b(paste|send|give|share|tell|provide|enter|type|reply with)\b[^.!?\n]{0,50}\b(code|otp|token|password|passphrase|secret|credentials?)\b/i
const NEGATED = /\b(do not|don't|never|not|without)\b/i

function secretProblem(fields) {
  for (const [k, v] of Object.entries(fields)) {
    if (typeof v !== 'string') continue
    if (SECRET_PATTERNS.some(p => p.test(v))) return `field "${k}" looks like it contains a credential`
    for (const sentence of v.split(/(?<=[.!?\n])/)) {
      if (ASKS_FOR_SECRET.test(sentence) && !NEGATED.test(sentence))
        return `field "${k}" asks the user to hand over a secret; ask them to act in their own terminal instead`
    }
  }
  return null
}

// --- delivery text ------------------------------------------------------------
// The marker the mod looks for in a conversation before injecting: the same
// delivery is never injected twice into one conversation, while a redelivery
// (after a crash or /clear) has a marker of its own. Before 0.11.8 it read [needs-kev …]; the
// mod still recognises that form in a conversation.
export function marker(id, rev, redelivered = 0, recheck = 0) {
  return `[needs-attention ${id} rev ${rev}${recheck ? ` recheck ${recheck}` : ''}${redelivered ? ` redelivery ${redelivered}` : ''}]`
}

// What the person's answer to a wrap-up card left this lane to do, said in the answer itself. The
// turn an answer starts is the mod's, and the session's list comes back only with a message the
// person types: without this, a session whose proposals were accepted was told to wait for one.
// Read when the answer is delivered, so an item settled since is not on it.
// Only what this answer agreed to is a go-ahead: an item agreed to on an earlier card and listed
// again is named apart, so keeping a card open never starts work.
function wrapupAnswer(db, r) {
  const mine = db ? wrapupItems(db, r.id).filter(i => i.lane === r.lane && i.state === 'open') : []
  const agreed = mine.filter(i => i.accepted && i.agreed_on === r.id)
  const earlier = mine.filter(i => i.accepted && i.agreed_on !== r.id), rest = mine.filter(i => !i.accepted)
  const ids = list => list.map(i => i.id).join(', ')
  const still = (rest.length ? ` Still open, with no go-ahead: ${ids(rest)}.` : '') + (earlier.length ? ` Agreed to earlier, and still open: ${ids(earlier)}.` : '')
  if (!agreed.length) return `Items they dropped are closed. They gave no go-ahead with this answer.${still} Nothing new to start. This card closes by itself.`
  return `Items they dropped are closed. They gave the go-ahead for ${agreed.length === 1 ? 'this one' : 'these'}: start now, in this turn, ` +
    `and settle each with attention_item once it is done or filed.\n${agreed.map(i => `- ${i.id}: ${i.text} (${i.proposal === 'file' ? 'file it' : 'do it'})`).join('\n')}\n` +
    `${still ? `${still.trim()} ` : ''}This card closes by itself.`
}

// What the lane does with a reply once it has it.
const CLOSES_ITSELF = 'This card was posted for you; it closes by itself, no need to call attention_resolve.'
const recheckReply = r => `This is not proof the blocker is fixed. If it may be fixed, rerun exactly this check, alone, with your Bash tool in the foreground: \`${r.verify_command}\`. ` +
  `A passing run closes this request for your lane and you can resume the blocked work (${r.blocked}); a failing run reopens it for the user. ` +
  `If this is no longer needed, call attention_resolve with withdraw: true.`
const resolveAfter = r => `When you have acted on it, call attention_resolve with id ${r.id}.`
const afterReply = (r, db) => r.source === 'turn-end' ? CLOSES_ITSELF : r.source === 'wrap-up' ? wrapupAnswer(db, r)
  : r.kind === 'action' ? recheckReply(r) : resolveAfter(r)

// r: the request joined with this lane's row (check, blocked, redelivery, claim).
function message(r, db) {
  if (r.kind === 'approval') return APPROVAL_DISABLED
  const redelivery = r.redelivered
    ? ` REDELIVERY: this answer already reached an earlier session of lane ${r.lane} at ${r.delivered_at}, which ended before closing it; that session may already have acted on it, so check the current state before acting.`
    : ''
  const head = `${marker(r.id, r.rev, r.redelivered, r.recheck_failures)} the user responded to your ${r.kind} request "${r.title}".${redelivery}`
  const note = r.response_text ? ` the user's note: "${r.response_text}".` : ''
  if (r.source === 'turn-end')
    return r.response === 'defer'
      ? `${marker(r.id, r.rev, r.redelivered, r.recheck_failures)} the user saw the question you ended a turn with ("${r.title}") in their queue and DEFERRED it.${note} Continue with anything that does not depend on it. No need to call attention_resolve.`
      : `${marker(r.id, r.rev, r.redelivered, r.recheck_failures)} the user answered, from their queue, the question you ended a turn with ("${r.title}"): "${r.response_text ?? ''}". Carry on from their answer. ${CLOSES_ITSELF}`
  if (r.source === 'wrap-up')
    return r.response === 'defer'
      ? `${marker(r.id, r.rev, r.redelivered, r.recheck_failures)} the user deferred the wrap-up of this session's open items; they stay open. No need to call attention_resolve.`
      : `${marker(r.id, r.rev, r.redelivered, r.recheck_failures)} the user answered the wrap-up of this session's open items: "${r.response_text ?? ''}". ${wrapupAnswer(db, r)}`
  const ack = ` ${resolveAfter(r)}`
  if (r.response === 'defer')
    return (
      `${head} the user DEFERRED it for now.${note} Do not wait on it: continue independent work (${r.continues}). ` +
      `It stays open in the user's queue (consequence: ${r.defer_consequence}); you will get another message when the user responds. No need to call attention_resolve.`
    )
  if (r.kind === 'action' && r.recheck_failures > 0) {
    const retries = r.recheck_retries
    const last = r.recheck_failures >= retries
    return (
      `${head} RETRY ${r.recheck_failures} of ${retries}: your check \`${r.verify_command}\` failed at ${r.recheck_failed_at}, after the user's response; ` +
      `the fix may still have been settling (for example a network change), so it is retried before the request reopens for the user. ` +
      `Rerun exactly this check now, alone, with your Bash tool in the foreground: \`${r.verify_command}\`. A passing run closes this request for your lane and you can resume the blocked work (${r.blocked}). ` +
      (last ? 'If it fails again, the request reopens for the user.' : 'If it fails again, you will be prompted to retry after a longer pause; do not sleep or loop on it yourself.') +
      ` If this is no longer needed, call attention_resolve with withdraw: true.`
    )
  }
  if (r.kind === 'action') {
    const what = r.response === 'done' ? ` the user selected DONE — RECHECK.${note}` : ` the user replied: "${r.response_text ?? ''}".`
    return `${head}${what} ${recheckReply(r)}`
  }
  switch (r.response) {
    case 'ack':
      return `${head} the user acknowledged it.${note}${ack}`
    default:
      return `${head} the user's answer: "${r.response_text ?? ''}".${ack}`
  }
}

const LANE_JOIN = `SELECT r.*, l.lane, l.delivery_rev, l.delivered_at, l.redelivered, l.claimed_at, l.claimed_session,
  l.recheck_failures, l.recheck_at, l.recheck_failed_at, l.recheck_retries,
  COALESCE(l.verify_command, r.verify_command) AS verify_command,
  COALESCE(l.blocked, r.blocked) AS blocked, COALESCE(l.continues, r.continues) AS continues
  FROM request_lanes l JOIN requests r ON r.id = l.request_id`
const WATCHABLE = `r.kind = 'action' AND r.response IS NOT NULL AND r.response NOT IN ('defer','withdrawn')
  AND r.state != 'superseded' AND l.delivery IN ('delivered','recheck') AND l.outcome = 'open'`

// The session that asked submits this answer itself, from the person's press (hooks/answer-here.ts).
// It stays pending until that session says it arrived, so the queue still delivers it if it does not.
function answeredHere(db, id, a) {
  const { lane, token } = a.here ?? {}
  if (a.response !== 'reply' || !lane || ownershipProblem(db, lane, token)) return {}
  const r = db.prepare(`${LANE_JOIN} WHERE l.request_id = ? AND l.lane = ? AND r.origin_lane = l.lane AND l.outcome = 'open' AND l.delivery = 'pending'`).get(id, lane)
  return r ? { here: { marker: marker(r.id, r.delivery_rev), next: afterReply(r, db) } } : {}
}

const NO_RECHECK = 'recheck_failures = 0, recheck_at = NULL, recheck_failed_at = NULL, recheck_retries = NULL'

// Answers this lane received but did not close go back to pending, flagged as a
// redelivery: the conversation that saw them is gone.
function requeue(db, lane, why) {
  const rows = db.prepare(`SELECT request_id FROM request_lanes WHERE lane = ? AND delivery = 'delivered' AND outcome = 'open'
                           AND request_id IN (SELECT id FROM requests WHERE ${OPEN})`).all(lane)
  for (const { request_id } of rows) {
    db.prepare("UPDATE request_lanes SET delivery = 'pending', redelivered = redelivered + 1 WHERE request_id = ? AND lane = ?").run(request_id, lane)
    event(db, request_id, lane, 'requeued', { why })
    recompute(db, request_id)
  }
  return rows.length
}

function linksProblem(links) {
  if (links === undefined) return null
  if (!links || typeof links !== 'object' || Array.isArray(links)) return 'links must be an object'
  for (const [k, v] of Object.entries(links)) {
    if (!LINK_KINDS.includes(k)) return `links.${k} is not one of ${LINK_KINDS.join(', ')}`
    if (!Array.isArray(v) || v.length > 20 || !v.every(x => typeof x === 'string' && x.trim() && x.length <= 200 && !/[\r\n]/.test(x)))
      return `links.${k} must be up to 20 one-line strings (max 200 characters each)`
  }
  return null
}
const cleanLinks = links => {
  const kept = Object.entries(links ?? {}).filter(([, v]) => v.length).map(([k, v]) => [k, v.map(x => x.trim())])
  return kept.length ? JSON.stringify(Object.fromEntries(kept)) : null
}

function briefProblem(a) {
  const enumOf = (k, list) => a[k] !== undefined && !list.includes(a[k]) ? `${k} must be one of ${list.join(', ')}` : null
  for (const [k, list] of [['stage', STAGES], ['impact', IMPACTS], ['work_type', WORK_TYPES], ['confidence', CONFIDENCE], ['links_from', LINKS_FROM], ['domain_from', DOMAIN_FROM]]) {
    const p = enumOf(k, list)
    if (p) return p
  }
  if (a.reversible !== undefined && typeof a.reversible !== 'boolean') return 'reversible must be true or false'
  if (a.situation !== undefined && (typeof a.situation !== 'string' || !a.situation.trim() || a.situation.length > 600))
    return 'situation must be text, up to 600 characters'
  if (a.recommendation !== undefined && (typeof a.recommendation !== 'string' || !a.recommendation.trim() || a.recommendation.length > 100 || /[\r\n]/.test(a.recommendation)))
    return 'recommendation must be one line, up to 100 characters (normally one of the options)'
  if (a.marker !== undefined && (typeof a.marker !== 'string' || !/^[A-Za-z0-9:_-]{1,64}$/.test(a.marker))) return 'marker must be a short id'
  return null
}
const briefAttrs = a => {
  const attrs = Object.fromEntries(['stage', 'impact', 'reversible', 'work_type', 'recommendation', 'confidence', 'links_from', 'domain_from']
    .filter(k => a[k] !== undefined).map(k => [k, typeof a[k] === 'string' ? a[k].trim() : a[k]]))
  return Object.keys(attrs).length ? JSON.stringify(attrs) : null
}

// Claude Code's own record of a running conversation (~/.claude/sessions/<pid>.json).
function sessionFile(a, env = process.env) {
  if (!a.session) return null
  const dir = env.AQ_SESSIONS_DIR || join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'sessions')
  let files
  try { files = readdirSync(dir).filter(f => f.endsWith('.json')) } catch { return null }
  for (const f of files) {
    try {
      const s = JSON.parse(readFileSync(join(dir, f), 'utf8'))
      if (s.sessionId === a.session) return s
    } catch { /* a file being rewritten; skip it */ }
  }
  return null
}

// The name a person gave the conversation (/name, /rename), which is also its
// board slot. Claude Code records it beside the session's process; a mod has no
// call for it. A derived (automatic) name is not a name the person chose.
function sessionName(a, env = process.env) {
  if (typeof a.name === 'string') return a.name
  const f = sessionFile(a, env)
  return f?.name && f.nameSource !== 'derived' ? f.name : null
}
const slug = name => (name ?? '').trim().replace(/\s+/g, '-').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 60)

// --- commands -----------------------------------------------------------------
// --- open items: wrap-up cards (docs/scenarios.md, Open items) -------------------------------
const PROPOSALS = ['do', 'file', 'drop']
const proposalOf = p => { const v = String(p ?? '').toLowerCase().replace(/\s*now$/, ''); return PROPOSALS.includes(v) ? v : null }
const PROPOSAL_TEXT = { do: 'do it now', file: 'file it', drop: 'drop it' }
const WRAPUP_QUIET_MS = () => Number(process.env.AQ_WRAPUP_QUIET_MS || 30 * 60e3)
// How long items the person kept open, on a card now closed, wait before they are listed again.
const WRAPUP_KEPT_MS = () => Number(process.env.AQ_WRAPUP_KEPT_MS || 7 * 864e5)
const isoAgo = ms => new Date(Date.now() - ms).toISOString()
// Items not yet on a wrap-up card, or touched since their last one; and those kept open a week ago
// that nothing has touched since, so none is lost when its session has ended. An agreed item is
// not listed again: it goes to the next session in its folder. Takes one parameter, isoAgo(WRAPUP_KEPT_MS()).
const UNWRAPPED = `state = 'open' AND (wrapped_at IS NULL OR touched_at > wrapped_at OR (wrapped_at < ? AND accepted = 0
  AND NOT EXISTS (SELECT 1 FROM requests w WHERE w.id = items.wrapup_id AND w.${OPEN})))`

function wrapupTitle(items, held) {
  const n = items.length === 1 ? '1 open item' : `${items.length} open items`
  const by = new Set(items.map(i => i.lane)).size
  return held.length === 1 ? `${n} left in ${held[0]}`
    : `${n} left in ${basename(items[0].cwd ?? '') || 'this folder'} by ${by} ended session${by === 1 ? '' : 's'}`
}

// The items a wrap-up card lists, with the proposal it shows for each (null: no proposal). The
// card's own text is what the person read, so it is what accepting applies: an item's proposal can
// change afterwards.
const ITEM_LINE = /^- (it-[0-9a-f]{6}): .*\((?:proposed: (do it now|file it|drop it)|no proposal)\)$/
const PROPOSAL_OF_TEXT = Object.fromEntries(Object.entries(PROPOSAL_TEXT).map(([k, v]) => [v, k]))
const listedOn = ask => new Map(String(ask).split('\n').map(l => l.match(ITEM_LINE)).filter(Boolean).map(m => [m[1], PROPOSAL_OF_TEXT[m[2]] ?? null]))

const isWaiting = r => r.state === 'awaiting_human' || r.state === 'deferred'
const wrapupItems = (db, id) => db.prepare('SELECT * FROM items WHERE wrapup_id = ? ORDER BY raised_at').all(id)
// The states an item ends in. duplicate: the agent named the same work twice; the other item stays open.
const ITEM_ENDS = ['done', 'filed', 'dropped', 'duplicate']
const countOf = items => ITEM_ENDS.map(s => [items.filter(i => i.state === s).length, s]).filter(([n]) => n).map(([n, s]) => `${n} ${s}`).join(', ')

// Bring a waiting wrap-up card in line with its items: it lists only those still open, and closes
// once none is. An answered card is left alone: its answer still has to reach the session, and
// closes it. The list only shrinks, so rev stays: an answer to the longer list still applies to
// what is left of it, and is not refused because the agent finished something meanwhile.
// check: only say whether it is out of line, without writing.
function refreshWrapup(db, id, { check = false } = {}) {
  const r = id ? getReq(db, id) : null
  if (!r || r.source !== 'wrap-up' || !isWaiting(r)) return false
  const items = wrapupItems(db, id)
  if (!items.length) return false
  const open = items.filter(i => i.state === 'open')
  const t = now()
  if (!open.length) {
    if (check) return true
    const note = `its items were settled: ${countOf(items)}`
    db.prepare('UPDATE requests SET note = ?, rev = rev + 1, updated_at = ? WHERE id = ?').run(note, t, id)
    db.prepare(`UPDATE request_lanes SET outcome = 'settled', outcome_at = ?, delivery = 'none', ${NO_RECHECK}
                WHERE request_id = ? AND (outcome = 'open' OR ? = 'deferred')`).run(t, id, r.state)
    event(db, id, null, 'items_settled', Object.fromEntries(ITEM_ENDS.map(s => [s, items.filter(i => i.state === s).length]).filter(([s, n]) => n || s !== 'duplicate')))
    recompute(db, id)
    return true
  }
  const keep = new Set(open.map(i => i.id))
  const ask = r.ask.split('\n').filter(l => { const m = l.match(ITEM_LINE); return !m || keep.has(m[1]) }).join('\n')
  if (ask === r.ask) return false
  if (check) return true
  db.prepare('UPDATE requests SET title = ?, ask = ?, updated_at = ? WHERE id = ?').run(wrapupTitle(open, /by \d+ ended sessions?$/.test(r.title) ? reqLanes(db, id).map(l => l.lane) : [r.origin_lane]), ask, t, id)
  event(db, id, null, 'items_updated', { open: open.length })
  return true
}
// A waiting wrap-up card goes where its items went. A conversation copied under a new session id
// (S14) takes its open items with it, and the copy may be the only one of the two that still reaches
// a broker: the original of a conversation sent to the background keeps its lane and cannot. So once
// every open item of the card is in one lane that joined it later, that lane has the card: its title
// names it, its session sends it to the broker and takes the answer. The lane it left is off the
// card, having no item the answer could apply to. An answered card stays: its answer is on its way.
// rev stays, as when the list shrinks. check: only say whether it would move, without writing.
function rehomeWrapup(db, id, { check = false } = {}) {
  const r = id ? getReq(db, id) : null
  if (!r || r.source !== 'wrap-up' || !isWaiting(r)) return false
  const open = wrapupItems(db, id).filter(i => i.state === 'open')
  const homes = [...new Set(open.map(i => i.lane))]
  const home = homes.length === 1 ? getLane(db, id, homes[0]) : null
  if (!home || home.lane === r.origin_lane || home.outcome !== 'open' || !(home.joined_at > r.created_at)) return false
  if (check) return true
  const t = now()
  db.prepare('UPDATE requests SET origin_lane = ?, title = ?, updated_at = ? WHERE id = ?').run(home.lane, wrapupTitle(open, [home.lane]), t, id)
  db.prepare('DELETE FROM request_lanes WHERE request_id = ? AND lane = ?').run(id, r.origin_lane)
  event(db, id, home.lane, 'moved', { from: r.origin_lane })
  return true
}
// Whether the lane's process has said it has no session. Not the same as a lapsed lease, which every
// session has after the machine slept: only the process itself knows it was left behind.
const isParked = (db, lane) => !!db.prepare('SELECT parked_at FROM lanes WHERE lane = ?').get(lane)?.parked_at
// The lane a lane joined this card from as the copy of its conversation (carry); kept with the card
// for as long as it is open.
function carriedFrom(db, id, lane) {
  const e = db.prepare("SELECT detail FROM events WHERE request_id = ? AND lane = ? AND type = 'carried' ORDER BY seq DESC LIMIT 1").get(id, lane)
  try { return e ? JSON.parse(e.detail).from ?? null : null } catch { return null }
}
// A card whose session has none left goes to the copy of its conversation, which is on it (S14). The
// copy then sends it to the broker and collects its answer, and the card closes on the copy's word
// alone: before, an answer at the broker was never collected, and one from the pane left the card
// answered for good, waiting on the original. Only to that conversation's own copy, never to another
// session that shares the card, and to a copy that is running before one that has ended. The lane it
// left is off the card.
// check: only say whether it would move, without writing.
function handOver(db, id, { check = false } = {}) {
  const r = id ? getReq(db, id) : null
  if (!r || r.kind === 'approval' || r.kind === 'refusal' || ['resolved', 'superseded', 'withdrawn'].includes(r.state) || !isParked(db, r.origin_lane)) return false
  const copies = reqLanes(db, id).filter(l => l.lane !== r.origin_lane && !isParked(db, l.lane) && carriedFrom(db, id, l.lane) === r.origin_lane)
  // One that is running, before one that has ended; of several alike, the one that joined last.
  const copy = copies.findLast(l => laneOwner(db, l.lane)) ?? copies.at(-1)
  if (!copy) return false
  if (check) return true
  db.prepare('UPDATE requests SET origin_lane = ?, updated_at = ? WHERE id = ?').run(copy.lane, now(), id)
  db.prepare('DELETE FROM request_lanes WHERE request_id = ? AND lane = ?').run(id, r.origin_lane)
  event(db, id, copy.lane, 'moved', { from: r.origin_lane, why: 'no-session' })
  recompute(db, id)
  return true
}
// Open cards of lanes that have said so, for the sync to hand over. Read-only.
const parkedCards = db => db.prepare(`SELECT r.id FROM requests r JOIN lanes l ON l.lane = r.origin_lane
  WHERE r.${OPEN} AND r.kind NOT IN ('approval','refusal') AND l.parked_at IS NOT NULL`).all().map(r => r.id).filter(id => handOver(db, id, { check: true }))

// Waiting cards that no longer match their items: settled by a session still running a version that
// left the card alone, or left behind by a copy that took the items. Read-only; the caller takes the
// lock when there is one to put right.
const waitingWrapups = db => db.prepare("SELECT id FROM requests WHERE source = 'wrap-up' AND state IN ('awaiting_human','deferred')").all().map(r => r.id)
const staleWrapups = db => waitingWrapups(db).filter(id => refreshWrapup(db, id, { check: true }) || rehomeWrapup(db, id, { check: true }))

// What an agent is told of the card an item is on.
function cardOf(db, id) {
  const r = id ? getReq(db, id) : null
  if (!r) return null
  if (!isWaiting(r)) return { id: r.id, state: ['resolved', 'superseded', 'withdrawn'].includes(r.state) ? 'closed' : 'answered' }
  return { id: r.id, state: r.state === 'deferred' ? 'deferred' : 'waiting', open: wrapupItems(db, id).filter(i => i.state === 'open').length }
}

// Whether the person typed these words in this lane since the item was raised: as a run of whole
// words, ignoring case and punctuation. One word counts only as the whole message.
const wordsOf = s => String(s ?? '').toLowerCase().normalize('NFKC').replace(/['’]/g, '').split(/[^\p{L}\p{N}]+/u).filter(Boolean)
function saidHere(db, lane, quote, since) {
  const q = wordsOf(quote)
  if (!q.length) return false
  return db.prepare('SELECT text FROM typed WHERE lane = ? AND at >= ? AND at >= ?').all(lane, since, isoAgo(864e5)).some(({ text }) => {
    const said = wordsOf(text)
    return q.length === 1 ? said.length === 1 && said[0] === q[0] : ` ${said.join(' ')} `.includes(` ${q.join(' ')} `)
  })
}

// The notices a lane has open. While it has one, its open items wait: they can name the blocked action,
// and accepting them would be one more card reply that Auto mode does not take.
const openRefusals = (db, lane) => db.prepare(`SELECT r.* FROM requests r JOIN request_lanes l ON l.request_id = r.id
  WHERE l.lane = ? AND l.outcome = 'open' AND r.kind = 'refusal' AND r.${OPEN} ORDER BY r.created_at`).all(lane)
function closeRefusals(db, lane, note, only = () => true) {
  const t = now()
  return openRefusals(db, lane).filter(only).map(r => {
    db.prepare('UPDATE requests SET note = ?, rev = rev + 1, updated_at = ? WHERE id = ?').run(note, t, r.id)
    db.prepare("UPDATE request_lanes SET outcome = 'withdrawn', outcome_at = ? WHERE request_id = ? AND outcome = 'open'").run(t, r.id)
    event(db, r.id, lane, 'refusal_closed', { note })
    recompute(db, r.id)
    return r.id
  })
}

// One card for the open items of these lanes, oldest first; null when there are none to show.
function wrapupCard(db, all) {
  const lanes = all.filter(l => !openRefusals(db, l).length)
  const items = lanes.flatMap(l => db.prepare(`SELECT * FROM items WHERE lane = ? AND ${UNWRAPPED} ORDER BY raised_at`).all(l, isoAgo(WRAPUP_KEPT_MS())))
  if (!items.length) return null
  const t = now()
  const held = [...new Set(items.map(i => i.lane))]
  const title = wrapupTitle(items, held)
  const lines = items.map(i => `- ${i.id}: ${i.text} (${i.proposal ? `proposed: ${PROPOSAL_TEXT[i.proposal]}` : 'no proposal'})`)
  const ask = `${held.length === 1 ? 'The session' : 'These sessions'} left work open:\n${lines.join('\n')}\n` +
    'Accept the proposals, keep them all open, or reply per item, e.g. "drop it-1a2b3c, done it-4d5e6f".'
  let id
  do id = 'nk-' + randomBytes(2).toString('hex')
  while (getReq(db, id))
  // Of an earlier wrap-up these lanes still have open, this card takes the place.
  const earlier = db.prepare(`SELECT DISTINCT wrapup_id FROM items WHERE lane IN (${held.map(() => '?').join(',')}) AND state = 'open' AND wrapup_id IS NOT NULL`).all(...held)
  db.prepare(`INSERT INTO requests (id, kind, title, ask, blocked, continues, defer_consequence, options, origin_lane, domain, ask_type, source, marker, local, state, rev, created_at, updated_at)
              VALUES (?, 'decision', ?, ?, ?, ?, ?, ?, ?, 'development', 'choice', 'wrap-up', ?, ?, 'awaiting_human', 1, ?, ?)`).run(
    id, title, ask, 'nothing: these are follow-ups, not blockers', 'the items stay on the list until you settle them',
    'the items stay open', JSON.stringify(['Accept the proposals', 'Keep them all open']), held[0], `c:${id}`, isPaused(db, held[0]) ? 1 : 0, t, t)
  for (const l of held) {
    const row = db.prepare('SELECT session, cwd FROM lanes WHERE lane = ?').get(l)
    db.prepare('INSERT INTO request_lanes (request_id, lane, session, cwd, joined_at, blocked, continues) VALUES (?,?,?,?,?,?,?)')
      .run(id, l, row?.session ?? null, row?.cwd ?? items[0].cwd ?? null, t, 'nothing', 'the items stay open')
  }
  for (const i of items) db.prepare('UPDATE items SET wrapup_id = ?, wrapped_at = ? WHERE id = ?').run(id, t, i.id)
  event(db, id, held[0], 'published', { kind: 'decision', source: 'wrap-up', items: items.length })
  for (const { wrapup_id } of earlier) {
    const old = getReq(db, wrapup_id)
    // Answered, and the answer still has to reach its session: that closes it.
    if (old?.response && old.response !== 'defer') continue
    if (old && old.id !== id && !['resolved', 'superseded', 'withdrawn'].includes(old.state) && !db.prepare(`SELECT 1 FROM items WHERE wrapup_id = ? AND state = 'open'`).get(old.id)) {
      db.prepare("UPDATE requests SET state = 'superseded', superseded_by = ?, rev = rev + 1, updated_at = ? WHERE id = ?").run(id, t, old.id)
      event(db, old.id, held[0], 'superseded', { by: id })
    } else if (old && old.id !== id) refreshWrapup(db, old.id) // the items that moved here leave its list
  }
  return id
}

// Lanes whose open items have been quiet for half an hour and are not mid-turn get a wrap-up card:
// a live session its own, ended ones one card per folder (the digest).
function quietLanes(db) {
  const cutoff = new Date(Date.now() - WRAPUP_QUIET_MS()).toISOString()
  return db.prepare(`SELECT lane, MAX(cwd) AS cwd, MAX(COALESCE(touched_at, raised_at)) AS at FROM items WHERE ${UNWRAPPED} GROUP BY lane`).all(isoAgo(WRAPUP_KEPT_MS()))
    .filter(q => q.at < cutoff && !laneOwner(db, q.lane)?.busy)
}
function sweepWrapups(db) {
  const gone = {}
  for (const q of quietLanes(db)) {
    if (laneOwner(db, q.lane)) wrapupCard(db, [q.lane])
    else {
      // Nobody is left to type there: its notice would hold the items back for good.
      closeRefusals(db, q.lane, 'the session is gone')
      ;(gone[q.cwd ?? ''] ??= []).push(q.lane)
    }
  }
  for (const lanes of Object.values(gone)) wrapupCard(db, lanes)
}

// The person's answer to a wrap-up card. Accept: proposed drops close, the rest are agreed.
// Keep: nothing changes. A reply names items: "drop it-1, done it-2, do it-3, file it-4".
// Returns the items it could not apply to, since they were settled meanwhile: those of `shown` (what
// the person's screen listed) and those the reply names.
function settleWrapup(db, r, text, via, shown = []) {
  const all = wrapupItems(db, r.id)
  const items = all.filter(i => i.state === 'open')
  const proposed = listedOn(r.ask)
  const t = now()
  const named = new Set(String(text ?? '').toLowerCase().match(/it-[0-9a-f]{6}/g) ?? [])
  const late = text ? all.filter(i => i.state !== 'open' && (named.has(i.id) || shown.includes(i.id))).map(i => ({ id: i.id, state: i.state })) : []
  const where = via ?? 'pane'
  const settle = (i, state) => {
    db.prepare("UPDATE items SET state = ?, settled_at = ?, settled_by = 'person', settled_where = ? WHERE id = ?").run(state, t, where, i.id)
    event(db, r.id, i.lane, 'item_settled', { item: i.id, state, by: 'person', where })
  }
  const agree = (i, proposal) => db.prepare('UPDATE items SET accepted = 1, agreed_on = ?, proposal = COALESCE(?, proposal) WHERE id = ?').run(r.id, proposal ?? null, i.id)
  const accept = i => { const p = proposed.get(i.id); if (p === 'drop') settle(i, 'dropped'); else if (p) agree(i, p) } // no proposal: nothing to accept
  if (text) {
    // What the reply says of each item it names. "all but it-1", "don't drop it-1" and
    // "not it-1" keep it. A "not" ends with its clause: "not now, drop it-1" drops it.
    const left = new Map(items.map(i => [i.id, i]))
    let verb = null, isNot = false
    for (const w of text.toLowerCase().replace(/’/g, "'").match(/[^\s,;:.]+|[,;:.\n]/g) ?? []) {
      if (/^[,;:.\n]$/.test(w)) { isNot = false; continue }
      if (/^(don't|dont|not|never)$/.test(w)) { isNot = true; continue }
      if (/^(except|but)$/.test(w)) { verb = 'keep'; continue }
      if (/^(accept|drop|dropped|done|finished|do|file|keep)$/.test(w)) { verb = isNot ? 'keep' : w; isNot = false; continue }
      const i = left.get(w)
      if (i && isNot) verb = 'keep'
      if (!i || !verb) continue
      left.delete(w)
      if (verb === 'accept') accept(i)
      else if (verb.startsWith('drop')) settle(i, 'dropped')
      else if (verb === 'done' || verb === 'finished') settle(i, 'done')
      else if (verb === 'do' || verb === 'file') agree(i, verb)
    }
    // The rest: accepted or kept when the reply opens by saying so of all of them. Otherwise it
    // passed over them: they stay on the list, and come back on a card once quiet again.
    if (/^\s*accept\b(?!\s+it-)/i.test(text)) for (const i of left.values()) accept(i)
    else if (!/^\s*keep\b(?!\s+it-)/i.test(text))
      for (const id of left.keys()) db.prepare('UPDATE items SET wrapped_at = NULL, touched_at = ? WHERE id = ?').run(t, id)
  }
  // An ended session cannot take the answer: its part of the card closes now. A deferral answers
  // nothing: the card stays open, with nothing to deliver.
  for (const l of reqLanes(db, r.id))
    if (l.outcome === 'open' && !laneOwner(db, l.lane))
      if (text) db.prepare(`UPDATE request_lanes SET outcome = 'acknowledged', outcome_at = ?, delivery = 'none' WHERE request_id = ? AND lane = ?`).run(t, r.id, l.lane)
      else db.prepare(`UPDATE request_lanes SET delivery = 'none' WHERE request_id = ? AND lane = ?`).run(r.id, l.lane)
  return late
}

// Cards that have closed here while the broker still holds them open, for this session to close
// there: its own, those of sessions no longer running or left without a session, and those it is on
// with another session, as the copy of a conversation is (S14).
function brokerLeft(db, lane) {
  return db.prepare(`SELECT r.id, r.origin_lane FROM broker_sent b JOIN requests r ON r.id = b.request_id
    WHERE r.state IN ('resolved','superseded','withdrawn') AND COALESCE(r.local, 0) = 0 ORDER BY r.updated_at`).all()
    .filter(r => r.origin_lane === lane || !laneOwner(db, r.origin_lane) || isParked(db, r.origin_lane) || !!getLane(db, r.id, lane)).slice(0, 20).map(r => r.id)
}

// Wrap-up cards outlive their session, so nobody sends them to the broker or collects their answers.
// One running session at a time does it for all of them: it asks with every sync (`stand_in`), and
// gets the cards while it holds the lease. A session that cannot reach the broker stops asking, and
// the next one to ask takes over. Null: this build's broker does not take such calls (edges/README.md).
const canStandIn = () => (process.env.AQ_STAND_IN ? process.env.AQ_STAND_IN === '1' : edge.standIn === true)
const STAND_IN_MS = 120_000
const STAND_IN_DAYS = 7 // a broker need not keep an ask longer
function standIn(db, a) {
  if (!canStandIn()) return null
  const held = db.prepare('SELECT token, until FROM stand_in WHERE id = 1').get()
  const isMine = !!held && held.token === a.token
  const cards = !a.stand_in || a.parked || !a.token || isPaused(db, a.lane) ? [] : db.prepare(`SELECT r.id, r.origin_lane, l.session FROM requests r
      JOIN request_lanes l ON l.request_id = r.id AND l.lane = r.origin_lane
      WHERE r.source = 'wrap-up' AND r.state IN ('awaiting_human','deferred') AND COALESCE(r.local, 0) = 0 AND r.created_at > ? ORDER BY r.created_at DESC`)
    .all(isoAgo(STAND_IN_DAYS * 864e5)).filter(r => /^[A-Za-z0-9_-]{6,64}$/.test(r.session ?? '') && (laneOwner(db, r.origin_lane)?.session !== r.session || isParked(db, r.origin_lane)))
  if (!cards.length) {
    if (isMine) db.prepare('DELETE FROM stand_in WHERE id = 1 AND token = ?').run(a.token)
    return []
  }
  const left = held ? Date.parse(held.until) - Date.now() : 0
  if (!isMine && left > 0) return []
  // Renewed only in its second half, so most syncs write nothing.
  if (!isMine || left < STAND_IN_MS / 2) {
    const took = db.prepare(`INSERT INTO stand_in (id, token, until) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET token = excluded.token, until = excluded.until WHERE stand_in.token = excluded.token OR stand_in.until <= ?`)
      .run(a.token, new Date(Date.now() + STAND_IN_MS).toISOString(), now())
    if (!took.changes) return []
  }
  return cards.map(({ id, session }) => ({ id, session }))
}

const commands = {
  // The broker took these cards (hooks/broker.ts): remember the ones it now holds open.
  'broker-sent'(db, a) {
    return tx(db, () => {
      const put = db.prepare('INSERT INTO broker_sent (request_id, sent_at) VALUES (?,?) ON CONFLICT(request_id) DO UPDATE SET sent_at = excluded.sent_at')
      const ended = db.prepare('DELETE FROM broker_sent WHERE request_id = ?')
      const sent = Array.isArray(a.sent) ? a.sent : []
      for (const s of sent) if (['closed', 'withdrawn'].includes(s.state)) ended.run(String(s.id)); else put.run(String(s.id), now())
      return { ok: true, saved: sent.length }
    })
  },
  // Normal `claude` launches have no AQ_LANE. A conversation keeps its lane on
  // resume; distinct conversations in the same project must never share one.
  identify(db, a) {
    if (!a.session || !a.cwd) return { ok: false, error: 'identify needs session and cwd' }
    return tx(db, () => {
      const fallback = `${basename(a.cwd) || 'lane'}-${a.session}`
      const name = slug(sessionName(a))
      const named = name ? `${basename(a.cwd) || 'lane'}:${name}` : null
      const taken = lane =>
        db.prepare('SELECT 1 FROM session_lanes WHERE lane = ? AND session != ?').get(lane, a.session) ||
        db.prepare('SELECT 1 FROM lanes WHERE lane = ? AND session IS NOT NULL AND session != ?').get(lane, a.session) ||
        db.prepare('SELECT 1 FROM request_lanes WHERE lane = ? AND session IS NOT NULL AND session != ?').get(lane, a.session)
      const known = db.prepare('SELECT lane FROM session_lanes WHERE session = ?').get(a.session)
      if (known) {
        // Named after its lane was made: take the name while nothing is waiting under the old one.
        if (named && known.lane === fallback && !taken(named) &&
            !db.prepare("SELECT 1 FROM request_lanes WHERE lane = ? AND outcome = 'open'").get(known.lane)) {
          db.prepare('UPDATE session_lanes SET lane = ? WHERE session = ?').run(named, a.session)
          return { ok: true, lane: named }
        }
        return { ok: true, lane: known.lane }
      }
      // Adopt names recorded by wrapper sessions before this mapping existed.
      const previous = db.prepare('SELECT lane FROM lanes WHERE session = ? ORDER BY last_seen DESC LIMIT 1').get(a.session)
        ?? db.prepare('SELECT lane FROM request_lanes WHERE session = ? OR delivered_session = ? ORDER BY joined_at DESC LIMIT 1').get(a.session, a.session)
      const lane = previous?.lane ?? (named && !taken(named) ? named : fallback)
      db.prepare('INSERT INTO session_lanes (session, lane, cwd) VALUES (?,?,?)').run(a.session, lane, a.cwd)
      return { ok: true, lane }
    })
  },
  publish(db, a) {
    if (a.kind === 'approval') return disabledApproval()
    if (!KINDS.includes(a.kind)) return { ok: false, error: `kind must be one of ${KINDS.join(', ')}` }
    for (const f of ['lane', 'title', 'ask', 'blocked', 'continues', 'defer_consequence'])
      if (!a[f] || typeof a[f] !== 'string') return { ok: false, error: `missing ${f}` }
    if (a.kind === 'action') {
      if (!a.verify_command)
        return { ok: false, error: 'an action request needs verify_command: the check you will rerun once the user responds' }
      const p = checkProblem(a.verify_command)
      if (p) return { ok: false, error: p }
    }
    if (a.self_check !== undefined && typeof a.self_check !== 'string') return { ok: false, error: 'self_check must be text' }
    if (a.domain !== undefined && !DOMAINS.includes(a.domain)) return { ok: false, error: `domain must be one of ${DOMAINS.join(', ')}` }
    if (a.ask_type !== undefined && !ASK_TYPES.includes(a.ask_type)) return { ok: false, error: `ask_type must be one of ${ASK_TYPES.join(', ')}` }
    if (a.ask_type === 'go-ahead' && a.kind !== 'decision') return { ok: false, error: 'a go-ahead is a decision request' }
    if (a.source !== undefined && !SOURCES.includes(a.source)) return { ok: false, error: `source must be one of ${SOURCES.join(', ')}` }
    const askType = a.ask_type ?? ASK_TYPE_OF_KIND[a.kind]
    const options = a.options ?? (askType === 'go-ahead' ? ['Go ahead'] : undefined)
    const lp = linksProblem(a.links)
    if (lp) return { ok: false, error: lp }
    const links = cleanLinks(a.links)
    const bp = briefProblem(a)
    if (bp) return { ok: false, error: bp }
    const attrs = briefAttrs(a)
    const brief = a.situation ? JSON.stringify({ situation: a.situation.trim() }) : null
    const remote = sessionFile(a)?.bridgeSessionId ?? null
    const problem = secretProblem({ title: a.title, ask: a.ask, blocked: a.blocked, continues: a.continues, defer_consequence: a.defer_consequence, scope: a.scope, verify_command: a.verify_command, self_check: a.self_check, links: links ?? undefined, situation: a.situation, recommendation: a.recommendation })
    if (problem) return { ok: false, error: problem }
    const check = a.kind === 'action' ? normalizeCommand(a.verify_command) : null

    return tx(db, () => {
      const owned = ownershipProblem(db, a.lane, a.token)
      if (owned) return { ok: false, error: owned }
      if (check && a.reuse_check === true) {
        const open = db.prepare(`${LANE_JOIN} WHERE l.lane = ? AND l.outcome = 'open'
          AND r.${OPEN} AND r.kind = 'action' AND COALESCE(l.verify_command, r.verify_command) = ?
          ORDER BY r.created_at LIMIT 1`).get(a.lane, check)
        if (open) return { ok: true, id: open.id, deduped: true, state: open.state }
      }
      const t = now()
      const existing = a.dedupe_key
        ? db.prepare(`SELECT * FROM requests WHERE dedupe_key = ? AND ${OPEN} ORDER BY created_at LIMIT 1`).get(a.dedupe_key)
        : undefined
      if (existing && existing.id !== a.supersedes) {
        if (existing.kind !== a.kind)
          return { ok: false, error: `dedupe_key "${a.dedupe_key}" belongs to ${existing.id}, a request of kind ${existing.kind}; this one is kind ${a.kind}. Use a different dedupe_key.` }
        if (a.kind === 'approval' && existing.scope !== a.scope)
          return { ok: false, error: `dedupe_key "${a.dedupe_key}" belongs to ${existing.id} with a different approval scope («${existing.scope}»). Approvals merge only on an identical scope; use a different dedupe_key.` }
        if (getLane(db, existing.id, a.lane)) {
          db.prepare('UPDATE request_lanes SET session = ?, cwd = ?, task_ref = COALESCE(?, task_ref), blocked = ?, continues = ?, verify_command = ?, links = COALESCE(links, ?) WHERE request_id = ? AND lane = ?')
            .run(a.session ?? null, a.cwd ?? null, a.task_ref ?? null, a.blocked, a.continues, check, links, existing.id, a.lane)
        } else {
          // A late joiner to an answered blocker gets that answer right away.
          const answered = existing.response !== null
          db.prepare(`INSERT INTO request_lanes (request_id, lane, task_ref, session, cwd, joined_at, delivery, delivery_rev, blocked, continues, verify_command, links)
                      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(existing.id, a.lane, a.task_ref ?? null, a.session ?? null, a.cwd ?? null, t,
            answered ? 'pending' : 'none', answered ? existing.rev : null, a.blocked, a.continues, check, links)
          db.prepare('UPDATE requests SET updated_at = ? WHERE id = ?').run(t, existing.id)
          event(db, existing.id, a.lane, 'joined', {})
        }
        if (a.self_check) db.prepare('UPDATE requests SET self_check = COALESCE(self_check, ?) WHERE id = ?').run(a.self_check, existing.id)
        if (a.domain) db.prepare('UPDATE requests SET domain = COALESCE(domain, ?) WHERE id = ?').run(a.domain, existing.id)
        return { ok: true, id: existing.id, deduped: true, state: recompute(db, existing.id) }
      }
      let id
      do id = 'nk-' + randomBytes(2).toString('hex')
      while (getReq(db, id))
      db.prepare(`INSERT INTO requests (id, kind, title, ask, blocked, continues, defer_consequence, dedupe_key,
                  verify_command, scope, options, origin_lane, self_check, domain, ask_type, source, attrs, brief, marker, remote, local, state, rev, created_at, updated_at)
                  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'awaiting_human', 1, ?, ?)`).run(
        id, a.kind, a.title, a.ask, a.blocked, a.continues, a.defer_consequence, a.dedupe_key ?? null,
        check, a.scope ?? null, options ? JSON.stringify(options) : null, a.lane, a.self_check || null, a.domain ?? null,
        askType, a.source ?? 'agent', attrs, brief, a.marker ?? null, remote, isPaused(db, a.lane) ? 1 : 0, t, t)
      db.prepare(`INSERT INTO request_lanes (request_id, lane, task_ref, session, cwd, joined_at, blocked, continues, verify_command, links) VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .run(id, a.lane, a.task_ref ?? null, a.session ?? null, a.cwd ?? null, t, a.blocked, a.continues, check, links)
      event(db, id, a.lane, 'published', { kind: a.kind })
      if (a.supersedes) {
        const old = getReq(db, a.supersedes)
        if (old && old.kind !== 'refusal' && !['resolved', 'superseded', 'withdrawn'].includes(old.state)) {
          db.prepare("UPDATE requests SET state = 'superseded', superseded_by = ?, rev = rev + 1, updated_at = ? WHERE id = ?").run(id, t, old.id)
          db.prepare("UPDATE request_lanes SET delivery = 'none' WHERE request_id = ? AND delivery = 'pending'").run(old.id)
          event(db, old.id, a.lane, 'superseded', { by: id })
        }
      }
      return { ok: true, id, deduped: false, state: 'awaiting_human' }
    })
  },

  // --- refusals after a card reply (docs/scenarios.md, When Auto mode refuses) ------------------
  // One notice per refused call: the same call refused again while it is open adds none.
  refused(db, a) {
    const f = a.refusal ?? {}
    for (const [k, v] of Object.entries({ lane: a.lane, key: a.key, title: a.title, reply_to: a.reply_to, action: f.action, text: f.text }))
      if (!v || typeof v !== 'string') return { ok: false, error: `missing ${k}` }
    if (!['approval', 'review'].includes(f.copy)) return { ok: false, error: 'copy must be approval or review' }
    const refusal = { reply_to: a.reply_to, action: f.action, effect: f.effect ?? null, says: f.says ?? null, copy: f.copy, text: f.text, ...(f.subagent ? { subagent: true } : {}) }
    if (SECRET_PATTERNS.some(p => p.test(`${a.title}\n${Object.values(refusal).join('\n')}`))) return { ok: false, error: 'the action looks like it contains a credential; it was not stored' }
    return tx(db, () => {
      const owned = ownershipProblem(db, a.lane, a.token)
      if (owned) return { ok: false, error: owned }
      const existing = openRefusals(db, a.lane).find(r => r.dedupe_key === a.key)
      if (existing) return { ok: true, id: existing.id, deduped: true }
      // key is `call:target`. The same call on a target that has moved: the older notice describes something else now.
      const call = a.key.split(':')[0]
      if (a.key.includes(':')) closeRefusals(db, a.lane, 'the same call was refused again on a changed target', r => String(r.dedupe_key).split(':')[0] === call)
      const t = now()
      let id
      do id = 'nk-' + randomBytes(2).toString('hex')
      while (getReq(db, id))
      db.prepare(`INSERT INTO requests (id, kind, title, ask, blocked, continues, defer_consequence, dedupe_key, origin_lane, ask_type, source, brief, local, state, rev, created_at, updated_at)
                  VALUES (?, 'refusal', ?, ?, 'the action below', 'whatever does not depend on it', 'the action stays blocked', ?, ?, 'hands-on', 'refusal', ?, 1, 'awaiting_human', 1, ?, ?)`)
        .run(id, a.title, `After you replied on ${a.reply_to}, Auto mode blocked this action. A card reply cannot clear it.`, a.key, a.lane, JSON.stringify({ refusal }), t, t)
      db.prepare('INSERT INTO request_lanes (request_id, lane, session, cwd, joined_at) VALUES (?,?,?,?,?)').run(id, a.lane, a.session ?? null, a.cwd ?? null, t)
      event(db, id, a.lane, 'published', { kind: 'refusal' })
      return { ok: true, id, deduped: false }
    })
  },

  // The question the session's turn ended on, shown on its open notices instead of on a card.
  'refusal-question'(db, a) {
    return tx(db, () => {
      const owned = ownershipProblem(db, a.lane, a.token)
      if (owned) return { ok: false, error: owned }
      const open = openRefusals(db, a.lane).filter(r => !Array.isArray(a.ids) || a.ids.includes(r.id))
      const question = String(a.question ?? '').slice(0, 400)
      if (question && !SECRET_PATTERNS.some(p => p.test(question))) for (const r of open) {
        const brief = JSON.parse(r.brief)
        db.prepare('UPDATE requests SET brief = ?, updated_at = ? WHERE id = ?').run(JSON.stringify({ ...brief, refusal: { ...brief.refusal, question } }), now(), r.id)
      }
      return { ok: true, attached: open.length }
    })
  },

  'refusals-close'(db, a) {
    return tx(db, () => {
      const owned = ownershipProblem(db, a.lane, a.token)
      if (owned) return { ok: false, error: owned }
      return { ok: true, closed: closeRefusals(db, a.lane, a.note ?? 'the person typed in the session') }
    })
  },

  // --- turn-end examples (0.11.12) -------------------------------------------------------------
  // Keep the tail of the reply an end-of-turn card came from, so the person can later mark the
  // card as no question, or mark a missed one, as an example for the detection corpus.
  // Unlabelled endings go after 14 days; labelled ones stay until exported to the corpus.
  ending(db, a) {
    if (typeof a.id !== 'string' || typeof a.text !== 'string' || !a.text.trim()) return { ok: false, error: 'ending needs id and text' }
    if (a.label !== undefined && !ENDING_LABELS.includes(a.label)) return { ok: false, error: `label must be one of ${ENDING_LABELS.join(', ')}` }
    return tx(db, () => {
      const t = now()
      db.prepare('DELETE FROM turn_endings WHERE label IS NULL AND kept_at < ?').run(new Date(Date.now() - 14 * 864e5).toISOString())
      db.prepare(`INSERT INTO turn_endings (request_id, text, kept_at, label, label_at) VALUES (?,?,?,?,?)
                  ON CONFLICT(request_id) DO UPDATE SET text = excluded.text, label = COALESCE(excluded.label, label),
                  label_at = COALESCE(excluded.label_at, label_at)`)
        .run(a.id, a.text.slice(-4000), t, a.label ?? null, a.label ? t : null)
      return { ok: true }
    })
  },

  // The person says an end-of-turn card asked them nothing. It closes (withdrawn for every lane, so
  // nothing is delivered into the session) and its reply is kept as an example of no question.
  'not-a-question'(db, a) {
    return tx(db, () => {
      const r = getReq(db, a.id)
      if (!r) return { ok: false, error: 'unknown' }
      if (r.source !== 'turn-end') return { ok: false, error: 'only an end-of-turn card can be marked as not a question' }
      const answerable = r.state === 'awaiting_human' || r.state === 'deferred'
      if (!answerable || r.rev !== a.rev)
        return { ok: false, error: 'stale', detail: `card is ${r.state} at rev ${r.rev}; you answered rev ${a.rev}` }
      const t = now()
      db.prepare("UPDATE requests SET note = 'not a question', rev = rev + 1, updated_at = ? WHERE id = ?").run(t, r.id)
      db.prepare(`UPDATE request_lanes SET outcome = 'withdrawn', outcome_at = ?, delivery = 'none', ${NO_RECHECK}
                  WHERE request_id = ? AND outcome = 'open'`).run(t, r.id)
      db.prepare("UPDATE turn_endings SET label = 'none', label_at = ? WHERE request_id = ?").run(t, r.id)
      const kept = !!db.prepare('SELECT 1 FROM turn_endings WHERE request_id = ?').get(r.id)
      event(db, r.id, null, 'not_a_question', { kept })
      return { ok: true, id: r.id, kept, state: recompute(db, r.id) }
    })
  },

  // The person closes a card nobody is waiting on any more (its session has not been seen for a
  // day): recorded as withdrawn for every lane, nothing is delivered. Approvals stay withdraw-only.
  dismiss(db, a) {
    return tx(db, () => {
      const r = getReq(db, a.id)
      if (!r) return { ok: false, error: 'unknown' }
      if (r.kind === 'approval') return { ok: false, error: 'approvals can only be withdrawn by their agent' }
      if (['resolved', 'superseded', 'withdrawn'].includes(r.state)) return { ok: false, error: 'stale', detail: `card is already ${r.state}` }
      const t = now()
      db.prepare("UPDATE requests SET note = ?, rev = rev + 1, updated_at = ? WHERE id = ?").run(a.note ?? 'dismissed: session gone', t, r.id)
      // A deferred card's lanes too, whatever they hold: 1.7.0 closed those of ended sessions on a deferral.
      db.prepare(`UPDATE request_lanes SET outcome = 'withdrawn', outcome_at = ?, delivery = 'none', ${NO_RECHECK}
                  WHERE request_id = ? AND (outcome = 'open' OR ? = 'deferred')`).run(t, r.id, r.state)
      event(db, r.id, null, 'dismissed', {})
      return { ok: true, id: r.id, state: recompute(db, r.id) }
    })
  },

  // Labelled endings not yet in the corpus, for bin/turn-end-corpus.mjs review.
  'corpus-candidates'(db) {
    const rows = db.prepare(`SELECT e.request_id AS id, e.text, e.label, e.label_at, r.title FROM turn_endings e
                             LEFT JOIN requests r ON r.id = e.request_id
                             WHERE e.label IS NOT NULL AND e.exported_at IS NULL ORDER BY e.label_at`).all()
    return { ok: true, candidates: rows }
  },
  'corpus-exported'(db, a) {
    const ids = Array.isArray(a.ids) ? a.ids.filter(i => typeof i === 'string') : []
    return tx(db, () => {
      const t = now()
      for (const id of ids) db.prepare('UPDATE turn_endings SET exported_at = ? WHERE request_id = ?').run(t, id)
      return { ok: true, exported: ids.length }
    })
  },

  respond(db, a) {
    return tx(db, () => {
      const r = getReq(db, a.id)
      if (!r) return { ok: false, error: 'unknown' }
      if (r.kind === 'approval') return disabledApproval()
      if (r.kind === 'refusal') return refusalOnlyTyped()
      const answerable = isWaiting(r)
      if (!answerable && r.source === 'wrap-up' && reqLanes(db, r.id).some(l => l.outcome === 'settled'))
        return { ok: false, error: 'stale', closed: true, detail: `the card closed by itself: ${r.note}` }
      if (!answerable || r.rev !== a.rev)
        return { ok: false, error: 'stale', ...(answerable ? {} : { closed: true }), detail: `card is ${r.state} at rev ${r.rev}; you answered rev ${a.rev}` }
      if (!RESPONSES[r.kind].includes(a.response))
        return { ok: false, error: `a ${r.kind} request takes ${RESPONSES[r.kind].join('/')}` }
      if (a.response === 'reply' && !a.text) return { ok: false, error: 'a reply needs text' }
      if (SECRET_PATTERNS.some(p => p.test(a.text ?? ''))) return { ok: false, error: 'that reply looks like it contains a credential; it was not stored' }
      const t = now()
      const rev = r.rev + 1
      db.prepare('UPDATE requests SET response = ?, response_text = ?, responded_at = ?, rev = ?, note = NULL, updated_at = ? WHERE id = ?')
        .run(a.response, a.text ?? null, t, rev, t, r.id)
      db.prepare(`UPDATE request_lanes SET delivery = 'pending', delivery_rev = ?, redelivered = 0, ${NO_RECHECK}
                  WHERE request_id = ? AND outcome = 'open'`).run(rev, r.id)
      // Where the answer was given (pane, or the broker's channel such as duet): a label, never text.
      const via = typeof a.via === 'string' && /^[a-z][a-z0-9-]{0,15}$/.test(a.via) ? a.via : null
      event(db, r.id, null, 'responded', { response: a.response, rev, ...(via ? { via } : {}) })
      const late = r.source === 'wrap-up' ? settleWrapup(db, r, a.response === 'reply' ? a.text : null, via, Array.isArray(a.shown) ? a.shown : []) : []
      return { ok: true, id: r.id, rev, state: recompute(db, r.id), ...(late.length ? { already_settled: late } : {}), ...answeredHere(db, r.id, a) }
    })
  },

  // Answers to deliver, and retries of a failed check that are now due.
  pending(db, a) {
    const rows = db.prepare(`${LANE_JOIN} WHERE l.lane = ? AND r.kind != 'approval' AND r.state != 'superseded' AND l.outcome = 'open'
      AND (l.delivery = 'pending' OR (l.delivery = 'recheck' AND l.recheck_at <= ?)) ORDER BY r.responded_at`).all(a.lane, now())
    return { ok: true, deliveries: rows.map(r => ({ id: r.id, rev: r.delivery_rev, marker: marker(r.id, r.delivery_rev, r.redelivered, r.recheck_failures), kind: r.kind, response: r.response, message: message({ ...r, rev: r.delivery_rev }, db) })) }
  },

  delivered(db, a) {
    if (getReq(db, a.id)?.kind === 'approval') return disabledApproval()
    return tx(db, () => {
      const owned = ownershipProblem(db, a.lane, a.token)
      if (owned) return { ok: false, error: 'stale', detail: owned }
      const l = getLane(db, a.id, a.lane)
      if (!l) return { ok: false, error: 'unknown' }
      if (l.delivery_rev !== a.rev) return { ok: false, error: 'stale', detail: `delivery is at rev ${l.delivery_rev}` }
      if (l.delivery === 'delivered') return { ok: true, already: true }
      if (l.delivery !== 'pending' && l.delivery !== 'recheck') return { ok: false, error: 'stale' }
      db.prepare("UPDATE request_lanes SET delivery = 'delivered', delivered_at = ?, delivered_session = ? WHERE request_id = ? AND lane = ?")
        .run(now(), a.session ?? null, a.id, a.lane)
      event(db, a.id, a.lane, 'delivered', { rev: a.rev, via: a.via ?? null, redelivery: !!l.redelivered, recheck: l.recheck_failures || 0 })
      const r = getReq(db, a.id)
      if ((r.source === 'turn-end' || r.source === 'wrap-up') && r.response !== 'defer') {
        db.prepare("UPDATE request_lanes SET outcome = 'acknowledged', outcome_at = ? WHERE request_id = ? AND lane = ?").run(now(), a.id, a.lane)
        event(db, a.id, a.lane, 'acknowledged', { note: 'turn-end card closed on delivery' })
      }
      return { ok: true, state: recompute(db, a.id) }
    })
  },

  // A foreground Bash call of this lane that the mod saw finish. Credited only
  // when it is exactly this lane's check for an action whose response reached
  // the lane. Only success or failure is kept, never output.
  observe(db, a) {
    return tx(db, () => {
      if (ownershipProblem(db, a.lane, a.token)) return { ok: false, matched: [] }
      const cmd = normalizeCommand(a.command)
      const rows = db.prepare(`${LANE_JOIN} WHERE l.lane = ? AND ${WATCHABLE}`).all(a.lane)
      const matched = []
      for (const r of rows) {
        if (!r.verify_command || cmd !== r.verify_command) continue
        const t = now()
        matched.push(r.id)
        // The retry budget is fixed when the first retry is scheduled.
        const backoff = RECHECK_BACKOFF_MS()
        const retries = r.recheck_failures > 0 ? (r.recheck_retries ?? backoff.length) : backoff.length
        const failures = (r.recheck_failures ?? 0) + 1
        if (a.ok) {
          // A pass also cancels a retry prompt that is not yet due.
          db.prepare("UPDATE request_lanes SET outcome = 'verified', outcome_at = ?, delivery = 'delivered', recheck_at = NULL WHERE request_id = ? AND lane = ?").run(t, r.id, a.lane)
          event(db, r.id, a.lane, 'verified', { check: r.verify_command, after_failures: r.recheck_failures ?? 0 })
        } else if (failures <= retries) {
          // The fix may still be settling: prompt the lane to rerun after a pause; the card stays with the agent.
          const at = new Date(Date.now() + (backoff[failures - 1] ?? backoff.at(-1) ?? 0)).toISOString()
          db.prepare("UPDATE request_lanes SET delivery = 'recheck', recheck_failures = ?, recheck_at = ?, recheck_failed_at = ?, recheck_retries = ? WHERE request_id = ? AND lane = ?")
            .run(failures, at, t, retries, r.id, a.lane)
          event(db, r.id, a.lane, 'recheck_scheduled', { check: r.verify_command, failures, at })
        } else {
          const what = r.response === 'done' ? 'marked done' : `replied "${r.response_text ?? ''}"`
          const tries = failures > 1 ? `: ${failures} checks failed, the last at ${t}` : ` at ${t}`
          const note = `the user ${what} at ${r.responded_at}, but verification failed in lane ${a.lane}${tries} (\`${r.verify_command}\` failed).`
          db.prepare('UPDATE requests SET response = NULL, response_text = NULL, responded_at = NULL, rev = rev + 1, note = ?, updated_at = ? WHERE id = ?').run(note, t, r.id)
          db.prepare(`UPDATE request_lanes SET delivery = 'none', delivery_rev = NULL, ${NO_RECHECK} WHERE request_id = ? AND outcome = 'open'`).run(r.id)
          event(db, r.id, a.lane, 'verify_failed', { check: r.verify_command, failures })
        }
        recompute(db, r.id)
      }
      return { ok: true, matched }
    })
  },

  // Single use: the lane claims an approved action right before performing it.
  // No configuration switch: re-enable only after participant binding is implemented.
  claim() {
    return disabledApproval()
  },

  // The person typed into the session itself: the turn-end cards still open
  // for this lane were answered there. Closed with the time, never the text.
  // A conversation copied under a new session id (sent to the background, branched, resumed as a
  // fork) joins the open cards of the session it came from, so both show them and an answer in
  // either closes them (docs/scenarios.md, S14). The copy names where it came from in a value kept
  // with the conversation, which the transcript holds: it is checked against the store's own record
  // of that session, in the same folder, and only open cards are joined.
  carry(db, a) {
    return tx(db, () => {
      const owned = ownershipProblem(db, a.lane, a.token)
      if (owned) return { ok: false, error: owned }
      if (!a.from_lane || !a.from_session || a.from_lane === a.lane || a.from_session === a.session) return { ok: true, carried: [] }
      const from = db.prepare('SELECT * FROM session_lanes WHERE session = ?').get(a.from_session)
      if (!from || from.lane !== a.from_lane || from.cwd !== (a.cwd ?? '')) return { ok: false, error: 'not a session of this folder' }
      const t = now()
      const rows = db.prepare(`SELECT r.*, l.task_ref, l.blocked AS lane_blocked, l.continues AS lane_continues, l.verify_command AS lane_check, l.links AS lane_links
        FROM requests r JOIN request_lanes l ON l.request_id = r.id AND l.lane = ?
        WHERE r.${OPEN} AND l.outcome = 'open' AND r.kind != 'approval'
          AND NOT EXISTS (SELECT 1 FROM request_lanes m WHERE m.request_id = r.id AND m.lane = ?)`).all(a.from_lane, a.lane)
      for (const r of rows) {
        const answered = r.response !== null && r.response !== 'defer'
        db.prepare(`INSERT INTO request_lanes (request_id, lane, task_ref, session, cwd, joined_at, delivery, delivery_rev, blocked, continues, verify_command, links)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(r.id, a.lane, r.task_ref, a.session ?? null, a.cwd ?? null, t,
          answered ? 'pending' : 'none', answered ? r.rev : null, r.lane_blocked, r.lane_continues, r.lane_check, r.lane_links)
        event(db, r.id, a.lane, 'carried', { from: a.from_lane })
      }
      // Its open items move with it: an item has one session, and the copy is where the work goes on.
      const moved = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'items'").get()
        ? db.prepare("UPDATE items SET lane = ?, session = ? WHERE lane = ? AND state = 'open'").run(a.lane, a.session ?? null, a.from_lane).changes : 0
      if (moved) {
        event(db, null, a.lane, 'items_moved', { from: a.from_lane, items: moved })
        // So does what the person typed there: a drop they asked for before the copy was made can
        // still be checked against their words. Kept as long as it would have been.
        db.prepare('INSERT INTO typed (lane, at, text) SELECT ?, at, text FROM typed WHERE lane = ?').run(a.lane, a.from_lane)
      }
      // And the wrap-up card that lists them, once all it still lists are here.
      const cards = rows.filter(r => r.source === 'wrap-up').map(r => r.id).filter(id => rehomeWrapup(db, id))
      // And every card of a session already known to have none left.
      for (const r of rows) if (!cards.includes(r.id) && handOver(db, r.id)) cards.push(r.id)
      return { ok: true, carried: rows.map(r => r.id), ...(moved ? { items_moved: moved } : {}), ...(cards.length ? { cards_moved: cards } : {}) }
    })
  },

  // --- Open items (docs/scenarios.md, Open items) ------------------------------------------
  // Work a session left open that is not a decision: a next step, a follow-up, something to file.
  // The agent raises them at the end of a turn (**Open:** line); the host matches each against the
  // lane's open items and sends the new texts in raise and the repeated ones' ids in again. An item
  // ends only in a named state: done or filed by the agent, or closed by it as a duplicate of
  // another that stays open; dropped or done by the person.
  // Silence and a session's end close nothing.
  'items-raise'(db, a) {
    return tx(db, () => {
      const owned = ownershipProblem(db, a.lane, a.token)
      if (owned) return { ok: false, error: owned }
      const t = now()
      const raised = []
      // Each item a text, or { text, proposal }; a repeat an id, or { id, proposal }.
      for (const raw of (Array.isArray(a.raise) ? a.raise : []).slice(0, 10)) {
        const text = String(raw?.text ?? raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
        if (!text) continue
        if (SECRET_PATTERNS.some(p => p.test(text))) continue
        const id = `it-${randomBytes(3).toString('hex')}`
        db.prepare('INSERT INTO items (id, lane, session, cwd, text, raised_at, touched_at, proposal) VALUES (?,?,?,?,?,?,?,?)')
          .run(id, a.lane, a.session ?? null, a.cwd ?? null, text, t, t, proposalOf(raw?.proposal))
        event(db, null, a.lane, 'item_raised', { item: id })
        raised.push(id)
      }
      const named = [...raised]
      for (const x of Array.isArray(a.again) ? a.again : []) {
        const id = String(x?.id ?? x)
        // Its own item, or one agreed in this folder that it took over from an ended session.
        const r = db.prepare(`UPDATE items SET reraised = reraised + 1, unlisted = 0, left_out = 0, touched_at = ?, proposal = COALESCE(?, proposal) WHERE id = ? AND state = 'open'
          AND (lane = ? OR (accepted = 1 AND cwd = ? AND lane != ?))`).run(t, proposalOf(x?.proposal), id, a.lane, a.cwd ?? '', a.lane)
        if (r.changes) { event(db, null, a.lane, 'item_reraised', { item: id }); named.push(id) }
      }
      // The turn ended without naming these: counted, so the agent is shown which it stopped naming
      // (itemsText). It closes nothing. The host calls this for every turn that ends while the lane
      // has open items, also one with no items block; an older host only when there was a block.
      const others = `lane = ? AND state = 'open' AND id NOT IN (${named.map(() => '?').join(',') || "''"})`
      db.prepare(`UPDATE items SET unlisted = COALESCE(unlisted, 0) + 1 WHERE ${others}`).run(a.lane, ...named)
      // The turn ended with a block, and these open items are not on it: returned once each, for the
      // host to ask the agent about now, and marked so the list given back keeps saying so until the
      // agent lists the item again or settles it. A turn with no block is not a list, and asks nothing.
      const left = named.length ? db.prepare(`SELECT id, text FROM items WHERE ${others} AND COALESCE(left_out, 0) = 0 ORDER BY raised_at`).all(a.lane, ...named) : []
      for (const i of left) db.prepare('UPDATE items SET left_out = 1 WHERE id = ?').run(i.id)
      return { ok: true, raised, left_out: left }
    })
  },
  // A lane's open items, or every lane's with all; closed ones too with closed.
  // With cwd: also the items the person agreed to in that folder whose session has ended, so the
  // next session there takes them up.
  items(db, a) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'items'").get()) return { ok: true, items: [] }
    const where = [a.closed ? null : "state = 'open'", a.all ? null : 'lane = ?'].filter(Boolean)
    const rows = db.prepare(`SELECT * FROM items ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY raised_at`).all(...(a.all ? [] : [a.lane]))
    const hasAccepted = db.prepare('PRAGMA table_info(items)').all().some(c => c.name === 'accepted')
    const adopted = a.all || !a.cwd || !hasAccepted ? [] : db.prepare("SELECT * FROM items WHERE state = 'open' AND accepted = 1 AND cwd = ? AND lane != ? ORDER BY raised_at")
      .all(a.cwd, a.lane ?? '').filter(i => !laneOwner(db, i.lane))
    return { ok: true, items: [...rows, ...adopted] }
  },
  // The agent was given its open items again, with the person's message (typed): kept so a drop it
  // asks for can be checked.
  'items-carried'(db, a) {
    return tx(db, () => {
      if (ownershipProblem(db, a.lane, a.token)) return { ok: false, error: 'not the lane owner' }
      const t = now()
      const r = db.prepare("UPDATE items SET turns_carried = turns_carried + 1, touched_at = ? WHERE lane = ? AND state = 'open'").run(t, a.lane)
      db.prepare('DELETE FROM typed WHERE at < ?').run(isoAgo(864e5))
      if (typeof a.typed === 'string' && a.typed.trim() && !SECRET_PATTERNS.some(p => p.test(a.typed)))
        db.prepare('INSERT INTO typed (lane, at, text) VALUES (?,?,?)').run(a.lane, t, a.typed.slice(0, 4000))
      return { ok: true, carried: r.changes }
    })
  },
  // The agent marks an item done or filed (with what it was filed as), or a duplicate of another
  // open item of its session (duplicate_of), which stays open; the person may also drop it.
  // A drop the person asked for in chat comes through the agent with their words (quote), and is
  // recorded as theirs only when they typed them in this session since the item was raised.
  // The wrap-up card the item is on follows in the same transaction; the answer says what became of it.
  'item-settle'(db, a) {
    const BY = { agent: ['done', 'filed', 'duplicate'], person: ['done', 'dropped'] }
    const by = a.by === 'person' ? 'person' : 'agent'
    const relayed = by === 'agent' && a.state === 'dropped' && !!String(a.quote ?? '').trim()
    if (by === 'agent' && a.state === 'dropped' && !relayed)
      return { ok: false, error: 'only the user drops an item: if they told you to in this session, pass quote with their exact words; otherwise leave it open' }
    if (!relayed && !BY[by].includes(a.state)) return { ok: false, error: `the ${by} settles an item as ${BY[by].join(' or ')}` }
    if (a.state === 'filed' && !String(a.filed_as ?? '').trim()) return { ok: false, error: 'filed needs filed_as: the id it was filed as' }
    const of = a.state === 'duplicate' ? String(a.duplicate_of ?? '').trim().toLowerCase() : null
    if (a.state === 'duplicate' && !/^it-[0-9a-f]{6}$/.test(of)) return { ok: false, error: 'duplicate needs duplicate_of: the id of the open item that names the same work, which stays open' }
    if (of && of === String(a.id ?? '').toLowerCase()) return { ok: false, error: 'an item is not a duplicate of itself: duplicate_of is the other item, the one that stays open' }
    return tx(db, () => {
      if (by === 'agent') {
        const owned = ownershipProblem(db, a.lane, a.token)
        if (owned) return { ok: false, error: owned }
      }
      const it = db.prepare('SELECT * FROM items WHERE id = ?').get(a.id)
      // An agent settles its own session's items, and those the person agreed to in its folder
      // whose session has ended.
      const isMine = i => !!i && (i.lane === a.lane || (!!i.accepted && !laneOwner(db, i.lane) &&
        i.cwd === db.prepare('SELECT cwd FROM lanes WHERE lane = ?').get(a.lane)?.cwd))
      if (!it || (by === 'agent' && !isMine(it))) return { ok: false, error: `no item ${a.id} in this session` }
      const told = () => {
        const card = cardOf(db, it.wrapup_id)
        const left = db.prepare("SELECT COUNT(*) AS n FROM items WHERE lane = ? AND state = 'open'").get(by === 'agent' ? a.lane : it.lane).n
        return { ...(card ? { card } : {}), open_items: left }
      }
      if (it.state !== 'open') {
        refreshWrapup(db, it.wrapup_id)
        return { ok: true, already: true, id: it.id, state: it.state, ...told() }
      }
      if (relayed && !saidHere(db, a.lane, a.quote, it.raised_at))
        return { ok: false, error: 'not dropped: the user did not type those words in this session since the item was raised. Quote their message exactly (two words or more, or all of it), or leave the item open and ask them' }
      // A duplicate closes only against an open item of the same session, so the work stays on the
      // list under that one. It takes what the person agreed to for the one that closes.
      const kept = of ? db.prepare('SELECT * FROM items WHERE id = ?').get(of) : null
      if (of && (!isMine(kept) || kept.state !== 'open'))
        return { ok: false, error: `not closed: ${of} is not an open item of this session. A duplicate closes only while the item it repeats stays open; if the work is finished use done, and only the user drops an item` }
      const where = relayed ? 'chat' : typeof a.where === 'string' && /^[a-z][a-z0-9-]{0,15}$/.test(a.where) ? a.where : by === 'agent' ? 'session' : 'pane'
      db.prepare('UPDATE items SET state = ?, settled_at = ?, settled_by = ?, settled_where = ?, filed_as = ?, duplicate_of = ? WHERE id = ?')
        .run(a.state, now(), relayed ? 'person' : by, where, a.state === 'filed' ? String(a.filed_as).trim().slice(0, 80) : null, kept?.id ?? null, it.id)
      if (kept && it.accepted && !kept.accepted) db.prepare('UPDATE items SET accepted = 1, proposal = COALESCE(?, proposal) WHERE id = ?').run(it.proposal, kept.id)
      event(db, null, it.lane, 'item_settled', { item: it.id, state: a.state, by: relayed ? 'person' : by, where, ...(relayed ? { relayed_by: 'agent' } : {}), ...(kept ? { of: kept.id } : {}) })
      refreshWrapup(db, it.wrapup_id)
      const cwd = db.prepare('SELECT cwd FROM lanes WHERE lane = ?').get(a.lane ?? it.lane)?.cwd
      if (!commands.items(db, { lane: a.lane ?? it.lane, cwd }).items.length) db.prepare('DELETE FROM typed WHERE lane = ?').run(a.lane ?? it.lane)
      return { ok: true, id: it.id, state: a.state, ...(kept ? { kept: kept.id } : {}), ...told() }
    })
  },

  // The session ended: its open items go to the person on a wrap-up card now.
  wrapup(db, a) {
    return tx(db, () => {
      const owned = ownershipProblem(db, a.lane, a.token)
      if (owned) return { ok: false, error: owned }
      const id = wrapupCard(db, [a.lane])
      // After the card, so items held for a notice are not put on one as the session goes.
      if (a.ended) closeRefusals(db, a.lane, 'the session ended')
      // The session is ending: it lets go of its lane now, so an answer given in the next seconds is
      // not left waiting for a session that will never take it. A resume takes the lane back.
      if (a.ended) db.prepare('UPDATE lanes SET owner_token = NULL WHERE lane = ? AND owner_token = ?').run(a.lane, a.token ?? '')
      return { ok: true, id: id ?? null }
    })
  },

  'answered-here'(db, a) {
    return tx(db, () => {
      const owned = ownershipProblem(db, a.lane, a.token)
      if (owned) return { ok: false, error: owned }
      // The lane's own end-of-turn cards, and those it carried from the session it was copied from.
      const open = db.prepare(`SELECT * FROM requests WHERE source = 'turn-end' AND ${OPEN} AND (response IS NULL OR response = 'defer')
        AND id IN (SELECT request_id FROM request_lanes WHERE lane = ? AND outcome = 'open')`).all(a.lane)
      // ids: the cards the reply settled (hooks/detect.ts settledBy); the lane's others stay open.
      // Without ids, every open one closes.
      const rows = Array.isArray(a.ids) ? open.filter(r => a.ids.includes(r.id)) : open
      const t = now()
      for (const r of rows) {
        db.prepare(`UPDATE requests SET response = 'reply', response_text = '(answered in the session)', responded_at = ?,
                    rev = rev + 1, note = 'answered in the session', updated_at = ? WHERE id = ?`).run(t, t, r.id)
        db.prepare(`UPDATE request_lanes SET outcome = 'acknowledged', outcome_at = ?, delivery = 'none', ${NO_RECHECK} WHERE request_id = ? AND outcome = 'open'`).run(t, r.id)
        event(db, r.id, a.lane, 'answered_in_session', {})
        recompute(db, r.id)
      }
      return { ok: true, closed: rows.map(r => r.id) }
    })
  },

  resolve(db, a) {
    return tx(db, () => {
      const owned = ownershipProblem(db, a.lane, a.token)
      if (owned) return { ok: false, error: owned }
      const r = getReq(db, a.id)
      const l = r && getLane(db, a.id, a.lane)
      if (!r || !l) return { ok: false, error: `no request ${a.id} for lane ${a.lane}` }
      if (r.kind === 'refusal') return refusalOnlyTyped()
      const t = now()
      if (a.withdraw) {
        if (l.outcome !== 'open') return { ok: true, already: true, state: r.state }
        db.prepare(`UPDATE request_lanes SET outcome = 'withdrawn', outcome_at = ?, delivery = 'none', ${NO_RECHECK} WHERE request_id = ? AND lane = ?`).run(t, a.id, a.lane)
        event(db, a.id, a.lane, 'withdrawn', { note: a.note ?? null })
        return { ok: true, state: recompute(db, a.id) }
      }
      if (r.kind === 'approval') return disabledApproval()
      if (r.state === 'superseded') return { ok: false, error: 'superseded' }
      if (!r.response) return { ok: false, error: 'still awaiting the user; keep working on independent tasks' }
      if (r.response === 'defer') return { ok: false, error: 'the user deferred this; it stays open. Continue independent work.' }
      if (l.delivery !== 'delivered') return { ok: false, error: 'the response has not been delivered to this lane yet' }
      if (l.outcome !== 'open') return { ok: true, already: true, state: r.state }
      if (r.kind === 'action')
        return { ok: false, error: `not verified: rerun \`${l.verify_command ?? r.verify_command}\` alone in the foreground with your Bash tool; a passing run closes this for your lane. If it is no longer needed, use withdraw: true.` }
      db.prepare("UPDATE request_lanes SET outcome = 'acknowledged', outcome_at = ? WHERE request_id = ? AND lane = ?").run(t, a.id, a.lane)
      event(db, a.id, a.lane, 'acknowledged', { note: a.note ?? null })
      return { ok: true, state: recompute(db, a.id) }
    })
  },

  'lane-reset'(db, a) {
    return tx(db, () => {
      if (ownershipProblem(db, a.lane, a.token)) return { ok: false, error: 'not owner' }
      return { ok: true, redeliver: requeue(db, a.lane, 'lane_reset') }
    })
  },

  // Pause or resume this lane's sending. Only the lane's owner may; the row exists once it has synced.
  pause(db, a) {
    return tx(db, () => {
      if (ownershipProblem(db, a.lane, a.token)) return { ok: false, error: 'not owner' }
      const t = now()
      const r = a.paused
        ? db.prepare('UPDATE lanes SET paused_at = COALESCE(paused_at, ?) WHERE lane = ?').run(t, a.lane)
        : db.prepare('UPDATE lanes SET paused_at = NULL WHERE lane = ?').run(a.lane)
      if (!r.changes) return { ok: false, error: 'this lane has not synced yet' }
      event(db, null, a.lane, a.paused ? 'paused' : 'resumed', {})
      return { ok: true, paused: isPaused(db, a.lane) }
    })
  },

  heartbeat(db, a) {
    db.prepare(`INSERT INTO lanes (lane, session, cwd, last_seen, busy, owner_token, owner_started) VALUES (?,?,?,?,?,?,?)
                ON CONFLICT(lane) DO UPDATE SET session = excluded.session, cwd = excluded.cwd, last_seen = excluded.last_seen,
                busy = excluded.busy, owner_token = excluded.owner_token, owner_started = excluded.owner_started`)
      .run(a.lane, a.session ?? null, a.cwd ?? null, now(), a.busy ? 1 : 0, a.token ?? null, Number.isFinite(a.started) ? a.started : null)
    return { ok: true }
  },

  list(db, a) {
    const reqs = db.prepare(`SELECT * FROM requests ${a.all ? '' : `WHERE ${OPEN}`} ORDER BY created_at`).all()
    const lanes = Object.fromEntries(db.prepare('SELECT * FROM lanes').all().map(l => [l.lane, l]))
    // The last end-of-turn question each lane holds that was answered or closed, wherever that
    // happened. An open one a lane holds, asked before it, is aside: the person has gone past it.
    // By the lanes that hold a card, not the one that raised it, so a card a copy joined (S14) counts.
    // list opens the store read-only, so a queue from before cards had a source is never migrated
    // here: it has no end-of-turn cards to set aside.
    const hasSource = db.prepare('PRAGMA table_info(requests)').all().some(c => c.name === 'source')
    const past = !hasSource ? {} : Object.fromEntries(db.prepare(`SELECT l.lane, MAX(r.created_at) AS at FROM requests r JOIN request_lanes l ON l.request_id = r.id
      WHERE r.source = 'turn-end' AND (r.state IN ('resolved','withdrawn') OR (r.response IS NOT NULL AND r.response != 'defer')) GROUP BY l.lane`).all().map(p => [p.lane, p.at]))
    const holders = {}
    for (const l of db.prepare("SELECT request_id, lane FROM request_lanes WHERE outcome = 'open'").all()) (holders[l.request_id] ??= []).push(l.lane)
    return {
      ok: true,
      now: now(),
      requests: reqs.map(r => ({
        ...r,
        aside: r.source === 'turn-end' && [r.origin_lane, ...(holders[r.id] ?? [])].some(l => (past[l] ?? '') > r.created_at),
        options: r.options ? JSON.parse(r.options) : null,
        attrs: r.attrs ? JSON.parse(r.attrs) : null,
        brief: r.brief ? JSON.parse(r.brief) : null,
        lanes: reqLanes(db, r.id).map(l => ({
          lane: l.lane, task_ref: l.task_ref, links: l.links ? JSON.parse(l.links) : null, delivery: l.delivery, outcome: l.outcome,
          blocked: l.blocked ?? r.blocked, continues: l.continues ?? r.continues,
          verify_command: l.verify_command ?? r.verify_command, redelivered: !!l.redelivered, claimed_at: l.claimed_at,
          recheck_failures: l.recheck_failures ?? 0, recheck_at: l.recheck_at, recheck_failed_at: l.recheck_failed_at, recheck_retries: l.recheck_retries,
          delivered_at: l.delivered_at, outcome_at: l.outcome_at,
          session: lanes[l.lane]?.session ?? l.session, cwd: lanes[l.lane]?.cwd ?? l.cwd,
          last_seen: lanes[l.lane]?.last_seen ?? null, busy: !!lanes[l.lane]?.busy,
        })),
      })),
    }
  },

  // One poll of a lane's mod, in one transaction: take or keep the lane (a
  // lapsed owner's lease is taken over and its unclosed answers requeued),
  // heartbeat; then this lane's pending deliveries, the checks to watch, and the queue.
  sync(db, a) {
    // The lane is already ours, seen a moment ago, with nothing about it changed: renewing the
    // lease would only rewrite the same row. Checked without a lock; any doubt takes the full path.
    const mine = db.prepare('SELECT * FROM lanes WHERE lane = ?').get(a.lane)
    const known = a.session ? db.prepare('SELECT lane, cwd FROM session_lanes WHERE session = ?').get(a.session) : null
    const fresh = mine && a.token !== undefined && mine.owner_token === a.token &&
      Date.now() - Date.parse(mine.last_seen) < HEARTBEAT_REFRESH_MS() &&
      mine.session === (a.session ?? null) && mine.cwd === (a.cwd ?? null) && !!mine.busy === !!a.busy &&
      (mine.owner_started ?? null) === (Number.isFinite(a.started) ? a.started : null) && !!mine.parked_at === !!a.parked &&
      (!a.session || (known && known.lane === a.lane && known.cwd === (a.cwd ?? '')))
    const own = fresh ? { owner: true, took_over: false, requeued: 0 } : tx(db, () => {
      const row = db.prepare('SELECT * FROM lanes WHERE lane = ?').get(a.lane)
      const live = laneOwner(db, a.lane)
      // One conversation open in two processes (resumed in a second terminal while the first still
      // runs): the newer process takes the lane, so the window the person is using gets its cards and
      // answers. An older one, or a different conversation, still has to wait for the lease to lapse.
      const newer = live && a.session && live.session === a.session && Number.isFinite(a.started) && a.started > (live.owner_started ?? 0)
      if (live && live.owner_token !== a.token && !newer) return { owner: false, holder: live.session, seen: live.last_seen, same_session: !!a.session && live.session === a.session }
      const tookOver = !row || row.owner_token !== a.token
      commands.heartbeat(db, a)
      // The process says whether it still has a session (parked: it has none).
      if (!!row?.parked_at !== !!a.parked) {
        db.prepare('UPDATE lanes SET parked_at = ? WHERE lane = ?').run(a.parked ? now() : null, a.lane)
        event(db, null, a.lane, a.parked ? 'parked' : 'unparked', {})
      }
      if (a.session) db.prepare(`INSERT INTO session_lanes (session, lane, cwd) VALUES (?,?,?)
        ON CONFLICT(session) DO UPDATE SET lane = excluded.lane, cwd = excluded.cwd`)
        .run(a.session, a.lane, a.cwd ?? '')
      const requeued = tookOver ? requeue(db, a.lane, 'takeover') : 0
      if (tookOver) event(db, null, a.lane, 'owner', { session: a.session ?? null, previous: row?.session ?? null, requeued })
      // About one heartbeat in a hundred, across every session: keeps the events table bounded
      // without a schedule of its own. A delete of a few thousand rows at most.
      if (Math.random() < 0.01) pruneEvents(db)
      return { owner: true, took_over: tookOver, requeued }
    })
    // Whatever the profile says now: a card left waiting on settled items is put right.
    if (staleWrapups(db).length) tx(db, () => { for (const id of staleWrapups(db)) { refreshWrapup(db, id); rehomeWrapup(db, id) } })
    // And the cards of a session left without one go to the copy of its conversation.
    if (parkedCards(db).length) tx(db, () => { for (const id of parkedCards(db)) handOver(db, id) })
    const list = { ...commands.list(db, {}), overlay: loadOverlay(), install: queueInstallId(db), paused: isPaused(db, a.lane) }
    if (!own.owner) return { ok: true, ...own, pending: [], watch: [], ...list }
    const watch = db.prepare(`${LANE_JOIN} WHERE l.lane = ? AND ${WATCHABLE}`).all(a.lane).map(r => ({ id: r.id, verify_command: r.verify_command }))
    const items = commands.items(db, { lane: a.lane, cwd: a.cwd }).items.length
    // Read first: the write lock only when some session's items have gone quiet.
    if (list.overlay?.profile?.open_items === true && quietLanes(db).length) tx(db, () => sweepWrapups(db))
    return { ok: true, ...own, pending: commands.pending(db, a).deliveries, watch, items, broker_left: brokerLeft(db, a.lane), stand_in: standIn(db, a), ...list }
  },

  brief(db, a) {
    const rows = db.prepare(`${LANE_JOIN} WHERE l.lane = ? AND r.${OPEN} AND l.outcome = 'open' ORDER BY r.created_at`).all(a.lane)
    // Read-only: true only while an active lease is held by the caller's token; a missing
    // or lapsed lease is not ownership (sync is what takes or renews the lease).
    const owner = a.token === undefined ? undefined : laneOwner(db, a.lane)?.owner_token === a.token
    if (rows.length === 0) return { ok: true, text: '', owner }
    const lines = rows.map(r => {
      if (r.kind === 'approval') return `- ${r.id} approval DISABLED: ${r.title}. ${APPROVAL_DISABLED}`
      if (r.kind === 'refusal') return `- ${r.id} ${r.title}. ${REFUSAL_ONLY_TYPED}`
      const approved = r.kind === 'approval' && r.response === 'approve'
        ? ` (scope «${r.scope}»${r.claimed_at ? `; ALREADY CLAIMED at ${r.claimed_at}, do not perform again` : ''})`
        : ''
      const answer = r.response ? ` — the user's answer so far: ${r.response}${r.response_text ? ` "${r.response_text}"` : ''}${approved}` : ''
      return `- ${r.id} [${r.state}] ${r.kind}: ${r.title} (blocked: ${r.blocked}${r.verify_command ? `; your check: ${r.verify_command}` : ''})${answer}`
    })
    return {
      ok: true,
      owner,
      text:
        `Needs Attention requests this lane (${a.lane}) still has open:\n${lines.join('\n')}\n` +
        `Do not assume these blockers are fixed until a [needs-attention …] response arrives and, for actions, your check passes. Continue independent work meanwhile.`,
    }
  },

  events(db, a) {
    return { ok: true, events: db.prepare('SELECT * FROM events WHERE request_id = ? ORDER BY seq').all(a.id).map(e => ({ ...e, detail: JSON.parse(e.detail) })) }
  },
}

// Commands that never write: they open the store read-only.
const READ_ONLY = new Set(['list', 'brief', 'events', 'items'])

// Any call may carry a third argument: lines the hooks module buffered for diag.log (it cannot
// append to a file itself), kept apart from the command's own arguments. They are written before
// the command runs, so a command that fails still logs them; the answer's `diag_written` tells the
// module it can drop them.
export function run(cmd, args, diagLines = null) {
  let written = 0
  if (Array.isArray(diagLines) && diagLines.length) {
    try { written = appendDiag(dirname(dataPaths().db), diagLines) } catch { /* the log is best effort */ }
  }
  const out = dispatch(cmd, args)
  return written && out && typeof out === 'object' ? { ...out, diag_written: written } : out
}

function dispatch(cmd, args) {
  if (cmd === 'paths') return { ok: true, ...dataPaths() }
  if (cmd === 'diag-tail') return { ok: true, ...tailDiag(dirname(dataPaths().db), Number(args?.n) || 20) }
  if (cmd === 'overlay') return loadOverlay()
  if (cmd === 'scope') return scopeOf(String(args?.cwd ?? process.cwd()))

  const fn = commands[cmd]
  if (!fn) return { ok: false, error: `unknown command ${cmd}; one of ${Object.keys(commands).join(', ')}` }
  const db = open(undefined, { readOnly: READ_ONLY.has(cmd) })
  try {
    return fn(db, args ?? {})
  } finally {
    db.close()
  }
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  let out
  try {
    out = run(process.argv[2], JSON.parse(process.argv[3] ?? '{}'), process.argv[4] ? JSON.parse(process.argv[4]) : null)
  } catch (err) {
    out = { ok: false, error: String(err?.message ?? err) }
  }
  process.stdout.write(JSON.stringify(out) + '\n')
}
