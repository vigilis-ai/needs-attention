// The notice that Auto mode refused an action after a card reply (hooks/refusal.ts says what is in
// it, store/aq.mjs keeps it). A card reply reaches the session as a message from this mod, which
// Auto mode does not take as the person's approval, so the notice sends them to the session itself.
//
// The window: from the delivery of a card reply until the person next types here. A refusal in it is
// surfaced, whatever it was for: the timing says when to tell them, never what they approved.
import type { NkRequest } from '../types'
import * as diag from './diag.ts'
import type { PushTarget } from './refusal.ts'
import { describeRefusal, isAboutRefusal, pushSource, wasRefused } from './refusal.ts'
import { aq } from './store-client.ts'

type Lane = { lane: string; token: string; cwd: string }
// Module state starts over on a hot reload: a refusal between it and the next reply gives no notice.
let repliedTo: string | null = null
let raised = false
let noting: Promise<unknown> = Promise.resolve()

export const replied = (id: string | null) => { const was = repliedTo; repliedTo = id; return was }
export const isNoticeOpen = (requests: NkRequest[], lane: string) =>
  raised || requests.some(r => r.kind === 'refusal' && r.lanes.some(l => l.lane === lane && l.outcome === 'open'))

const hash = async (...parts: unknown[]) => {
  const bytes = new TextEncoder().encode(JSON.stringify(parts))
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32)
}

async function targetOf($: any, command: unknown, cwd: string): Promise<PushTarget | undefined> {
  const from = pushSource(command, cwd)
  if (!from) return undefined
  const git = async (...args: string[]) => {
    const r = await $.process.run(['git', ...from.cwds.flatMap(d => ['-C', d]), ...args], { timeoutMs: 3000 }).catch(() => null)
    return r?.exitCode === 0 ? String(r.stdout ?? '').trim() : ''
  }
  const [url, commit] = await Promise.all([
    git('remote', 'get-url', '--push', '--all', '--', from.remote),
    from.ref === null ? '' : git('rev-parse', '--verify', '--end-of-options', `${from.ref}^{commit}`),
  ])
  // More than one address is more than one push.
  if (!url || /\s/.test(url)) return undefined
  return { url, ...(/^[0-9a-f]{40,64}$/.test(commit) ? { commit } : {}) }
}

export function noteRefusal($: any, e: any, me: Lane): Promise<unknown> {
  const reply_to = repliedTo
  if (!reply_to) return Promise.resolve()
  if (!wasRefused(e.reason)) { diag.note('refusal', `no verdict on ${e.tool_name}: no notice`); return Promise.resolve() }
  const work = async () => {
    const session = String(await $.session.id())
    const cwd = typeof e.cwd === 'string' && e.cwd ? e.cwd : me.cwd
    const command = e.tool_name === 'Bash' ? e.tool_input?.command : undefined
    const target = await targetOf($, command, cwd)
    const { title, ...refusal } = describeRefusal({ tool: e.tool_name, input: e.tool_input, cwd, target })
    // What the call does, without Claude's words for it, which change from one try to the next.
    const call = command === undefined ? e.tool_input : { ...e.tool_input, description: undefined }
    // The call, then what it would act on: the same call on something else replaces the older notice.
    const key = `${await hash(session, e.tool_name, call)}:${await hash(cwd, target ?? null)}`
    const r = await aq($, 'refused', { ...me, session, key, title, reply_to,
      refusal: { ...refusal, ...(e.agent_id !== undefined ? { subagent: true } : {}) } })
    if (r.ok) raised = true
    diag.note('refusal', r.ok ? `${e.tool_name} after ${reply_to}: ${r.id}${r.deduped ? ' (already noted)' : ''}` : `not noted: ${r.error}`)
  }
  noting = Promise.all([noting, work().catch(err => diag.note('refusal', `not noted: ${String(err).slice(0, 160)}`))])
  return noting
}

// A question about the refused action goes on its notice, to be answered in the session: as a card it
// would take one more reply that Auto mode does not accept. False when it is about something else, or
// no notice is open: then it is a card like any other.
export async function holdQuestion($: any, me: Lane, requests: NkRequest[], title: string, ask = '', reply?: string): Promise<boolean> {
  await noting
  if (!isNoticeOpen(requests, me.lane)) return false
  const fresh = await aq($, 'list', {})
  if (!Array.isArray(fresh.requests)) return false
  const open = (fresh.requests as NkRequest[]).filter(r => r.kind === 'refusal' && r.brief?.refusal && r.lanes.some(l => l.lane === me.lane && l.outcome === 'open'))
  if (!open.length) { raised = false; return false }
  const about = (rs: NkRequest[]) => isAboutRefusal(rs.map(r => r.brief!.refusal!), `${title} ${ask}`, reply)
  if (!about(open)) return false
  const named = open.filter(r => about([r]))
  const r = await aq($, 'refusal-question', { ...me, question: title, ids: named.map(x => x.id) })
  return r.ok === true && r.attached > 0
}

export async function closeNotices($: any, me: Lane, requests: NkRequest[], note: string) {
  repliedTo = null
  await noting
  if (!isNoticeOpen(requests, me.lane)) return
  const r = await aq($, 'refusals-close', { ...me, note })
  if (r.ok) raised = false
}

export function refusalButtons({ Button }: any, r: NkRequest, isHere: boolean, kb: (k: string) => object, onCopy: () => void, onResume: () => void) {
  const label = r.brief?.refusal?.copy === 'approval' ? 'Copy approval text' : 'Copy review prompt'
  return [
    <Button key={`refusal-copy-${r.id}`} label={label} {...(isHere ? { variant: 'primary' } : {})} {...kb('c')} onPress={onCopy} />,
    ...(isHere ? [] : [<Button key={`refusal-resume-${r.id}`} label="Copy resume command" {...kb('l')} onPress={onResume} />]),
  ]
}

export function refusalBody({ Text }: any, r: NkRequest, isHere: boolean) {
  const b = r.brief?.refusal
  if (!b) return null
  return [
    <Text key="action">Blocked{b.subagent ? ' in a subagent' : ''}: <Text bold>{b.action}</Text></Text>,
    ...(b.effect ? [<Text key="effect" color="yellow">Riskiest effect: {b.effect}</Text>] : []),
    ...(b.says ? [<Text key="says" dimColor>Claude says: “{b.says}”</Text>] : []),
    ...(!b.effect && !b.says ? [<Text key="unknown" color="yellow">Its effect is not known: ask the session to show it first.</Text>] : []),
    ...(b.question ? [<Text key="question">The session asks: {b.question}</Text>] : []),
    <Text key="how" color="cyan">{isHere ? 'Type your approval in this session.' : `Type your approval in the ${r.origin_lane} session. If it is still open, go to that window.`}</Text>,
  ]
}
