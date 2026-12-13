// aq-voc.16: a failed recheck shortly after a response is retried before the card
// reopens; the pane shows "rechecking" meanwhile. Cards may carry self-check guidance.
import { expect, mock, test } from 'claude-code/testing'

const HINT = "YouTube working doesn't prove backend reachability; open ipv4.google.com"
const CARD = {
  id: 'nk-net', kind: 'action', title: 'Phone network', ask: 'Join the phone to office Wi-Fi.', blocked: 'capture upload',
  continues: 'docs', defer_consequence: 'capture waits', verify_command: 'probe-net backend', self_check: HINT, scope: null,
  options: null, origin_lane: 'worker-a', state: 'rechecking', rev: 2, note: null, response: 'done', response_text: null,
  responded_at: '2026-11-14T11:59:50Z', created_at: '2026-11-14T11:00:00Z', updated_at: '2026-11-14T11:59:55Z',
  lanes: [{
    lane: 'worker-a', task_ref: null, blocked: 'capture upload', continues: 'docs', verify_command: 'probe-net backend',
    redelivered: false, claimed_at: null, delivery: 'recheck', outcome: 'open', delivered_at: '2026-11-14T11:59:52Z', outcome_at: null,
    recheck_failures: 1, recheck_retries: 4, recheck_at: '2026-11-14T12:00:08Z', recheck_failed_at: '2026-11-14T11:59:55Z',
    session: 'sess-a', cwd: '/w/a', last_seen: '2026-11-14T11:59:59Z', busy: false,
  }],
}

function fixture(on: any) {
  const clock = mock.clock(on)
  mock.env(on, { AQ_LANE: 'worker-a', AQ_PANE: '1' })
  const copies: string[] = [], schemas: Record<string, any> = {}
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'test-session' }))
  on('session.messages', () => ({ value: [] }))
  on('tool.register', (_: any, e: any) => { schemas[e.name] = e.inputSchema; return { value: undefined } })
  on('command.register', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.notify', () => ({ value: { isSent: true, channel: 'client' } }))
  on('ui.copy', (_: any, e: any) => { copies.push(e.text); return { value: { isCopied: true } } })
  on('process.run', (_: any, e: any) => {
    const data = e.argv[3] === 'sync'
      ? { ok: true, owner: true, now: '2026-11-14T12:00:00Z', requests: [CARD], pending: [], watch: [] }
      : { ok: true }
    return { value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '' } }
  })
  return { clock, copies, schemas }
}
async function mount($: any, f: any) {
  await $.session.start({ cwd: '/synthetic', surface: 'terminal', isInteractive: true })
  await f.clock.advance(2000)
  return $.ui.mount({ plugin: 'needs-attention', surface: 'terminal', component: 'Pane', requestId: 'needs-attention', props: { bodyColumns: 75 } })
}

test('a card whose check is being retried shows rechecking and the retry schedule, not AWAITING YOU, and is not answerable', async ($, on) => {
  const f = fixture(on), ui = await mount($, f)
  expect(await ui.find({ type: 'Text', text: /AWAITING YOU/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /rechecking/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /check failed 1×.*retry 1 of 4 in 8s/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /0 awaiting you/ })).toBeDefined()
  expect(await ui.find({ key: 'done-nk-net' })).toBeUndefined()
  expect(await ui.find({ key: 'reply-nk-net' })).toBeUndefined()
  await ui.unmount()
})

test('self-check guidance is shown on the card and included in Copy for agent', async ($, on) => {
  const f = fixture(on), ui = await mount($, f)
  expect(await ui.find({ type: 'Text', text: /Check it yourself: YouTube working/ })).toBeDefined()
  await ui.press({ key: 'brief-nk-net' })
  expect(f.copies[0].includes(HINT)).toBe(true)
  expect(f.copies[0].includes('check failed 1×, retry 1 of 4')).toBe(true)
  await ui.unmount()
})

test('attention_publish offers agents an optional self_check field', async ($, on) => {
  const f = fixture(on)
  await $.session.start({ cwd: '/synthetic', surface: 'terminal', isInteractive: true })
  // The tools are registered by the setup session.start leaves running in the background.
  await f.clock.advance(2000)
  const schema = f.schemas['attention_publish']
  expect(schema.properties.self_check.type).toBe('string')
  expect(schema.required.includes('self_check')).toBe(false)
})
