// S14: a conversation copied under a new session id (sent to the background, branched) joins the
// open cards of the session it came from, found in a value kept with the conversation.
import { expect, mock, test } from 'claude-code/testing'
import { fixture, start, turnEndCard } from './fixtures/turn-end.ts'

function keep(on: any, kept: unknown, onSet = () => {}) {
  const sets: any[] = []
  // Stands for the engine's store of this one value: what the conversation brought back, then what the mod wrote.
  let held = { value: kept, version: 1 }
  on('state.get', (_: any, e: any, next: any) => (e.key === 'keptLane' ? { value: held } : next(e)))
  on('state.set', (_: any, e: any, next: any) => {
    if (e.key !== 'keptLane') return next(e)
    sets.push(e); onSet()
    held = { value: e.value, version: held.version + 1 }
    return { value: { isSet: true, version: held.version } }
  })
  return sets
}

test('a copy joins the cards of the session it came from at setup, before the first sync, and then keeps its own lane', async ($, on) => {
  const sets = keep(on, { lane: 'web-old', session: 'old' })
  const f = fixture(on)
  await start($, f)
  await f.clock.advance(12000)
  const cmds = f.calls.map(c => c.cmd)
  expect(cmds.filter(c => c === 'carry').length).toBe(1)
  expect(cmds.indexOf('carry')).toBeLessThan(cmds.indexOf('sync'))
  expect(f.calls.find(c => c.cmd === 'carry')?.args).toMatchObject({ lane: 'web', session: 'sess', from_lane: 'web-old', from_session: 'old', cwd: '/w' })
  expect(sets.at(-1)).toMatchObject({ value: { lane: 'web', session: 'sess' }, lasts: 'transcript' })
})

test('the same conversation started again carries nothing', async ($, on) => {
  keep(on, { lane: 'web', session: 'sess' })
  const f = fixture(on)
  await start($, f)
  await f.clock.advance(12000)
  expect(f.calls.filter(c => c.cmd === 'carry')).toEqual([])
})

test('a join that fails is tried again, and the kept value names the old session until it succeeds', async ($, on) => {
  let tries = 0, setAfter = 0
  const sets = keep(on, { lane: 'web-old', session: 'old' }, () => { setAfter = tries })
  const clock = mock.clock(on)
  mock.env(on, { AQ_LANE: 'web' })
  const carried = turnEndCard({ id: 'nk-old', title: 'Delete the old photo folder?', origin_lane: 'web-old' })
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'sess' }))
  on('session.messages', () => ({ value: [] }))
  on('tool.register', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('turn.complete', () => ({ text: '' }))
  on('process.run', (_: any, e: any) => {
    const cmd = e.argv[3]
    const joined = tries > 1 ? [carried] : []
    const data = cmd === 'carry' ? (++tries === 1 ? { ok: false, error: 'lane web is owned by live session x' } : { ok: true, carried: ['nk-old'] })
      : cmd === 'sync' ? { ok: true, owner: true, now: '2026-11-18T10:00:01Z', requests: joined, pending: [], watch: [] }
      : cmd === 'list' ? { ok: true, requests: joined }
      : cmd === 'brief' ? { ok: true, text: joined.length ? 'open: nk-old Delete the old photo folder?' : '' }
      : cmd === 'overlay' ? { ok: true, active: false, profile: null, text: '' }
      : { ok: true }
    return { value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '' } }
  })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await clock.advance(14000)
  expect(tries).toBe(2)
  expect(sets.length).toBe(1)
  expect(sets[0]).toMatchObject({ value: { lane: 'web', session: 'sess' } })
  expect(setAfter).toBe(2)
})
