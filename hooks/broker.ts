// The broker edge: publishes this lane's asks, checks for answers while the session waits at
// the prompt, and holds every call while the network is out. What is particular to one broker
// is the edge's (edges/active.mjs); session values come in through EdgeHost.
import type { NkRequest } from '../types'
import { edge as EDGE } from '../edges/active.mjs'
import * as trace from './trace.ts'
import * as diag from './diag.ts'
import { aq, dlog, ledger } from './store-client.ts'
import { freshness, staleness } from './freshness.ts'

export type EdgeHost = { lane: string; requests: NkRequest[]; left?: string[]; standIn?: { id: string; session: string }[]; busy: boolean; onDelivered: () => void }

// Set by the sync from the profile and the store; read here and by the doctor.
export const edgeState = { server: null as string | null, install: '', probeUrl: null as string | null, quietUntil: 0, lastPollAt: 0,
  // Whether this broker takes calls for sessions that have ended (edges/README.md), as the sync says;
  // and until when this session leaves them to another, after a call that failed.
  standIn: false, standInQuietUntil: 0,
  // This process has no session: its conversation was sent to the background and goes on in a copy,
  // while it runs on, keeping its lane. Its calls to the host fail (NO_SESSION), so it leaves the
  // broker alone and says so with each sync (parked), and the store hands its cards to the copy.
  noSession: false }
// How the host refuses a call from such a process, and how often it tries again in case it has one again.
export const NO_SESSION = /no session is bound in this process/
export const isNoSession = (err: unknown) => NO_SESSION.test(String((err as any)?.message ?? err))
export const NO_SESSION_RETRY_MS = 600_000
// One refusal is not enough to give the cards away: it has to be refused again this long after the
// first, with nothing having worked in between, in case a session is refused while it is starting.
export const NO_SESSION_CONFIRM_MS = 45_000
let refusedSince: number | null = null
// A call the host refused for want of a session. The first is an ordinary failure, tried again in a
// minute; once confirmed, said once and not at every try.
export function noSession($: any, now: number) {
  refusedSince ??= now
  if (!edgeState.noSession && now - refusedSince < NO_SESSION_CONFIRM_MS) {
    edgeState.quietUntil = Math.max(edgeState.quietUntil, now + 60_000)
    return
  }
  if (!edgeState.noSession) dlog($, 'needs-attention: this process has no session (its conversation goes on in another one); its cards are left to that session, and the broker is tried again every 10 min')
  edgeState.noSession = true
  edgeState.quietUntil = Math.max(edgeState.quietUntil, now + NO_SESSION_RETRY_MS)
}
// A call to the host went through: this process has a session.
export function hasSession() {
  refusedSince = null
  edgeState.noSession = false
}

// The broker's marker for this conversation's position: its message count.
export async function markerOf($: any): Promise<string | undefined> {
  try {
    const m = await $.session.messages()
    return Array.isArray(m) ? `m${m.length}` : undefined
  } catch { return undefined }
}

