// needs-attention: the Needs Attention queue, as a Claude Code mod.
//
// Each lane (one Claude Code session, named by AQ_LANE) loads this mod. It
//  - holds the lane: a lease in the store keyed by a token kept in $.state (one
//    session process; it survives /clear and hot reloads). A second live session
//    with the same lane name gets nothing delivered and cannot act for the lane;
//    a crashed owner's lease lapses and the next session takes over;
//  - registers attention_publish / attention_claim / attention_resolve / attention_status /
//    attention_propose_dismiss,
//  - polls the shared SQLite store (store/aq.mjs) every 2s and delivers this
//    lane's responses into its own conversation: `$.session.append` while a turn
//    runs (read at its next step), `$.prompt.submit` when idle. A delivery counts
//    as injected only once that call succeeded, and the store acknowledgement is
//    retried until it lands; a marker already in the conversation is not injected again;
//  - watches its own foreground Bash results for the lane's exact check command,
//    recording only success or failure;
//  - draws the "Needs Attention" pane.
import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'
import { closeNotices, holdQuestion, noteRefusal, refusalBody, refusalButtons, replied } from './refusal-card.tsx'
import { rejectUnapprovedPushPrompt, clearPushApproval, completePushTurn, guardPushCall, isReviewedPush, pushApprovalTool, registerPushApproval, renderPushApproval, runReviewedPush, startPushTurn } from './push-approval.tsx'

import type { NkRequest, NkSnapshot, NkLane } from '../types'
import { endingTail, replyKind, leftNote, itemsOfTurn, missedCardOf, openLineOf, parseBriefLine, withoutOpenLine, replacedBy, settledBy, stripMd, SUBCOMMANDS, subcommandOf, turnEndCardOf, domainOf, workLinksOf, WORLD } from './detect.ts'
import type { TurnEndCard } from './detect.ts'
import * as trace from './trace.ts'
import { AUTH_HINT, authFailureReported, awsCredentialAction, credentialCardHint, openActionForCheck, briefPrompt, publishSchema, itemsPrompt, itemsText, leftOutText, ITEM_SCHEMA, ITEM_TOOL_DESCRIPTION } from '../store/tools.mjs'
import { edge as EDGE } from '../edges/active.mjs'
import { answerArrived, answerIn, beginAnswer, canAnswerHere, checkAnswer, dropAnswer, forgetAnswers, isAnsweringHere, shownAsk, submitAnswer } from './answer-here.ts'
import { mayNeedApproval, whyItAsks } from '../store/approval.mjs'
import * as diag from './diag.ts'
import { dismissNote, matchDismiss, parseDismissArgs } from './dismiss.ts'
import { OLD_NODE, aq, dlog, insightsCmd, ledger, sendLedger, storeEnv } from './store-client.ts'
import { BROKER_ONLY, DEFAULT_PROBE_URL, EDGE_CALL_TIMEOUT_MS, WAKE_GAP_MS, WAKE_SETTLE_MS, brokerAnswerFits, brokerFailed, brokerListen, brokerStandIn, brokerOnly, brokerPublish, doctorHint, edgeCall, edgeDiag, edgeOnline, edgeState, goOffline, hasSession, isNetworkFailure, isNoSession, markerOf, net, noSession } from './broker.ts'
export { BROKER_ONLY, DEFAULT_PROBE_URL, EDGE_CALL_TIMEOUT_MS, WAKE_GAP_MS, brokerAnswerFits, brokerOnly, doctorHint, isNetworkFailure }
import type { EdgeHost } from './broker.ts'
import { checkFreshness, freshness, freshnessNext, newerVersion, staleness, updateCommand } from './freshness.ts'
export { freshnessNext, newerVersion, staleness }
export type { Freshness } from './freshness.ts'
export { parseBriefLine, stripMd, turnEndCardOf }

const PANE = 'needs-attention'
const POLL_MS = 2000
const ONLINE_MS = 10000
// A card whose sessions have none been seen for a day is a cleanup candidate: it goes to the top of
// the pane in its own colour, with Dismiss. Parked sessions are normal, so it is never closed by itself.
const GONE_MS = 24 * 3600_000
// A lane with no heartbeat on record (a lane fed by a script, never by a session) is never called gone.
const lastSeenOf = (r: NkRequest) => {
  const open = r.lanes.filter(l => l.outcome === 'open')
  return open.length && open.every(l => l.last_seen) ? Math.max(...open.map(l => Date.parse(l.last_seen!))) : null
}
export const isGone = (r: NkRequest, now: number) => {
  const seen = lastSeenOf(r)
  return r.kind !== 'approval' && !['resolved', 'superseded', 'withdrawn'].includes(r.state) && seen !== null && now - seen > GONE_MS
}
// Pane order: cleanup candidates first (longest unseen first), then what awaits you (oldest first), then the rest.
export function paneOrder(rs: NkRequest[], now: number) {
  const tier = (r: NkRequest) => (isGone(r, now) ? 0 : r.state === 'awaiting_human' || r.state === 'deferred' ? 1 : 2)
  return [...rs].sort((a, b) => tier(a) - tier(b) || (tier(a) === 0 ? lastSeenOf(a)! - lastSeenOf(b)! : Date.parse(a.created_at) - Date.parse(b.created_at)))
}

const snapshot = atom({ plugin: 'needs-attention', key: 'snapshot' } as const, null, { shape: 'snap-2' })
const replyTo = atom({ plugin: 'needs-attention', key: 'replyTo' } as const, null)
const flash = atom({ plugin: 'needs-attention', key: 'flash' } as const, null)
const queueFault = atom({ plugin: 'needs-attention', key: 'queueFault' } as const, null)
const ownerToken = atom({ plugin: 'needs-attention', key: 'ownerToken' } as const, null)
// When this process first loaded the mod, kept across hot reloads like the token: of two processes
// on one conversation, the newer holds the lane.
const processStarted = atom({ plugin: 'needs-attention', key: 'processStarted' } as const, null)
const laneIdentity = atom({ plugin: 'needs-attention', key: 'laneIdentity' } as const, null)
// This conversation's lane and session, kept with the conversation (lasts: transcript): a copy of it
// under a new session id finds the session it came from here (S14).
const keptLane = atom({ plugin: 'needs-attention', key: 'keptLane' } as const, null)
let carryFrom: { lane: string; session: string } | null = null
// Session-local display state. Never sent to the queue or used for delivery.
const paneView = atom({ plugin: 'needs-attention', key: 'paneView' } as const, null)
// In All lanes, the one repo shown (null: every repo). Session-local like the view.
const paneRepo = atom({ plugin: 'needs-attention', key: 'paneRepo' } as const, null)
// Outside fullscreen one card is drawn in full and takes the keys: the one chosen with j and k
// (null: the first that can be answered). Session-local.
const paneCursor = atom({ plugin: 'needs-attention', key: 'paneCursor' } as const, null)
// Cards named for dismissal (by `/needs-attention dismiss` or attention_propose_dismiss), waiting
// for the person to confirm in the pane. Session-local; nothing closes until they press it.
type PendingDismiss = { ids: string[]; reason: string | null; by: 'you' | 'agent'; goneOnly?: boolean }
const pendingDismiss = atom({ plugin: 'needs-attention', key: 'pendingDismiss' } as const, null as PendingDismiss | null)
// Full help shows the first time a person opens the pane (remembered across sessions in $.store),
// then only when they press "?". null until read.
const insightsAtom = atom({ plugin: 'needs-attention', key: 'insights' } as const, null)
const showHelp = atom({ plugin: 'needs-attention', key: 'showHelp' } as const, null)
async function initHelp($: any) {
  if ((await read($, showHelp)) !== null) return
  let seen = false
  try { seen = (await $.store.get('helpSeen')) === true } catch { /* no store: treat as first time */ }
  await update($, showHelp, () => !seen)
  if (!seen) { try { await $.store.set('helpSeen', true) } catch { /* best effort */ } }
}
type PaneView = 'lane' | 'all' | 'insights'

// A card's repo: the folder its asking session runs in, else the lane name's prefix
// ("web:Board", "app/x"). Lanes named some other way fall under "other".
export function repoOf(r: NkRequest): string {
  const origin = r.lanes.find(l => l.lane === r.origin_lane) ?? r.lanes[0]
  const dir = origin?.cwd?.replace(/\/+$/, '').split('/').at(-1)
  if (dir) return dir
  const m = (r.origin_lane ?? '').match(/^([A-Za-z0-9._-]+)[:/]/)
  return m ? m[1] : 'other'
}

function requestsInView(requests: NkRequest[], view: PaneView, repo: string | null = null) {
  if (view !== 'all') return requests.filter(r => r.lanes.some(l => l.lane === lane))
  return repo ? requests.filter(r => repoOf(r) === repo) : requests
}

async function selectRepo($: any, repo: string | null) {
  await update($, paneRepo, () => repo)
  void update($, paneCursor, () => null)
  void update($, replyTo, () => null)
  void update($, flash, () => null)
  const snap = await read($, snapshot)
  seenIds = snap ? new Set(requestsInView(snap.requests, 'all', repo).map(r => r.id)) : null
}

async function selectView($: any, view: PaneView) {
  // The highlight moving is the feedback, so it is the one write the press waits on.
  await update($, paneView, () => view)
  void update($, paneCursor, () => null)
  void update($, replyTo, () => null)
  void update($, flash, () => null)
  const snap = await read($, snapshot)
  // Changing scope should not announce cards that were already in the queue.
  seenIds = snap ? new Set(requestsInView(snap.requests, view, await read($, paneRepo)).map(r => r.id)) : null
}

const STATE: Record<string, [string, string]> = {
  awaiting_human: ['AWAITING YOU', 'red'],
  deferred: ['DEFERRED', 'yellow'],
  human_responded: ['RESPONDED · awaiting delivery', 'cyan'],
  awaiting_verification: ['awaiting agent', 'cyan'],
  rechecking: ['rechecking', 'cyan'],
  resolved: ['resolved', 'green'],
  withdrawn: ['withdrawn', 'gray'],
}

// Module state starts over on a hot reload; the store and the conversation are the truth.
let lane = ''
let cwd = ''
// Off in this folder (profile only_in): the mod registers its command alone and does nothing else.
let dormant = false
// /needs-attention pause: no turn-end cards, and new asks stay local (never broker or ledger).
// The store keeps it on the lane, so it survives a reload or claude --resume.
let paused = false
const PAUSED_STATUS = 'Needs Attention paused · /needs-attention resume'
let dormantWhy = ''
let token = ''
let started = 0
let isPaneLane = false
let isBusy = false
let isOwner = false
let warnedNotOwner = false
// Set while the queue cannot be read. Until a read says who holds the lane, nobody is said to.
let fault: { error: string; next?: string } | null = null
let isLaneRead = false
let isPolling = false
let needsBrief = true
let watch: { id: string; verify_command: string }[] = []
let seenIds: Set<string> | null = null
const injected = new Set<string>()
const acked = new Set<string>()
let appendedThisTurn: { id: string; rev: number }[] = []
let publishedThisTurn = false
let lastRequests: NkRequest[] = []
// A card this session posted that the last sync has not listed yet.
let unlisted = ''

const openTurnEndCards = () =>
  lastRequests.filter(r => r.source === 'turn-end' && r.lanes.some(l => l.lane === lane && l.outcome === 'open') && (!r.response || r.response === 'defer') &&
    !['resolved', 'superseded', 'withdrawn'].includes(r.state))

// A copy of a conversation (S14) joins the open cards of the session it came from: at setup, and
// again at each sync and prompt until the store has answered. Refused for good only when the store
// does not know that session in this folder.
async function carryOver($: any) {
  const from = carryFrom
  if (!from || !lane || !token) return
  const sessionId = String(await $.session.id())
  const c = await aq($, 'carry', { lane, token, session: sessionId, cwd, from_lane: from.lane, from_session: from.session }).catch(() => ({ ok: false, error: 'store failed' }))
  const joined: string[] = Array.isArray(c.carried) ? c.carried : []
  if (!c.ok && c.error !== 'not a session of this folder') { diag.note('carry', `not carried yet: ${c.error}`); return }
  carryFrom = null
  await update($, keptLane, () => ({ lane, session: sessionId }), { lasts: 'transcript' }).catch(() => {})
  diag.note('carry', c.ok ? `joined ${joined.length} open card(s) of ${from.lane}, the session this conversation was copied from` : `not carried: ${c.error}`)
  if (c.ok && joined.length) {
    needsBrief = true
    const fresh = await aq($, 'list', {})
    if (Array.isArray(fresh.requests)) lastRequests = fresh.requests
  }
}

const me = () => ({ lane, token, cwd })

async function postTurnEndCard($: any, text: string) {
  if (paused) return
  const ov = await aq($, 'overlay', {})
  if (!ov.ok || !ov.active || ov.profile?.auto_cards !== true) return
  // The open items block is not part of the question the turn ended on.
  const ending = itemsOn ? withoutOpenLine(text) : text
  const c = turnEndCardOf(ending)
  if (c && !(await holdQuestion($, me(), lastRequests, stripMd(c.title), '', ending))) await publishTurnEndCard($, c, ending)
}

// The items a turn ended with: new ones raised, repeated ones counted (docs/scenarios.md, Open items).
// A turn that ends without the block is recorded too while the lane has open items: the store counts
// the turns an item went unnamed, so the agent is shown the ones it stopped naming.
// Returns the open items a block left off, for the agent to be asked about (askLeftOut). `asked`: the
// turn that just ended was that question's own, started by the mod: its one-line reply is not a turn
// that went by without naming the items, so with no block it is not counted.
async function recordItems($: any, text: string, asked = false): Promise<{ id: string; text: string }[]> {
  const texts = openLineOf(text)
  if (!texts.length && (!openItems || asked)) return []
  const open = await aq($, 'items', { lane, cwd })
  const { raise, again } = itemsOfTurn(open.ok ? open.items : [], texts)
  const res = await aq($, 'items-raise', { lane, token, session: await $.session.id(), cwd, raise, again })
  if (!res.ok) { diag.note('items', `not recorded: ${res.error}`); return [] }
  // Until the next sync counts them.
  openItems = Math.max(openItems, raise.length + again.length)
  return Array.isArray(res.left_out) ? res.left_out : []
}

// A turn ended with an open items block that leaves open items off it. Only the agent knows whether
// that work is finished, so it is asked now, in a short turn of its own, while the person's count and
// their wrap-up card can still be put right (docs/scenarios.md, Open items, Grooming). Once per item:
// the store hands each one over a single time. A pause keeps the mod out of the conversation, and an
// ask the host drops is not repeated: the item is marked in the list given back with the next message.
// askedLeftOut holds the question while its turn has not ended.
let askedLeftOut = ''
function askLeftOut($: any, left: { id: string; text: string }[]) {
  if (!left.length || paused) return
  const text = leftOutText(left)
  askedLeftOut = text
  const failed = () => { if (askedLeftOut === text) askedLeftOut = '' }
  void Promise.resolve().then(() => $.prompt.submit({ text })).then((r: any) => { if (r && 'drop' in r && r.drop) failed() }, failed)
}
// Whether the turn that just ended is the question's own. A message the person had queued, or an
// answer delivered meanwhile, can finish first: the question's turn is the one that ends once the
// question is in the conversation.
async function wasLeftOutAsk($: any): Promise<boolean> {
  const text = askedLeftOut
  if (!text) return false
  const msgs = await $.session.messages().catch(() => [])
  if (!Array.isArray(msgs) || !msgs.some((m: any) => typeof m?.text === 'string' && m.text.includes(text))) return false
  if (askedLeftOut === text) askedLeftOut = ''
  return true
}

// Publish an end-of-turn card and keep the reply it came from in the local store, so the person
// can mark it as no question (or, with `label: 'card'`, as one detection missed).
async function publishTurnEndCard($: any, c: TurnEndCard, text: string, label?: 'card') {
  // What the question belongs to and what kind of work it is: the brief line when the model
  // wrote one, else read from the lane and the conversation, so the ledger never gets "(none)".
  const messages = c.brief?.links ? undefined : await $.session.messages().catch(() => undefined)
  const work = workLinksOf({ brief: c.brief?.links, lane, messages })
  const kind = domainOf({ title: c.title, ask: c.ask, lane, work_type: c.brief?.work_type })
  const res = await aq($, 'publish', {
    kind: 'decision', ask_type: c.goAhead ? 'go-ahead' : 'choice', source: 'turn-end',
    title: c.title, ask: c.ask,
    blocked: 'this conversation', continues: 'nothing: the session waits for your answer',
    defer_consequence: 'this conversation stays paused', supersedes: replacedBy(openTurnEndCards(), c)?.id,
    ...(c.options ? { options: c.options } : {}),
    ...(c.brief ? {
      recommendation: c.brief.recommendation, impact: c.brief.impact, reversible: c.brief.reversible, stage: c.brief.stage, work_type: c.brief.work_type,
      ...(c.situation ? { situation: c.situation } : {}),
    } : {}),
    ...(work ? { links: work.links, links_from: work.from } : {}),
    domain: kind.domain, domain_from: kind.from,
    marker: await markerOf($),
    lane, token, session: await $.session.id(), cwd,
  })
  if (!res.ok) dlog($, `needs-attention: turn-end card not posted: ${res.error}`)
  else unlisted = String(res.id)
  if (res.ok) await aq($, 'ending', { id: res.id, text: endingTail(text), ...(label ? { label } : {}) }).catch(() => {})
  kick($)
  return res
}

