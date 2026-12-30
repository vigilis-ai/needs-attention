// An answer given in the pane of the session that asked. Claude Code lets a prompt submitted from the
// person's own press start a turn that counts as theirs (PromptSubmitArgs.consent), so Auto mode can
// weigh the answer as their word. An explicit rule can still refuse the action.
//
// Only that press can do it: the submit is made inside its handler, and the engine alone decides
// whether a person was behind it. Anything else, such as an answer from another session's pane, a
// broker or a phone, goes by the queue as a message from this mod.
import type { NkRequest } from '../types'
import * as diag from './diag.ts'
import { stripMd } from './detect.ts'
import { aq } from './store-client.ts'
import { whyItAsks } from '../store/approval.mjs'

type Lane = { lane: string; token: string }
type Answer = { rev: number; marker: string; text: string; queuedAt?: number; started?: true }
const LEAD = 'I answered this card myself, in the Needs Attention pane of this session.'
const FORM = /^\[needs-attention [^\]]+\] I answered this card myself\b/
const CONSENT_MAX = 4096
// An answer the host took, whose turn has not started this long into an idle session, was lost.
const LOST_MS = 60_000

// Answers on their way from a press, by card. The poll leaves these cards alone: the answer is
// pending in the store until its turn starts, so a session that ends first still gets it.
const answers = new Map<string, Answer | null>()
export function isAnsweringHere(id: string, now: number, isBusy: boolean) {
  const a = answers.get(id)
  if (a === undefined) return false
  if (!a?.queuedAt || a.started) return true
  if (isBusy) a.queuedAt = now // Waiting its turn behind the running one.
  if (now - a.queuedAt < LOST_MS) return true
  diag.note('answer', `${id}: taken, but its turn never started; left to the queue`)
  answers.delete(id)
  return false
}
export const forgetAnswers = () => answers.clear()

// What the card draws of its question, and so all that an answer to it can agree to.
export function shownAsk(r: NkRequest) {
  const ask = stripMd(r.ask)
  return ask !== stripMd(r.title) && !/\*\*Decision:\*\*/.test(r.ask) ? ask : ''
}
export const canAnswerHere = (r: NkRequest, response: string, lane: string, surface: string) =>
  response === 'reply' && surface === 'terminal' && r.origin_lane === lane && r.kind !== 'approval' && r.kind !== 'refusal'

// Quoted line by line, so nothing in the question can pass for the person's answer.
const quoted = (r: NkRequest) => [stripMd(r.title), shownAsk(r), whyItAsks(r)].filter(Boolean).join('\n').split('\n').map(l => `> ${l}`).join('\n')

// Before the store has the answer, so no poll can deliver it first.
export const beginAnswer = (id: string) => { answers.set(id, null) }
export const dropAnswer = (id: string) => { answers.delete(id) }

// Called from the press's handler, before it returns. `onFailed` lets the queue deliver it instead.
export function submitAnswer($: any, r: NkRequest, answer: string, rev: number, here: { marker: string; next: string }, onFailed: () => void) {
  const question = quoted(r)
  const text = `${here.marker} ${LEAD}\n\nThe card asked:\n${question}\n\nMy answer: "${answer}"\n\nThis answers what the card asked and nothing more. ${here.next}`
  const mine: Answer = { rev, marker: here.marker, text }
  answers.set(r.id, mine)
  const failed = (why: string) => {
    if (answers.get(r.id) !== mine || mine.started) return
    answers.delete(r.id)
    diag.note('answer', `${r.id}: not taken as the person's (${why}), left to the queue`)
    onFailed()
  }
  const words = `I answered Needs Attention card ${r.id} in the session that asked. My answer: "${answer}". The card asked:\n${question}`
  // Resolves once the answer's turn started, or once it is queued behind the running one.
  void Promise.resolve($.prompt.submit({ text, asUser: true, consent: words.slice(0, CONSENT_MAX) }))
    .then(async (s: any) => {
      if (s && 'drop' in s && s.drop) return failed(String(s.drop).slice(0, 120))
      mine.queuedAt = Number(await $.clock.now())
    }).catch((err: unknown) => failed(String(err).slice(0, 120)))
}

// Another plugin's prompt in this form is refused. This mod's own is the one just pressed.
export function checkAnswer(e: any) {
  if (e.origin?.kind !== 'plugin' || !FORM.test(e.text)) return
  if (e.origin.name === 'needs-attention' && [...answers.values()].some(a => a?.text === e.text)) return
  return { drop: 'Needs Attention: this answer did not come from a press in this session.' }
}

export const answerIn = (text: unknown) =>
  typeof text === 'string' ? [...answers].find(([, a]) => a && text.includes(a.marker))?.[0] : undefined

// The answer's turn started: only now does the store count it as delivered.
export async function answerArrived($: any, id: string, me: Lane) {
  const a = answers.get(id)
  if (!a || a.started) return
  a.started = true
  const send = async () => aq($, 'delivered', { id, ...me, rev: a.rev, session: await $.session.id(), via: 'pane-press' })
  let ack = await send().catch((err: unknown) => ({ ok: false, error: String(err) }))
  if (!ack.ok && ack.error !== 'stale') ack = await send().catch((err: unknown) => ({ ok: false, error: String(err) }))
  diag.note('answer', ack.ok ? `${id}: started a turn as the person's` : `${id}: in the conversation, not recorded: ${ack.error}`)
  // Unrecorded, the poll takes over: it finds the marker in the conversation and only records it.
  if (answers.get(id) === a) answers.delete(id)
}