// --- broker (opt-in: profile "broker" names the connector) --------------------------
// Each session publishes its asks, says when the person moved it on, and checks for an answer
// only while it sits at the prompt with an open ask of its own: one quick call every 20 s
// (60 s after ten minutes), never a held-open request. Calls go through Claude Code's own
// connection to the connector ($.mcp.call), so the sign-in is the connector's OAuth and this
// mod holds no credential. The protocol is in edges/README.md. What is particular to one broker (its guard, probe
// URL, limits and figures) is the edge's (edges/active.mjs).
export const BROKER_ONLY: RegExp = EDGE.guardTools ?? /(?!)/
// The answer and edge tools of the connector the profile names, whatever the edge's own guard says.
const connectorKey = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
export function brokerOnly(tool: string, server: string | null = edgeState.server): boolean {
  if (BROKER_ONLY.test(tool)) return true
  if (!server || !connectorKey(server)) return false
  const m = tool.match(/^mcp__(.+)__(attention_answer|edge_[a-z_]+)$/i)
  return !!m && m[1]!.toLowerCase().replace(/[^a-z0-9]+/g, '_').includes(connectorKey(server))
}
const LISTEN_MS = 20_000
const LISTEN_SLOW_MS = 60_000
const STAND_IN_LISTEN_MS = 60_000
const STAND_IN_RETRY_MS = 600_000
const RESEND_MS = 600_000
let listening = false
let lastListen = -Infinity
let lastResend = -Infinity
let lastStandIn = -Infinity
let standingIn = false
const STAND_IN_SESSIONS = 20 // in one call (edges/README.md)
// Cards sent as a stand-in, so their closing is sent as one too.
const stoodInFor = new Set<string>()
// What the edge last did, for /needs-attention doctor. Times are this session's clock.
export const edgeDiag = { publishAt: 0, published: 0, listenAt: 0, listens: 0, known: null as string[] | null, answers: 0, delivered: 0, stale: 0, errorAt: 0, error: '' }
export const noteError = (now: number, err: unknown) => { edgeDiag.errorAt = now; edgeDiag.error = String(err).slice(0, 200); diag.note('broker-error', edgeDiag.error) }

// --- network gate ----------------------------------------------------------------------------
// A broker call that cannot reach the network fails only once its timeout fires, and Claude Code
// posts every failed connector call into the conversation, waking the agent for nothing. Asleep
// with the lid closed, a Mac wakes for a few seconds at a time (DarkWake) with no network: every
// waiting session's check failed at once, sixteen in one second. So the edge stops calling while
// the network is out and starts again when it is back:
//   - the local poll runs every 2 s, so a gap of 30 s between polls means the machine slept: the
//     edge holds its calls, then probes before calling again;
//   - a call that fails the way an unreachable network fails (timed out, DNS, refused, reset)
//     holds them too;
//   - while held, a plain HTTP request to the portal (profile "broker_probe" overrides the URL)
//     probes every 15 s, then 30 s, then each minute. Any HTTP answer means the network is back;
//     the probe is not a connector call, so a failed one posts nothing to the conversation;
//   - back online, the session checks for answers at once and sends what changed meanwhile.
// A failure that is not the network (the tool answered with an error) keeps its 60 s backoff.
export const WAKE_GAP_MS = 30_000
export const WAKE_SETTLE_MS = 15_000
const PROBE_FIRST_MS = 15_000
const PROBE_MAX_MS = 60_000
const PROBE_TIMEOUT_MS = 5_000
export const DEFAULT_PROBE_URL: string | null = EDGE.probeUrl
const NETWORK_FAILURE = /timed? ?out|fetch failed|network|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENETDOWN|socket hang up|getaddrinfo|\bdns\b/i
export const isNetworkFailure = (err: unknown) => NETWORK_FAILURE.test(String((err as any)?.message ?? err))
// 0 while online; otherwise when the edge went offline and why.
export const net = { offlineSince: 0, reason: '', nextProbeAt: 0, probeEvery: PROBE_FIRST_MS, probing: false, wakes: 0, outages: 0 }
export function goOffline($: any, now: number, reason: string, settleMs = PROBE_FIRST_MS) {
  if (!net.offlineSince) {
    net.offlineSince = now
    net.outages++
    net.probeEvery = PROBE_FIRST_MS
    dlog($, `needs-attention: network unavailable (${reason}); broker calls paused until it is back`)
  }
  net.reason = reason
  net.nextProbeAt = Math.max(net.nextProbeAt, now + settleMs)
}
// Called on each sync that may reach the broker (poll() notes sleep first). True when it may call now.
export async function edgeOnline($: any, now: number): Promise<boolean> {
  if (!net.offlineSince) return true
  if (net.probing || now < net.nextProbeAt) return false
  net.probing = true
  try {
    // With no probe URL, the edge's own next call is the probe, after the usual backoff.
    if (edgeState.probeUrl) {
      const timeout = $.clock.sleep(PROBE_TIMEOUT_MS).then(() => { throw new Error('probe timed out') })
      await Promise.race([$.http.fetch(edgeState.probeUrl, { method: 'GET' }), timeout])
    }
    dlog($, `needs-attention: network back after ${Math.round((now - net.offlineSince) / 1000)}s; broker calls resumed`)
    net.offlineSince = 0
    net.reason = ''
    net.nextProbeAt = 0
    edgeState.quietUntil = 0
    lastListen = -Infinity
    return true
  } catch {
    net.probeEvery = Math.min(net.probeEvery * 2, PROBE_MAX_MS)
    net.nextProbeAt = now + net.probeEvery
    return false
  } finally {
    net.probing = false
  }
}
// What the band points at the doctor for: a version this session should leave, a broker error
// the edge has not recovered from, or a network out for ten minutes. A short outage, a wake and
// a failure that has since recovered say nothing: the edge repairs those itself.
export function doctorHint(now: number): string | null {
  const behind = staleness(freshness)
  if (behind) return behind.kind === 'restart' ? `/reload-plugins to load ${behind.version}` : `${behind.version} available: /needs-attention update`
  const lastOk = Math.max(edgeDiag.listenAt, edgeDiag.publishAt)
  if (edgeDiag.error && edgeDiag.errorAt > lastOk && !isNetworkFailure(edgeDiag.error)) return 'broker error'
  if (edgeState.server && net.offlineSince && now - net.offlineSince > 600_000) return 'broker offline'
  return null
}