// /needs-attention missed: the session's last reply needed an answer and raised no card. Raise it
// now and keep the reply as an example detection missed.
// /needs-attention review: the examples you labelled (Not a question, missed) that are not in the
// corpus yet. Every repo's sessions share this queue, so the list covers all of them.
async function reviewList($: any) {
  const c = await aq($, 'corpus-candidates', {})
  if (!c.ok) return { text: `needs-attention: could not read the examples: ${c.error}` }
  const rows: any[] = c.candidates ?? []
  if (!rows.length) return { text: 'needs-attention: no labelled examples waiting. Mark a false card with Not a question, or run /needs-attention missed after a reply that needed you.' }
  const lines = rows.map(r => `  ${r.id}  ${r.label === 'none' ? 'not a question' : 'needed a card'}  ${String(r.title ?? '').slice(0, 70)}`)
  return { text: [`needs-attention: ${rows.length} labelled example${rows.length === 1 ? '' : 's'} waiting, from every repo on this machine:`, ...lines,
    ...(WORLD.corpusReview ? [`To see what detection makes of them and add them to the corpus (anonymized): ${WORLD.corpusReview}.`] : [])].join('\n') }
}

// /needs-attention stats [days] [by <field>] [--json]: operations figures as text, from this machine's
// queue and, with a broker in the profile, the broker's own read tools (attention_stats over the
// text-free ledger, attention_overview, attention_sessions). Read-only; nothing is sent.
const dur = (ms: number | null | undefined) => {
  if (ms == null || !Number.isFinite(ms)) return '-'
  const m = Math.round(ms / 60000)
  return m < 1 ? `${Math.round(ms / 1000)}s` : m < 120 ? `${m}m` : m < 2880 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`
}
const outcomes = (o: Record<string, number> | undefined) =>
  Object.entries(o ?? {}).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(' · ') || '-'
const median = (xs: number[]) => { if (!xs.length) return null; const v = [...xs].sort((a, b) => a - b); return v[Math.floor(v.length / 2)] }

async function stats($: any, args: string[]) {
  const days = Math.min(120, Math.max(1, Number(args.find(a => /^\d+$/.test(a)) ?? 7)))
  const byAt = args.indexOf('by')
  const groupBy = byAt >= 0 ? args[byAt + 1] : undefined
  const json = args.includes('--json')
  const since = new Date(Date.now() - days * 86_400_000).toISOString()
  const out: string[] = []
  const raw: Record<string, unknown> = {}

  // This machine's queue: every repo's sessions share it.
  const l = await aq($, 'list', { all: true })
  if (l.ok) {
    const mine = ((l.requests ?? []) as NkRequest[]).filter(r => r.kind !== 'approval' && r.kind !== 'refusal' && r.created_at >= since)
    const answered = mine.filter(r => r.responded_at)
    const open = mine.filter(r => !['resolved', 'superseded', 'withdrawn'].includes(r.state) && (!r.response || r.response === 'defer'))
    const byRepo: Record<string, number> = {}
    for (const r of mine) byRepo[repoOf(r)] = (byRepo[repoOf(r)] ?? 0) + 1
    raw.local = { since, asks: mine.length, answered: answered.length, open: open.length, byRepo }
    out.push(`This machine, last ${days}d: ${mine.length} asks · ${answered.length} answered (median ${dur(median(answered.map(r => Date.parse(r.responded_at!) - Date.parse(r.created_at))))}) · ${open.length} open · ${mine.filter(r => r.local).length} kept local`)
    out.push(`  by repo: ${outcomes(byRepo)}`)
  }

  if (!edgeState.server) {
    out.push('', `No broker in profile.json, so no ledger or session figures. Add "broker": "${EDGE.connectorExample}" to see them.`)
    return { text: json ? JSON.stringify(raw, null, 2) : out.join('\n') }
  }
  if (!EDGE.stats) {
    out.push('', `The broker serves no figures (edge "${EDGE.name}").`)
    return { text: json ? JSON.stringify(raw, null, 2) : out.join('\n') }
  }
  const call = (tool: string, a: Record<string, unknown> = {}) => edgeCall($, tool, a).catch((err: unknown) => ({ error: String(err).slice(0, 160) }))
  const [st, ov, ss] = await Promise.all([call('attention_stats', { since, ...(groupBy ? { groupBy } : {}) }), call('attention_overview'), call('attention_sessions')])
  Object.assign(raw, { stats: st, overview: ov, sessions: ss })
  if (json) return { text: JSON.stringify(raw, null, 2) }

  if (st?.error) out.push('', `Ledger: ${st.error}`)
  else {
    const o = st.overall ?? {}, c = st.capacity ?? {}
    out.push('', `Ledger (all of ${EDGE.label}, text-free), last ${days}d: ${o.asks ?? 0} asks · ${c.distinctPeople ?? '-'} people · ${c.asksPerSessionDay ?? '-'} asks per session-day`)
    out.push(`  outcomes: ${outcomes(o.outcomes)}`)
    out.push(`  median to first look ${dur(o.medianToFirstLookMs)} · to answer ${dur(o.medianToAnswerMs)} · answer to delivery ${dur(o.medianAnswerToDeliveryMs)}`)
    out.push(`  delivered by the broker ${o.delivered ?? 0} · moved on (typed in session) ${o.movedOn ?? 0} · stale ${o.stale ?? 0}`)
    for (const g of st.groups ?? [])
      out.push(`  ${String(g.value).padEnd(22)} ${String(g.asks).padStart(4)} asks · answer ${dur(g.medianToAnswerMs).padStart(4)} · ${outcomes(g.outcomes)}`)
  }
  if (ov?.error) out.push('', `Sessions: ${ov.error}`)
  else {
    const b = ov.byState ?? {}
    out.push('', `Broker now: ${ov.people ?? 0} people · ${ov.sessions ?? 0} sessions (${b.waiting ?? 0} waiting, ${b['answer-ready'] ?? 0} answer ready, ${b.idle ?? 0} idle) · ${ov.openAsks ?? 0} open · longest wait ${dur((ov.longestWaitMinutes ?? NaN) * 60000)}`)
  }
  const waiting = (ss?.sessions ?? []).filter((x: any) => x.open > 0)
  if (waiting.length) {
    out.push('  your sessions waiting:')
    for (const x of waiting)
      out.push(`    ${String(x.lane).slice(0, 48).padEnd(48)} open ${dur(Date.now() - Date.parse(x.oldestOpenAt))} · last seen ${dur(Date.now() - Date.parse(x.lastSeenAt))} ago`)
  }
  out.push('', `/needs-attention stats <days> [by repo|domain|kind|outcome|answeredVia|attrs.<key>] [--json]`)
  return { text: out.join('\n') }
}

// --- Insights view ------------------------------------------------------------------
// /needs-attention stats opens the pane on Insights: this machine's report (store/insights.mjs),
// then each reply not yet judged is compared with the agent's recommendation by a small model,
// once, and only the verdict is kept. The reply text never leaves this machine but for that call.
const JUDGE: Record<string, string> = {
  'went with the recommendation': 'as-recommended',
  'picked a different offered option': 'other-option',
  'changed or added to the plan': 'changed',
  'asked a question back': 'asked-back',
  'moved on to something else': 'moved-on',
}
async function judge($: any, it: any): Promise<string | undefined> {
  const text = [
    "An AI coding agent stopped and asked a person something. Judge how the person's next message answered it.",
    `Question: ${stripMd(String(it.title ?? ''))}`,
    it.options?.length ? `Offered options: ${it.options.join(' | ')}` : '',
    `Agent's recommendation: ${it.recommendation ?? '(none)'}`,
    `Person's next message:\n${it.reply}`,
  ].filter(Boolean).join('\n')
  const label = await $.model.classify(text, Object.keys(JUDGE), { model: 'haiku' }).catch(() => undefined)
  return label ? JUDGE[label] : undefined
}
let judging = false
async function refreshInsights($: any, days: number, judged = 0) {
  const [report, broker] = await Promise.all([
    insightsCmd($, 'report', { days }).catch(() => null),
    edgeState.server && EDGE.stats ? Promise.all(['attention_stats', 'attention_overview', 'attention_sessions'].map(t =>
      edgeCall($, t, t === 'attention_stats' ? { since: new Date(Date.now() - days * 86_400_000).toISOString() } : {}).catch(() => null)))
      .then(([stats, overview, sessions]) => ({ stats, overview, sessions })) : Promise.resolve(null),
  ])
  await update($, insightsAtom, cur => ({ days, report, broker: broker ?? cur?.broker ?? null, judging: judged, at: Date.now() }))
}
async function judgeAll($: any, days: number) {
  if (judging) return
  judging = true
  try {
    for (let round = 0; round < 10; round++) {
      const p = await insightsCmd($, 'pending', { days: Math.max(days, 30), limit: 24 })
      if (!p.ok || !p.items?.length) break
      const items: { id: string; verdict: string }[] = []
      for (let i = 0; i < p.items.length; i += 6) {
        const batch = await Promise.all(p.items.slice(i, i + 6).map(async (it: any) => ({ id: it.id, verdict: await judge($, it) })))
        for (const b of batch) if (b.verdict) items.push(b as any)
      }
      if (!items.length) break
      await insightsCmd($, 'verdict', { items })
      const cur = await read($, insightsAtom)
      await refreshInsights($, cur?.days ?? days, 1)
    }
  } finally {
    judging = false
    const cur = await read($, insightsAtom)
    if (cur) await update($, insightsAtom, c => (c ? { ...c, judging: 0 } : c))
  }
}
async function openInsights($: any, args: string[]) {
  const days = Math.min(120, Math.max(1, Number(args.find(a => /^\d+$/.test(a)) ?? 7)))
  await refreshInsights($, days, 1)
  await selectView($, 'insights')
  const r = await openPane($)
  void judgeAll($, days)
  return { text: `${r.text} Showing Insights for the last ${days} days.` }
}

const mins = (ms: number | null | undefined) => {
  if (ms == null || !Number.isFinite(ms)) return '—'
  const m = ms / 60000
  return m < 1 ? '<1m' : m < 90 ? `${Math.round(m)}m` : m < 2880 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`
}
const pct = (n: number, d: number) => (d ? `${Math.round((100 * n) / d)}%` : '—')
const hours = (ms: number) => (ms < 3600_000 ? `${Math.round(ms / 60000)}m` : `${Math.round(ms / 3600_000)}h`)
const bar = (v: number, max: number, w = 10) => '█'.repeat(Math.max(v > 0 ? 1 : 0, Math.round((w * v) / Math.max(1, max)))).padEnd(w, ' ')

// Plain sentences from the figures: the few things worth acting on, most useful first.
export function findingsOf(rep: any, broker: any): { text: string; tone: 'warn' | 'good' | 'info' }[] {
  const out: { text: string; tone: 'warn' | 'good' | 'info' }[] = []
  if (!rep?.overall) return out
  const o = rep.overall
  if (o.judged >= 10) {
    const share = o.asRecommended / o.judged
    out.push({ tone: share >= 0.6 ? 'warn' : 'info', text: `You went with the agent's recommendation ${pct(o.asRecommended, o.judged)} of the time (${o.asRecommended} of ${o.judged}). Those stops changed nothing but the wait.` })
  }
  const ga = (rep.byAsk ?? []).find((g: any) => g.key === 'go-ahead')
  if (ga?.judged >= 10 && ga.asRecommended / ga.judged >= 0.75)
    out.push({ tone: 'warn', text: `"Should I go ahead?" got a plain yes ${pct(ga.asRecommended, ga.judged)} of the time. Agents could proceed and say so instead of asking.` })
  const safe = (rep.byRisk ?? []).filter((g: any) => /^(local|repo)$/.test(g.key) && g.judged >= 8 && g.asRecommended / g.judged >= 0.7)
  for (const g of safe) out.push({ tone: 'warn', text: `${g.key === 'local' ? 'Local-only' : 'Repo-only'}, reversible asks went as recommended ${pct(g.asRecommended, g.judged)} of the time: a candidate for agents to decide themselves.` })
  const repos = (rep.byRepo ?? []).filter((g: any) => g.asks >= 5)
  if (repos.length > 1) {
    const slow = [...repos].sort((a, b) => (b.medianWaitMs ?? 0) - (a.medianWaitMs ?? 0))[0]
    out.push({ tone: 'info', text: `Most waiting is in ${repos[0].key} (${hours(repos[0].waitMs)} of agent time). Slowest to get an answer: ${slow.key}, median ${mins(slow.medianWaitMs)}.` })
  }
  const work = (rep.byWork ?? []).filter((g: any) => g.asks >= 5).sort((a: any, b: any) => (b.medianWaitMs ?? 0) - (a.medianWaitMs ?? 0))[0]
  if (work && (work.medianWaitMs ?? 0) > 2 * (o.medianWaitMs ?? Infinity))
    out.push({ tone: 'info', text: `${work.key} asks wait longest: median ${mins(work.medianWaitMs)}, against ${mins(o.medianWaitMs)} overall. Usually a decision that needs thought, so worth batching.` })
  const d = (rep.byDepth ?? []).filter((g: any) => g.asks >= 8)
  if (d.length >= 2) {
    const first = d[0], last = d[d.length - 1]
    out.push({ tone: 'info', text: first.judged >= 5 && last.judged >= 5
      ? `Early in a conversation (${first.key}) asks wait ${mins(first.medianWaitMs)} and go as recommended ${pct(first.asRecommended, first.judged)}; deep in (${last.key}) ${mins(last.medianWaitMs)} and ${pct(last.asRecommended, last.judged)}.`
      : `Early in a conversation (${first.key}) asks wait ${mins(first.medianWaitMs)}; deep in (${last.key}) ${mins(last.medianWaitMs)}.` })
  }
  const stale = (broker?.sessions?.sessions ?? []).filter((x: any) => x.open > 0 && Date.now() - Date.parse(x.lastSeenAt) > GONE_MS).length
  if (stale) out.push({ tone: 'warn', text: `${stale} session${stale === 1 ? ' is' : 's are'} counted as waiting but not seen for a day. Dismiss them in All lanes so the waiting figures are real.` })
  return out
}

