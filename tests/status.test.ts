import { expect, mock, test } from 'claude-code/testing'

// Drives attention_status / attention_publish through the registered tool, the way the model does.
function fixture(on: any, brief: (a: any) => any, run?: (cmd: string, args: any) => any) {
  const clock = mock.clock(on)
  mock.env(on, { AQ_LANE: 'worker-a', AQ_PANE: '1' })
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'test-session' }))
  on('session.messages', () => ({ value: [] }))
  on('tool.register', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.notify', () => ({ value: { isSent: true, channel: 'client' } }))
  on('process.run', (_: any, e: any) => {
    const cmd = e.argv[3], args = JSON.parse(e.argv[4])
    const custom = run?.(cmd, args)
    if (custom) return custom
    const data = cmd === 'sync' ? { ok: true, owner: true, now: '2026-11-14T12:00:00Z', requests: [], pending: [], watch: [] }
      : cmd === 'brief' ? brief(args) : { ok: true, id: 'nk-1' }
    return { value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '' } }
  })
  return clock
}
const parse = (r: any) => JSON.parse(r.result)
async function start($: any, clock: any) {
  await $.session.start({ cwd: '/synthetic', surface: 'terminal', isInteractive: true })
  await clock.advance(2000)
}
const status = ($: any) => $.tool.call({ tool: 'mcp__needs-attention__attention_status' } as any)

test('attention_status propagates a store failure instead of reporting an empty queue', async ($, on) => {
  const clock = fixture(on, () => ({ ok: false, error: 'store call brief failed: refused' }))
  await start($, clock)
  const out = parse(await status($))
  expect(out.ok).toBe(false)
  expect(out.error).toContain('refused')
  expect(JSON.stringify(out)).not.toContain('No open Needs Attention requests')
})

test('attention_status reports ownership from its own store read, not the cached poll', async ($, on) => {
  // the poll said owner:true, but the lease has since moved to another session
  const clock = fixture(on, () => ({ ok: true, text: '', owner: false }))
  await start($, clock)
  const out = parse(await status($))
  expect(out.ok).toBe(true)
  expect(out.isOwner).toBe(false)
})

test("attention_status reports the pane's current view and its startup default separately", async ($, on) => {
  const clock = fixture(on, () => ({ ok: true, text: '', owner: true }))
  await start($, clock)
  const ui = await $.ui.mount({ plugin: 'needs-attention', surface: 'terminal', component: 'Pane', requestId: 'needs-attention', props: { bodyColumns: 75 } })
  let out = parse(await status($))
  expect(out.pane).toEqual({ view: 'lane', startupDefault: 'lane' })
  await ui.press({ key: 'view-all' })
  out = parse(await status($))
  expect(out.pane).toEqual({ view: 'all', startupDefault: 'lane' })
  await ui.unmount()
})

test('a refused store call tells the agent what to do', async ($, on) => {
  const clock = fixture(on, () => ({ ok: true, text: '' }), cmd =>
    cmd === 'publish' ? { deny: 'this repeats a Bash call that is not allowed; serve an allowed call at tool.run' } : undefined)
  await start($, clock)
  const out = parse(await $.tool.call({ tool: 'mcp__needs-attention__attention_publish', kind: 'checkin', title: 't', ask: 'a', blocked: 'b', continues: 'c', defer_consequence: 'd' } as any))
  expect(out.ok).toBe(false)
  expect(out.next).toMatch(/tell the user directly/i)
  expect(out.next).toMatch(/could not confirm whether this call completed/i)
  expect(out.next).not.toMatch(/was not recorded/i)
})

