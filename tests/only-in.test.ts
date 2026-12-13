import { expect, mock, test } from 'claude-code/testing'

// profile only_in: outside the listed folders and orgs the mod registers its command and nothing else.
// `scope` is the broker's answer, or a function of the folder asked about; `where` stands in for
// $.session.root() and $.session.cwd() (default: the folder the session started in).
function fixture(on: any, env: Record<string, string>, scope: any, where: { root?: string; cwd?: () => string } = {}) {
  let started = ''
  const calls: string[] = []
  const tools: string[] = []
  const clock = mock.clock(on)
  mock.env(on, env)
  on('session.start', (_: any, e: any) => { started = e.cwd; return { cwd: e.cwd } })
  on('session.root', () => ({ value: where.root ?? started }))
  on('session.cwd', () => ({ value: where.cwd ? where.cwd() : started }))
  on('session.id', () => ({ value: 'test-session' }))
  on('classic.CwdChanged', () => ({}))
  on('session.messages', () => ({ value: [] }))
  on('tool.register', (_: any, e: any) => { tools.push(e.name); return { value: undefined } })
  on('command.register', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('process.run', (_: any, e: any) => {
    const cmd = e.argv[3]
    calls.push(cmd)
    const asked = cmd === 'scope' ? JSON.parse(e.argv[4] ?? '{}').cwd : undefined
    const data = cmd === 'scope' ? (typeof scope === 'function' ? scope(asked) : scope)
      : cmd === 'identify' ? { ok: true, lane: 'repo:session' }
      : cmd === 'sync' ? { ok: true, owner: true, now: '2026-11-21T12:00:00Z', requests: [], pending: [], watch: [] }
      : { ok: true, active: false, text: '' }
    return { value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '' } }
  })
  return { clock, calls, tools }
}
const start = async ($: any, clock: any) => {
  await $.session.start({ cwd: '/elsewhere/side-project', surface: 'terminal', isInteractive: true })
  await clock.advance(30000)
}

test('outside only_in the mod registers no tools, never polls and says why', async ($, on) => {
  const { clock, calls, tools } = fixture(on, {}, { ok: true, active: false, reason: 'not in only_in' })
  await start($, clock)
  expect(tools).toEqual([])
  expect(calls).toEqual(['scope'])
  const r: any = await $.command.run({ command: 'needs-attention', args: '' } as any)
  expect(r.text).toContain('off in /elsewhere/side-project')
  expect(calls).toEqual(['scope'])
})

test('inside only_in the mod starts as before', async ($, on) => {
  const { clock, calls, tools } = fixture(on, {}, { ok: true, active: true, reason: 'github.com/acme' })
  await start($, clock)
  expect(tools).toContain('attention_publish')
  expect(calls).toContain('sync')
})

test('a session launched with AQ_LANE ignores only_in', async ($, on) => {
  const { clock, calls, tools } = fixture(on, { AQ_LANE: 'worker-a' }, { ok: true, active: false, reason: 'not in only_in' })
  await start($, clock)
  expect(calls).not.toContain('scope')
  expect(tools).toContain('attention_publish')
})

// A session resumed with a bare `claude --resume <id>` from a new terminal starts in the home
// folder; Claude Code then moves it into its project. The mod must not stay off for the session.
const byFolder = (dir: string) => /\/work\//.test(dir)
  ? { ok: true, active: true, reason: '~/work' } : { ok: true, active: false, reason: 'not in only_in' }

test('resumed from the home folder, the mod starts when the project root is in only_in', async ($, on) => {
  const { clock, calls, tools } = fixture(on, {}, byFolder, { root: '/work/acme-app' })
  await $.session.start({ cwd: '/home/jordan', surface: 'terminal', isInteractive: true })
  await clock.advance(30000)
  expect(tools).toContain('attention_publish')
  expect(calls).toContain('sync')
})

test('off at start, the mod turns on once the session moves into an only_in folder', async ($, on) => {
  let now = '/home/jordan'
  const { clock, calls, tools } = fixture(on, {}, byFolder, { root: '/home/jordan', cwd: () => now })
  await $.session.start({ cwd: '/home/jordan', surface: 'terminal', isInteractive: true })
  await clock.advance(30000)
  expect(tools).toEqual([])
  now = '/work/acme-app'
  await $.classic.CwdChanged({ old_cwd: '/home/jordan', new_cwd: now } as any)
  await clock.advance(30000)
  expect(tools).toContain('attention_publish')
  expect(calls).toContain('sync')
})