function insightsView(ui: any, data: any, width: number, $: any, keyOnly = false) {
  const { Box, Text, Button } = ui
  const rep = data?.report
  const days = data?.days ?? 7
  const head = (
    <Box flexDirection="row" columnGap={keyOnly ? 2 : 1} flexWrap="wrap">
      <Text bold>Needs Attention · Insights</Text>
      <Text dimColor>{`last ${days} days`}</Text>
      {[7, 30, 90].map(d => <Button key={`days-${d}`} plain {...(keyOnly ? { label: `${d} days`, hotkey: String(d)[0] } : { label: `[${d}d]` })} onPress={pressed($, `days-${d}`, () => refreshInsights($, d, data?.judging ?? 0))} />)}
      <Button key="view-lane-back" plain {...(keyOnly ? { label: 'Cards', hotkey: 'b' } : { label: '[Cards]' })} onPress={pressed($, 'view-lane-back', () => selectView($, 'lane'))} />
      {keyOnly && <Text dimColor>ctrl+x tab: keys work here · ctrl+x x: close</Text>}
    </Box>
  )
  if (!rep?.ok) return <Box flexDirection="column">{head}<Text dimColor>{rep?.error ? `Could not read the queue: ${rep.error}` : 'Reading the queue…'}</Text></Box>
  const o = rep.overall
  const section = (key: string, title: string, sub: string, body: any, color = 'cyan') => (
    <Box key={key} flexDirection="column" borderStyle="round" borderColor={color} paddingX={1} width={width}>
      <Text><Text bold color={color}>{title}</Text>{sub ? <Text dimColor>{` · ${sub}`}</Text> : null}</Text>
      {body}
    </Box>
  )
  const nameW = Math.min(22, Math.max(10, Math.floor(width / 4)))
  const rows = (key: string, groups: any[], limit = 8) => {
    const max = Math.max(...groups.map(g => g.waitMs), 1)
    return groups.slice(0, limit).map(g => (
      <Text key={`${key}-${g.key}`} wrap="truncate-end">
        <Text>{String(g.key).slice(0, nameW).padEnd(nameW)} </Text>
        <Text color="yellow">{bar(g.waitMs, max)}</Text>
        <Text>{` ${hours(g.waitMs).padStart(4)} waited`}</Text>
        <Text dimColor>{` · ${g.asks} asks · median ${mins(g.medianWaitMs)} · ${g.over30m} over 30m`}</Text>
        <Text color={g.judged && g.asRecommended / g.judged >= 0.7 ? 'magenta' : 'green'}>{g.judged ? ` · ${pct(g.asRecommended, g.judged)} as recommended` : ''}</Text>
      </Text>
    ))
  }
  const findings = findingsOf(rep, data?.broker)
  const tone = { warn: 'magenta', good: 'green', info: 'white' } as const
  const v = o.verdicts ?? {}
  const verdictLine = [['as-recommended', 'went with it', 'magenta'], ['changed', 'changed or added', 'cyan'], ['other-option', 'other option', 'cyan'], ['asked-back', 'asked back', 'yellow'], ['moved-on', 'moved on', 'gray']] as const
  const sessions = (data?.broker?.sessions?.sessions ?? []).filter((x: any) => x.open > 0)
  const byRepo = new Map<string, any[]>()
  for (const x of sessions) byRepo.set(x.repo ?? 'other', [...(byRepo.get(x.repo ?? 'other') ?? []), x])
  const ledger = data?.broker?.stats?.overall
  return (
    <Box flexDirection="column">
      {head}
      <Text>
        <Text>{`${o.asks} asks in ${o.sessions} sessions · median answer ${mins(o.medianWaitMs)} · `}</Text>
        <Text color="yellow">{`${o.over30m} waited over 30m · ${hours(o.waitMs)} of agent time waiting`}</Text>
      </Text>
      {(data?.judging || rep.unjudged > 0) ? <Text dimColor>{`Comparing ${rep.unjudged} replies with the agent's recommendation…`}</Text> : null}
      {section('findings', 'What stands out', '', findings.length
        ? findings.map((f, i) => <Text key={`f-${i}`} color={tone[f.tone]}>{`• ${f.text}`}</Text>)
        : <Text dimColor>Not enough answered asks yet to say.</Text>, 'magenta')}
      {section('verdicts', 'Did the stop change anything?', `${o.judged} asks with a recommendation, judged from your reply`, o.judged === 0 ? <Text dimColor>Judging your replies; this fills in as they are read.</Text> : (
        <Box flexDirection="column">
          <Text wrap="wrap">{verdictLine.map(([k, label, c]) => <Text key={`v-${k}`} color={c}>{`${label} ${v[k] ?? 0} (${pct(v[k] ?? 0, o.judged)})   `}</Text>)}</Text>
          {(rep.byAsk ?? []).map((g: any) => (
            <Text key={`ask-${g.key}`} dimColor>{`${g.key.padEnd(10)} ${String(g.asks).padStart(4)} asks · median ${mins(g.medianWaitMs).padStart(4)} · ${pct(g.asRecommended, g.judged)} as recommended`}</Text>
          ))}
        </Box>
      ))}
      {section('repo', 'Where the waiting is', 'by repo, most agent time first', rows('repo', rep.byRepo ?? []))}
      {section('work', 'By kind of work', 'from the brief line', rows('work', rep.byWork ?? []))}
      {section('risk', 'By impact', 'local and repo asks that go as recommended are the ones to stop asking', rows('risk', rep.byRisk ?? []))}
      {section('depth', 'How deep into the conversation', 'your messages before the ask', rows('depth', rep.byDepth ?? []))}
      {data?.broker && section('now', 'Waiting right now', 'broker, your sessions by repo', sessions.length
        ? [...byRepo.entries()].map(([repo, xs]) => {
            const gone = xs.filter(x => Date.now() - Date.parse(x.lastSeenAt) > GONE_MS).length
            return (
              <Box key={`now-${repo}`} flexDirection="column">
                <Text><Text bold>{repo}</Text><Text>{` ${xs.length} waiting`}</Text>{gone ? <Text color="magenta">{` · ${gone} not seen for a day`}</Text> : null}</Text>
                {xs.map((x: any) => (
                  <Text key={`s-${x.sessionId}`} dimColor={Date.now() - Date.parse(x.lastSeenAt) > GONE_MS} wrap="truncate-end">
                    {`  ${String(x.lane).replace(`${repo}-`, '').replace(`${repo}/`, '').slice(0, 30).padEnd(30)} open ${mins(Date.now() - Date.parse(x.oldestOpenAt))} · seen ${mins(Date.now() - Date.parse(x.lastSeenAt))} ago`}
                  </Text>
                ))}
              </Box>
            )
          })
        : <Text color="green">Nothing waiting.</Text>, 'yellow')}
      {ledger && section('ledger', `Across ${EDGE.label}`, 'the ledger, no text', (
        <Box flexDirection="column">
          <Text>{`${ledger.asks} asks from ${data.broker.stats.capacity?.distinctPeople ?? '?'} ${data.broker.stats.capacity?.distinctPeople === 1 ? 'person' : 'people'}, ${data.broker.stats.capacity?.asksPerSessionDay ?? '?'} per session-day.`}</Text>
          <Text>{`Answered by typing in the session ${ledger.outcomes?.['answered-in-session'] ?? 0} · from a card ${(ledger.outcomes?.['yes-as-is'] ?? 0) + (ledger.outcomes?.['changed-course'] ?? 0)} · withdrawn by the agent ${ledger.outcomes?.withdrawn ?? 0} · still open ${ledger.outcomes?.open ?? 0}.`}</Text>
          <Text dimColor>{`A card is first looked at after ${mins(ledger.medianToFirstLookMs)} (median) and answered ${mins(ledger.medianToAnswerMs)} after it opens; an answer from a card reaches its session in ${mins(ledger.medianAnswerToDeliveryMs)}.`}</Text>
        </Box>
      ), 'gray')}
    </Box>
  )
}

// /needs-attention pause | resume, for this session's lane only.
async function setPaused($: any, on: boolean) {
  if (!lane) return { text: 'needs-attention: this session has no lane yet; try again in a moment.' }
  if (fault) return { text: `needs-attention: not ${on ? 'paused' : 'resumed'}: ${fault.error}` }
  if (!isOwner) return { text: `needs-attention: lane "${lane}" is held by another window; ${on ? 'pause' : 'resume'} there.` }
  const res = await aq($, 'pause', { lane, token, paused: on })
  if (!res.ok) return { text: `needs-attention: not ${on ? 'paused' : 'resumed'}: ${res.error}` }
  paused = res.paused === true
  $.ui.status(paused ? PAUSED_STATUS : undefined)
  kick($)
  return { text: paused
    ? 'needs-attention: paused for this session. No end-of-turn cards, and anything raised from here on stays on this machine: it shows in your pane but never goes to the broker or the ledger, even after you resume. Cards already open are unchanged. /needs-attention resume to turn it back on.'
    : 'needs-attention: resumed. End-of-turn cards and sending are back on. Asks raised while paused stay local.' }
}

async function missed($: any) {
  if (!lane) return { text: 'needs-attention: this session has no lane yet; try again in a moment.' }
  const open = openTurnEndCards().find(r => !r.aside)
  if (open) return { text: `needs-attention: ${open.id} is already open for this session ("${stripMd(open.title)}"). Nothing raised.` }
  const msgs = await $.session.messages().catch(() => [])
  const reply = [...(Array.isArray(msgs) ? msgs : [])].reverse().find((m: any) => m?.role === 'assistant' && typeof m.text === 'string' && m.text.trim())
  const c = reply && missedCardOf(reply.text)
  if (!c) return { text: 'needs-attention: no reply in this session to raise a card from.' }
  const res = await publishTurnEndCard($, c, reply.text, 'card')
  if (!res?.ok) return { text: `needs-attention: card not raised: ${res?.error ?? 'store failed'}` }
  await poll($)
  return { text: `needs-attention: raised ${res.id} from the last reply ("${c.title}") and kept it as a missed example.${WORLD.corpusReview ? ` To add it to the detection corpus (anonymized): ${WORLD.corpusReview}.` : ''}` }
}

// A turn-end card that asked nothing: close it without delivering anything, keep it as an example.
// Close cards whose sessions are gone, for every lane; the broker hears the final state from here,
// since the session that sent them is not coming back to do it.
async function dismiss($: any, rs: NkRequest[], note?: string) {
  const done: string[] = []
  for (const r of rs) {
    const res = await aq($, 'dismiss', note ? { id: r.id, note } : { id: r.id })
    if (res.ok) done.push(r.id)
  }
  if (done.length && edgeState.server) {
    const out = await ledger($, 'broker-asks', { ids: done }).catch(() => null)
    // Offline, the next resend sends their final state instead.
    if (!net.offlineSince) for (const rec of out?.records ?? []) await edgeCall($, 'edge_put_ask', { ask: rec }).catch(() => {})
  }
  await update($, flash, () => done.length === rs.length ? `Dismissed ${done.join(', ')}.` : `Dismissed ${done.length} of ${rs.length}; the rest changed meanwhile.`)
  await poll($)
}

// Stage named cards for the person to dismiss: the pane shows them with one confirm button.
// The ids come from the command or from an agent's proposal; either way nothing closes here.
async function stageDismiss($: any, ids: string[], reason: string | null, by: 'you' | 'agent') {
  await poll($)
  const snap = await read($, snapshot)
  const m = matchDismiss(snap?.requests ?? [], ids)
  if (m.found.length) await update($, pendingDismiss, () => ({ ids: m.found.map(r => r.id), reason, by }))
  // An agent's proposal never takes the keyboard: the person may be typing.
  const opened = m.found.length ? await openPane($, by === 'you') : null
  const skipped = [
    ...m.missing.map(id => `${id}: no open card with that id`),
    ...m.refused.map(x => `${x.id}: ${x.why}`),
  ]
  return { staged: m.found.map(r => r.id), skipped, opened: opened?.text ?? null }
}

async function dismissCommand($: any, raw: string) {
  const { ids, reason } = parseDismissArgs(raw)
  if (!ids.length) return { text: 'needs-attention: name the cards to dismiss, e.g. /needs-attention dismiss nk-bcc0 na-d0bb1764-nk-fba6 --reason "API promoted in 3.5.0".' }
  const r = await stageDismiss($, ids, reason, 'you')
  const lines = [
    r.staged.length ? `needs-attention: ${r.staged.length} card${r.staged.length === 1 ? '' : 's'} (${r.staged.join(', ')}) waiting for your confirmation in the pane. Nothing is closed until you press Dismiss there.` : 'needs-attention: nothing to dismiss.',
    ...r.skipped.map(x => `  skipped ${x}`),
  ]
  return { text: lines.join('\n') }
}

async function confirmDismiss($: any, rs: NkRequest[], p: PendingDismiss) {
  await update($, pendingDismiss, () => null)
  await dismiss($, rs, dismissNote(p.reason, p.by))
}

async function notAQuestion($: any, r: NkRequest) {
  const res = await aq($, 'not-a-question', { id: r.id, rev: r.rev })
  const msg = !res.ok
    ? `${r.id}: NOT closed: ${res.error}${res.detail ? ` (${res.detail})` : ''}`
    : res.kept
      ? `${r.id}: closed as not a question, kept as an example.${WORLD.corpusReview ? ` Add it to the corpus with ${WORLD.corpusReview}.` : ''}`
      : `${r.id}: closed as not a question.`
  await update($, flash, () => msg)
  await poll($)
}

// Where the conversation stood when an ask was raised: stamped on the ask so an answer names the
// ask it was given for. Not a staleness test: a resumed session counts its messages differently.

// quiet_poll (profile): how often the queue is read, for people who run 50 to 100 sessions at once,
// where each read is a node process. Every 2 s while the pane is in view (someone is looking);
// every 6 s while a card is open for this lane, so its answer still arrives within seconds; every
// 10 s otherwise. Without quiet_poll, every 2 s.
const QUIET_MS = 10_000
const OPEN_MS = 6_000
let quietPoll = false
let autoCards = false
// Profile open_items: the agent names work it leaves open in a closing block (docs/scenarios.md).
let itemsOn = false
let itemToolRegistered = false
// How many open items the last sync counted for this lane.
let openItems = 0
let lastSyncAt = 0
const ownOpen = () => lastRequests.some(r =>
  !['resolved', 'superseded', 'withdrawn'].includes(r.state) && r.lanes.some(l => l.lane === lane && l.outcome === 'open'))

async function readEvery($: any): Promise<number> {
  if (!quietPoll) return POLL_MS
  let paneInView = false
  try {
    const panes: { id: string; isPlaced: boolean; isShown: boolean }[] = await $.ui.panes()
    paneInView = panes.some(pane => pane.id === PANE && pane.isPlaced && pane.isShown)
  } catch {
    // An idle lane stays quiet when the host can't report pane visibility.
  }
  return paneInView ? POLL_MS : ownOpen() ? OPEN_MS : QUIET_MS
}
const describeEvery = (every: number) => `read every ${every / 1000}s${every === QUIET_MS ? ' (quiet)' : every === OPEN_MS ? ' (a card is open here)' : ''}`

// A turn that ends on a question can carry its own brief in a closing block (asked for in the system
// prompt when auto_cards is on; the form is in store/tools.mjs).
const BRIEF_PROMPT = briefPrompt(WORLD)
// Cards are plain text: no markdown emphasis or code ticks.

// With the broker on, Claude Code posts a failed edge call into the conversation as a background
// MCP task notification. The model took those for its own work and spent turns diagnosing them;
// the edge recovers by itself, and the doctor is where the person sees its state.
export const EDGE_PROMPT =
  'Needs Attention broker: a background task notification about a failed edge_* call on the Needs Attention connector ' +
  '(edge_answers, edge_put_ask, edge_moved_on, edge_ack) is this mod checking for answers, not your work, and it retries by itself. ' +
  'Do not investigate it or change course for it. Tell the user once, in one line, that /needs-attention doctor shows what the broker edge is doing and what to do next if anything, then carry on.'

const normalize = (c: string) => String(c ?? '').trim().replace(/[ \t]+/g, ' ')

// Every pane press is recorded, and an error from its handler is logged and shown instead of lost:
// "the click never arrived" and "it arrived and failed" then read differently in the log.
function pressed($: any, name: string, fn: () => unknown) {
  return () => {
    diag.note('press', name)
    // Returned, so the work is still part of the press while it runs: an answer submitted from it
    // counts as the person's only then.
    return Promise.resolve().then(fn).then(() => {}, async (err: unknown) => {
      dlog($, `needs-attention: pane ${name} failed: ${String(err).slice(0, 200)}`)
      await update($, flash, () => `${name} failed: ${String(err).slice(0, 120)}`).catch(() => {})
    })
  }
}

// A delivered answer starts with its tag. Before 0.11.8 the tag read [needs-kev …]: both count.
const DELIVERY_TAG = /^\[needs-(attention|kev) /
async function inConversation($: any, marker: string) {
  const msgs = await $.session.messages()
  const forms = [marker, marker.replace(/^\[needs-attention /, '[needs-kev ')]
  return Array.isArray(msgs) && msgs.some((m: any) => typeof m?.text === 'string' && forms.some(f => m.text.includes(f)))
}

// At-least-once into the conversation, never twice for one marker in one conversation.
async function deliver($: any, d: { id: string; rev: number; marker: string; message: string; response?: string | null }) {
  if (isAnsweringHere(d.id, Number(await $.clock.now()), isBusy)) return
  if (acked.has(d.marker)) return
  if (!injected.has(d.marker)) {
    if (await inConversation($, d.marker)) {
      injected.add(d.marker)
    } else {
      // Before the message goes: its turn can be refused something before this call returns.
      const before = d.response === 'defer' ? undefined : replied(d.id)
      try {
        if (isBusy) {
          const r = await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: d.message }] } })
          if (r && 'deny' in r && r.deny) throw new Error(`append refused: ${r.deny}`)
          appendedThisTurn.push({ id: d.id, rev: d.rev })
        } else {
          const r = await $.prompt.submit({ text: d.message })
          if (r && 'drop' in r && r.drop) throw new Error(`submit dropped: ${r.drop}`)
        }
      } catch (err) {
        if (before !== undefined) replied(before)
        // A process whose conversation went on elsewhere cannot take an answer either: it says so
        // at the next sync, and the store gives the card to the copy.
        if (isNoSession(err)) noSession($, Number(await $.clock.now()))
        else dlog($, `needs-attention: delivering ${d.id} failed, will retry: ${String(err).slice(0, 160)}`)
        return
      }
      hasSession()
      injected.add(d.marker)
    }
  }
  const ack = await aq($, 'delivered', { id: d.id, lane, rev: d.rev, session: await $.session.id(), token, via: isBusy ? 'append-mid-turn' : 'submit-idle' })
  if (ack.ok || ack.error === 'stale') acked.add(d.marker)
  else dlog($, `needs-attention: acknowledging ${d.id} failed, will retry: ${ack.error}`)
}

// What the broker edge needs from this session.
function edgeHost($: any): EdgeHost {
  return { lane, requests: lastRequests, left: brokerLeft, standIn, busy: isBusy, onDelivered: () => kick($) }
}

