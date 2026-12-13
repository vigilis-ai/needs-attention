// What a sample stores as its expectation: the card hooks/detect.ts makes of the text, with the
// ask (the sample's own text again, clipped) as a short hash. Shared by every sample test and the
// tool that stores them, so all judge a sample the same way.
import { turnEndCardOf } from '../../hooks/detect.ts'

const fnv = (t: string) => {
  let h = 0x811c9dc5
  for (let i = 0; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 0x01000193) >>> 0
  return h.toString(16).padStart(8, '0')
}

export function expectOf(text: string) {
  const c = turnEndCardOf(text)
  if (!c) return { card: false as const }
  const { ask, ...rest } = c
  return { card: true as const, ...rest, ask: fnv(ask) }
}
