// /needs-attention doctor: what this session's broker edge is doing, and with --roundtrip one
// test ask through the whole loop against the broker (put, read, stale refused, answered,
// collected, delivered, duplicate refused). The broker here is a small fake with the
// Team Broker's answers.
import { expect, mock, test } from 'claude-code/testing'
import { EDGE_PROMPT, newerVersion, renderDoctor, span, staleness } from '../hooks/register.tsx'

function fakeBroker() {
  const asks = new Map<string, any>()
  const answers = new Map<string, any>()
  const reply = (body: unknown) => ({ value: { content: [{ type: 'text', text: JSON.stringify(body) }], isError: false } })
  return (tool: string, args: any) => {
    if (tool === 'edge_put_ask') { asks.set(args.ask.id, { ...args.ask }); return reply({ ok: true, id: args.ask.id, state: 'open' }) }
    if (tool === 'attention_ask') { const a = asks.get(args.id); return reply({ ask: a, brief: a?.brief }) }
    if (tool === 'attention_answer') {
      const a = asks.get(args.id)
      if (!a || a.state !== 'open') return reply({ ok: false, refused: 'answered' })
      if (a.marker !== args.marker) return reply({ ok: false, refused: 'moved-on' })
      a.state = 'answered'
      answers.set(a.id, { answerId: `${a.id}.x1`, askId: a.id, marker: a.marker, response: args.response, via: args.via })
      return reply({ ok: true, answerId: `${a.id}.x1` })
    }
    if (tool === 'edge_answers') return reply({ answers: [...answers.values()].filter(x => asks.get(x.askId)?.state === 'answered'), known: [...asks.keys()] })
    if (tool === 'edge_ack') { const a = asks.get(args.answerId.split('.')[0])!; a.state = args.result; return reply({ ok: true, id: a.id, state: a.state }) }
    if (tool === 'attention_sessions') return reply({ sessions: [{ sessionId: 'sess', state: 'idle', open: 0, answered: 0, delivered: 0, movedOn: 0, stale: 0, polls: 4, lastSeenAt: '2026-11-20T10:00:00Z' }] })
    if (tool === 'attention_overview') return reply({ people: 3, sessions: 7, byState: { waiting: 2, 'answer-ready': 1, idle: 4 }, openAsks: 3, longestWaitMinutes: 42 })
    return reply({})
  }
}

function fixture(on: any, { broker = true, connected = true, hang = '' } = {}) {
  const clock = mock.clock(on)
  mock.env(on, { AQ_LANE: 'web' })
  const tools: string[] = []
  const handle = fakeBroker()
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'sess' }))
  on('session.messages', () => ({ value: [{ uuid: 'u0' }, { uuid: 'u1' }] }))
  on('tool.register', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('mcp.connect', (_: any, e: any) => ({ value: connected ? { isConnected: true, server: e.server } : { isConnected: false, reason: 'needs-auth', message: 'sign in' } }))
  on('mcp.call', (_: any, e: any) => { tools.push(e.tool); return e.tool === hang ? new Promise(() => {}) : handle(e.tool, e.args) })
  on('process.run', (_: any, e: any) => {
    const cmd = e.argv[3]
    const data = cmd === 'sync'
      ? { ok: true, owner: true, now: '2026-11-20T10:00:01Z', requests: [], pending: [], watch: [], install: 'abcd1234',
          overlay: { profile: { quiet_poll: true, ...(broker ? { broker: 'Team Broker' } : {}) } } }
      : { ok: true }
    return { value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '' } }
  })
  return { clock, tools }
}
async function start($: any, f: any) {
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await f.clock.advance(2000)
}

test('doctor without a broker says how to turn it on and calls nothing', async ($, on) => {
  const f = fixture(on, { broker: false })
  await start($, f)
  const r: any = await ($ as any).command.run({ command: 'needs-attention', args: 'doctor' })
  expect(r.text).toContain('quiet_poll on')
  expect(r.text).toMatch(/· Broker\s+off: add "broker"/)
  expect(f.tools).toEqual([])
})

test('doctor reports the connector, this session on the broker and the counts-only overview', async ($, on) => {
  const f = fixture(on)
  await start($, f)
  const r: any = await ($ as any).command.run({ command: 'needs-attention', args: 'doctor' })
  expect(r.text).toMatch(/✓ Connector\s+"Team Broker" connected/)
  expect(r.text).toMatch(/✓ Broker\s+sees this session: idle/)
  expect(r.text).toContain('3 people · 7 sessions · waiting 2 · answer ready 1')
  expect(r.text).toContain('longest wait 42m')
  expect(r.text.split('\n')[0]).toBe('Needs Attention doctor — ✓ all good')
  expect(r.text).not.toContain('Next:')
  expect(f.tools).not.toContain('edge_put_ask')
})