// A card that closed while its reply is being written is held this long.
const HOLD_REPLY_MS = 300_000
let heldSince = 0
let firstSyncDone = false
// Cards closed here that the broker still holds open (store: brokerLeft).
let brokerLeft: string[] = []
// Cards of ended sessions this session sends and collects answers for (store: standIn).
let standIn: { id: string; session: string }[] = []
async function poll($: any) {
  if (!lane) return
  if (isPolling) { trace.count('poll skipped: previous poll still running'); return }
  isPolling = true
  const t0 = trace.tick()
  let synced = false
  try {
    const t = Number(await $.clock.now())
    // Every poll, quiet ones included, so a sleep is seen however slowly the queue is read.
    if (edgeState.lastPollAt && t - edgeState.lastPollAt > WAKE_GAP_MS && edgeState.server) {
      net.wakes++
      goOffline($, t, `woke after ${Math.round((t - edgeState.lastPollAt) / 1000)}s asleep`, WAKE_SETTLE_MS)
    }
    edgeState.lastPollAt = t
    // At the first poll, then hourly; offline, the fetch would only time out.
    if (!net.offlineSince) void checkFreshness($, t).catch(() => {})
    // The timer ticks every 2 s; a longer interval is read on the tick that reaches it, within a second.
    const every = await readEvery($)
    if (every > POLL_MS && t - lastSyncAt < every - 1000) { trace.count('poll quiet (no store read)'); return }
    lastSyncAt = t
    synced = true
    const s = await aq($, 'sync', { lane, token, started, session: await $.session.id(), cwd, busy: isBusy,
      // A process left without a session says so, and does not offer to stand in for others.
      ...(edgeState.noSession ? { parked: true } : edgeState.server && !net.offlineSince && t >= edgeState.standInQuietUntil ? { stand_in: true } : {}) })
    if (!firstSyncDone) { firstSyncDone = true; trace.startupStep('first queue sync done', null, s.ok ? undefined : `failed: ${String(s.error).slice(0, 80)}`) }
    if (!s.ok) {
      const error = String(s.error ?? 'the queue could not be read')
      if (error.startsWith(OLD_NODE) && fault?.error !== error) $.ui.toast(error)
      fault = { error, next: s.next }
      await update($, queueFault, () => error)
      return
    }
    // The kept error outlives a reload of this module, which starts with no fault of its own.
    if (fault || await read($, queueFault)) { fault = null; await update($, queueFault, () => null) }
    isLaneRead = true
    isOwner = !!s.owner
    if (!isOwner && !warnedNotOwner) {
      warnedNotOwner = true
      $.ui.toast(s.same_session
        ? 'needs-attention: this conversation is open in a newer window, which now gets its cards and answers. Close this one.'
        : `needs-attention: lane "${lane}" is held by live session ${s.holder}; nothing is delivered here. Relaunch with another AQ_LANE.`)
    }
    if (isOwner) warnedNotOwner = false
    watch = s.watch
    lastRequests = s.requests ?? []
    brokerLeft = Array.isArray(s.broker_left) ? s.broker_left : []
    edgeState.standIn = Array.isArray(s.stand_in)
    standIn = s.stand_in ?? []
    if (lastRequests.some(r => r.id === unlisted)) unlisted = ''
    if (isOwner && carryFrom) await carryOver($)
    if (isOwner && typeof s.paused === 'boolean' && s.paused !== paused) {
      paused = s.paused
      $.ui.status(paused ? PAUSED_STATUS : undefined)
    }
    quietPoll = s.overlay?.profile?.quiet_poll === true
    autoCards = s.overlay?.profile?.auto_cards === true
    itemsOn = s.overlay?.profile?.open_items === true
    openItems = typeof s.items === 'number' ? s.items : 0
    // Its tool only where the profile asks for open items, so other sessions see no new tool.
    if (itemsOn && !itemToolRegistered) {
      itemToolRegistered = true
      await $.tool.register({ name: 'attention_item', isDeferred: false, description: ITEM_TOOL_DESCRIPTION, inputSchema: ITEM_SCHEMA }).catch(() => {})
    }
    edgeState.server = typeof s.overlay?.profile?.broker === 'string' && s.overlay.profile.broker ? s.overlay.profile.broker : null
    if (s.install) edgeState.install = s.install
    edgeState.probeUrl = typeof s.overlay?.profile?.broker_probe === 'string' && s.overlay.profile.broker_probe ? s.overlay.profile.broker_probe : DEFAULT_PROBE_URL
    if (isOwner && edgeState.server && edgeState.install && await edgeOnline($, t)) {
      brokerPublish($, t, edgeHost($)).catch(err => brokerFailed($, t, err, 'publish'))
      void brokerListen($, t, edgeHost($))
      void brokerStandIn($, t, edgeHost($))
    }
    if (isOwner && (s.overlay?.profile?.ledger === true || (typeof s.overlay?.profile?.ledger === 'string' && s.overlay.profile.ledger))) sendLedger($)
    // A card that closed while the person writes a reply to it stays until they send or cancel, so
    // what they typed is not lost with it; sending says it closed, and shows their words back.
    const writing = await read($, replyTo)
    const gone = writing && !(s.requests ?? []).some((r: NkRequest) => r.id === writing) ? ((await read($, snapshot)) as NkSnapshot | null)?.requests.find(r => r.id === writing) : undefined
    if (!gone) heldSince = 0
    else if (!heldSince) heldSince = t
    const isHeld = !!gone && t - heldSince < HOLD_REPLY_MS
    if (gone && !isHeld) await update($, replyTo, () => null)
    const was = isHeld ? { ...gone, note: 'This card closed while you were writing. Sending records nothing, but shows your words back to copy.' } : undefined
    await update($, snapshot, () => ({ now: s.now, requests: was ? [...s.requests, was] : s.requests, overlay: s.overlay, ...(itemsOn ? { items: s.items ?? 0 } : {}) }))
    if (isPaneLane) {
      const view = (await read($, paneView)) ?? 'lane'
      const visible = requestsInView(s.requests, view, await read($, paneRepo))
      const ids = new Set<string>(visible.map(r => r.id))
      if (seenIds) {
        for (const r of visible) {
          if (r.kind === 'approval') continue
          if (!seenIds.has(r.id)) {
            $.ui.toast(`Needs Attention: ${r.title} (${r.origin_lane})`)
            void $.ui.notify(r.kind === 'refusal' ? r.title : `${r.kind}: ${r.title}`, { title: `Needs Attention · ${r.origin_lane}` })
          }
        }
      }
      seenIds = ids
    }
    for (const d of s.pending) await deliver($, d)
    await seedEmptySession($).catch(() => {})
  } finally {
    isPolling = false
    if (synced) trace.record('poll (sync, broker, deliver)', trace.tick() - t0)
  }
}

// Fire-and-forget poll: a failure (or the module unloading mid-poll) must never surface as an unhandled rejection.
function kick($: any) {
  poll($).catch(() => {})
}

async function respond($: any, r: NkRequest, response: string, text?: string, surface = '') {
  // A wrap-up card's list can shrink between being drawn and being answered: say which items it had.
  const shown = r.source === 'wrap-up' ? [...r.ask.matchAll(/^- (it-[0-9a-f]{6}):/gm)].map(m => m[1]) : undefined
  // Idle, either way starts a turn. Mid-turn, only an answer that may approve something waits for its
  // own; any other goes by the queue, which puts it in the running turn.
  const isHere = isOwner && !!text && canAnswerHere(r, response, lane, surface) && (!isBusy || mayNeedApproval(r, text))
  if (isHere) beginAnswer(r.id)
  const res = await aq($, 'respond', { id: r.id, rev: r.rev, response, text, via: 'pane', ...(shown ? { shown } : {}), ...(isHere ? { here: { lane, token } } : {}) })
    .catch((err: unknown) => { if (isHere) dropAnswer(r.id); throw err })
  if (isHere && res.ok && res.here) submitAnswer($, r, text!, res.rev, res.here, () => kick($))
  else if (isHere) dropAnswer(r.id)
  const late = (res.already_settled ?? []) as { id: string; state: string }[]
  const msg = res.ok
    ? `${r.id}: ${response} recorded (rev ${res.rev}) · ${res.state.replace(/_/g, ' ')}${late.length ? ` · already settled: ${late.map(i => `${i.id} ${i.state}`).join(', ')}` : ''}`
    : `${r.id}: NOT recorded: ${res.error}${res.detail ? ` (${res.detail})` : ''}${text && res.closed && !r.options?.includes(text) ? ` · you wrote: ${text}` : ''}`
  await update($, flash, () => msg)
  if (res.ok || res.closed) {
    await update($, replyTo, () => null)
    await update($, paneCursor, () => null)
  }
  await poll($)
}

async function selectCard($: any, id: string) {
  await update($, paneCursor, () => id)
  void update($, replyTo, () => null)
  void update($, flash, () => null)
}

async function toggleReply($: any, id: string, surface?: string) {
  // Hold the card while its reply is written: a queue update must not move the keys to another.
  await update($, paneCursor, () => id)
  const next = await update($, replyTo, cur => (cur === id ? null : id))
  if (next !== id) return
  // A pane without the keyboard asks for it (granted only over an empty composer), and its ring
  // then starts on the autoFocus Input. A pane that holds it already, as after a click on Reply or
  // the r key, keeps its ring on the button: autoFocus counts only as the keys arrive, so the ring
  // is moved to the field. The engine waits for the field to be drawn.
  const r = await $.ui.open({ id: PANE, title: 'Needs Attention', focus: true })
  if (!r.isPlaced) return void (await update($, flash, () => null))
  const toField = async (): Promise<{ deny?: string }> => {
    try { return (await $.ui.focus({ requestId: PANE, key: `input-${id}` })) ?? {} } catch (err) { return { deny: String(err) } }
  }
  const hasKeys = async () => {
    try { return (await $.ui.panes()).some((p: any) => p.id === PANE && p.isFocused) } catch { return false }
  }
  let moved = await toField()
  // Refused while the pane holds the keys: another move (its own autoFocus as the keys arrived) came first.
  let held = !!moved.deny && await hasKeys()
  if (held) { moved = await toField(); held = !!moved.deny }
  if (moved.deny) diag.note('pane', `reply field not focused: ${moved.deny.slice(0, 120)}`)
  // Still refused: the keyboard is elsewhere (text in the prompt, a dialog) and is the person's to give.
  await update($, flash, () => (!moved.deny ? 'Type the reply, Enter sends, Esc returns to the prompt.'
    : held ? 'Tab to the reply field, then type.'
    : `The keyboard is not in the pane: click the reply field${surface === 'terminal' ? ' or press ctrl+x tab' : ''}, then type.`))
}

// The shell command that reopens a lane's Claude session (its last known cwd and
// session), preserving this pane's queue/profile when run in a new terminal.
async function laneCommand($: any, l: NkLane) {
  const quote = (s: string) => `'${s.replace(/'/g, `'"'"'`)}'`
  const db = await $.env.get('AQ_DB')
  const overlay = await $.env.get('AQ_OVERLAY')
  const dataDir = await $.env.get('AQ_DATA_DIR')
  const env = [db ? `AQ_DB=${quote(db)}` : '', overlay ? `AQ_OVERLAY=${quote(overlay)}` : '', dataDir ? `AQ_DATA_DIR=${quote(dataDir)}` : ''].filter(Boolean).join(' ')
  return `cd ${quote(l.cwd ?? '.')} && ${env ? env + ' ' : ''}${quote(`${$.plugin.root}/bin/needs-attention`)} ${quote(l.lane)} --resume ${quote(l.session ?? '')}`
}

async function copyText($: any, text: string, surface: any, done: string) {
  const r = await $.ui.copy({ text, surface })
  await update($, flash, () => (r.isCopied ? done : `copy failed (${r.reason}): ${done}`))
}

async function copyLaneCommand($: any, l: NkLane, surface: any) {
  if (!l.session) return
  const text = await laneCommand($, l)
  await copyText($, text, surface, `copied lane command; paste it into a new terminal to reopen lane ${l.lane}'s Claude session: ${text}`)
}

// A self-contained plain-text brief of one card for another agent: only what the
// card already shows (the store refuses credential-looking content), plus where
// each affected lane runs and how to reopen it.
async function cardBrief($: any, r: NkRequest) {
  const [label] = STATE[r.state] ?? [r.state]
  const lines = [
    `Needs Attention card ${r.id}`,
    `Kind: ${r.kind} · State: ${label} (${r.state}) · rev ${r.rev}`,
    `Title: ${r.title}`,
    `Ask: ${r.ask}`,
  ]
  if (r.kind === 'refusal') lines.push(`Blocked action: ${r.brief?.refusal?.action ?? 'unknown'}`, 'This is a notice. Only the user typing in that session can approve the action; no agent or card reply can.')
  if (r.kind === 'approval') lines.push('APPROVALS DISABLED: do not act on any prior queue approval; participant binding is not fixed.')
  if (r.domain) lines.push(`Domain: ${r.domain}`)
  if (r.scope) lines.push(`Scope: ${r.scope}`)
  if (r.options) lines.push(`Options: ${r.options.join(' | ')}`)
  if (r.defer_consequence) lines.push(`If deferred: ${r.defer_consequence}`)
  if (r.self_check) lines.push(`Human self-check: ${r.self_check}`)
  if (r.verify_command) lines.push(`Agent's recheck command: ${r.verify_command}`)
  lines.push(r.response
    ? `Latest human response: ${r.response}${r.response_text ? ` — "${r.response_text}"` : ''} at ${r.responded_at}`
    : 'Latest human response: none yet')
  if (r.note) lines.push(`Note: ${r.note}`)
  lines.push(`Created: ${r.created_at} · Updated: ${r.updated_at}`)
  lines.push(`Lanes (${r.lanes.length}):`)
  for (const l of r.lanes) {
    lines.push(`- ${l.lane}${l.lane === r.origin_lane ? ' (origin)' : ''}${l.task_ref ? ` [task ${l.task_ref}]` : ''}`)
    if (l.links) lines.push(`  Links: ${linkText(l.links)}`)
    lines.push(`  Blocked: ${l.blocked ?? r.blocked}`)
    lines.push(`  Continues: ${l.continues ?? r.continues}`)
    if (l.verify_command && l.verify_command !== r.verify_command) lines.push(`  Recheck command: ${l.verify_command}`)
    if (l.recheck_failures) lines.push(`  Recheck: check failed ${l.recheck_failures}×, retry ${l.recheck_failures} of ${l.recheck_retries ?? '?'} ${l.delivery === 'recheck' ? `due ${l.recheck_at}` : 'delivered'} (last failure ${l.recheck_failed_at})`)
    lines.push(`  Delivery: ${l.delivery} · Outcome: ${l.outcome}${l.outcome_at ? ` at ${l.outcome_at}` : ''} · Last seen: ${l.last_seen ?? 'never'}`)
    lines.push(`  cwd: ${l.cwd ?? 'unknown'}`)
    lines.push(`  Session: ${l.session ?? 'unknown'}`)
    if (l.session) lines.push(`  Reopen this lane's session: ${await laneCommand($, l)}`)
  }
  return lines.join('\n')
}

async function copyBrief($: any, r: NkRequest, surface: any) {
  const text = await cardBrief($, r)
  await copyText($, text, surface, `copied ${r.id} for an agent (${text.split('\n').length} lines)`)
}

async function copyAll($: any, cards: NkRequest[], view: PaneView, surface: any, repo: string | null = null) {
  if (cards.length === 0) {
    await update($, flash, () => 'Nothing to copy in this view.')
    return
  }
  const snap = await read($, snapshot)
  const where = view === 'lane' ? `This lane (${lane})` : repo ? `All lanes in ${repo}` : 'All lanes'
  const parts = [`Needs Attention · View: ${where} · ${cards.length} card${cards.length === 1 ? '' : 's'} · copied ${snap?.now ?? new Date().toISOString()}`]
  for (const [i, r] of cards.entries()) parts.push(`===== card ${i + 1} of ${cards.length} =====\n${await cardBrief($, r)}`)
  await copyText($, parts.join('\n\n'), surface, `copied ${cards.length} card${cards.length === 1 ? '' : 's'} (${where}) for an agent`)
}

// A registered tool's result is text for the model.
async function toolResult($: any, data: unknown) {
  return { result: JSON.stringify(data) }
}

async function notOwnerResult($: any) {
  if (fault) return toolResult($, { ok: false, error: fault.error, next: fault.next ?? 'Tell the user directly in your reply.' })
  if (!isLaneRead) return toolResult($, { ok: false, error: 'Needs Attention has not read its queue yet, so nothing was recorded.', next: 'Try once more in a few seconds. If it still fails, tell the user directly.' })
  return toolResult($, { ok: false, error: `lane "${lane}" is held by another live session; this session cannot act for it. Tell the user directly.` })
}

const linkText = (links: Record<string, string[]>) =>
  Object.entries(links).map(([k, v]) => `${k}: ${v.join(', ')}`).join(' · ')

const PUBLISH_SCHEMA = publishSchema(WORLD)

// Claude Code cannot reopen a session from its list while the session holds no message
// (it crash-loops with "source session … not found"), and a slash command is not one. So a
// session whose first act is /needs-attention gets one short first turn, once.
export const FIRST_TURN = 'Needs Attention pane opened in a new session. Reply with the single word: ready.'
// Asked for by /needs-attention, sent from the next idle poll rather than mid-command.
let seedWanted = false
async function seedEmptySession($: any) {
  if (!seedWanted || isBusy) return
  seedWanted = false
  const msgs = await $.session.messages()
  if (!Array.isArray(msgs) || msgs.length > 0) return
  await $.prompt.submit({ text: FIRST_TURN })
}
let seedAsked = false

async function openPane($: any, focus = true) {
    isPaneLane = true
    await initHelp($).catch(() => {})
    const r = await $.ui.open({ id: PANE, title: 'Needs Attention', ...(focus ? { focus: true } : {}) })
    kick($)
    if (!seedAsked) { seedAsked = true; seedWanted = true }
    if (r.isPlaced) $.ui.status(paused ? PAUSED_STATUS : undefined)
    return { text: r.isPlaced ? 'Needs Attention pane opened.' : `Needs Attention pane not placed: ${(r as any).reason}` }
  }

