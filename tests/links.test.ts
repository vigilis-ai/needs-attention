// Links (what the waiting work belongs to) and domain reach the store from the
// publish tool, and show on the pane and in the brief another agent is handed.
import { expect, mock, test } from 'claude-code/testing'

const LINKS = { requirements: ['REQ-6333'], epics: ['EPIC-6325 Help that resolves'], customers: ['acme-security'] }
const CARD = {
  id: 'nk-l', kind: 'decision', title: 'Which chart?', ask: 'Pick one', blocked: 'page', continues: 'tests',
  defer_consequence: 'page waits', verify_command: null, scope: null, options: ['bar', 'line'], origin_lane: 'web',
  state: 'awaiting_human', rev: 1, note: null, response: null, response_text: null, responded_at: null,
  domain: 'product-design', created_at: '2026-11-18T10:00:00Z', updated_at: '2026-11-18T10:00:00Z',
  lanes: [{
    lane: 'web', task_ref: null, links: LINKS, blocked: null, continues: null, verify_command: null, redelivered: false,
    claimed_at: null, delivery: 'none', outcome: 'open', delivered_at: null, outcome_at: null, session: 's', cwd: '/w',
    last_seen: '2026-11-18T10:00:00Z', busy: false,
  }],
}

function fixture(on: any) {
  const clock = mock.clock(on)
  mock.env(on, { AQ_LANE: 'web', AQ_PANE: '1' })
  const calls: { cmd: string; args: any }[] = []
  const copies: string[] = []
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'sess' }))
  on('session.messages', () => ({ value: [] }))
  on('tool.register', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.notify', () => ({ value: { isSent: true, channel: 'client' } }))
  on('ui.copy', (_: any, e: any) => { copies.push(e.text); return { value: { isCopied: true } } })
  on('process.run', (_: any, e: any) => {
    const cmd = e.argv[3]
    calls.push({ cmd, args: JSON.parse(e.argv[4]) })
    const data = cmd === 'sync' ? { ok: true, owner: true, now: '2026-11-18T10:00:01Z', requests: [CARD], pending: [], watch: [] }
      : cmd === 'publish' ? { ok: true, id: 'nk-l', rev: 1, deduped: false }
      : { ok: true }
    return { value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '' } }
  })
  return { clock, calls, copies }
}

test('publish passes links and domain to the store unchanged', async ($, on) => {
  const f = fixture(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await f.clock.advance(2000)
  await $.tool.call({
    tool: 'mcp__needs-attention__attention_publish',
    kind: 'decision', title: 'Which chart?', ask: 'Pick one', blocked: 'page', continues: 'tests',
    defer_consequence: 'page waits', options: ['bar', 'line'], domain: 'product-design', links: LINKS,
  } as any)
  const sent = f.calls.find(c => c.cmd === 'publish')!.args
  expect(sent.links).toEqual(LINKS)
  expect(sent.domain).toBe('product-design')
})

test('the pane and the copied brief show a lane\'s links and the card\'s domain', async ($, on) => {
  const f = fixture(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await f.clock.advance(2000)
  const ui = await $.ui.mount({ plugin: 'needs-attention', surface: 'terminal', component: 'Pane', requestId: 'needs-attention', props: { bodyColumns: 120 } })
  expect(await ui.find({ type: 'Text', text: /requirements: REQ-6333/ })).toBeDefined()
  await ui.press({ key: 'brief-nk-l' })
  expect(f.copies[0]).toContain('Domain: product-design')
  expect(f.copies[0]).toContain('Links: requirements: REQ-6333 · epics: EPIC-6325 Help that resolves · customers: acme-security')
})
