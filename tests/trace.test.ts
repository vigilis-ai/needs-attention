// /needs-attention trace: where the mod spends time in this session — the startup timeline,
// per-operation timings of store calls, hooks and renders, counters and the slow calls.
import { expect, mock, test } from 'claude-code/testing'
import { record, renderTrace, reset, snapshotTrace } from '../hooks/trace.ts'
import { subcommandOf } from '../hooks/detect.ts'

function fixture(on: any) {
  const clock = mock.clock(on)
  mock.env(on, { AQ_LANE: 'web' })
  const runs: string[] = []
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'sess' }))
  on('session.messages', () => ({ value: [{ uuid: 'u0' }] }))
  on('tool.register', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  on('process.run', (_: any, e: any) => {
    runs.push(e.argv.join(' '))
    const cmd = e.argv[3]
    const data = cmd === 'sync'
      ? { ok: true, owner: true, now: '2026-11-20T10:00:01Z', requests: [], pending: [], watch: [], install: 'abcd1234', overlay: { profile: {} } }
      : { ok: true }
    return { value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '' } }
  })
  return { clock, runs }
}

test('trace shows the startup timeline, the store calls it timed and the spawn count', async ($, on) => {
  const f = fixture(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await f.clock.advance(4000)
  const r: any = await ($ as any).command.run({ command: 'needs-attention', args: 'trace' })
  expect(r.text.split('\n')[0]).toStartWith('Needs Attention trace — module loaded')
  expect(r.text).toContain('session.start entered')
  expect(r.text).toContain('5 tools registered')
  expect(r.text).toContain('first queue sync done')
  expect(r.text).toContain('Claude Code and plugins beneath returned')
  expect(r.text).toContain('store: sync')
  expect(r.text).toContain('hook: session.start (incl. engine)')
  expect(r.text).toMatch(/node processes started: \d+/)
  expect(r.text).toContain('lane web · owner yes')
})

test('trace --json gives the raw numbers; --probe times node and a store call; debug is an alias', async ($, on) => {
  const f = fixture(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await f.clock.advance(2000)
  const j: any = await ($ as any).command.run({ command: 'needs-attention', args: 'debug --json --probe' })
  const data = JSON.parse(j.text)
  expect(data.ops.some((o: any) => o.op === 'store: sync')).toBe(true)
  expect(data.context.lane).toBe('web')
  expect(Object.keys(data.probe)).toEqual(['bare node start (node -e 0)', 'store call (aq.mjs overlay)'])
  expect(f.runs.filter(x => x === 'node -e 0').length).toBe(3)
})

test('stats: percentiles, slow calls and reset', () => {
  reset()
  for (const ms of [10, 20, 30, 40, 900]) record('store: sync', ms)
  record('store: brief', 5, false)
  const t = snapshotTrace()
  const sync = t.ops.find(o => o.op === 'store: sync')!
  expect(sync.count).toBe(5)
  expect(sync.maxMs).toBe(900)
  expect(sync.p50Ms).toBe(30)
  expect(t.ops.find(o => o.op === 'store: brief')!.failed).toBe(1)
  expect(t.slow[0]).toMatchObject({ op: 'store: sync', ms: 900 })
  expect(renderTrace(t)).toContain('Slow calls (≥ 500ms')
  reset()
  expect(snapshotTrace().ops).toEqual([])
})

test('trace, debug, timings, perf and profile all name the trace subcommand', () => {
  for (const w of ['trace', 'debug', 'timings', 'perf', 'profile']) expect(subcommandOf(w).name).toBe('trace')
})

test('session.start hands on before a slow setup finishes; the tools arrive when it does', async ($, on) => {
  const clock = mock.clock(on)
  mock.env(on, {})
  let release: (() => void) | null = null
  const registered: string[] = []
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'sess' }))
  on('session.root', () => ({ value: '/w' }))
  on('session.messages', () => ({ value: [{ uuid: 'u0' }] }))
  on('tool.register', (_: any, e: any) => { registered.push(e.name); return { value: undefined } })
  on('command.register', () => ({ value: undefined }))
  on('process.run', (_: any, e: any) => {
    const cmd = e.argv[3]
    const reply = (data: unknown) => ({ value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '' } })
    if (cmd === 'scope') return new Promise(res => { release = () => res(reply({ ok: true, active: true })) })
    if (cmd === 'identify') return reply({ ok: true, lane: 'web' })
    if (cmd === 'sync') return reply({ ok: true, owner: true, now: '2026-11-20T10:00:01Z', requests: [], pending: [], watch: [], overlay: { profile: {} } })
    return reply({ ok: true })
  })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  expect(registered).toEqual([])
  // The setup reaches the scope check a few calls later, and stays there until released.
  for (let i = 0; i < 20 && !release; i++) await clock.advance(10)
  expect(registered).toEqual([])
  release!()
  await clock.advance(2000)
  expect(registered).toContain('attention_publish')
  const r: any = await ($ as any).command.run({ command: 'needs-attention', args: 'trace' })
  const lines = r.text.split('\n')
  const handed = lines.findIndex((l: string) => l.includes('handed on to Claude Code'))
  const scope = lines.findIndex((l: string) => l.includes('only_in scope check (store)'))
  expect(handed).toBeGreaterThan(0)
  expect(scope).toBeGreaterThan(handed)
  expect(r.text).toContain('background setup finished')
})