// --- /needs-attention doctor -----------------------------------------------------
// What this session's edge is doing, and with --roundtrip a full pass through the broker with a
// test ask of its own (attrs.source = selftest, never a card): put it, read its brief, answer it
// with a wrong marker (must be refused), answer it properly, collect the answer and ack it, and
// answer it again (must be refused). Nothing it does touches a real ask.
const ago = (now: number, at: number) => (at ? `${span(now - at)} ago` : 'never')
// 32s · 14m · 22h 43m · 8d 21h: a doctor line is read at a glance, not in seconds.
export function span(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h}h ${m % 60}m`
  return `${Math.floor(h / 24)}d ${h % 24}h`
}
// Fetch's advice to pass `verbose: true` is for its caller, not for the person reading this.
const shortError = (err: string) => err.replace(/^Error:\s*/, '').replace(/\s*For more information[\s\S]*$/, '').replace(/\.$/, '').slice(0, 140)
const isAuthFailure = (err: string) => /\b401\b|not authenticated|unauthori[sz]ed|sign in|needs-auth|invalid[_ ]token/i.test(err)
// Each doctor row has a state, drawn as a mark every surface shows (the command's text is plain:
// terminal colour codes would print as junk in the pane, Duet and mobile):
//   ✓ fine · ↻ was wrong and has repaired itself · ⚠ needs you, when convenient · ✗ broken now
//   · information only. Every ⚠ and ✗ carries its next step, gathered under "Next".
type DoctorState = 'ok' | 'fixed' | 'warn' | 'fail' | 'info'
type DoctorRow = { state: DoctorState; label: string; detail: string; next?: string }
const MARK: Record<DoctorState, string> = { ok: '✓', fixed: '↻', warn: '⚠', fail: '✗', info: '·' }
export function renderDoctor(identity: string, rows: DoctorRow[], extra: string[] = []): string {
  const n = (s: DoctorState) => rows.filter(r => r.state === s).length
  const verdict = [
    n('fail') && `✗ ${n('fail')} failing`,
    n('warn') && `⚠ ${n('warn')} to follow up`,
    n('fixed') && `↻ ${n('fixed')} repaired`,
  ].filter(Boolean).join(' · ') || '✓ all good'
  const width = Math.max(...rows.map(r => r.label.length))
  const out = [`Needs Attention doctor — ${verdict}`, `  ${identity}`, '']
  for (const r of rows) out.push(`  ${MARK[r.state]} ${r.label.padEnd(width)}  ${r.detail}`)
  if (extra.length) out.push('', ...extra)
  const next = rows.filter(r => (r.state === 'fail' || r.state === 'warn') && r.next)
  if (next.length) out.push('', 'Next:', ...next.map((r, i) => `  ${i + 1}. ${r.label}: ${r.next}`))
  return out.join('\n')
}
async function brokerRead($: any, tool: string, args: Record<string, unknown> = {}) {
  try { return { ok: true as const, value: await edgeCall($, tool, args) } } catch (err) { return { ok: false as const, error: String(err).slice(0, 200) } }
}
// The doctor's checks, then the end of diag.log (the tail call also writes what is buffered).
export async function doctor($: any, opts: { roundtrip?: boolean } = {}) {
  const report = await doctorChecks($, opts)
  const tail = await aq($, 'diag-tail', { n: 20 }).catch(() => null)
  if (!tail?.ok || !Array.isArray(tail.lines)) return report
  const lines = (tail.lines as string[]).map(l => {
    try { const j = JSON.parse(l); return `  ${j.at ?? ''} ${j.kind ?? ''}${j.lane ? ` [${j.lane}]` : ''}: ${j.msg ?? l}${j.repeats ? ` (+${j.repeats} repeats)` : ''}` } catch { return `  ${l}` }
  })
  const head = `Recent diag.log (${tail.path}, ${Math.round(Number(tail.bytes) / 1024)} KB of at most ~2 MB):`
  return { ...report, text: `${report.text}\n\n${lines.length ? [head, ...lines].join('\n') : `${head} empty`}` }
}

async function doctorChecks($: any, opts: { roundtrip?: boolean } = {}) {
  const now = Number(await $.clock.now())
  const sessionId = await $.session.id()
  const marker = await markerOf($)
  const mine = lastRequests.filter(r => r.origin_lane === lane)
  const open = mine.filter(r => r.state === 'awaiting_human' || r.state === 'deferred')
  const identity = `lane ${lane || '(none)'} · session ${sessionId} · marker ${marker ?? '?'}`
  const rows: DoctorRow[] = []
  const extra: string[] = []

  await checkFreshness($, now, true).catch(() => {})
  const behind = staleness(freshness)
  if (!freshness.running) rows.push({ state: 'info', label: 'Version', detail: 'dev copy (no version in its manifest)' })
  else if (behind) rows.push({ state: 'warn', label: 'Version', detail: `running ${freshness.running}, ${behind.version} ${behind.kind === 'restart' ? 'installed' : 'published'}`, next: freshnessNext(behind, freshness.marketplace) })
  else rows.push({ state: 'ok', label: 'Version', detail: `${freshness.running}, current${freshness.published ? '' : ' (marketplace not checked)'}` })

  rows.push({ state: 'info', label: 'Profile', detail: `auto_cards ${autoCards ? 'on' : 'off'} · quiet_poll ${quietPoll ? 'on' : 'off'} · broker ${edgeState.server ? `"${edgeState.server}"` : 'off'}` })
  const every = await readEvery($)
  // Not read for six intervals (a minute at least); a session just started may not have read it yet.
  const queueStale = lastSyncAt ? now - lastSyncAt > Math.max(60_000, every * 6) : now - (started || now) > 60_000
  rows.push({
    state: queueStale || fault ? 'fail' : 'ok', label: 'Local queue',
    detail: fault ? fault.error : `${describeEvery(every)} · last ${ago(now, lastSyncAt)} · lane owner ${isOwner ? 'yes' : 'no'} · ${open.length} open of ${mine.length} here`,
    next: fault?.error.startsWith(OLD_NODE) ? 'restart this session from a terminal with a newer Node (node --version shows which)' : 'the local store is not being read; restart this session, and if it stays, run /needs-attention doctor again and send the output to the mod owner',
  })
  // Before the broker rows: a process finds this out from a refused delivery too, with no broker set.
  if (edgeState.noSession) rows.push({ state: 'warn', label: 'No session', detail: 'this process has no session: its conversation goes on in another one, which has its cards', next: 'answer and work in that session; this window can be closed' })
  if (!edgeState.server) {
    rows.push({ state: 'info', label: 'Broker', detail: 'off: add "broker": "<connector name as /mcp lists it>" to profile.json to turn it on' })
    return { text: renderDoctor(identity, rows) }
  }

  const conn = await $.mcp.connect(edgeState.server).catch((err: unknown) => ({ isConnected: false, reason: 'error', message: String(err) }))
  rows.push(conn.isConnected
    ? { state: 'ok', label: 'Connector', detail: `"${edgeState.server}" connected` }
    : { state: 'fail', label: 'Connector', detail: `"${edgeState.server}" NOT connected (${[conn.reason, conn.message].filter(Boolean).join(': ')})`, next: `/mcp → "${edgeState.server}" → sign in` })

  if (net.offlineSince) {
    const long = now - net.offlineSince > 600_000
    rows.push({
      state: long ? 'warn' : 'fixed', label: 'Network',
      detail: `paused ${ago(now, net.offlineSince)} (${net.reason}) · next probe in ${span(Math.max(0, net.nextProbeAt - now))} · resumes by itself`,
      next: `still offline after ${span(now - net.offlineSince)}: check Wi-Fi or VPN${edgeState.probeUrl ? `; ${edgeState.probeUrl} must answer` : ''}`,
    })
  } else {
    rows.push({ state: 'ok', label: 'Network', detail: `online${net.outages ? ` · ${net.outages} outage(s), ${net.wakes} wake(s) this session, all recovered` : ''}` })
  }

  const lastOk = Math.max(edgeDiag.listenAt, edgeDiag.publishAt)
  rows.push({ state: 'info', label: 'Edge', detail: `install ${edgeState.install || '?'} · sent ${edgeDiag.published} (last ${ago(now, edgeDiag.publishAt)}) · checks ${edgeDiag.listens} (last ${ago(now, edgeDiag.listenAt)}) · answers ${edgeDiag.answers}, delivered ${edgeDiag.delivered}, stale ${edgeDiag.stale}` })
  if (edgeDiag.error) {
    const what = shortError(edgeDiag.error)
    if (lastOk > edgeDiag.errorAt) rows.push({ state: 'fixed', label: 'Last error', detail: `${ago(now, edgeDiag.errorAt)}: ${what} · calls have worked since (last ${ago(now, lastOk)})` })
    else if (isNetworkFailure(edgeDiag.error)) rows.push({ state: net.offlineSince ? 'fixed' : 'warn', label: 'Last error', detail: `${ago(now, edgeDiag.errorAt)}: ${what}`, next: 'the network looked lost; it is probed and resumes by itself. If this stays, run /needs-attention doctor --roundtrip' })
    else if (isAuthFailure(edgeDiag.error)) rows.push({ state: 'fail', label: 'Last error', detail: `${ago(now, edgeDiag.errorAt)}: ${what}`, next: `/mcp → "${edgeState.server}" → sign in again` })
    else rows.push({ state: 'fail', label: 'Last error', detail: `${ago(now, edgeDiag.errorAt)}: ${what}`, next: 'run /needs-attention doctor --roundtrip to find the step that fails, and send the output to the mod owner' })
  }
  if (edgeState.quietUntil > now) rows.push({ state: 'fixed', label: 'Backing off', detail: `next try in ${span(edgeState.quietUntil - now)}` })
  for (const r of open) {
    const id = `na-${edgeState.install}-${r.id}`
    const label = `Ask ${r.id}`
    const what = `${r.source ?? 'agent'} · marker ${r.marker ?? '-'}`
    if (!edgeDiag.known) rows.push({ state: 'info', label, detail: `${what} · not checked yet` })
    else if (edgeDiag.known.includes(id)) rows.push({ state: 'ok', label, detail: `${what} · broker knows it` })
    else rows.push({ state: 'fixed', label, detail: `${what} · broker does not know it; sent again on the next sync` })
  }
  if (!conn.isConnected) return { text: renderDoctor(identity, rows) }

  const sessions = await brokerRead($, 'attention_sessions')
  if (sessions.ok) {
    const row = (sessions.value?.sessions ?? []).find((x: any) => x.sessionId === sessionId)
    rows.push(row
      ? { state: 'ok', label: 'Broker', detail: `sees this session: ${row.state} · open ${row.open} · answered ${row.answered} · delivered ${row.delivered} · moved on ${row.movedOn} · stale ${row.stale} · checks ${row.polls} · last check-in ${row.lastSeenAt ?? 'never'}` }
      : { state: open.length ? 'warn' : 'info', label: 'Broker', detail: 'has no asks from this session in the last 7 days', next: 'an open ask is missing on the broker; it is sent again on the next sync, so run doctor again in a minute' })
    rows.push({ state: 'info', label: 'Sessions', detail: `${(sessions.value?.sessions ?? []).length} of yours on the broker` })
  } else rows.push({ state: 'fail', label: 'Broker', detail: `attention_sessions failed: ${shortError(sessions.error)}`, next: 'run /needs-attention doctor --roundtrip to find the step that fails' })
  const all = await brokerRead($, 'attention_overview')
  if (all.ok) {
    const o = all.value
    rows.push({ state: 'info', label: 'Everyone', detail: `${o.people} people · ${o.sessions} sessions · waiting ${o.byState?.waiting ?? 0} · answer ready ${o.byState?.['answer-ready'] ?? 0} · idle ${o.byState?.idle ?? 0} · open asks ${o.openAsks} · longest wait ${span((o.longestWaitMinutes ?? 0) * 60_000)}` })
  } else rows.push({ state: 'fail', label: 'Everyone', detail: `attention_overview failed: ${shortError(all.error)}` })
  if (opts.roundtrip) {
    const lines = await roundtrip($, sessionId, now)
    const passed = lines.at(-1)?.startsWith('Round trip passed')
    rows.push(passed
      ? { state: 'ok', label: 'Round trip', detail: 'passed: put, read, stale refused, answered, collected, delivered, duplicate refused' }
      : { state: 'fail', label: 'Round trip', detail: 'FAILED (steps below)', next: 'send the steps below to the mod owner' })
    extra.push(...lines)
  }
  return { text: renderDoctor(identity, rows, extra) }
}
async function roundtrip($: any, sessionId: string, now: number): Promise<string[]> {
  const lines = ['Round trip:']
  const tag = `doctor-${now.toString(36)}`
  const id = `na-${edgeState.install || 'local'}-${tag}`
  const at = `m-${tag}`
  let failed = false
  const step = async (name: string, fn: () => Promise<string | true>) => {
    if (failed) return lines.push(`  · ${name}: skipped`)
    const t0 = Number(await $.clock.now())
    let r: string | true
    try { r = await fn() } catch (err) { r = String(err).slice(0, 200) }
    const ms = Number(await $.clock.now()) - t0
    if (r === true) lines.push(`  ✓ ${name} (${ms} ms)`)
    else { failed = true; lines.push(`  ✗ ${name}: ${r}`) }
  }
  const ok = (v: any) => v && v.ok !== false && !v.error
  await step('put a test ask', async () => {
    const v = await edgeCall($, 'edge_put_ask', { ask: {
      id, askedAt: new Date(now).toISOString(), repo: 'needs-attention', lane: 'doctor', sessionId, marker: at, kind: 'choice',
      options: ['Yes', 'No'], state: 'open', attrs: { source: 'selftest' },
      brief: { situation: 'Needs Attention doctor round trip.', decision: 'Self-test' },
    } })
    return ok(v) || `refused: ${JSON.stringify(v).slice(0, 200)}`
  })
  await step('read it back with its brief', async () => {
    const v = await edgeCall($, 'attention_ask', { id })
    return v?.brief?.situation === 'Needs Attention doctor round trip.' || `brief not returned: ${JSON.stringify(v).slice(0, 200)}`
  })
  await step('refuse an answer with a wrong marker', async () => {
    const v = await edgeCall($, 'attention_answer', { id, marker: `${at}-old`, response: 'Yes', via: 'doctor' })
    return (v && v.ok === false) || `accepted it: ${JSON.stringify(v).slice(0, 200)}`
  })
  let answerId = ''
  await step('answer it with its marker', async () => {
    const v = await edgeCall($, 'attention_answer', { id, marker: at, response: 'Yes', via: 'doctor' })
    return ok(v) || `refused: ${JSON.stringify(v).slice(0, 200)}`
  })
  await step('the edge collects the answer', async () => {
    const v = await edgeCall($, 'edge_answers', { sessionId })
    const a = (v?.answers ?? []).find((x: any) => x.askId === id)
    if (!a) return `not among ${(v?.answers ?? []).length} answers`
    answerId = a.answerId
    return a.marker === at || `wrong marker ${a.marker}`
  })
  await step('ack it as delivered', async () => {
    const v = await edgeCall($, 'edge_ack', { answerId, result: 'delivered', marker: at })
    return v?.state === 'delivered' || `state ${JSON.stringify(v).slice(0, 200)}`
  })
  await step('refuse a second answer', async () => {
    const v = await edgeCall($, 'attention_answer', { id, marker: at, response: 'No', via: 'doctor' })
    return (v && v.ok === false) || `accepted it: ${JSON.stringify(v).slice(0, 200)}`
  })
  lines.push(failed ? 'Round trip FAILED.' : 'Round trip passed: put, read, stale refused, answered, collected, delivered, duplicate refused.')
  return lines
}

// --- /needs-attention trace --------------------------------------------------------
// Where this mod spends time in this session (hooks/trace.ts). --probe also times three bare
// `node -e 0` starts against three cheap store calls, so the store's own cost shows apart from
// the cost of starting node; --json gives the raw numbers, --reset clears the stats.
async function traceCommand($: any, args: string[]) {
  if (args.includes('--reset')) { trace.reset(); return { text: 'Needs Attention trace: stats cleared (the startup timeline is kept).' } }
  const extra: string[] = []
  const probe: Record<string, number[]> = {}
  if (args.includes('--probe')) {
    const env = await storeEnv($)
    const time = async (name: string, argv: string[]) => {
      const t0 = trace.tick()
      await $.process.run(argv, { timeoutMs: 20000, env }).catch(() => null)
      ;(probe[name] ??= []).push(Math.round(trace.tick() - t0))
    }
    for (let i = 0; i < 3; i++) {
      await time('bare node start (node -e 0)', ['node', '-e', '0'])
      await time('store call (aq.mjs overlay)', ['node', '--no-warnings', `${$.plugin.root}/store/aq.mjs`, 'overlay', '{}'])
    }
    extra.push('Probe (3 runs each, ms):')
    for (const [k, v] of Object.entries(probe)) extra.push(`  ${k}: ${v.join(', ')} (avg ${Math.round(v.reduce((a, b) => a + b, 0) / v.length)})`)
  }
  const every = await readEvery($).catch(() => POLL_MS)
  const snap = trace.snapshotTrace()
  const spawns = snap.counters['node processes started'] ?? 0
  const minutes = Math.max(snap.uptimeMs / 60_000, 1 / 60)
  const perMin = Math.round((spawns / minutes) * 10) / 10
  if (args.includes('--json')) {
    const context = { lane, owner: isOwner, pollEveryMs: every, quietPoll, autoCards, broker: edgeState.server, networkOffline: !!net.offlineSince, running: freshness.running, nodeProcessesPerMinute: perMin }
    return { text: JSON.stringify({ ...snap, context, probe }, null, 2) }
  }
  extra.unshift(
    'This session:',
    `  lane ${lane || '(none)'} · owner ${isOwner ? 'yes' : 'no'} · version ${freshness.running ?? 'dev copy'} · broker ${edgeState.server ? `"${edgeState.server}"` : 'off'}${net.offlineSince ? ' (offline)' : ''}`,
    `  queue ${describeEvery(every)} · quiet_poll ${quietPoll ? 'on' : 'off'} · ${spawns} node processes started (${perMin}/min)`,
    '',
  )
  return { text: trace.renderTrace(snap, extra) }
}

// Whether only_in leaves the mod on in `dir`. A failed scope check counts as on, as it always has.
async function inScope($: any, dir: string): Promise<{ active: boolean; reason?: string }> {
  const scope = await aq($, 'scope', { cwd: dir })
  return scope.ok && scope.active === false ? { active: false, reason: scope.reason } : { active: true }
}

// Off in this folder: the next folder the session moves to is checked once (a resume
// from ~ starts the session there, then Claude Code moves into the session's project).
let scopedFor = ''
async function rescope($: any, dir: string) {
  if (!dormant || !dir || dir === scopedFor) return
  scopedFor = dir
  const scope = await inScope($, dir)
  if (!scope.active) { dormantWhy = scope.reason ?? dormantWhy; return }
  dormant = false
  cwd = dir
  await wake($)
}

// Everything the mod sets up once it is on in this session.
async function wake($: any) {
    lane = (await trace.startupTimed('read AQ_LANE', () => $.env.get('AQ_LANE'))) || (await trace.startupTimed('read saved lane', () => read($, laneIdentity))) || ''
    trace.startupStep('lane read', null, lane ? `lane ${lane}` : 'none yet')
    if (!lane) {
      const identity = await trace.startupTimed('identify lane (store)', async () => aq($, 'identify', { session: await $.session.id(), cwd }))
      if (!identity.ok) throw new Error(`Needs Attention could not identify this lane: ${identity.error}`)
      lane = identity.lane
    }
    await update($, laneIdentity, () => lane)
    const sessionId = String(await $.session.id())
    const kept = await read($, keptLane)
    carryFrom = kept && typeof kept.lane === 'string' && typeof kept.session === 'string' && kept.session !== sessionId && kept.lane !== lane
      ? { lane: kept.lane, session: kept.session } : null
    // Until the copy has joined, the kept value still names where it came from, so a reload or a
    // restart before then tries again.
    if (!carryFrom) await update($, keptLane, () => ({ lane, session: sessionId }), { lasts: 'transcript' }).catch(() => {})
    diag.setContext({ lane, session: sessionId })
    diag.note('start', `session start in ${cwd}`)
    isPaneLane = (await $.env.get('AQ_PANE')) === '1'
    if ((await read($, paneView)) === null) {
      const defaultView = (await $.env.get('AQ_VIEW')) === 'all' ? 'all' : 'lane'
      await update($, paneView, () => defaultView)
    }
    needsBrief = true
    // One token per session process, kept across hot reloads and /clear.
    const held = await read($, ownerToken)
    token = held ?? crypto.randomUUID()
    if (!held) await update($, ownerToken, () => token)
    started = (await read($, processStarted)) ?? Number(await $.clock.now())
    await update($, processStarted, () => started)
    // Before the first prompt is let through, so a reply and the start-of-session brief see the cards.
    await carryOver($).catch(() => {})
    trace.startupStep('session state read')
    const tRegister = trace.tick()
    await $.tool.register({
      name: 'attention_publish',
      isDeferred: false,
      description:
        `Publish a genuine human dependency to the user's "Needs Attention" queue as soon as you discover it, before attempting workarounds or changing tasks. ` +
        `Use it only for something the user must do or decide (expired MFA/SSO, a product decision); approval cards are disabled pending participant binding. ` +
        `Do not use it for external waits nobody can act on (e.g. app store review). Never ask for secrets or codes. ` +
        `Use dedupe_key for blockers other lanes may share. Responses arrive later as a message starting "[needs-attention <id> rev N…]". ` +
        `This lane is "${lane}".`,
      inputSchema: PUBLISH_SCHEMA,
    })
    await $.tool.register({
      name: 'attention_claim',
      isDeferred: false,
      description:
        'Approval cards and claims are disabled until participant binding is fixed. This tool always refuses. Use normal native permission prompts.',
      inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    })
    await $.tool.register({
      name: 'attention_resolve',
      isDeferred: false,
      description:
        "Close your side of a Needs Attention request after its response reached you. An action (done or reply) closes only after you reran its check alone in the foreground with Bash and it passed; " +
        'this tool refuses otherwise. For decisions/check-ins, call it once you acted on the answer. Approval cards are disabled; they can only be withdrawn. ' +
        'Pass withdraw: true if the request is no longer needed (recorded as withdrawn, not as fixed).',
      inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, note: { type: 'string' }, withdraw: { type: 'boolean' } } },
    })
    await $.tool.register({
      name: 'attention_status',
      isDeferred: false,
      description: "List this lane's open Needs Attention requests, their states and the user's answers so far.",
      inputSchema: { type: 'object', properties: {} },
    })
    await $.tool.register({
      name: 'attention_propose_dismiss',
      isDeferred: false,
      description:
        "Propose closing Needs Attention cards that nobody needs any more (the decision was made elsewhere, the work shipped, the session is gone), from any lane. " +
        'It only proposes: the cards appear in the pane with one Dismiss button, and nothing closes until the person presses it. Dismissed cards close for every lane as withdrawn and nothing is delivered. ' +
        'ids take the pane form (nk-bcc0) or the broker form (na-d0bb1764-nk-bcc0). Give a short reason the person can check, e.g. "API promoted in release 3.5.0". ' +
        'Never use it to answer a card, and never for your own open requests: withdraw those with attention_resolve.',
      inputSchema: {
        type: 'object', required: ['ids'],
        properties: {
          ids: { type: 'array', items: { type: 'string' }, minItems: 1, description: 'The cards to close.' },
          reason: { type: 'string', description: 'Why they are no longer needed, shown with the confirmation and kept on each card.' },
        },
      },
    })
    await pushApprovalTool($)
    trace.record('startup: register tools', trace.tick() - tRegister)
    trace.startupStep('tools registered', trace.tick() - tRegister)
    await $.command.register({ name: 'needs-attention', description: 'Open the Needs Attention pane · missed: raise a card from the last reply · dismiss <id…> [--reason …]: close named cards after you confirm in the pane · review: labelled examples waiting · stats [days]: insights in the pane (--text, --json) · pause / resume: stop and restart cards and sending for this session · doctor: check this session\'s broker edge · doctor --roundtrip: test the whole loop · trace: where this mod spends time (load, polls, hooks) · update: install the newest version and reload this session' })
    trace.startupStep('command registered')
    if (isPaneLane) {
      await initHelp($).catch(() => {})
      $.ui.open({ id: PANE, title: 'Needs Attention' }).then(r => {
        if (!r.isPlaced) $.ui.status('Needs Attention ready · type /needs-attention to show the pane at this width')
      }).catch(() => $.ui.status('Needs Attention · type /needs-attention to open the pane'))
    }
    $.clock.every(POLL_MS, () => kick($))
    kick($)
    trace.startupStep('poll timer started (first sync runs in the background)')
}

