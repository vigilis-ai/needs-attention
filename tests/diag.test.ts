// diag.log, the hooks side: entries wait in a bounded buffer for the next store call.
import { expect, test } from 'claude-code/testing'
import * as diag from '../hooks/diag.ts'

test('an entry repeated within a minute is counted, and the next one out says how many', () => {
  diag.reset()
  const t = Date.parse('2026-12-03T01:00:00Z')
  expect(diag.note('broker-error', 'fetch failed', undefined, t)).toBe(true)
  for (let i = 1; i <= 5; i++) expect(diag.note('broker-error', 'fetch failed', undefined, t + i * 1000)).toBe(false)
  expect(diag.note('broker-error', 'fetch failed', undefined, t + diag.DEDUPE_MS + 1)).toBe(true)
  const out = diag.take()
  expect(out.length).toBe(2)
  expect(out[0].repeats).toBeUndefined()
  expect(out[1].repeats).toBe(5)
})

test('the buffer never holds more than MAX_BUFFER, and says how many it dropped', () => {
  diag.reset()
  diag.setContext({ lane: 'lane-a' })
  for (let i = 0; i < diag.MAX_BUFFER + 30; i++) diag.note('press', `button-${i}`)
  expect(diag.pending()).toBe(diag.MAX_BUFFER)
  const first = diag.take()
  expect(first.length).toBe(diag.PER_CALL + 1)
  expect(first[0].msg).toContain('30 entries dropped')
  expect(first[1].lane).toBe('lane-a')
  expect(first[1].msg).toBe('button-30')
})

test('entries a store call did not confirm go back to the front, still bounded', () => {
  diag.reset()
  diag.note('press', 'a'); diag.note('press', 'b')
  const sent = diag.take()
  diag.note('press', 'c')
  diag.putBack(sent)
  expect(diag.take().map(e => e.msg)).toEqual(['a', 'b', 'c'])
})

test('a long message is cut', () => {
  diag.reset()
  diag.note('debug', 'x'.repeat(5000))
  expect(diag.take()[0].msg.length).toBe(diag.MAX_MSG)
})