// A broker call failed: hold every call while the network is out, else back off 60 s. A process
// with no session is not an error of the broker's: it stands down.
export function brokerFailed($: any, now: number, err: unknown, what: string) {
  if (isNoSession(err)) return noSession($, now)
  noteError(now, err)
  if (isNetworkFailure(err)) goOffline($, now, `${what}: ${String((err as any)?.message ?? err).slice(0, 80)}`)
  else {
    edgeState.quietUntil = now + 60_000
    dlog($, `needs-attention: broker ${what} failed, retrying in 60s: ${String(err).slice(0, 160)}`)
  }
}
export const pushed = new Map<string, string>()
// Cards the broker refused: tried again after a minute, then twice as long each time up to the
// resend, or at once when they change (a closed card's stamp is '').
const refused = new Map<string, { stamp: string; until: number; every: number }>()
// The broker's marker is an optional string: leave it out rather than send null.
export const withMarker = (m: string | null | undefined) => (m ? { marker: m } : {})
// $.mcp.call has no timeout of its own. Over a socket that died while the Mac slept, a call hangs
// until Claude Code gives up minutes later, holds `listening` the whole time and then posts the
// failure into the conversation. Racing it fails it as "timed out" (a network failure, which
// pauses the edge and starts the probe) long before that. The call itself cannot be cancelled.
export const EDGE_CALL_TIMEOUT_MS = 15_000
export async function edgeCall($: any, tool: string, args: Record<string, unknown>) {
  if (!edgeState.server) return null
  const timeout = $.clock.sleep(EDGE_CALL_TIMEOUT_MS).then(() => { throw new Error(`${tool}: timed out after ${EDGE_CALL_TIMEOUT_MS / 1000}s`) })
  timeout.catch(() => {})
  const r: any = await trace.timed<any>(`broker: ${tool}`, () => Promise.race([$.mcp.call(edgeState.server!, tool, args), timeout]))
  const text = (r?.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('')
  if (r?.isError) throw new Error(`${tool}: ${text.slice(0, 200)}`)
  hasSession()
  return text ? JSON.parse(text) : {}
}
// After a sync: send this lane's asks whose state changed since they were last sent. The broker
// keeps nothing worth keeping, so every open ask is sent again every ten minutes too, in case it
// was reset.
export async function brokerPublish($: any, now: number, host: EdgeHost) {
  const { lane, requests: lastRequests } = host
  if (!edgeState.server || net.offlineSince || now < edgeState.quietUntil) return
  // Every ten minutes every open ask is sent again: mark them unsent rather than forget them, so
  // one that closes meanwhile is still known to have been sent.
  if (now - lastResend > RESEND_MS) { for (const id of pushed.keys()) pushed.set(id, ''); lastResend = now }
  const isOwn = (r: NkRequest) => r.origin_lane === lane
  const others = new Set((host.standIn ?? []).map(x => x.id))
  const mine = lastRequests.filter(r => (isOwn(r) || others.has(r.id)) && !r.local)
  // updated_at: a wrap-up card's list shrinks without a new rev.
  const stamp = (r: NkRequest) => `${r.rev}:${r.state}:${r.updated_at}`
  const held = (id: string, s: string) => { const x = refused.get(id); return !!x && x.stamp === s && now < x.until }
  const changed = mine.filter(r => pushed.get(r.id) !== stamp(r) && !held(r.id, stamp(r))).map(r => r.id)
  // A sync lists open cards only: one that was sent and has since closed drops out of it, so
  // send its final state from the store, once.
  // So does one the store says the broker still holds open: sent before a reload, or by a session
  // that has ended since.
  // One this session stood in for that is still open has another sender now.
  for (const id of pushed.keys()) if (lastRequests.some(r => r.id === id && !isOwn(r) && !others.has(id))) pushed.delete(id)
  const gone = [...new Set([...pushed.keys(), ...(host.left ?? [])])].filter(id => !mine.some(r => r.id === id) && !held(id, ''))
  if (!changed.length && !gone.length) return
  const out = await ledger($, 'broker-asks', { lane, ids: [...changed, ...gone] })
  const sent: { id: string; state: string }[] = []
  let unreachable: unknown = null
  for (const rec of out.records ?? []) {
    const id = [...changed, ...gone].find(i => rec.id.endsWith(`-${i}`))
    try {
      const isOthers = !!id && (others.has(id) || stoodInFor.has(id) || (!mine.some(r => r.id === id) && !pushed.has(id)))
      await edgeCall($, 'edge_put_ask', { ask: rec, ...(isOthers && edgeState.standIn ? { standIn: true } : {}) })
      if (id && others.has(id)) stoodInFor.add(id)
      edgeDiag.publishAt = now
      edgeDiag.published++
      if (id) { sent.push({ id, state: rec.state }); refused.delete(id) }
    } catch (err) {
      // Out of reach: the rest would fail too, and all of it is sent again later. One card the
      // broker refuses must not hold back the others.
      if (isNetworkFailure(err) || isNoSession(err)) { unreachable = err; break }
      noteError(now, err)
      dlog($, `needs-attention: broker refused ${rec.id}: ${String(err).slice(0, 160)}`)
      if (id) {
        const local = mine.find(r => r.id === id)
        const every = Math.min((refused.get(id)?.every ?? 30_000) * 2, RESEND_MS)
        refused.set(id, { stamp: local ? stamp(local) : '', until: now + every, every })
        if (!local && !(host.left ?? []).includes(id)) pushed.set(id, '') // its closing still has to go
      }
      continue
    }
    if (!id) continue
    const local = mine.find(r => r.id === id)
    if (local) pushed.set(id, stamp(local))
    else { pushed.delete(id); stoodInFor.delete(id) }
  }
  if (sent.length) await aq($, 'broker-sent', { sent })
  if (unreachable) throw unreachable
  // An id the store no longer has is not sent again.
  for (const id of gone) if (!(out.records ?? []).some((rec: any) => rec.id.endsWith(`-${id}`))) pushed.delete(id)
}
export async function brokerListen($: any, now: number, host: EdgeHost) {
  const { lane, requests: lastRequests, busy: isBusy } = host
  if (!edgeState.server || listening || isBusy || net.offlineSince || now < edgeState.quietUntil) return
  const open = lastRequests.filter(r => r.origin_lane === lane && !r.local && (r.state === 'awaiting_human' || r.state === 'deferred'))
  if (!open.length) return
  const waitedMs = now - Math.min(...open.map(r => Date.parse(r.created_at) || now))
  if (now - lastListen < (waitedMs > 600_000 ? LISTEN_SLOW_MS : LISTEN_MS)) return
  lastListen = now
  listening = true
  try {
    const res = await edgeCall($, 'edge_answers', { sessionId: await $.session.id(), ...withMarker(await markerOf($)) })
    edgeDiag.listenAt = now
    edgeDiag.listens++
    edgeDiag.known = Array.isArray(res?.known) ? res.known : null
    edgeDiag.answers += (res?.answers ?? []).length
    // An ask the broker no longer knows is sent again on the next sync.
    if (Array.isArray(res?.known))
      for (const r of open) if (!res.known.includes(`na-${edgeState.install}-${r.id}`)) pushed.delete(r.id)
    for (const a of res?.answers ?? []) await applyBrokerAnswer($, a, host)
  } catch (err) {
    brokerFailed($, now, err, 'check')
  } finally {
    listening = false
  }
}
// For the wrap-up cards of ended sessions this session stands in for: once a minute for all of them,
// busy or not, since an answer to one settles its items here and needs nothing from the session.
export async function brokerStandIn($: any, now: number, host: EdgeHost) {
  const cards = host.standIn ?? []
  if (!edgeState.server || !edgeState.standIn || !cards.length || standingIn || net.offlineSince || now < edgeState.quietUntil) return
  if (now - lastStandIn < STAND_IN_LISTEN_MS) return
  lastStandIn = now
  standingIn = true
  try {
    const sessions = [...new Set(cards.map(c => c.session))]
    for (let i = 0; i < sessions.length; i += STAND_IN_SESSIONS) {
      const sessionIds = sessions.slice(i, i + STAND_IN_SESSIONS)
      const res = await edgeCall($, 'edge_answers', { sessionIds, standIn: true })
      if (Array.isArray(res?.known)) for (const c of cards) if (sessionIds.includes(c.session) && !res.known.includes(`na-${edgeState.install}-${c.id}`)) pushed.delete(c.id)
      for (const a of res?.answers ?? []) await applyBrokerAnswer($, a, host, true)
    }
  } catch (err) {
    if (isNetworkFailure(err) || isNoSession(err)) return brokerFailed($, now, err, 'check for ended sessions')
    // This session cannot do it: stop asking for a while, so another takes over. Its own cards go on.
    edgeState.standInQuietUntil = now + STAND_IN_RETRY_MS
    noteError(now, err)
    dlog($, `needs-attention: broker check for ended sessions failed, left to another session: ${String(err).slice(0, 160)}`)
  } finally {
    standingIn = false
  }
}
// Fits while the ask is still open here. Typing into the session closes its turn-end cards
// locally ('answered-here') and moves them on at the broker, so that is what makes an answer
// stale. The message count is not compared: a restart or resume reads the conversation back with
// a different count although nobody typed, which refused current answers.
export function brokerAnswerFits(r: NkRequest | undefined) {
  return !!r && (r.state === 'awaiting_human' || r.state === 'deferred')
}
export async function applyBrokerAnswer($: any, a: any, host: EdgeHost, isStandIn = false) {
  const { requests: lastRequests } = host
  const localId = String(a.askId ?? '').slice(`na-${edgeState.install}-`.length)
  const r = lastRequests.find(x => x.id === localId)
  const marker = await markerOf($)
  let result: 'delivered' | 'stale' = 'stale'
  if (brokerAnswerFits(r)) {
    const res = await aq($, 'respond', { id: localId, rev: r!.rev, response: a.response, text: a.text, via: typeof a.via === 'string' ? a.via : 'broker' })
    if (res.ok) result = 'delivered'
  }
  edgeDiag[result]++
  await edgeCall($, 'edge_ack', { answerId: a.answerId, result, ...(isStandIn ? { standIn: true } : withMarker(marker)) }).catch(() => {})
  if (result === 'delivered') host.onDelivered()
}
