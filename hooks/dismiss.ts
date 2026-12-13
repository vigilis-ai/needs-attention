// Dismissing named cards: `/needs-attention dismiss <id…> [--reason <text>]` and the agent tool
// attention_propose_dismiss stage the cards, and the person confirms them in the pane. Nothing here
// closes anything: these are the pure parts, the argument parser and the id matcher.
import type { NkRequest } from '../types'

// The ways a card's id reaches a person: the pane's `nk-bcc0`, the broker's `na-d0bb1764-nk-bcc0`
// (what Claude Duet and attention_queue show), or the bare `bcc0`.
export function localIdOf(token: string): string {
  const t = token.trim().toLowerCase().replace(/^["'`]+|["'`,;.]+$/g, '')
  const m = t.match(/^na-[a-z0-9]+-(nk-[a-z0-9]+)$/)
  if (m) return m[1]
  return t.startsWith('nk-') ? t : `nk-${t}`
}

// `dismiss nk-1 na-x-nk-2 --reason API promoted in 3.5.0` → ids and the reason, quotes stripped.
export function parseDismissArgs(raw: string): { ids: string[]; reason: string | null } {
  const at = raw.search(/(^|\s)--reason(=|\s|$)/)
  const head = at < 0 ? raw : raw.slice(0, at)
  const tail = at < 0 ? '' : raw.slice(at).replace(/^\s*--reason=?/, '').trim()
  const reason = tail.replace(/^(["'])(.*)\1$/s, '$2').trim() || null
  const ids = [...new Set(head.split(/[\s,]+/).filter(Boolean).filter(w => w.toLowerCase() !== 'dismiss').map(localIdOf))]
  return { ids, reason }
}

const CLOSED = ['resolved', 'superseded', 'withdrawn']
export type DismissMatch = { found: NkRequest[]; missing: string[]; refused: { id: string; why: string }[] }
// Which of the named cards can be dismissed. Only open cards, from any lane, and never approvals
// (the store refuses those: only their agent withdraws them).
export function matchDismiss(requests: NkRequest[], ids: string[]): DismissMatch {
  const out: DismissMatch = { found: [], missing: [], refused: [] }
  for (const id of ids) {
    const r = requests.find(x => x.id.toLowerCase() === id)
    if (!r) out.missing.push(id)
    else if (r.kind === 'approval') out.refused.push({ id: r.id, why: 'approvals can only be withdrawn by their agent' })
    else if (CLOSED.includes(r.state)) out.refused.push({ id: r.id, why: `already ${r.state}` })
    else out.found.push(r)
  }
  return out
}

// The note the queue keeps on each dismissed card, so the record says why it closed.
export function dismissNote(reason: string | null, by: 'you' | 'agent'): string {
  const who = by === 'agent' ? 'dismissed by the person on an agent\'s proposal' : 'dismissed by the person'
  return reason ? `${who}: ${reason}` : who
}
