// Which sink the profile's "ledger" setting names: true is this build's own (sinks/active.mjs,
// possibly none), a string names one by name. Anything else, or an unknown name, is no sink.
import { sink as active } from './active.mjs'
import { sink as jsonl } from './jsonl.mjs'

const known = [active, jsonl].filter(Boolean)

export function sinkFor(setting) {
  if (setting === true) return active ?? null
  if (typeof setting === 'string') return known.find(s => s.name === setting) ?? null
  return null
}
