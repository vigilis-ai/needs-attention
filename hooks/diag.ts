// The hooks module's side of diag.log (store/diag.mjs). A hooks module cannot append to a file, so
// entries wait here and ride along with the next store call (as a separate argument), which writes them before it
// runs its command. Nothing here starts a process.
//
// Bounded at both ends: an entry repeated within DEDUPE_MS is counted, not queued again (the next
// one that goes out carries `repeats`); at most MAX_BUFFER wait, the oldest dropped first (and
// counted); at most PER_CALL go with one call, so the command line stays small.

export type DiagEntry = { at: string; kind: string; msg: string; lane?: string; session?: string; repeats?: number; data?: unknown }

export const DEDUPE_MS = 60_000
export const MAX_BUFFER = 200
export const PER_CALL = 50
export const MAX_MSG = 500

let buffer: DiagEntry[] = []
let dropped = 0
const seen = new Map<string, { at: number; repeats: number }>()
let context: { lane?: string; session?: string } = {}

export function setContext(c: { lane?: string; session?: string }) { context = { ...context, ...c } }

// Queue one entry. Returns false when it was folded into an earlier one.
export function note(kind: string, msg: string, data?: unknown, now = Date.now()): boolean {
  const text = msg.length > MAX_MSG ? `${msg.slice(0, MAX_MSG - 1)}…` : msg
  const key = `${kind}\u0000${text}`
  const last = seen.get(key)
  if (last && now - last.at < DEDUPE_MS) { last.repeats++; return false }
  if (seen.size > 500) for (const [k, v] of seen) if (now - v.at >= DEDUPE_MS) seen.delete(k)
  const entry: DiagEntry = { at: new Date(now).toISOString(), kind, msg: text, ...context }
  if (last?.repeats) entry.repeats = last.repeats
  if (data !== undefined) entry.data = data
  seen.set(key, { at: now, repeats: 0 })
  push([entry])
  return true
}

function push(entries: DiagEntry[]) {
  buffer.push(...entries)
  if (buffer.length > MAX_BUFFER) { dropped += buffer.length - MAX_BUFFER; buffer = buffer.slice(-MAX_BUFFER) }
}

// The entries to send with the next store call, removed from the buffer.
export function take(): DiagEntry[] {
  const out = buffer.splice(0, PER_CALL)
  if (dropped) { out.unshift({ at: new Date().toISOString(), kind: 'diag', msg: `${dropped} entries dropped: the store was not reached`, ...context }); dropped = 0 }
  return out
}

// A call that did not confirm it wrote them: put them back at the front, still bounded.
export function putBack(entries: DiagEntry[]) {
  buffer = [...entries, ...buffer]
  if (buffer.length > MAX_BUFFER) { dropped += buffer.length - MAX_BUFFER; buffer = buffer.slice(0, MAX_BUFFER) }
}

export const pending = () => buffer.length

// Tests only.
export function reset() { buffer = []; dropped = 0; seen.clear(); context = {} }
