// diag.log — a local, size-capped record of what the mod saw and did, for debugging a session after
// the fact: pane presses and their errors, broker and store failures, network changes, which version
// each session ran. One JSON object per line, in the data dir beside the queue. Never sent anywhere.
//
// Bounded: when diag.log would pass MAX_BYTES it becomes diag.log.1 (replacing the older one), so the
// two files together never hold much more than 2 × MAX_BYTES. The hooks module has no file append,
// so it buffers lines and hands them to whichever store call it makes next; nothing here starts a
// process of its own.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const MAX_BYTES = 1024 * 1024
// One line is kept short: the log is for finding what happened, not for holding payloads.
export const MAX_LINE = 2000

export const diagPath = dataDir => join(dataDir, 'diag.log')

const sizeOf = path => { try { return statSync(path).size } catch { return 0 } }

// Append entries (objects or strings) to diag.log, rotating first when they would not fit.
// Returns how many lines were written. Two processes rotating at once can lose a few lines of the
// older file; the cap still holds.
export function appendDiag(dataDir, entries, { maxBytes = MAX_BYTES } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return 0
  const lines = entries.map(e => {
    const s = typeof e === 'string' ? JSON.stringify({ at: new Date().toISOString(), msg: e }) : JSON.stringify(e)
    return (s.length > MAX_LINE ? `${s.slice(0, MAX_LINE - 1)}…` : s).replace(/\n/g, ' ')
  })
  const text = lines.join('\n') + '\n'
  mkdirSync(dataDir, { recursive: true })
  const path = diagPath(dataDir)
  if (sizeOf(path) + Buffer.byteLength(text) > maxBytes && existsSync(path)) {
    try { renameSync(path, `${path}.1`) } catch { /* another process rotated it first */ }
  }
  appendFileSync(path, text)
  return lines.length
}

// The last n lines across diag.log.1 and diag.log, oldest first.
export function tailDiag(dataDir, n = 20) {
  const path = diagPath(dataDir)
  const read = p => { try { return readFileSync(p, 'utf8').split('\n').filter(Boolean) } catch { return [] } }
  let lines = read(path)
  if (lines.length < n) lines = [...read(`${path}.1`), ...lines]
  return { path, bytes: sizeOf(path) + sizeOf(`${path}.1`), lines: lines.slice(-n) }
}
