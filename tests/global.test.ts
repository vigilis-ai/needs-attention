import { expect, mock, test } from 'claude-code/testing'

function fixture(on: any, overrides: Record<string, string> = {}) {
  const clock = mock.clock(on)
  mock.env(on, overrides)
  let session = 'normal-session'
  const calls: any[] = []
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.end', () => ({ sessionId: session }))
  on('session.id', () => ({ value: session }))
  on('tool.register', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  on('process.run', (_: any, e: any) => {
    const cmd = e.argv[3], args = JSON.parse(e.argv[4]); calls.push({ cmd, args, env: e.init?.env })
    const data = cmd === 'identify' ? { ok: true, lane: 'project-normal-session' }
      : cmd === 'sync' ? { ok: true, owner: true, now: '2026-11-15T12:00:00Z', requests: [], pending: [], watch: [] }
      : { ok: true }
    return { value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '' } }
  })
  return { clock, calls, newSession: () => { session = 'after-clear' } }
}

test('normal launch uses the store’s durable queue/profile defaults, obtains an identity, and preserves it over clear', async ($, on) => {
  const f = fixture(on)
  await $.session.start({ cwd: '/work/project', surface: 'terminal', isInteractive: true })
  await f.clock.advance(2000)
  const identify = f.calls.find(c => c.cmd === 'identify')
  expect(identify.args).toEqual({ session: 'normal-session', cwd: '/work/project' })
  expect(identify.env).toEqual({}) // Node store selects durable user defaults, not checkout paths
  expect(f.calls.find(c => c.cmd === 'sync').args.lane).toBe('project-normal-session')
  await $.session.end({ reason: 'clear' })
  f.newSession()
  await $.session.start({ cwd: '/work/project', surface: 'terminal', isInteractive: true })
  await f.clock.advance(2000)
  expect(f.calls.filter(c => c.cmd === 'identify').length).toBe(1)
  expect(f.calls.filter(c => c.cmd === 'sync').every(c => c.args.lane === 'project-normal-session')).toBe(true)
})

test('explicit lane, queue and profile overrides still work for wrapper/test sessions', async ($, on) => {
  const f = fixture(on, { AQ_LANE: 'release', AQ_DB: '/test/shared.db', AQ_OVERLAY: '/test/disabled.json' })
  await $.session.start({ cwd: '/work/release', surface: 'terminal', isInteractive: true })
  await f.clock.advance(2000)
  expect(f.calls.some(c => c.cmd === 'identify')).toBe(false)
  const sync = f.calls.find(c => c.cmd === 'sync')
  expect(sync.args.lane).toBe('release')
  expect(sync.env).toEqual({ AQ_DB: '/test/shared.db', AQ_OVERLAY: '/test/disabled.json' })
})
