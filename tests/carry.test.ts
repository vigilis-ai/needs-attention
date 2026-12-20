// S14: a conversation copied under a new session id (sent to the background, branched) joins the
// open cards of the session it came from, found in a value kept with the conversation.
import { expect, test } from 'claude-code/testing'
import { fixture, start } from './fixtures/turn-end.ts'

function keep(on: any, kept: unknown) {
  const sets: any[] = []
  on('state.get', (_: any, e: any, next: any) => (e.key === 'keptLane' ? { value: { value: kept, version: 1 } } : next(e)))
  on('state.set', (_: any, e: any, next: any) => { if (e.key === 'keptLane') sets.push(e); return next(e) })
  return sets
}

test('a copy of a conversation joins the cards of the session it came from, and keeps its own lane with the conversation', async ($, on) => {
  const sets = keep(on, { lane: 'web-old', session: 'old' })
  const f = fixture(on)
  await start($, f)
  await f.clock.advance(12000)
  const carry = f.calls.filter(c => c.cmd === 'carry')
  expect(carry.length).toBe(1)
  expect(carry[0]?.args).toMatchObject({ lane: 'web', session: 'sess', from_lane: 'web-old', from_session: 'old', cwd: '/w' })
  expect(sets.at(-1)).toMatchObject({ value: { lane: 'web', session: 'sess' }, lasts: 'transcript' })
})

test('the same conversation started again carries nothing', async ($, on) => {
  keep(on, { lane: 'web', session: 'sess' })
  const f = fixture(on)
  await start($, f)
  await f.clock.advance(12000)
  expect(f.calls.filter(c => c.cmd === 'carry')).toEqual([])
})