// --- startup --------------------------------------------------------------------------------
// Claude Code awaits session.start before the first prompt goes out, and while it is still
// launching every call the mod makes to it is slow: in 0.13.3's trace the mod's dozen small calls
// held a session's start for 6 s (a 40 ms store call took 3.1 s, three reads of state 2.4 s). So
// session.start hands on at once and the setup runs in the background. Its tools and command are
// registered when it finishes, a second or few later; a first prompt sent before then goes out
// without the personal guidance (it waits at most READY_WAIT_MS) and gets it on the next one.
const READY_WAIT_MS = 2_000
let ready: Promise<void> = Promise.resolve()
let isReady = true
async function whenReady($: any, ms = READY_WAIT_MS) {
  if (isReady) return true
  const timeout = $.clock.sleep(ms)
  timeout.catch(() => {})
  await Promise.race([ready, timeout])
  return isReady
}
// Hook bodies kept outside register so the trace can time them (the engine follows $ only into
// top-level functions).
async function setUp($: any, e: any) {
  cwd = e.cwd
  // A session launched with AQ_LANE asked for the queue by name; only_in never turns it off.
  dormant = false
  if (!(await trace.startupTimed('read AQ_LANE', () => $.env.get('AQ_LANE')))) {
    let scope = await trace.startupTimed('only_in scope check (store)', () => inScope($, cwd))
    // A session resumed from another folder starts there: its project root may be in scope.
    const root = await trace.startupTimed('read project root', () => $.session.root().catch(() => ''))
    if (!scope.active && root && root !== cwd) {
      const atRoot = await trace.startupTimed('only_in scope check at project root (store)', () => inScope($, root))
      if (atRoot.active) { scope = atRoot; cwd = root }
    }
    if (!scope.active) {
      dormant = true
      dormantWhy = scope.reason ?? ''
      scopedFor = cwd
      await $.command.register({ name: 'needs-attention', description: 'Needs Attention is off in this folder (profile only_in)' })
      trace.startupStep('off in this folder (only_in); dormant')
      return
    }
  }
  await wake($)
}

async function sessionStart($: any, e: any, next: any) {
  isReady = false
  const t0 = trace.tick()
  ready = setUp($, e)
    .catch((err: unknown) => {
      trace.startupStep('setup failed', null, String(err).slice(0, 160))
      dlog($, `needs-attention: setup failed: ${String(err).slice(0, 200)}`)
    })
    .finally(() => {
      isReady = true
      trace.record('startup: background setup', trace.tick() - t0)
      trace.startupStep('background setup finished', trace.tick() - t0)
    })
  trace.startupStep('handed on to Claude Code (setup continues in the background)')
  const tNext = trace.tick()
  const r = await next(e)
  trace.startupStep('Claude Code and plugins beneath returned', trace.tick() - tNext)
  return r
}

async function renderBand($: any, e: any, next: any) {
  const snap = await read($, snapshot)
  if ((e.props as any)?.hasSurvey || !snap || !lane || snap.overlay?.profile?.status_band !== true) return next(e)
  const { Box, Text } = $.ui.resolve(e)
  const live = snap.requests.filter(r => r.kind !== 'approval')
  const waiting = live.filter(r => r.state === 'awaiting_human')
  const here = waiting.filter(r => r.lanes.some(l => l.lane === lane)).length
  const deferred = live.filter(r => r.state === 'deferred').length
  const later = `${deferred ? ` · ${deferred} deferred` : ''}${snap.items ? ` · ${snap.items} open item${snap.items === 1 ? '' : 's'}` : ''}`
  const hint = doctorHint(Number(await $.clock.now()))
  const fix = hint ? <Text color="yellow">{` · ⚠ ${hint} · /needs-attention doctor`}</Text> : null
  if (waiting.length === 0)
    return <Box><Text color="green" dimColor>{`✓ Needs Attention · nothing waiting${later}`}</Text>{fix}</Box>
  return (
    <Box>
      <Text color={here ? 'yellow' : 'cyan'} bold={here > 0}>{`● Needs Attention · ${here} here · ${waiting.length} all lanes`}</Text>
      <Text dimColor>{`${later}${hint ? '' : ' · /needs-attention'}`}</Text>
      {fix}
    </Box>
  )
}

