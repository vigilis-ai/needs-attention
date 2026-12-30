// Local insights over this machine's queue: where asks wait on a person, whether the person went
// with what the agent recommended, and how that varies by repo, kind of work and how deep into the
// conversation the ask came. Everything stays on this machine: the person's reply is read from the
// session's own transcript, passed once to the mod for a verdict, and only the verdict is kept.
//
//   insights.mjs pending '{"limit":60}'   asks with a reply and no verdict yet, with what to judge
//   insights.mjs verdict '{"items":[{"id","verdict"}]}'
//   insights.mjs report  '{"days":7}'     the figures the Insights view draws
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { open } from './aq.mjs'

export const VERDICTS = ['as-recommended', 'other-option', 'changed', 'asked-back', 'moved-on']
const DAY = 86_400_000
const WAIT_CAP = 8 * 3600_000

function ensure(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS ask_facts (
    request_id TEXT PRIMARY KEY, reply_at TEXT, wait_ms INTEGER, turns_before INTEGER,
    verdict TEXT, judged_at TEXT, checked_at TEXT NOT NULL)`)
}

const projectsDir = env => env.AQ_PROJECTS_DIR || join(homedir(), '.claude', 'projects')
function transcriptOf(dir, session, cache) {
  if (cache.has(session)) return cache.get(session)
  let msgs = null
  try {
    for (const d of readdirSync(dir)) {
      const f = join(dir, d, `${session}.jsonl`)
      if (!existsSync(f)) continue
      msgs = readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
      break
    }
  } catch { /* no projects dir */ }
  cache.set(session, msgs)
  return msgs
}
// What the person typed: not tool results, command echoes, reminders or our own deliveries.
function typed(m) {
  if (m.type !== 'user' || m.isMeta || m.isCompactSummary) return null
  const c = m.message?.content
  const text = typeof c === 'string' ? c : Array.isArray(c) && !c.some(x => x.type === 'tool_result') ? c.filter(x => x.type === 'text').map(x => x.text).join('\n') : null
  if (!text || /^\s*<(command|local-command|system-reminder|bash-)/.test(text) || text.startsWith('[needs-attention')) return null
  // The summary a session continues with after running out of context is not something the person typed.
  if (/^This session is being continued from a previous conversation/.test(text)) return null
  return text
}

const recommendationOf = r => {
  const attrs = r.attrs ? JSON.parse(r.attrs) : {}
  return attrs.recommendation ?? (r.ask_type === 'go-ahead' ? 'go ahead as proposed' : null)
}

// Fill in reply time and depth for asks not yet seen with a reply. Returns each ask's reply text
// for the ones still needing a verdict (held in memory only).
function refresh(db, env, since) {
  ensure(db)
  const rows = db.prepare(`SELECT r.*, l.session FROM requests r JOIN request_lanes l ON l.request_id = r.id AND l.lane = r.origin_lane
    LEFT JOIN ask_facts f ON f.request_id = r.id
    WHERE r.kind NOT IN ('approval','refusal') AND r.created_at >= ? AND (f.request_id IS NULL OR f.reply_at IS NULL OR f.verdict IS NULL)`).all(since)
  const dir = projectsDir(env), cache = new Map(), replies = new Map()
  const t = new Date().toISOString()
  const put = db.prepare(`INSERT INTO ask_facts (request_id, reply_at, wait_ms, turns_before, checked_at) VALUES (?,?,?,?,?)
    ON CONFLICT(request_id) DO UPDATE SET reply_at = excluded.reply_at, wait_ms = excluded.wait_ms, turns_before = excluded.turns_before, checked_at = excluded.checked_at`)
  for (const r of rows) {
    const at = Date.parse(r.created_at)
    const msgs = r.session ? transcriptOf(dir, r.session, cache) : null
    let reply = null, turns = null
    if (msgs) {
      turns = 0
      for (const m of msgs) {
        const text = typed(m)
        if (!text) continue
        const when = Date.parse(m.timestamp)
        if (when < at) turns++
        else { reply = { at: when, text }; break }
      }
    }
    // Answered from the pane or a broker: that answer, unless the session got a typed one first.
    if (r.responded_at && r.response_text && r.response_text !== '(answered in the session)') {
      const when = Date.parse(r.responded_at)
      if (!reply || when < reply.at) reply = { at: when, text: r.response === 'reply' ? r.response_text : r.response }
    }
    put.run(r.id, reply ? new Date(reply.at).toISOString() : null, reply ? reply.at - at : null, turns, t)
    if (reply) replies.set(r.id, reply.text)
  }
  return replies
}

export function pending(db, a, env = process.env) {
  const since = new Date(Date.now() - (a.days ?? 30) * DAY).toISOString()
  const replies = refresh(db, env, since)
  const out = []
  for (const r of db.prepare(`SELECT r.* FROM requests r JOIN ask_facts f ON f.request_id = r.id
      WHERE f.reply_at IS NOT NULL AND f.verdict IS NULL AND r.created_at >= ? ORDER BY r.created_at DESC`).all(since)) {
    const reply = replies.get(r.id)
    if (!reply) continue
    out.push({ id: r.id, title: r.title, options: r.options ? JSON.parse(r.options) : [], recommendation: recommendationOf(r), reply: reply.slice(0, 600) })
    if (out.length >= (a.limit ?? 60)) break
  }
  return { ok: true, items: out }
}

export function verdict(db, a) {
  ensure(db)
  const put = db.prepare('UPDATE ask_facts SET verdict = ?, judged_at = ? WHERE request_id = ?')
  const t = new Date().toISOString()
  let n = 0
  for (const i of a.items ?? []) if (VERDICTS.includes(i.verdict)) n += put.run(i.verdict, t, i.id).changes
  return { ok: true, saved: n }
}

const median = xs => { if (!xs.length) return null; const v = [...xs].sort((a, b) => a - b); return v[Math.floor(v.length / 2)] }
function group(rows, keyOf) {
  const m = new Map()
  for (const r of rows) { const k = keyOf(r); if (k == null) continue; if (!m.has(k)) m.set(k, []); m.get(k).push(r) }
  return [...m.entries()].map(([key, rs]) => figures(key, rs))
}
function figures(key, rs) {
  const replied = rs.filter(r => r.wait_ms != null)
  // Went with it or not is only asked of asks that carried a recommendation (a go-ahead is one).
  const judged = rs.filter(r => r.verdict && r.hasRec)
  const asRec = judged.filter(r => r.verdict === 'as-recommended').length
  return {
    key, asks: rs.length, sessions: new Set(rs.map(r => r.session)).size,
    medianWaitMs: median(replied.map(r => r.wait_ms)),
    over30m: replied.filter(r => r.wait_ms > 1800_000).length,
    waitMs: replied.reduce((n, r) => n + Math.min(r.wait_ms, WAIT_CAP), 0),
    judged: judged.length, asRecommended: asRec,
    verdicts: Object.fromEntries(VERDICTS.map(v => [v, judged.filter(r => r.verdict === v).length])),
  }
}
const DEPTH = [[0, 5, 'turns 1–5'], [6, 20, 'turns 6–20'], [21, 60, 'turns 21–60'], [61, Infinity, 'turn 61 on']]

export function report(db, a, env = process.env) {
  const days = Math.min(120, Math.max(1, Number(a.days ?? 7)))
  const since = new Date(Date.now() - days * DAY).toISOString()
  refresh(db, env, since)
  const rows = db.prepare(`SELECT r.id, r.ask_type, r.source, r.attrs, r.created_at, l.session, l.cwd, f.wait_ms, f.turns_before, f.verdict
    FROM requests r JOIN request_lanes l ON l.request_id = r.id AND l.lane = r.origin_lane LEFT JOIN ask_facts f ON f.request_id = r.id
    WHERE r.kind NOT IN ('approval','refusal') AND r.created_at >= ?`).all(since).map(r => ({ ...r, attrs: r.attrs ? JSON.parse(r.attrs) : {}, hasRec: !!(r.attrs && JSON.parse(r.attrs).recommendation) || r.ask_type === 'go-ahead', repo: (r.cwd ?? '').replace(/\/+$/, '').split('/').at(-1) || 'other' }))
  const sortWait = xs => xs.sort((x, y) => y.waitMs - x.waitMs)
  return {
    ok: true, days, since,
    overall: figures('all', rows),
    byRepo: sortWait(group(rows, r => r.repo)),
    byWork: sortWait(group(rows, r => r.attrs.work_type ?? null)),
    byAsk: group(rows, r => (r.ask_type === 'go-ahead' ? 'go-ahead' : r.ask_type === 'hands-on' ? 'hands-on' : 'choice')),
    byRisk: sortWait(group(rows, r => (r.attrs.impact ? `${r.attrs.impact}${r.attrs.reversible === false ? ', one-way' : ''}` : null))),
    byDepth: DEPTH.map(([lo, hi, key]) => figures(key, rows.filter(r => r.turns_before != null && r.turns_before + 1 >= lo && r.turns_before + 1 <= hi))).filter(g => g.asks),
    unjudged: rows.filter(r => r.wait_ms != null && !r.verdict).length,
  }
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  let out
  const db = open()
  try {
    const cmd = process.argv[2], args = JSON.parse(process.argv[3] ?? '{}')
    out = cmd === 'pending' ? pending(db, args) : cmd === 'verdict' ? verdict(db, args) : cmd === 'report' ? report(db, args)
      : { ok: false, error: 'usage: insights.mjs pending|verdict|report {json}' }
  } catch (err) {
    out = { ok: false, error: String(err?.message ?? err) }
  } finally {
    db.close()
  }
  process.stdout.write(JSON.stringify(out) + '\n')
}
