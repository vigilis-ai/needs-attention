// The line above the prompt: opt-in, counts what waits here and across lanes, or says nothing does.
import { expect, mock, test } from 'claude-code/testing'

const card = (id: string, lane: string, state = 'awaiting_human', kind = 'decision') => ({
  id, kind, title: `Card ${id}`, ask: 'q', blocked: 'b', continues: 'c', defer_consequence: 'd',
  origin_lane: lane, state, rev: 1, created_at: '2026-11-19T12:00:00Z', updated_at: '2026-11-19T12:00:00Z',
  lanes: [{ lane, delivery: 'none', outcome: 'open', last_seen: null, busy: false }],
})

async function band($: any, on: any, cards: any[], status_band?: boolean) {
  const clock = mock.clock(on)
  mock.env(on, { AQ_LANE: 'web:Here', AQ_PANE: '0' })
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 's' }))
  on('session.messages', () => ({ value: [] }))
  on('tool.register', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: false } }))
  const overlay = { ok: true, active: true, path: '/p', text: '', profile: { name: 'Pat', preferences: [], reminders: [], ...(status_band === undefined ? {} : { status_band }) } }
  on('process.run', (_: any, e: any) => {
    const cmd = e.argv[3]
    const data = cmd === 'sync' ? { ok: true, owner: true, now: '2026-11-19T12:00:00Z', requests: cards, pending: [], watch: [], overlay }
      : cmd === 'overlay' ? overlay : { ok: true, text: '' }
    return { value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '' } }
  })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await clock.advance(2000)
  return $.ui.mount({ plugin: 'needs-attention', surface: 'terminal', component: 'AbovePrompt', props: {} })
}

test('off unless the profile sets status_band', async ($, on) => {
  const ui = await band($, on, [card('a', 'web:Here')])
  expect(await ui.find({ type: 'Text', text: /Needs Attention/ })).toBeUndefined()
})

test('counts cards waiting here and across lanes, not answered, deferred or approval cards', async ($, on) => {
  const ui = await band($, on, [
    card('a', 'web:Here'), card('b', 'api:Other'), card('c', 'api:Other'),
    card('d', 'web:Here', 'human_responded'), card('e', 'web:Here', 'deferred'), card('f', 'web:Here', 'awaiting_human', 'approval'),
  ], true)
  expect(await ui.find({ type: 'Text', text: '● Needs Attention · 1 here · 3 all lanes' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: ' · 1 deferred · /needs-attention' })).toBeDefined()
})

test('nothing waiting is one quiet line', async ($, on) => {
  const ui = await band($, on, [card('d', 'web:Here', 'human_responded')], true)
  expect(await ui.find({ type: 'Text', text: '✓ Needs Attention · nothing waiting' })).toBeDefined()
})