const OPTION_LABEL = 30
let lastPaneMode = ''
async function renderPane($: any, e: any) {
  const { Box, Text, Button, Input } = $.ui.resolve(e) as any
  const snap = (await read($, snapshot)) as NkSnapshot | null
  const replying = await read($, replyTo)
  const note = await read($, flash)
  const pendingRef = await read($, pendingDismiss)
  const view = (await read($, paneView)) ?? 'lane'
  const repo = view === 'all' ? await read($, paneRepo) : null
  const width = Math.max(24, e.props.bodyColumns ?? 60)
  const surface = e.surface
  // Outside fullscreen the terminal draws the pane inline and takes keys but no clicks, so every
  // control shows its key ("r: Reply") and one card at a time, in full, holds the card keys.
  const keyOnly = surface === 'terminal' && e.viewport?.isFullscreen === false
  const kb = (k: string) => (keyOnly ? { plain: true, hotkey: k } : {})
  const mode = `${surface} · fullscreen ${e.viewport?.isFullscreen ?? '?'} · ${keyOnly ? 'keyboard' : 'clickable'}`
  if (mode !== lastPaneMode) { lastPaneMode = mode; diag.note('pane', `drawn: ${mode}`) }
  const broken = await read($, queueFault)
  if (!snap) return broken ? <Text color="red">Needs Attention cannot read its queue: {broken}</Text> : <Text dimColor>Needs Attention: loading…</Text>
  if (view === 'insights') return insightsView({ Box, Text, Button }, await read($, insightsAtom), width, $, keyOnly)

  const now = Date.parse(snap.now)
  const ago = (t: string | null) => {
    if (!t) return '—'
    const s = Math.max(0, Math.round((now - Date.parse(t)) / 1000))
    return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : s < 172800 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`
  }
  const online = (l: NkLane) => !!l.last_seen && now - Date.parse(l.last_seen) < ONLINE_MS
  const laneLabel = (r: NkRequest, l: NkLane) => {
    const where = online(l) ? (l.busy ? 'busy' : 'idle') : 'offline'
    if (l.outcome === 'verified') return `✓ check passed ${ago(l.outcome_at)}`
    if (l.outcome === 'acknowledged') return `✓ acknowledged ${ago(l.outcome_at)}`
    if (l.outcome === 'withdrawn') return 'withdrawn by agent (not fixed)'
    if (l.outcome === 'settled') return `✓ items settled ${ago(l.outcome_at)}`
    const again = l.redelivered ? ' · redelivery' : ''
    if (l.delivery === 'pending') return (online(l) ? `delivering…${again} (${where})` : `held for delivery${again} (lane offline)`)
    if (l.recheck_failures) {
      const retry = `check failed ${l.recheck_failures}× · retry ${l.recheck_failures} of ${l.recheck_retries ?? '?'}`
      if (l.delivery === 'recheck') {
        const secs = Math.ceil((Date.parse(l.recheck_at ?? '') - now) / 1000)
        return `${retry} ${secs > 0 ? `in ${secs}s` : 'due'} (${where})`
      }
      return `${retry} delivered · awaiting check (${where})`
    }
    if (l.delivery === 'delivered') {
      if (r.response === 'defer') return `told: deferred (${where})`
      if (r.kind === 'action') return `delivered · awaiting check (${where})`
      if (r.kind === 'approval' && r.response === 'approve') return l.claimed_at ? `claimed ${ago(l.claimed_at)} · awaiting ack (${where})` : `delivered · not yet claimed (${where})`
      return `delivered · awaiting ack (${where})`
    }
    return `waiting on you (${where})`
  }

  const pushApproval = await renderPushApproval($, { Box, Text, Button }, keyOnly, surface)
  const open = paneOrder(requestsInView(snap.requests, view, repo), now)
  const gone = open.filter(r => isGone(r, now))
  // A pane shorter than its cards scrolls, and only while focused, so a long situation pushed the
  // card's bottom (its recheck command, its lanes) out of sight. When the cards' full height would
  // not fit the room, each long line keeps one row and ends in an ellipsis.
  const rowsOf = (t?: string | null) => (t ? Math.ceil(stripMd(t).length / Math.max(1, width - 4)) : 0)
  // Hotkeys go to the first card that can be answered: two cards on one key would press neither.
  const keyed = open.find(r => !isGone(r, now) && r.kind !== 'approval' && r.kind !== 'refusal' && (r.state === 'awaiting_human' || r.state === 'deferred'))?.id
  const cursor = await read($, paneCursor)
  const selected = open.find(r => r.id === cursor) ?? open.find(r => r.id === keyed) ?? open[0]
  const at = selected ? open.indexOf(selected) : -1
  const shown = keyOnly ? (selected ? [selected] : []) : open
  const fullRows = 4 + (keyOnly ? open.length : 0) + shown.reduce((n, r) => n + 8 + rowsOf(r.ask) + rowsOf(r.brief?.situation) + r.lanes.length, 0)
  const tight = (e.props.scroll?.bodyRows ?? Infinity) < fullRows
  const fit = tight ? { wrap: 'truncate-end' } : {}
  const card = (r: NkRequest) => {
    // A hotkey is one character, so a tenth option is reached with Tab and Enter.
    const hk = (k: string) => (keyOnly ? { plain: true, ...(k.length === 1 ? { hotkey: k } : {}) } : r.id === keyed && k.length === 1 ? { hotkey: k } : {})
    const stale = isGone(r, now)
    const [label, color] = r.kind === 'approval' ? ['DISABLED', 'yellow']
      : stale ? [`SESSION NOT SEEN FOR ${ago(new Date(lastSeenOf(r)!).toISOString()).replace(' ago', '')}`, 'magenta']
      : STATE[r.state] ?? [r.state, 'white']
    const isRefusal = r.kind === 'refusal'
    const isHere = r.lanes.some(l => l.lane === lane)
    const answerable = r.kind !== 'approval' && !isRefusal && (r.state === 'awaiting_human' || r.state === 'deferred')
    const origin = r.lanes.find(l => l.lane === r.origin_lane) ?? r.lanes[0]
    return (
      <Box key={`card-${r.id}`} flexDirection="column" borderStyle="round" borderColor={color} paddingX={1} width={width}>
        <Text>
          <Text bold color={color}>{isRefusal ? 'BLOCKED BY AUTO MODE' : r.ask_type === 'go-ahead' ? 'GO-AHEAD' : r.kind.toUpperCase()}</Text>
          {r.source === 'turn-end' && <Text dimColor> · end of turn</Text>}
          <Text dimColor> · {r.id} · </Text>
          <Text color={color}>{label}</Text>
          <Text dimColor> · {ago(r.updated_at)}</Text>
        </Text>
        <Text bold>{stripMd(r.title)}</Text>
        <Box flexDirection="row" flexWrap="wrap" {...(keyOnly ? { columnGap: 2 } : {})}>
          {answerable && r.kind === 'action' && (
            <Button key={`done-${r.id}`} label="Done — recheck" variant="primary" {...hk('d')} onPress={pressed($, `done-${r.id}`, () => respond($, r, 'done'))} />
          )}
          {answerable && r.kind === 'approval' && (
            <Button key={`approve-${r.id}`} label="Approve scope" variant="primary" onPress={pressed($, `approve-${r.id}`, () => respond($, r, 'approve'))} />
          )}
          {answerable && r.kind === 'approval' && (
            <Button key={`deny-${r.id}`} label="Deny" onPress={pressed($, `deny-${r.id}`, () => respond($, r, 'deny'))} />
          )}
          {answerable && r.kind === 'checkin' && (
            <Button key={`ack-${r.id}`} label="Ack" {...hk('a')} onPress={pressed($, `ack-${r.id}`, () => respond($, r, 'ack'))} />
          )}
          {answerable && r.kind === 'decision' && (r.options ?? []).map((o, i) => (
            <Button key={`opt-${r.id}-${i}`} label={o.length > OPTION_LABEL ? `${i + 1}. ${o.slice(0, OPTION_LABEL - 4)}…` : o} {...hk(String(i + 1))} onPress={pressed($, `opt-${r.id}-${i}`, () => respond($, r, 'reply', o, surface))} />
          ))}
          {answerable && <Button key={`reply-${r.id}`} label="Reply" {...hk('r')} onPress={pressed($, `reply-${r.id}`, () => toggleReply($, r.id, surface))} />}
          {answerable && r.state === 'awaiting_human' && <Button key={`defer-${r.id}`} label="Defer" {...hk('f')} onPress={pressed($, `defer-${r.id}`, () => respond($, r, 'defer'))} />}
          {stale && <Button key={`dismiss-${r.id}`} label="Dismiss" variant="primary" {...kb('x')} onPress={pressed($, `dismiss-${r.id}`, () => dismiss($, [r]))} />}
          {answerable && r.source === 'turn-end' && <Button key={`naq-${r.id}`} label="Not a question" {...hk('n')} onPress={pressed($, `naq-${r.id}`, () => notAQuestion($, r))} />}
          {isRefusal && refusalButtons({ Button }, r, isHere, kb, pressed($, `refusal-copy-${r.id}`, () => copyText($, r.brief?.refusal?.text ?? '', surface, 'copied; read it, then paste it into the session yourself')),
            pressed($, `refusal-resume-${r.id}`, () => origin && copyLaneCommand($, origin, surface)))}
          {!isRefusal && <Button key={`brief-${r.id}`} label="Copy for agent" {...kb('c')} onPress={pressed($, `brief-${r.id}`, () => copyBrief($, r, surface))} />}
          {!isRefusal && origin?.session && (
            <Button key={`lanecmd-${r.id}`} label="Copy lane command" {...kb('l')} onPress={pressed($, `lanecmd-${r.id}`, () => copyLaneCommand($, origin, surface))} />
          )}
        </Box>
        {r.kind === 'approval' && <Text color="yellow">Approvals disabled until participant binding is fixed. Do not act on prior queue approvals.</Text>}
        {/* A question is never cut: the answer agrees to all of it. */}
        {shownAsk(r) && <Text {...(answerable && (r.kind === 'decision' || canAnswerHere(r, 'reply', lane, surface)) ? {} : fit)}>{shownAsk(r)}</Text>}
        {answerable && whyItAsks(r) && <Text color="yellow">{whyItAsks(r)}</Text>}
        {answerable && r.kind === 'decision' && (r.options ?? []).map((o, i) => o.length > OPTION_LABEL &&
          <Text key={`full-${r.id}-${i}`}>{i + 1}. {o}</Text>)}
        {answerable && (r.origin_lane !== lane || surface !== 'terminal') && mayNeedApproval(r) && (
          <Text color="yellow">Answer in the terminal of the {r.origin_lane} session if your yes should clear a push or another action Auto mode checks. From here it arrives as a message.</Text>
        )}
        {isRefusal && refusalBody({ Text }, r, isHere)}
        {r.brief?.situation && r.brief.situation !== r.ask && <Text dimColor {...fit}>Situation: {stripMd(r.brief.situation)}</Text>}
        {r.attrs && (
          <Text dimColor>{[
            r.attrs.recommendation && `Recommend: ${r.attrs.recommendation}${r.attrs.confidence ? ` (${r.attrs.confidence})` : ''}`,
            r.attrs.impact && `${r.attrs.impact}${r.attrs.reversible === false ? ', irreversible' : ''}`,
            r.attrs.stage, r.attrs.work_type,
          ].filter(Boolean).join(' · ')}</Text>
        )}
        {r.self_check && <Text color="yellow">Check it yourself: {r.self_check}</Text>}
        {r.scope && <Text>Scope: <Text bold>{r.scope}</Text></Text>}
        {!isRefusal && <Text dimColor {...fit}>Blocked: {r.blocked} · Continues: {r.continues}</Text>}
        {answerable && !tight && <Text dimColor>If deferred: {r.defer_consequence}</Text>}
        {r.verify_command && <Text dimColor>Agent will recheck: {r.verify_command}</Text>}
        {r.note && <Text color="red">{r.note}</Text>}
        {r.aside && <Text dimColor>Asked earlier. You have answered a later question from this session since.</Text>}
        {r.response && (
          <Text color="cyan">You: {r.response}{r.response_text ? ` — “${r.response_text}”` : ''} ({ago(r.responded_at)})</Text>
        )}
        {r.lanes.map(l => (
          <Text key={`lane-${r.id}-${l.lane}`} {...fit}>
            <Text dimColor>  ↳ </Text>
            {l.lane}
            {l.task_ref ? <Text dimColor> [{l.task_ref}]</Text> : ''}
            {l.links ? <Text dimColor> · {linkText(l.links)}</Text> : ''}
            <Text dimColor> {laneLabel(r, l)}</Text>
            {l.blocked && l.blocked !== r.blocked ? <Text dimColor> · blocked: {l.blocked}</Text> : ''}
            {l.verify_command && l.verify_command !== r.verify_command ? <Text dimColor> · check: {l.verify_command}</Text> : ''}
          </Text>
        ))}
        {answerable && replying === r.id && (
          <Input
            key={`input-${r.id}`}
            label="Reply"
            placeholder={r.kind === 'action' ? 'note for the agent (no secrets); it still has to recheck' : 'your answer'}
            submitLabel="send"
            autoFocus
            onSubmit={(v: string) => pressed($, `send-${r.id}`, () => respond($, r, 'reply', v.trim(), surface))()}
          />
        )}
      </Box>
    )
  }

  // Only cards still open: one closed meanwhile drops out, and an empty list closes the box.
  const staged = (pendingRef?.ids ?? []).map(id => snap.requests.find(r => r.id === id)).filter((r): r is NkRequest => !!r && r.kind !== 'approval' && !['resolved', 'superseded', 'withdrawn'].includes(r.state)
    // Staged as not seen: a session that came back keeps its card.
    && (!pendingRef?.goneOnly || isGone(r, now)))
  // Outside fullscreen the confirm box takes the card's place, so it waits for an open reply.
  const isReplying = keyOnly && !!selected && replying === selected.id
  const pending = staged.length && !isReplying ? pendingRef : null
  const waiting = open.filter(r => r.kind !== 'approval' && r.state === 'awaiting_human' && !isGone(r, now)).length + (pushApproval?.waiting ? 1 : 0)
  const openCount = open.length + (pushApproval?.live ? 1 : 0)
  // null: not read yet (a pane opened without /needs-attention); show it rather than hide it.
  const help = (await read($, showHelp)) !== false
  // Per view: how many cards wait on the person (shown as !N) and how many are open at all (none: grey).
  const counts = (rs: NkRequest[]) => ({
    waiting: rs.filter(r => r.kind !== 'approval' && r.state === 'awaiting_human').length,
    open: rs.length,
  })
  const laneCounts = counts(requestsInView(snap.requests, 'lane'))
  const allCounts = counts(requestsInView(snap.requests, 'all'))
  const viewButton = (key: string, name: string, v: PaneView, c: { waiting: number; open: number }) => {
    const active = view === v
    return (
      <Button key={key} plain label={name} dimColor={c.open === 0} onPress={pressed($, key, () => selectView($, v))}>
        <Text bold={active} color={c.waiting ? 'yellow' : active ? 'cyan' : undefined}>
          {`[${c.waiting ? `(!${c.waiting}) ` : ''}${name}]`}
        </Text>
      </Button>
    )
  }
  // All lanes: one chip per repo with open cards, plus the one selected even once it empties.
  const repos = [...new Set([...snap.requests.map(repoOf), ...(repo ? [repo] : [])])].sort()
  const repoChip = (key: string, name: string, value: string | null) => {
    const c = counts(requestsInView(snap.requests, 'all', value))
    const active = repo === value
    return (
      <Button key={key} plain label={name} dimColor={c.open === 0} onPress={pressed($, key, () => selectRepo($, value))}>
        <Text bold={active} color={c.waiting ? 'yellow' : active ? 'cyan' : undefined}>
          {`[${c.waiting ? `(!${c.waiting}) ` : ''}${name}]`}
        </Text>
      </Button>
    )
  }
  const repoRow = repos.length > 1 || repo ? (
    <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
      <Text dimColor>Repo:</Text>
      {repoChip('repo-all', 'Every repo', null)}
      {repos.map(r => repoChip(`repo-${r}`, r, r))}
    </Box>
  ) : null
  const profile = snap.overlay?.active ? snap.overlay.profile : null
  const shortLane = lane.includes(':') ? lane.slice(lane.indexOf(':') + 1) : lane
  return (
    <Box flexDirection="column">
      <Text>
        <Text bold>Needs Attention</Text>
        {freshness.running && <Text dimColor>{` ${freshness.running}`}</Text>}
        <Text dimColor> · </Text>
        <Text color={waiting ? 'yellow' : 'green'}>{`${waiting} awaiting you · ${openCount} open`}</Text>
        {gone.length > 0 && <Text color="magenta">{` · ${gone.length} from sessions not seen for a day`}</Text>}
        <Text dimColor> · {shortLane}{isOwner || broken ? '' : ' (not owner)'}</Text>
      </Text>
      {broken && <Text color="red">The queue cannot be read, so these cards may be out of date: {broken}</Text>}
      {keyOnly && (
        <Text color="cyan">{e.props.isFocused
          ? 'Keys work here: press the key beside an action · arrows scroll · Esc: back to the prompt · ctrl+x x: close'
          : 'Use the keyboard: ctrl+x tab to answer here · ctrl+x x to close'}</Text>
      )}
      {keyOnly && !pending && (
        <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
          <Text bold>{`${view === 'lane' ? 'This lane' : repo ?? 'All lanes'}${open.length > 1 ? ` · card ${at + 1} of ${open.length}` : ''}`}</Text>
          {open.length > 1 && <Button key="card-next" plain hotkey="j" label="Next card" onPress={pressed($, 'card-next', () => selectCard($, open[(at + 1) % open.length].id))} />}
          {open.length > 1 && <Button key="card-prev" plain hotkey="k" label="Previous" onPress={pressed($, 'card-prev', () => selectCard($, open[(at + open.length - 1) % open.length].id))} />}
          {view === 'lane'
            ? <Button key="view-all" plain hotkey="v" label={`All lanes (${allCounts.open})`} onPress={pressed($, 'view-all', () => selectView($, 'all'))} />
            : <Button key="view-lane" plain hotkey="v" label={`This lane (${laneCounts.open})`} onPress={pressed($, 'view-lane', () => selectView($, 'lane'))} />}
          {view === 'all' && repoRow && (() => {
            const ring = [null, ...repos], next = ring[(ring.indexOf(repo) + 1) % ring.length]
            return <Button key="repo-next" plain hotkey="g" label={`Repo: ${next ?? 'every repo'}`} onPress={pressed($, 'repo-next', () => selectRepo($, next))} />
          })()}
          {gone.length > 0 && <Button key="dismiss-gone" plain hotkey="z" label={`Dismiss ${gone.length} not seen`} onPress={pressed($, 'dismiss-gone', () => update($, pendingDismiss, () => ({ ids: gone.map(r => r.id), reason: 'session not seen for a day', by: 'you' as const, goneOnly: true })))} />}
          <Button key="copy-all" plain hotkey="y" label="Copy all" onPress={pressed($, 'copy-all', () => copyAll($, open, view, surface, repo))} />
          <Button key="help" plain hotkey="h" label={help ? 'Hide help' : 'Help'} onPress={pressed($, 'help', () => update($, showHelp, cur => cur === false))} />
        </Box>
      )}
      {!keyOnly && <Box flexDirection="row" columnGap={1}>
        {viewButton('view-lane', 'This lane', 'lane', laneCounts)}
        {viewButton('view-all', 'All lanes', 'all', allCounts)}
        {gone.length > 0 && <Button key="dismiss-gone" plain label={`[Dismiss ${gone.length} not seen]`} onPress={pressed($, 'dismiss-gone', () => dismiss($, gone))} />}
        <Button key="copy-all" plain label="[Copy all]" onPress={pressed($, 'copy-all', () => copyAll($, open, view, surface, repo))} />
        <Button key="help" plain label={help ? '[Hide help]' : '[?]'} onPress={pressed($, 'help', () => update($, showHelp, cur => cur === false))} />
      </Box>}
      {view === 'all' && !keyOnly && repoRow}
      {pending && (() => {
        const rs = staged
        const n = rs.length
        return (
          <Box key="pending-dismiss" flexDirection="column" borderStyle="round" borderColor="magenta" paddingX={1} width={width}>
            <Text bold color="magenta">{`Dismiss ${n} card${n === 1 ? '' : 's'}?`}<Text dimColor>{pending.by === 'agent' ? ' · proposed by an agent' : ''}</Text></Text>
            {pending.reason && <Text {...fit}>Why: {pending.reason}</Text>}
            {rs.map(r => <Text key={`pending-${r.id}`} {...fit}><Text dimColor>{`${r.id} · ${repoOf(r)} · `}</Text>{stripMd(r.title)}</Text>)}
            <Text dimColor {...fit}>Closes them for every lane as withdrawn. Nothing is delivered to their sessions.</Text>
            {keyOnly && pending.by === 'agent' && <Text dimColor>No key confirms an agent's proposal: press Tab to reach Dismiss, then Enter.</Text>}
            <Box flexDirection="row" columnGap={keyOnly ? 2 : 1}>
              <Button key="dismiss-confirm" label={`Dismiss ${n}`} variant="primary" {...(pending.by === 'you' ? kb('y') : keyOnly ? { plain: true } : {})} onPress={pressed($, 'dismiss-confirm', () => confirmDismiss($, rs, pending))} />
              <Button key="dismiss-cancel" label="Cancel" {...kb('n')} onPress={pressed($, 'dismiss-cancel', () => update($, pendingDismiss, () => null))} />
            </Box>
          </Box>
        )
      })()}
      {help && keyOnly && (
        // The inline pane has few rows, so its help stays short and leaves the card in view.
        <Text dimColor>All lanes shows every session's cards. Copy makes a brief to paste to another agent; Copy lane command reopens the card's session. For a side pane you can click: /tui fullscreen.</Text>
      )}
      {help && !keyOnly && (
        <Box flexDirection="column">
          <Text dimColor>This lane: cards from this session. All lanes: every session's cards, narrowed to one repo with the Repo row. Answer with a card's buttons; Reply sends your own words.</Text>
          <Text dimColor>Copy for agent / Copy all: a plain-text brief to hand to another agent. Copy lane command: a terminal command that reopens the card's originating Claude session.</Text>
          <Text dimColor>Profile switches (profile.json beside the queue): auto_cards, open_items, ledger, status_band. Press "Hide help" to close this; "?" brings it back.</Text>
        </Box>
      )}
      {snap.overlay && !snap.overlay.ok && <Text color="yellow">Personal overlay: {snap.overlay.error} ({snap.overlay.path})</Text>}
      {profile && !help && (
        <Text dimColor>{`My attention · ${profile.name} · ${profile.preferences.length} preference${profile.preferences.length === 1 ? '' : 's'}${profile.reminders.length ? ` · ${profile.reminders.length} reminders` : ''} (${keyOnly ? 'h' : '?'} for details)`}</Text>
      )}
      {profile && help && (
        <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1}>
          <Text bold>My attention · {profile.name}</Text>
          {profile.context && <Text dimColor>{profile.context}</Text>}
          {profile.preferences.map((p, i) => <Text key={`pref-${i}`}>· {p}</Text>)}
          {profile.reminders.map((r, i) => (
            <Box key={`reminder-${i}`} flexDirection="column">
              <Text bold>{r.title}</Text>
              <Text dimColor>When: {r.when}</Text>
              <Text>{r.prompt}</Text>
              {r.source && <Text dimColor>{r.source}</Text>}
            </Box>
          ))}
        </Box>
      )}
      {surface === 'terminal' && !keyOnly && !e.props.isFocused && open.length > 0 && (
        <Text dimColor>ctrl+x tab: answer here (number keys pick, r reply, f defer, arrows scroll) · Esc: back to the prompt · ctrl+x x: close</Text>
      )}
      {note && <Text color="yellow">{note}</Text>}
      {pushApproval?.element}
      {!pushApproval && open.length === 0 && <Text dimColor>{view === 'lane' ? 'Nothing needs you in this lane.' : repo ? `Nothing needs you in ${repo}.` : 'Nothing needs you across all lanes.'}</Text>}
      {!(keyOnly && pending) && shown.map(card)}
      {keyOnly && !pending && open.length > 1 && open.map(r => (
        <Text key={`row-${r.id}`} wrap="truncate-end" dimColor={r !== selected}>{`${r === selected ? '›' : ' '} ${r.kind} · ${stripMd(r.title)} · ${isGone(r, now) ? 'session not seen for a day' : (STATE[r.state]?.[0] ?? r.state).toLowerCase()}`}</Text>
      ))}
    </Box>
  )
}

export const register: Register = on => {
  registerPushApproval(on)

  on('session.start', async ($, e, next) => {
    trace.startupBegin()
    const tHook = trace.tick()
    try {
      return await sessionStart($, e, next)
    } finally {
      trace.record('hook: session.start (incl. engine)', trace.tick() - tHook)
    }
  })

  on('classic.CwdChanged', async ($, e, next) => {
    await whenReady($)
    await rescope($, e.new_cwd)
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    await clearPushApproval($)
    if (dormant) return next(e)
    replied(null)
    // With open items on, ending the lane below closes its notices after it has looked at the items.
    if (isOwner && lane && (e.reason === 'clear' || !itemsOn)) await closeNotices($, me(), lastRequests, 'the session ended').catch(() => {})
    // The session ends: its open items go to the person on a wrap-up card now, not after the quiet half hour.
    if (e.reason !== 'clear' && itemsOn && isOwner && lane) await aq($, 'wrapup', { lane, token, ended: true }).catch(() => {})
    if (e.reason === 'clear') {
      // The fresh context has not seen earlier responses: redeliver the ones not yet closed.
      needsBrief = true
      injected.clear()
      acked.clear()
      forgetAnswers()
      if (lane) await aq($, 'lane-reset', { lane, token })
    }
    return next(e)
  })

  // Auto mode refused a call, in this conversation or a subagent of it. Only told: the refusal stands.
  on('classic.PermissionDenied', async ($, e, next) => {
    if (!dormant && isOwner && lane) await noteRefusal($, e, me())
    return next(e)
  }).catch(($, e, next) => next(e))

  on('turn.start', async ($, e, next) => {
    startPushTurn(e)
    if (dormant) {
      if (e.agentId === undefined) await rescope($, await $.session.cwd().catch(() => ''))
      if (dormant) return next(e)
    }
    if (e.agentId === undefined) {
      isBusy = true
      appendedThisTurn = []
      publishedThisTurn = false
      // Before the turn runs: it can be refused something, or call attention_resolve, at once.
      const answered = answerIn(e.text)
      if (answered) {
        replied(answered)
        await answerArrived($, answered, { lane, token })
      }
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    await completePushTurn($, e.turnId)
    if (dormant) return next(e)
    const done = await next(e)
    const t0 = trace.tick()
    if (e.agentId === undefined) {
      isBusy = false
      // A row appended as the turn was ending may not have been acted on: nudge once.
      const late = appendedThisTurn
      appendedThisTurn = []
      if (late.length > 0) {
        const s = await aq($, 'list', {})
        const stillOpen = late.filter(x => {
          const r = (s.requests ?? []).find((q: NkRequest) => q.id === x.id)
          const l = r?.lanes.find((y: NkLane) => y.lane === lane)
          return r && r.response !== 'defer' && l?.outcome === 'open'
        })
        if (stillOpen.length > 0)
          void $.prompt.submit({ text: `Needs Attention: response(s) for ${stillOpen.map(x => x.id).join(', ')} arrived during your last turn and are still open for this lane. Act on them (recheck / resolve) or say why not.` })
      }
      if (e.reason === 'answer' && !publishedThisTurn && isOwner && lane && typeof e.answer === 'string')
        await postTurnEndCard($, e.answer).catch(() => {})
      const asked = await wasLeftOutAsk($)
      if (e.reason === 'answer' && itemsOn && isOwner && lane && typeof e.answer === 'string')
        askLeftOut($, await recordItems($, e.answer, asked).catch(() => []))
    }
    trace.record('hook: turn.complete (after the turn)', trace.tick() - t0)
    return done
  })

  // Reload personal guidance on each prompt, including queued response prompts.
  // Fresh composer context also gets the lane's outstanding dependencies.
  // auto_cards: ask the model to end a question turn with a decision block the mod can read.
  on('prompt.compose', async ($, e, next) => {
    if (dormant) return next(e)
    const r: any = await next(e)
    if (paused || !r?.sections) return r
    const sections = [...r.sections]
    if (autoCards) sections.push({ id: 'needs-attention:brief', text: BRIEF_PROMPT, scope: 'session' })
    if (itemsOn) sections.push({ id: 'needs-attention:items', text: itemsPrompt, scope: 'session' })
    if (edgeState.server) sections.push({ id: 'needs-attention:edge', text: EDGE_PROMPT, scope: 'session' })
    return sections.length === r.sections.length ? r : { ...r, sections }
  }).catch(($, e, next) => next(e))

  on('prompt.submit', async ($, e, next) => {
    const drop = rejectUnapprovedPushPrompt(e, next.origin.isByPerson === true)
      ?? checkAnswer(e)
    if (drop) return drop
    // Still setting up: wait briefly, then let the prompt go without the guidance.
    if (!(await whenReady($)) || dormant) return next(e)
    if (e.command) return next(e)
    const t0 = trace.tick()
    // Typed into the session: an answer closes the question it answers; a question back leaves it
    // open, and so do the older ones the person has not answered (docs/scenarios.md S1, S2, S7).
    let left = ''
    if (carryFrom) await carryOver($)
    // Back in the conversation, by hand or over Remote Control: what was blocked is settled here.
    if (isOwner && lane && (e.origin.kind === 'composer' || e.origin.kind === 'bridge') && !DELIVERY_TAG.test(e.text) && replyKind(e.text) !== 'none')
      await closeNotices($, me(), lastRequests, 'the person typed in the session')
    if (e.origin.kind === 'composer' && !DELIVERY_TAG.test(e.text)) {
      // The last sync may predate the card the turn just ended on: read the queue as it is now.
      if (unlisted || openTurnEndCards().length) {
        const fresh = await aq($, 'list', {})
        if (Array.isArray(fresh.requests)) lastRequests = fresh.requests
      }
      const open = openTurnEndCards()
      const settled = settledBy(open, e.text)
      if (!paused) left = leftNote(settled.left)
      if (settled.close.length) {
        await aq($, 'answered-here', { lane, token, ids: settled.close.map(r => r.id) })
        kick($)
        // The broker moves on every open turn-end ask whose marker differs from the one sent, so it
        // is told only when none stays open here; otherwise the closed one's final state goes with
        // the next sync (brokerPublish). A position derived from the message count can collide with
        // an ask's own marker (a resumed session counts differently), so send one no ask carries.
        if (!settled.left.length && edgeState.server && !net.offlineSince && open.some(r => !r.local)) void edgeCall($, 'edge_moved_on', { sessionId: await $.session.id(), marker: `typed-${Date.now()}` }).catch(() => {})
      }
    }
    const overlay = await aq($, 'overlay', {})
    const context = [...(e.context ?? [])]
    if (overlay.ok && overlay.active) context.push(overlay.text)
    if (left) context.push(left)
    // The session's open items, back with each typed message, so the agent settles what it finished.
    if (itemsOn && e.origin.kind === 'composer' && !paused) {
      const its = await aq($, 'items', { lane, cwd })
      if (its.ok && its.items.length) {
        context.push(itemsText(its.items, lane))
        void aq($, 'items-carried', { lane, token, ...(DELIVERY_TAG.test(e.text) ? {} : { typed: e.text }) }).catch(() => {})
      }
    }
    if (needsBrief && e.origin.kind === 'composer') {
      const b = await aq($, 'brief', { lane })
      if (b.ok) {
        needsBrief = false
        if (b.text) context.push(b.text)
      }
    }
    trace.record('hook: prompt.submit (holds the prompt)', trace.tick() - t0)
    return next({ ...e, context })
  }).catch(($, e, next) => next(e))

  // An agent must never answer an ask (its own or another session's) or act as the edge: in
  // Claude Code only this mod may call those connector tools. People answer from the pane,
  // the board or Duet.
  on('tool.call', async ($, e: any, next: any) => {
    if (brokerOnly(String(e.tool ?? '')) && next.origin?.plugin !== 'needs-attention')
      return { deny: 'Only a person answers Needs Attention asks, from the pane, the board or Claude Duet. Leave it for them.' }
    return guardPushCall($, e, next)
  }).catch(($, e, next) => 'command' in e && isReviewedPush(e.command)
    ? { deny: 'Needs Attention could not verify this push approval.' } : next(e))

  on('tool.run', { tool: 'Bash' }, async ($, e, next) => {
    if (dormant) return next(e)
    const r: any = await runReviewedPush($, e, next)
    trace.count('Bash results inspected')
    if (r.deny !== undefined) return r
    const failed = r.isError === true
    const cmd = normalize(e.command)
    const res = r.result ?? {}
    const ranToCompletion =
      (e as any).run_in_background !== true && !res.backgroundTaskId && !res.interrupted && !res.timedOutAfterMs &&
      !res.returnCodeInterpretation && !res.backgroundedByUser && !res.backgroundedToDeliverMessage && !res.backgroundedByTurnAbort
    // A fast recheck can finish before the poll after delivery refreshes watch.
    // The store still requires an acknowledged delivery before giving credit.
    const actionForCommand = isOwner && openActionForCheck(lastRequests, lane, cmd)
    const verifiesCard = isOwner && (watch.some(w => w.verify_command === cmd) ||
      (actionForCommand && (actionForCommand.response === 'done' || actionForCommand.response === 'reply')))
    if (verifiesCard) {
      if (ranToCompletion) {
        // Only the command and whether it succeeded are recorded; never its output.
        const observed = await aq($, 'observe', { lane, token, command: cmd, ok: !failed })
        kick($)
        if (observed.matched?.length) return r
      } else {
        dlog($, `needs-attention: ${cmd} did not run to completion in the foreground; not counted as a check`)
      }
    }
    const output = [res.stderr, res.stdout, r.text].filter(x => typeof x === 'string').join('\n')
    if (!authFailureReported(output, failed)) return r
    const action = ranToCompletion && isOwner && autoCards ? awsCredentialAction(e.command, output) : null
    let hint = AUTH_HINT
    if (action) {
      const posted = await aq($, 'publish', { ...action, lane, token, session: await $.session.id(), cwd })
      if (posted.ok) {
        hint = credentialCardHint(posted.id)
        kick($)
      }
    }
    return { ...r, context: [...(r.context ?? []), hint] }
  }).catch(($, e, next) => 'command' in e && isReviewedPush(e.command)
    ? { deny: 'Needs Attention could not verify this push approval.' } : next(e))

  on('tool.run', { tool: 'mcp__needs-attention__attention_publish' }, async ($, e) => {
    if (!isOwner) return notOwnerResult($)
    // Before anything is posted. An action card is work the person does by hand: that needs no approval.
    const ask = e as { kind?: string; title?: string; ask?: string }
    if (ask.kind !== 'action' && await holdQuestion($, me(), lastRequests, stripMd(String(ask.title ?? '')), stripMd(String(ask.ask ?? '')))) {
      kick($)
      return toolResult($, { ok: false, error: 'Not posted: Auto mode blocked this action after a card reply, and another card reply cannot clear it. The question is on the notice in the pane.',
        next: 'Ask for approval in your reply, naming the exact action and its riskiest effect. The user has to answer by typing in this session.' })
    }
    const res = await aq($, 'publish', { ...(e as any), tool: undefined, tool_use_id: undefined, lane, token, session: await $.session.id(), cwd, marker: await markerOf($) })
    kick($)
    if (res.ok) $.ui.toast(`Needs Attention ${res.deduped ? '(joined existing)' : 'published'}: ${res.id}`)
    if (res.ok) publishedThisTurn = true
    return toolResult($, res.ok
      ? { ...res, next: 'Continue independent work now if it is already part of the request. Keep the blocked work paused. If nothing can proceed, yield the turn. The reply arrives as a [needs-attention …] message.' }
      : res)
  }).catch(() => ({ result: JSON.stringify({ ok: false, error: 'Needs Attention store failed; tell the user directly in your reply' }) }))

  on('tool.run', { tool: 'mcp__needs-attention__attention_claim' }, async ($, e) => {
    if (!isOwner) return notOwnerResult($)
    const res = await aq($, 'claim', { id: (e as any).id, lane, token, session: await $.session.id() })
    return toolResult($, res.ok ? { ...res, next: 'Claimed: perform exactly the approved scope now, once.' } : { ...res, next: 'Do not perform the action.' })
  }).catch(() => ({ result: JSON.stringify({ ok: false, error: 'Needs Attention store failed; do not perform the action', next: 'Do not perform the action.' }) }))

  on('tool.run', { tool: 'mcp__needs-attention__attention_resolve' }, async ($, e) => {
    if (!isOwner) return notOwnerResult($)
    const a = e as any
    const res = await aq($, 'resolve', { id: a.id, lane, token, note: a.note, withdraw: a.withdraw })
    kick($)
    return toolResult($, res)
  }).catch(() => ({ result: JSON.stringify({ ok: false, error: 'Needs Attention store failed' }) }))

  on('tool.run', { tool: 'mcp__needs-attention__attention_item' }, async ($, e) => {
    if (!isOwner) return notOwnerResult($)
    const a = e as any
    const res = await aq($, 'item-settle', { id: a.id, lane, token, state: a.state, filed_as: a.filed_as, duplicate_of: a.duplicate_of, quote: a.quote, by: 'agent', where: 'session' })
    kick($)
    return toolResult($, res)
  }).catch(() => ({ result: JSON.stringify({ ok: false, error: 'Needs Attention store failed' }) }))

  on('tool.run', { tool: 'mcp__needs-attention__attention_propose_dismiss' }, async ($, e) => {
    const a = e as any
    const ids = (Array.isArray(a.ids) ? a.ids : []).map(String)
    const { ids: parsed } = parseDismissArgs(ids.join(' '))
    if (!parsed.length) return toolResult($, { ok: false, error: 'ids is empty' })
    const reason = typeof a.reason === 'string' && a.reason.trim() ? a.reason.trim() : null
    const r = await stageDismiss($, parsed, reason, 'agent')
    return toolResult($, {
      ok: r.staged.length > 0,
      staged: r.staged,
      skipped: r.skipped,
      next: r.staged.length
        ? 'Proposed only. Tell the person the cards are waiting for their Dismiss press in the Needs Attention pane; do not report them as closed.'
        : 'Nothing was proposed.',
    })
  }).catch(() => ({ result: JSON.stringify({ ok: false, error: 'Needs Attention store failed; nothing was proposed' }) }))

  on('tool.run', { tool: 'mcp__needs-attention__attention_status' }, async $ => {
    const b = await aq($, 'brief', { lane, token })
    if (!b.ok) return toolResult($, { ok: false, lane, error: b.error, next: b.next })
    const view = (await read($, paneView)) ?? 'lane'
    const startupDefault = (await $.env.get('AQ_VIEW')) === 'all' ? 'all' : 'lane'
    return toolResult($, {
      ok: true,
      lane,
      isOwner: b.owner === true,
      // The pane's display scope only; `open` below is always this lane's own requests.
      pane: { view, ...(view === 'all' && (await read($, paneRepo)) ? { repo: await read($, paneRepo) } : {}), startupDefault },
      open: b.text || 'No open Needs Attention requests for this lane.',
    })
  }).catch(() => ({ result: JSON.stringify({ ok: false, error: 'Needs Attention store failed' }) }))

  on('command.run', { command: 'needs-attention' }, async ($, e) => {
    if (dormant) return { text: `Needs Attention is off in ${cwd}: ${dormantWhy}. Add this folder or its GitHub org to only_in in profile.json and restart the session to turn it on here.` }
    const args = String((e as any).args ?? '').trim().split(/\s+/).filter(Boolean)
    const sub = subcommandOf(args[0])
    if (sub.unknown) return { text: `needs-attention: no subcommand "${sub.unknown}". Use one of: ${SUBCOMMANDS.join(', ')}, or no argument to open the pane. (A reply that needed you and raised no card: /needs-attention missed.)` }
    if (sub.name) args[0] = sub.name
    if (args[0] === 'doctor') return doctor($, { roundtrip: args.includes('--roundtrip') })
    if (args[0] === 'trace') return traceCommand($, args.slice(1))
    if (args[0] === 'update') return updateCommand($)
    if (args[0] === 'missed') return missed($)
    if (args[0] === 'dismiss') return dismissCommand($, String((e as any).args ?? '').trim().replace(/^\S+\s*/, ''))
    if (args[0] === 'review') return reviewList($)
    if (args[0] === 'stats' || args[0] === 'insights')
      return args.includes('--text') || args.includes('--json') ? stats($, args.slice(1)) : openInsights($, args.slice(1))
    if (args[0] === 'pause' || args[0] === 'resume') return setPaused($, args[0] === 'pause')
    // Insights only opens from `stats`; the plain command always comes back to the cards.
    if ((await read($, paneView)) === 'insights') await selectView($, (await $.env.get('AQ_VIEW')) === 'all' ? 'all' : 'lane')
    return openPane($)
  })

  // One compact line above the prompt (opt-in, profile status_band): what waits on the person,
  // here and across lanes, or that nothing does.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (dormant) return next(e)
    const t0 = trace.tick()
    try { return await renderBand($, e, next) } finally { trace.record('render: band above prompt', trace.tick() - t0) }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const t0 = trace.tick()
    try { return await renderPane($, e) } finally { trace.record('render: pane', trace.tick() - t0) }
  })
}