test('doctor says when the connector is not signed in, and stops there', async ($, on) => {
  const f = fixture(on, { connected: false })
  await start($, f)
  const r: any = await ($ as any).command.run({ command: 'needs-attention', args: 'doctor' })
  expect(r.text).toMatch(/✗ Connector\s+"Team Broker" NOT connected/)
  expect(r.text.split('\n')[0]).toContain('✗ 1 failing')
  expect(r.text).toContain('Next:\n  1. Connector: /mcp → "Team Broker" → sign in')
  expect(f.tools).toEqual([])
})

test('doctor --roundtrip passes every step through the broker', async ($, on) => {
  const f = fixture(on)
  await start($, f)
  const r: any = await ($ as any).command.run({ command: 'needs-attention', args: 'doctor --roundtrip' })
  expect(r.text).toContain('Round trip passed')
  expect(r.text).toMatch(/✓ Round trip\s+passed/)
  expect(r.text).not.toContain('✗')
  expect(f.tools.filter(t => t === 'attention_answer').length).toBe(3)
  expect(f.tools).toContain('edge_ack')
})

test('the plain command still opens the pane', async ($, on) => {
  const f = fixture(on)
  await start($, f)
  const r: any = await ($ as any).command.run({ command: 'needs-attention' })
  expect(r.text).toContain('pane')
})

test('a broker call that hangs fails as timed out after 15 s instead of waiting on Claude Code', async ($, on) => {
  const f = fixture(on, { hang: 'attention_sessions' })
  await start($, f)
  const pending = ($ as any).command.run({ command: 'needs-attention', args: 'doctor' })
  await f.clock.advance(16_000)
  const r: any = await pending
  expect(r.text).toMatch(/✗ Broker\s+attention_sessions failed: attention_sessions: timed out after 15s/)
  expect(r.text).toContain('Everyone')
})

test('doctor marks a recovered error as repaired and drops fetch\'s own advice', () => {
  const text = renderDoctor('lane web', [
    { state: 'ok', label: 'Connector', detail: 'connected' },
    { state: 'fixed', label: 'Last error', detail: '22h 43m ago: edge_answers: ECONNRESET · calls have worked since' },
  ])
  expect(text.split('\n')[0]).toBe('Needs Attention doctor — ↻ 1 repaired')
  expect(text).toContain('  ↻ Last error  22h 43m ago')
  expect(text).not.toContain('Next:')
})

test('doctor gathers every ⚠ and ✗ under Next, in order', () => {
  const text = renderDoctor('lane web', [
    { state: 'warn', label: 'Version', detail: 'running 0.12.13, 0.12.16 published', next: 'update' },
    { state: 'fail', label: 'Connector', detail: 'NOT connected', next: 'sign in' },
    { state: 'ok', label: 'Network', detail: 'online', next: 'never shown' },
  ])
  expect(text.split('\n')[0]).toBe('Needs Attention doctor — ✗ 1 failing · ⚠ 1 to follow up')
  expect(text).toContain('Next:\n  1. Version: update\n  2. Connector: sign in')
  expect(text).not.toContain('never shown')
})

test('version freshness: restart when installed is newer, update when the marketplace is', () => {
  expect(newerVersion('0.12.16', '0.12.13')).toBe(true)
  expect(newerVersion('0.12.9', '0.12.10')).toBe(false)
  expect(newerVersion('0.12.13', '0.12.13')).toBe(false)
  expect(staleness({ running: '0.12.13', installed: '0.12.13', published: '0.12.13' })).toBe(null)
  expect(staleness({ running: '0.12.13', installed: '0.12.16', published: '0.12.16' })).toEqual({ kind: 'restart', version: '0.12.16' })
  expect(staleness({ running: '0.12.13', installed: '0.12.13', published: '0.12.16' })).toEqual({ kind: 'update', version: '0.12.16' })
  expect(staleness({ running: '0.12.13', installed: null, published: '0.12.16' })).toEqual({ kind: 'update', version: '0.12.16' })
  expect(staleness({ running: null, installed: '0.12.16', published: '0.12.16' })).toBe(null)
})

test('spans read at a glance', () => {
  expect(span(32_000)).toBe('32s')
  expect(span(14 * 60_000)).toBe('14m')
  expect(span(81_815_000)).toBe('22h 43m')
  expect(span(12_801 * 60_000)).toBe('8d 21h')
})

test('the model is told an edge failure is the mod\'s own, and to point at the doctor', () => {
  expect(EDGE_PROMPT).toContain('edge_answers')
  expect(EDGE_PROMPT).toContain('Do not investigate it')
  expect(EDGE_PROMPT).toContain('/needs-attention doctor')
})
