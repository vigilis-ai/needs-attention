// What turns the end of a turn into a Needs Attention card. Pure text in, card out: no engine
// calls, so the hooks module, the unit tests and the sample corpus (tests/corpus, refreshed by
// bin/turn-end-corpus) all run the same code. Only read when the person's profile turns
// auto_cards on; the text stays in the local queue.

import { world as activeWorld } from '../world/active.mjs'

export const GO_AHEAD = /\b(should I|shall I|want me to|do you want me to|ok(ay)? to|go ahead|proceed|ready for me to)\b/i

export const stripMd = (t: string) => (t ?? '').replace(/\*\*|__|`/g, '')
const clip = (t: string, n: number) => (t.length > n ? t.slice(0, n - 1) + '…' : t)

// The question a turn ended on, if its last paragraph asks one.
export function questionOf(text: string): { title: string; ask: string; goAhead: boolean } | null {
  const paras = (text ?? '').trim().split(/\n\s*\n/).map(p => p.trim()).filter(Boolean)
  const last = paras.at(-1) ?? ''
  if (!last || last.endsWith('```')) return null
  // Not a question for the person: one the turn answers itself ("**Public?** No, it's private.")
  // and a "?" inside a URL or path. A question followed by more explanation still counts.
  // A sentence ends at . ! or ? followed by a space or the end, so "release it as 2.15.3?" is one.
  const questions = [...last.matchAll(/(?:[^.?!\n]|[.!](?=[A-Za-z0-9_/-]))*\?/g)]
    .filter(m => {
      const after = last.slice(m.index! + m[0].length)
      return /^($|[\s*_`"'”’)\]])/.test(after) && !/^[*_`"'”’)\]]*\s*[*_]*(yes|no)\b/i.test(after)
    })
    .map(m => m[0].replace(/[*_`#>]/g, '').trim().replace(/^["'”’)\]]+\s*/, '')).filter(q => q.length > 3)
  const ask = last.length < 200 && paras.length > 1 ? `${paras.at(-2)}\n\n${last}` : last
  if (questions.length) return { title: clip(questions[0]!, 100), ask: clip(ask, 1200), goAhead: GO_AHEAD.test(questions.join(' ')) }
  // An offer is a yes/no question without the "?": "If you want, I can look into X.", "I can open
  // an issue if you'd like.", "Say the word and I'll retry." It becomes a go-ahead card.
  const offer = offerOf(last)
  if (offer) return { title: clip(offer, 100), ask: clip(ask, 1200), goAhead: true }
  // A closing list of what is left for the person: "Still open:", "Two steps need your yes:".
  const open = openItemsOf(paras)
  if (open) return { title: clip(open.title, 100), ask: clip(open.ask, 1200), goAhead: open.goAhead }
  // The ask is often a paragraph or two above a closing summary or caveat list: an offer or a
  // "Want me to …?" there is still waiting. Only the agent offering or asking to act counts.
  for (const p of paras.slice(-3, -1).reverse()) {
    const asked = offerOf(p) ?? sentencesOf(p).filter(t => t.endsWith('?') && GO_AHEAD.test(t)).at(-1)
    if (asked) return { title: clip(asked, 100), ask: clip(`${p}\n\n${last}`, 1200), goAhead: true }
  }
  // The turn stopped while saying what it would do next ("Writing the final plan."): it waits on a nudge.
  const plain = stripMd(last).trim()
  if (paras.length > 1 && STALL.test(plain)) return { title: clip(`Stopped at: ${plain}`, 100), ask: clip(ask, 1200), goAhead: true }
  return null
}

const STALL = /^(now |next,? )?(?!waiting|watching|polling|nothing|everything)[A-Z][a-z]+ing\b[^.?!\n]{0,60}(\.|…|\.\.\.)?$/i

// A lead line that hands the next move to the person, not one that only informs ("Two things to know:").
export const OPEN_LEAD = /\b(still (open|with you|your call|to do|waiting on (you|your)|needs?)|needs? (your|you)\b|waiting on (you|your)|your (call|yes|go)\b|left (for you|open)|(things?|items?|steps?) (are |is )?(still )?(left|open)\b|before it goes|for you to|not (done|covered|fixed) yet|not covered( by)?|I'd (suggest|recommend|propose))/i
const ITEM = /^\s*([-*•]|\d+[.)])\s+/

// The list a turn ends on when its lead line hands the next move to the person: the lead is the
// last paragraph's first line, or a one-line paragraph just before a list.
export function openItemsOf(paras: string[]): { title: string; ask: string; goAhead: boolean } | null {
  const last = paras.at(-1) ?? ''
  const lines = last.split('\n')
  let lead: string | undefined, items: string[]
  const endsColon = (l: string) => /:\s*$/.test(stripMd(l).replace(/\*+\s*$/, ''))
  if (lines.length > 1 && endsColon(lines[0]!) && lines.slice(1).some(l => ITEM.test(l))) {
    lead = lines[0]; items = lines.slice(1)
  } else {
    const prev = paras.at(-2)
    if (!prev || prev.includes('\n') || !endsColon(prev) || !ITEM.test(lines[0]!)) return null
    lead = prev; items = lines
  }
  const plainLead = stripMd(lead!).replace(/^[#>\s]+/, '').replace(/:\s*$/, '').trim()
  // One sentence: a lead that explains first ("These links need you signed in. I checked…:") only informs.
  if (!OPEN_LEAD.test(plainLead) || /[.!?]\s/.test(plainLead)) return null
  const first = stripMd(items.find(l => ITEM.test(l)) ?? '').replace(ITEM, '').replace(/\s+/g, ' ').trim()
  return { title: `${plainLead}: ${first}`, ask: `${lead}\n${items.join('\n')}`, goAhead: /\b(yes|go)\b/i.test(plainLead) }
}

// Sentences of a paragraph, split at . ! or ? followed by a space or the end.
const sentencesOf = (t: string) =>
  (stripMd(t).replace(/\s+/g, ' ').match(/(?:[^.!?]|[.!?](?=[A-Za-z0-9_/-]))+(?:[.!?]+|$)/g) ?? []).map(x => x.trim()).filter(x => x.length > 3)

// The person decides; the agent does it. Not an instruction to the person ("delete it if you want").
export const OFFER = new RegExp([
  String.raw`\bif you('d)? (want|like|prefer)( (it|that|this|one|me to))?\b[^.]{0,12}?,? (I can|I'll|I could|I'd)\b`,
  String.raw`\b(I can|I could|I'll|I'd be happy to|happy to)\b[^.]{0,200}\bif (you('d)? (like|want|prefer)|(that's|it's|it would be) (useful|helpful)|helpful)\b`,
  String.raw`\bsay the word\b`,
  String.raw`\bsay (so|if you want (it|that|this|them|me to))\b[^.]{0,80}\b(I'll|and I)\b`,
  String.raw`\b(say|tell me) if you want (it|that|this|them|me to)\b`,
  String.raw`(^|[.!?] )want me to\b`,
].join('|'), 'i')

export function offerOf(text: string): string | null {
  return sentencesOf(text).filter(t => OFFER.test(t)).at(-1) ?? null
}

// The closing block a turn can end with: a bold heading, a short list under it, and for a decision a
// footer. The prompts (store/tools.mjs) ask for these forms; the one-line forms before 1.7 are still read.
//   **Decision needed:** <question>        **Open items, waiting for your go-ahead:**
//   1. (Recommended) <option>              - **Do:** <item>
//   2. <option>                            - **File:** <item>
//   *prod, reversible · late · ops*
type Block = { start: number; end: number; inline: string; items: string[] }
const indentOf = (l: string) => l.length - l.trimStart().length
// The last line `head` matches, with the list under it. A line indented past the first item (a wrapped
// line, a point under it) belongs to the item above it.
// With `wraps`, the heading's own text can run onto the lines below it, up to a line `wraps` refuses.
function blockOf(lines: string[], head: RegExp, wraps?: (l: string) => boolean): Block | null {
  const start = lines.findLastIndex(l => head.test(l))
  if (start < 0) return null
  let inline = lines[start]!.replace(head, '').trim()
  const items: string[] = []
  let end = start + 1, indent = 0
  while (wraps && lines[end]?.trim() && !ITEM.test(lines[end]!) && wraps(lines[end]!)) inline = `${inline} ${lines[end++]!.trim()}`.trim()
  let i = end
  if (!lines[i]?.trim()) i++
  while (i < lines.length && lines[i]!.trim()) {
    const l = lines[i]!, inside = items.length > 0 && indentOf(l) >= indent + 2
    if (inside) items[items.length - 1] += ` ${l.trim()}`
    else if (ITEM.test(l)) { if (!items.length) indent = indentOf(l); items.push(l.replace(ITEM, '').trim()) }
    else break
    end = ++i
    // A blank line between two items does not end the list.
    if (!lines[i]?.trim() && ITEM.test(lines[i + 1] ?? '')) i++
  }
  return { start, end, inline, items }
}

// The open items a turn ends with (profile open_items). After "Open items" the heading says what the
// items wait for (", waiting for your go-ahead"; before 1.11.1 ", nothing needed from you"): any short
// words there are read, so a heading that drifts, or one from a session on another version, still counts.
const OPEN_LINE = /^\s*(?:[-*]\s+)?\*\*Open(?: \(\d+\)| items?(?: \(\d+\))?(?:,[^*:\n]{1,60})?)?(?::\*\*|\*\*:)\s*/i
// Items written on the heading's own line end there: a list after a blank line is something else.
function openBlockOf(lines: string[]): Block | null {
  const b = blockOf(lines, OPEN_LINE)
  return b?.inline && !lines[b.start + 1]?.trim() ? { ...b, end: b.start + 1, items: [] } : b
}
export function openLineOf(text: string): string[] {
  const b = openBlockOf((text ?? '').split('\n'))
  if (!b) return []
  return [...b.inline.split(/;/), ...b.items].map(x => stripMd(x).replace(/\s+/g, ' ').trim()).filter(x => /[A-Za-z0-9]/.test(x) && x.length > 2).slice(0, 10)
}
// The text without them, so the end-of-turn card reads the turn as before.
export function withoutOpenLine(text: string): string {
  const lines = (text ?? '').split('\n')
  for (let b = openBlockOf(lines); b; b = openBlockOf(lines)) lines.splice(b.start, b.end - b.start)
  return lines.join('\n').trimEnd()
}
// An item's proposal, written before it ("File: update the docs") or after it ("update the docs [file]").
const PROPOSAL_FIRST = /^(do(?: now)?|file|drop):\s+/i
const PROPOSAL = /\s*[\[(](do(?: now)?|file|drop)[\])]\s*$/i
export function proposalOf(item: string): { text: string; proposal?: 'do' | 'file' | 'drop' } {
  const m = item.match(PROPOSAL_FIRST) ?? item.match(PROPOSAL)
  return m ? { text: (m.index ? item.slice(0, m.index) : item.slice(m[0].length)).trim(), proposal: m[1]!.toLowerCase().replace(/ now$/, '') as 'do' | 'file' | 'drop' } : { text: item }
}
// Which of a turn's items are new, and which repeat an open one (the same words naming the work),
// each with the proposal it was written with.
export function itemsOfTurn(open: { id: string; text: string }[], texts: string[]) {
  const split = texts.map(proposalOf)
  const { raise, again } = matchItems(open, split.map(x => x.text))
  const prop = (t: string) => split.find(x => x.text.toLowerCase() === t.toLowerCase())?.proposal
  return {
    raise: raise.map(t => ({ text: t, proposal: prop(t) })),
    again: again.map(id => ({ id, proposal: split.find(x => matchItems([open.find(o => o.id === id)!], [x.text]).again.length)?.proposal })),
  }
}
export function matchItems(open: { id: string; text: string }[], texts: string[]): { raise: string[]; again: string[] } {
  const raise: string[] = [], again: string[] = []
  for (const t of texts) {
    // A text that names no work ("tidy up") matches only itself.
    const same = open.find(o => o.text.toLowerCase() === t.toLowerCase() ||
      (namingWords(o.text).size > 0 && namingWords(t).size > 0 && sameQuestion({ title: o.text }, { title: t }) && sameQuestion({ title: t }, { title: o.text })))
    if (same) { if (!again.includes(same.id)) again.push(same.id) } else if (!raise.some(r => r.toLowerCase() === t.toLowerCase())) raise.push(t)
  }
  return { raise, again }
}

const DECISION_HEAD = /^\s*(?:[-*]\s+)?\*\*Decision(?: needed)?(?::\*\*|\*\*:)\s*/i
const RECOMMENDED = /^\(recommended\)[:,]?\s*|\s*\(recommended\)$/i
const IMPACTS = ['customer', 'prod', 'repo', 'local'], STAGES = ['early', 'mid', 'late']
const WORK_TYPES = ['bugfix', 'feature', 'design', 'ops', 'security', 'research', 'docs']

// The footer's parts, when the line is one: it starts with an impact.
function footerOf(line: string | undefined): string[] | null {
  const parts = stripMd(line ?? '').replace(/[*_]/g, '').split('·').map(x => x.trim())
  return new RegExp(`^(impact:\\s*)?(${IMPACTS.join('|')})\\b`, 'i').test(parts[0]!) && (parts.length > 1 || /reversible/i.test(parts[0]!)) ? parts : null
}

// A turn's decision and where it sits, in either form, or null.
function decisionOf(text: string) {
  const lines = (text ?? '').split('\n')
  const oneLine = lines.findLastIndex(l => /\*\*Decision:\*\*/.test(l))
  const b = blockOf(lines, DECISION_HEAD, l => !footerOf(l))
  // One line that carries its fields itself, or a Decision line in mid-sentence.
  if (oneLine >= 0 && (!b || oneLine > b.start || (oneLine === b.start && (!b.items.length || /\*\*(Options|Recommend|Impact):\*\*/.test(b.inline))))) {
    const field = (name: string) => lines[oneLine]!.match(new RegExp(`\\*\\*${name}:\\*\\*\\s*([^·\\n]*)`))?.[1]?.replace(/\*\*/g, '').trim() || undefined
    return { oneLine: true, start: oneLine, end: oneLine + 1, decision: field('Decision'), options: (field('Options') ?? '').split(/;|\|/).map(o => o.trim()).filter(Boolean),
      recommendation: field('Recommend'), impact: field('Impact') ?? '', stage: field('Stage') ?? '', type: field('Type') ?? '', links: field('Links') }
  }
  if (!b) return null
  const options = b.items.map(o => stripMd(o).replace(/[*_](\(recommended\)[:,]?)[*_]/i, '$1').replace(/^[*_](?=\()|\*$/g, '').trim())
  // The footer is the next line that is not blank, when it starts with an impact.
  let at = b.end
  while (at < lines.length && !lines[at]!.trim()) at++
  const footer = footerOf(lines[at])
  // "Decision needed" written as prose, with more after it, is not the block: the turn's last question counts.
  if (!options.length && !footer && lines.slice(b.end).some(l => l.trim())) return null
  const rest = footer?.slice(1) ?? []
  const part = (words: string[]) => rest.find(x => words.some(w => new RegExp(`^(\\w+:\\s*)?${w}$`, 'i').test(x))) ?? ''
  return { oneLine: false, start: b.start, end: footer ? at + 1 : b.end, decision: stripMd(b.inline).trim(), options: options.map(o => o.replace(RECOMMENDED, '').trim()).filter(Boolean),
    recommendation: options.find(o => RECOMMENDED.test(o))?.replace(RECOMMENDED, '').trim() || undefined,
    impact: footer?.[0] ?? '', stage: part(STAGES), type: part(WORK_TYPES), links: rest.join(' ') || undefined }
}

export function parseBriefLine(text: string) {
  const d = decisionOf(text)
  if (!d?.decision) return null
  const has = (words: string[], t: string) => words.find(w => t.toLowerCase().includes(w))
  const reversible = /irreversible|not reversible/i.test(d.impact) ? false : /reversible/i.test(d.impact) ? true : undefined
  const links = linksOf(d.links)
  return { decision: d.decision, options: d.options.slice(0, 6), recommendation: d.recommendation?.slice(0, 100), impact: has(IMPACTS, d.impact), reversible,
    stage: has(STAGES, d.stage), work_type: has(WORK_TYPES, d.type), ...(links ? { links } : {}) }
}

// --- What the work belongs to, and what kind of work it is -----------------------------------
// The kinds of thing a card's work can belong to, and the words that say what kind of work a
// question is, come from the world (world/active.mjs; the shape is in world/README.md). A
// turn-end card that names none reads as "(none)" on every pivot of a ledger, and a card with no
// domain says nothing about the kind of work that waited, so both are inferred here when the
// brief line leaves them out. Pure functions: the conversation is passed in, nothing is read.

export type WorldKind = {
  key: string; ledger?: string; describe?: string
  brief?: string; find?: string; url?: string; urlPrefix?: string; lane?: string; trailer?: string; ledgerIds?: string
  upper?: boolean; max?: number
}
export type World = { name: string; kinds: WorldKind[]; briefLinks: string | null; linksNote?: string | null; shellTools?: string[]; corpusReview?: string | null; domainRules: Array<[string, RegExp]>; securityLane: RegExp | null }
export const WORLD = activeWorld as World

export type WorkMessage = { role?: string; text?: string; toolUses?: Array<{ name?: string; input?: unknown }> }
export type WorkLinks = Record<string, string[]>
export type LinksFrom = 'brief' | 'lane' | 'conversation'
export const DOMAINS = ['development', 'release-ops', 'product-design', 'security', 'comms', 'business'] as const
export type Domain = (typeof DOMAINS)[number]
export type DomainFrom = 'brief' | 'agent' | 'inferred'

const reOf = (src: string, k: WorldKind, g = false) => new RegExp(src, (g ? 'g' : '') + (k.upper ? 'i' : ''))
const norm = (k: WorldKind, id: string) => (k.upper ? id.toUpperCase() : id)
const MAX_DEFAULT = 2
const maxOf = (k: WorldKind) => k.max ?? MAX_DEFAULT
// Only non-empty kinds, in the world's order, or undefined when there are none.
const tidy = (w: World, links: Record<string, string[] | undefined>): WorkLinks | undefined => {
  const out: WorkLinks = {}
  for (const k of w.kinds) if (links[k.key]?.length) out[k.key] = links[k.key]!
  return Object.keys(out).length ? out : undefined
}

// The work a turn-end question belongs to, from its brief line's optional Links field: each
// whole token is filed under the first kind whose brief pattern it matches (a world can file an id
// that may be one of two kinds under the first, and leave the server to resolve it). Anything else is dropped rather than guessed at.
export function linksOf(text: string | undefined, w: World = WORLD) {
  const ids = (text ?? '').split(/[;,\s]+/).map(s => s.replace(/[`*()]/g, '').replace(/\.$/, '').trim()).filter(Boolean)
  const out: Record<string, string[]> = {}
  for (const k of w.kinds) {
    if (!k.brief) continue
    const re = reOf(k.brief, k)
    out[k.key] = [...new Set(ids.filter(s => re.test(s)).map(s => norm(k, s)))].slice(0, 20)
  }
  return tidy(w, out)
}

// Weights: what the person typed names the work; a commit trailer or a tracker call is the
// session acting on it; the model's own prose mentions ids in passing.
const WEIGHT = { user: 5, trailer: 4, tool: 2, assistant: 1 }

const idsIn = (w: World, text: string) => {
  const out: Record<string, string[]> = {}
  for (const k of w.kinds) {
    const found = k.find ? (text.match(reOf(k.find, k, true)) ?? []) : []
    const viaUrl = k.url ? [...text.matchAll(reOf(k.url, k, true))].map(m => `${k.urlPrefix ?? ''}${m[1]}`) : []
    out[k.key] = [...found, ...viaUrl].map(s => norm(k, s))
  }
  return out
}

// Text the person did not type: tool results, command echoes, reminders, the mod's own
// deliveries, and the summary a session continues with after running out of context.
const notTyped = (text: string) =>
  /^\s*<(command|local-command|system-reminder|bash-|tool_result)/.test(text) || text.startsWith('[needs-attention') ||
  /^This session is being continued from a previous conversation/.test(text)

const inputText = (input: unknown) => {
  if (typeof input === 'string') return input
  try { return JSON.stringify(input ?? '') } catch { return '' }
}

// The ids a conversation is about, scored across every message. An id is kept when its score
// reaches 3 (one mention by the person, or three in passing) and is at least a quarter of the
// strongest id's of its kind, so a listing of many ids in one reply does not link them all.
export function workLinksFromConversation(messages: WorkMessage[] | undefined, w: World = WORLD): WorkLinks | undefined {
  type Score = { s: number; last: number }
  const scores = new Map<string, Map<string, Score>>(w.kinds.map(k => [k.key, new Map()]))
  const add = (kind: string, id: string, wt: number, at: number) => {
    const m = scores.get(kind)!
    const e = m.get(id) ?? { s: 0, last: -1 }
    e.s += wt; e.last = at; m.set(id, e)
  }
  const addAll = (text: string, wt: number, at: number) => {
    for (const [kind, ids] of Object.entries(idsIn(w, text))) for (const id of ids) add(kind, id, wt, at)
  }
  ;(messages ?? []).forEach((m, at) => {
    const text = typeof m?.text === 'string' ? m.text : ''
    if (m?.role === 'user') { if (text && !notTyped(text)) addAll(text, WEIGHT.user, at) }
    else if (text) addAll(text, WEIGHT.assistant, at)
    for (const t of m?.toolUses ?? []) {
      const s = inputText(t?.input)
      if (!s) continue
      const ids = idsIn(w, s)
      for (const k of w.kinds) {
        const trailers = new Set(k.trailer ? [...s.matchAll(reOf(k.trailer, k, true))].map(x => norm(k, x[1]!)) : [])
        for (const id of trailers) add(k.key, id, WEIGHT.trailer, at)
        for (const id of ids[k.key] ?? []) if (!trailers.has(id)) add(k.key, id, WEIGHT.tool, at)
      }
    }
  })
  const out: Record<string, string[]> = {}
  for (const k of w.kinds) {
    const rows = [...scores.get(k.key)!.entries()].sort((a, b) => b[1].s - a[1].s || b[1].last - a[1].last)
    const top = rows[0]?.[1].s ?? 0
    out[k.key] = rows.filter(([, v]) => v.s >= 3 && v.s >= top / 4).slice(0, maxOf(k)).map(([id]) => id)
  }
  return tidy(w, out)
}

// A lane can carry the work it is for in its name (an investigation lane can run a feedback id and
// a requirement id together). Only kinds with a lane pattern are read, without a word boundary, since the ids run
// straight on from each other.
export function workLinksFromLane(lane: string | undefined, w: World = WORLD): WorkLinks | undefined {
  const out: Record<string, string[]> = {}
  for (const k of w.kinds) {
    if (!k.lane) continue
    out[k.key] = [...new Set(((lane ?? '').match(reOf(k.lane, k, true)) ?? []).map(s => norm(k, s)))].slice(0, maxOf(k))
  }
  return tidy(w, out)
}

// The links a turn-end card goes out with: the brief line's when it has one, else the lane's
// and the conversation's together. `from` names the strongest source, for the ledger.
export function workLinksOf({ brief, lane, messages }: { brief?: WorkLinks; lane?: string; messages?: WorkMessage[] }, w: World = WORLD): { links: WorkLinks; from: LinksFrom } | undefined {
  if (brief && Object.values(brief).some(v => v?.length)) return { links: brief, from: 'brief' }
  const fromLane = workLinksFromLane(lane, w), fromConversation = workLinksFromConversation(messages, w)
  if (!fromLane && !fromConversation) return undefined
  const out: Record<string, string[]> = {}
  for (const k of w.kinds) out[k.key] = [...new Set([...(fromLane?.[k.key] ?? []), ...(fromConversation?.[k.key] ?? [])])].slice(0, maxOf(k))
  return { links: tidy(w, out) ?? {}, from: fromLane ? 'lane' : 'conversation' }
}

// The brief line's Type, mapped onto the ledger's domains.
const DOMAIN_OF_WORK_TYPE: Record<string, Domain> = {
  bugfix: 'development', feature: 'development', research: 'development', docs: 'development',
  design: 'product-design', ops: 'release-ops', security: 'security',
}

// The domain a card goes out with: the brief line's Type when it has one, else the world's
// words, else development. Always answers: a card with no domain pivots as "(none)".
export function domainOf({ title, ask, lane, work_type }: { title?: string; ask?: string; lane?: string; work_type?: string }, w: World = WORLD): { domain: Domain; from: DomainFrom } {
  const typed = work_type && DOMAIN_OF_WORK_TYPE[work_type]
  if (typed) return { domain: typed, from: 'brief' }
  const text = stripMd(`${title ?? ''}\n${ask ?? ''}`)
  for (const [domain, re] of w.domainRules) if ((DOMAINS as readonly string[]).includes(domain) && re.test(text)) return { domain: domain as Domain, from: 'inferred' }
  if (w.securityLane?.test(lane ?? '')) return { domain: 'security', from: 'inferred' }
  return { domain: 'development', from: 'inferred' }
}

export type TurnEndCard = {
  title: string
  ask: string
  goAhead: boolean
  options?: string[]
  brief?: NonNullable<ReturnType<typeof parseBriefLine>>
  situation?: string
}

// The card a turn's final text raises, or null: a decision block wins, else a question its last
// paragraph asks.
export function turnEndCardOf(text: string): TurnEndCard | null {
  const q = questionOf(text)
  const b = parseBriefLine(text)
  if (!q && !b) return null
  const options = b && b.options.length >= 2 ? b.options : undefined
  // What the turn said just before its decision, without the options and footer.
  const d = b ? decisionOf(text) : null
  const rest = d && !d.oneLine ? (text ?? '').split('\n').toSpliced(d.start, d.end - d.start).join('\n') : text ?? ''
  const before = rest.trim().split(/\n\s*\n/).filter(p => !/\*\*Decision:\*\*/.test(p)).at(-1)?.trim()
  return {
    title: clip(b?.decision ?? q!.title, 100),
    ask: b ? clip(b.decision, 1200) : q!.ask,
    goAhead: b ? GO_AHEAD.test(b.decision) && !options : q!.goAhead,
    ...(options ? { options } : {}),
    ...(b ? { brief: b, ...(before ? { situation: clip(stripMd(before).replace(/\s+/g, ' '), 600) } : {}) } : {}),
  }
}

// A card for a reply the person says needed one (/needs-attention missed): what detection makes of
// it if anything, else its last paragraph, titled by that paragraph's last sentence.
export function missedCardOf(text: string): TurnEndCard | null {
  const found = turnEndCardOf(text)
  if (found) return found
  const last = (text ?? '').trim().split(/\n\s*\n/).map(p => p.trim()).filter(Boolean).at(-1)
  if (!last) return null
  // The offer or request the person is answering, wherever it sits in the paragraph; else its last sentence.
  const sentences = sentencesOf(last)
  const title = sentences.filter(t => OFFER.test(t) || /\b(let me know|tell me|confirm|decide|choose|pick)\b/i.test(t)).at(-1) ?? sentences.at(-1) ?? stripMd(last)
  return { title: clip(title, 100), ask: clip(last, 1200), goAhead: GO_AHEAD.test(last) }
}

// What is kept of a reply as a corpus example: its last three paragraphs, at most 4,000 characters.
export const endingTail = (text: string) => (text ?? '').trim().split(/\n\s*\n/).slice(-3).join('\n\n').slice(-4000)

// Text typed into a session that is not a reply to its open end-of-turn card: a shell line meant
// for a terminal (`claude --resume …`, `! npm test`, `cd …`, `git …`) or a lone path or URL.
// Typing one of these must not close the card as answered here.
// The world can add its own command-line tools to the usual ones.
const SHELL_TOOLS = ['cd', 'git', 'gh', 'npm', 'npx', ...(WORLD.shellTools ?? [])].map(t => t.replace(/[^A-Za-z0-9_-]/g, ''))
const SHELL_LINE = new RegExp(String.raw`^(!|\$\s|claude(\s+-|$)|(${SHELL_TOOLS.join('|')})\s+\S)`)
export function notAReply(text: string): boolean {
  const t = (text ?? '').trim()
  if (!t || t.includes('\n')) return false
  return SHELL_LINE.test(t) || /^(~|\.{0,2}\/|https?:\/\/)\S+$/.test(t)
}

// What the person typed into a session with an end-of-turn card open (docs/scenarios.md, S1–S3).
// 'question': they only asked something ("why?", "what are the 3 ideas?"), so the decision is still
// theirs and the card stays open. 'answer': anything else, which settles the question the turn
// ended on. 'none': not a reply at all. A reply that starts with a yes or a no, or names one of the
// card's options as a whole word, is an answer even when the rest of it asks something. One that
// starts with an acknowledgement ("ok, why is it slow?") or ends on a question is a question back:
// when the two cannot be told apart, the card stays.
const YES_NO = /^\W*(y|yes|yep|yeah|yup|no|nope|agreed?|approved?|sounds good|go ahead|go for it|do (it|that|this|both|all))\b/i
const ASKS = /^\W*(and |but |so |please |sorry,? |wait,? |hmm,? )*((what|why|how|which|where|who)('s|s)?( \w+)? (is|are|was|were|do|does|did|would|will|can|could|should|has|have|happens|about|else)\b|(what's|whats|how's|who's|where's)\b|why\W*$|(what|which|why|how|where|who)(\s+\w+){0,2}\W*$|((can|could) you )?(explain|clarify|elaborate)\b|tell me (what|why|how|which|where|who|more)\b|I (don't|do not) (understand|follow|get)\b)/i
export function replyKind(text: string, options: string[] = []): 'none' | 'question' | 'answer' {
  if (!(text ?? '').trim() || notAReply(text)) return 'none'
  const t = text.replace(/<pasted_content\b[\s\S]*?(<\/pasted_content[^>]*>|$)/g, ' ').replace(/https?:\/\/\S+/g, ' ').trim()
  if (!t) return 'answer'
  if (/^\W*please\b/i.test(t) && ASKS.test(t)) return 'question'
  if (YES_NO.test(t) || /^\W*(sure,?\s+)?why not\W*$/i.test(t)) return 'answer'
  // An option picked by its number ("1", "(1)", "option 2, but …") or as the recommended one, on a card
  // that offered a choice (a go-ahead card has one option). "1?", "1.5 hours" and "2 questions" pick nothing.
  if (options.length > 1) {
    const n = Number(t.match(/^\W*(?:option |number )?(\d)(?=\W*$|\s*[.,](?!\d)|\s*[;:)!\u2013\u2014-]|\s+(?:and|but|please|then|with)\b)/i)?.[1] ?? 0)
    if (n >= 1 && n <= options.length && !/^\W*\w*\s*\d\W*\?\W*$/.test(t)) return 'answer'
    if (/^\W*(as recommended|((let's )?go with|take|use|do) (the|your) recommend(ed|ation)|recommended\W*$)/i.test(t) && !/^[^.,;!]*\?/.test(t)) return 'answer'
  }
  const words = (s: string) => ` ${s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `
  const low = words(t)
  // "Go ahead" is every go-ahead card's option, not a choice the words name ("what if we go ahead?").
  if (!ASKS.test(t) && options.some(o => o.trim().length > 2 && !/^go ahead$/i.test(o.trim()) && words(o).trim() !== '' && low.includes(words(o)))) return 'answer'
  const parts = t.split(/(?<=[.!?])\s+|\n+/).map(x => x.trim()).filter(x => /[A-Za-z0-9]/.test(x))
  const last = parts.at(-1) ?? ''
  return /\?\W*$/.test(last) || ASKS.test(last) ? 'question' : 'answer'
}

// Whether a new end-of-turn question is the one an open card already asks, put again or reworded.
// Only then does it replace that card; a different question gets a card beside it (S7). Compared on
// the words that name the work: every one either title names must be in the other's text, since a
// card replaced by mistake is lost while one kept by mistake is only one card more. A title with too few of them ("Should I go ahead?") is compared on
// its whole text; one whose whole text names nothing is replaced, since nothing says what it asked.
const COMMON = new Set(('about after again also another anything because been before being both could does doing done each every first from give have here into just keep know like make more most much need next once only other over please ready same shall should some still than that them then there these they this those through until want well were what when where which while will with without would your yours ' +
  'ahead build start decision question now today first then okay').split(' '))
// moved, moving, moves → move: a reworded question keeps its words in another form.
const stem = (w: string) => (/\d/.test(w) ? w : w.replace(/(?<=...)(ing|ed|es|s)$/, '').replace(/(?<=...)e$/, ''))
export const namingWords = (t: string) => new Set((stripMd(t).toLowerCase().match(/[a-z0-9][a-z0-9_-]{2,}/g) ?? []).filter(w => (w.length > 3 || /\d/.test(w)) && !COMMON.has(w)).map(stem))
export function sameQuestion(open: { title: string; ask?: string | null }, next: { title: string; ask?: string | null }): boolean {
  if (stripMd(open.title).trim().toLowerCase() === stripMd(next.title).trim().toLowerCase()) return true
  let was = namingWords(open.title)
  if (was.size < 2) was = namingWords(`${open.title} ${open.ask ?? ''}`)
  if (!was.size) return true
  const now = namingWords(`${next.title} ${next.ask ?? ''}`)
  const before = namingWords(`${open.title} ${open.ask ?? ''}`)
  return [...was].every(w => now.has(w)) && [...namingWords(next.title)].every(w => before.has(w))
}

type OpenCard = { id: string; title: string; ask?: string | null; options?: string[] | null; created_at?: string }
const newestFirst = <T extends OpenCard>(open: T[]) => open.map((r, i) => ({ r, i })).sort((a, b) => (b.r.created_at ?? '').localeCompare(a.r.created_at ?? '') || b.i - a.i).map(x => x.r)
// The open end-of-turn card a new question replaces, if any.
export const replacedBy = <T extends OpenCard>(open: T[], next: { title: string; ask?: string | null }): T | undefined =>
  newestFirst(open).find(r => sameQuestion(r, next))
// What a typed reply does to the session's open end-of-turn cards: an answer closes the one the
// person was looking at, the newest. One asked before a question that has since been answered or
// closed, anywhere, is aside (the store works it out: list): the person has gone past it, so no later
// reply closes it by accident. Only an answer to the card itself, a dismissal, the agent (leftNote)
// or the same question asked again does.
export function settledBy<T extends OpenCard & { aside?: boolean }>(open: T[], text: string): { close: T[]; left: T[] } {
  const sorted = newestFirst(open)
  const aside = sorted.filter(r => r.aside)
  const [current, ...older] = sorted.filter(r => !r.aside)
  const kind = replyKind(text, current?.options ?? [])
  if (kind === 'none') return { close: [], left: [] }
  return current && kind === 'answer' ? { close: [current], left: [...older, ...aside] } : { close: [], left: aside }
}
// Told to the agent with the reply, so it can clear an older question the reply settled in passing.
export const leftNote = (left: { id: string; title: string }[]) => left.length
  ? 'Needs Attention: the user has not answered these earlier questions from this session:\n' +
    left.slice(0, 5).map(r => `- ${r.id}: ${r.title}`).join('\n') +
    '\nIf their message settles one, or the work has made it moot, call attention_resolve with its id, withdraw: true and a note saying how. Leave the others open; do not ask them again unless you are blocked.'
  : ''

// The /needs-attention subcommands, and the near-misses each one answers to.
export const SUBCOMMANDS = ['missed', 'dismiss', 'review', 'stats', 'insights', 'pause', 'resume', 'doctor', 'trace', 'update'] as const
const ALIASES: Record<string, (typeof SUBCOMMANDS)[number]> = { missing: 'missed', miss: 'missed', reviews: 'review', debug: 'trace', timings: 'trace', perf: 'trace', profile: 'trace', upgrade: 'update', reload: 'update' }
export function subcommandOf(word: string | undefined): { name: string | null; unknown?: string } {
  if (!word) return { name: null }
  const w = word.toLowerCase()
  if ((SUBCOMMANDS as readonly string[]).includes(w)) return { name: w }
  if (ALIASES[w]) return { name: ALIASES[w] }
  return { name: null, unknown: word }
}
