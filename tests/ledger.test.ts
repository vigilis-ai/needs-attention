// The mod asks the ledger sender to run only when the person's profile turns ledger on.
import { test, expect, mock } from 'claude-code/testing'

async function runWith($: any, on: any, ledger: boolean | undefined) {
  const clock = mock.clock(on)
  mock.env(on, { AQ_LANE: 'board-web', AQ_PANE: '0' })
  on('session.start', (_$: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 's-web' }))
  on('tool.register', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  const overlay = { ok: true, active: true, text: '', profile: { name: 'Pat', preferences: [], reminders: [], ...(ledger === undefined ? {} : { ledger }) } }
  const ledgerRuns: string[][] = []
  on('process.run', (_: any, e: any) => {
    if (String(e.argv[2]).endsWith('/store/ledger.mjs')) {
      ledgerRuns.push(e.argv)
      return { value: { exitCode: 0, stdout: JSON.stringify({ ok: true, sent: 0 }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    const cmd = e.argv[3]
    const data = cmd === 'sync' ? { ok: true, owner: true, now: '2026-11-19T10:00:00Z', requests: [], pending: [], watch: [], overlay }
      : cmd === 'overlay' ? overlay : { ok: true, text: '' }
    return { value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  await $.session.start({ cwd: '/w/web', surface: 'terminal', isInteractive: true })
  for (let i = 0; i < 3; i++) await clock.advance(2000)
  return ledgerRuns
}

test('without ledger in the profile, nothing is sent', async ($, on) => {
  expect((await runWith($, on, undefined)).length).toBe(0)
})

test('with ledger off, nothing is sent', async ($, on) => {
  expect((await runWith($, on, false)).length).toBe(0)
})

test('with ledger on, the owning session asks the sender to run, once per minute at most', async ($, on) => {
  const runs = await runWith($, on, true)
  expect(runs.length).toBe(1)
  expect(runs[0][3]).toBe('send')
})
