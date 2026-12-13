import { expect, mock, test } from 'claude-code/testing'

test('quiet polling follows pane visibility and cards affecting the lane', async ($, on) => {
  const clock = mock.clock(on)
  mock.env(on, { AQ_LANE: 'worker' })
  let panes: { id: string; isPlaced: boolean; isShown: boolean }[] = []
  let visibilityUnavailable = false
  const card = {
    id: 'shared-checkin', kind: 'checkin', title: 'Synthetic check-in', origin_lane: 'publisher',
    state: 'awaiting_human',
    lanes: [{ lane: 'publisher', outcome: 'open' }, { lane: 'worker', outcome: 'open' }],
  }
  let requests: typeof card[] = []
  let reads = 0
  const notifications: string[] = []

  on('session.start', (_, event) => ({ cwd: event.cwd }))
  on('session.id', () => ({ value: 'quiet-poll-session' }))
  on('session.messages', () => ({ value: [{ uuid: 'first-message' }] }))
  on('tool.register', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.notify', (_, event) => {
    notifications.push(event.text)
    return { value: { isSent: true, channel: 'client' } }
  })
  on('ui.open', () => {
    panes = [{ id: 'needs-attention', isPlaced: true, isShown: true }]
    return { value: { isPlaced: true } }
  })
  on('ui.panes', () => {
    if (visibilityUnavailable) throw new Error('Pane visibility unavailable')
    return { value: panes }
  })
  on('process.run', (_, event) => {
    const sync = event.argv[3] === 'sync'
    if (sync) reads++
    const data = sync ? {
      ok: true, owner: true, requests, pending: [], watch: [],
      overlay: { profile: { quiet_poll: true } },
    } : { ok: true }
    return { value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '' } }
  })

  const command = (args = '') => ($ as any).command.run({ command: 'needs-attention', args })
  await $.session.start({ cwd: '/synthetic', surface: 'terminal', isInteractive: true })
  await clock.advance(10_000)
  expect((await command('doctor')).text).toContain('read every 10s (quiet)')

  await command()
  let before = reads
  await clock.advance(6_000)
  expect(reads - before).toBeGreaterThanOrEqual(3)
  expect((await command('doctor')).text).toContain('read every 2s')

  // Another pane may take over the sidebar while this one is still placed.
  panes[0].isShown = false
  before = reads
  await clock.advance(6_000)
  expect(reads).toBe(before)
  expect((await command('doctor')).text).toContain('read every 10s (quiet)')

  // The host can fail to report visibility after the pane has been opened.
  visibilityUnavailable = true
  before = reads
  await clock.advance(10_000)
  expect(reads - before).toBe(1)
  expect((await command('doctor')).text).toContain('read every 10s (quiet)')

  // An open request shared with this lane: read every 6 s, so its answer still arrives within
  // seconds without a node process every 2 s from each of 50 to 100 sessions.
  panes = []
  requests = [card]
  await clock.advance(10_000)
  before = reads
  await clock.advance(12_000)
  expect(reads - before).toBe(2)
  expect((await command('doctor')).text).toContain('read every 6s (a card is open here)')
  expect(notifications).toEqual(['checkin: Synthetic check-in'])

  // With the pane in view as well, every 2 s.
  visibilityUnavailable = false
  panes = [{ id: 'needs-attention', isPlaced: true, isShown: true }]
  before = reads
  await clock.advance(6_000)
  expect(reads - before).toBeGreaterThanOrEqual(3)
  expect((await command('doctor')).text).toContain('read every 2s')
  panes = []
  visibilityUnavailable = true
  await clock.advance(10_000)

  // Only the other lane is still waiting.
  requests[0].lanes[1].outcome = 'resolved'
  await clock.advance(2_000)
  before = reads
  await clock.advance(6_000)
  expect(reads).toBe(before)
  expect((await command('doctor')).text).toContain('read every 10s (quiet)')

  visibilityUnavailable = false
  await command()
  before = reads
  await clock.advance(6_000)
  expect(reads - before).toBeGreaterThanOrEqual(3)
  expect((await command('doctor')).text).toContain('read every 2s')
})
