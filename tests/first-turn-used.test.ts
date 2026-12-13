// A session whose first act is /needs-attention needs a message to be reopened from Claude Code's list.
import { test, expect, mock } from 'claude-code/testing'

test('a session with a conversation gets no extra turn', async ($, on) => {
  const clock = mock.clock(on)
  mock.env(on, { AQ_LANE: 'web:Console', AQ_PANE: '0' })
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 's' }))
  on('session.messages', () => ({ value: [{ role: 'user', text: 'hi', toolUses: [] }] }))
  on('tool.register', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.status', () => ({ value: undefined }))
  on('process.run', (_: any, e: any) => {
    const cmd = e.argv[3]
    const data = cmd === 'sync' ? { ok: true, owner: true, now: '2026-11-19T15:00:00Z', requests: [], pending: [], watch: [] }
      : cmd === 'overlay' ? { ok: true, active: false, text: '' } : { ok: true, text: '' }
    return { value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '' } }
  })
  const submitted: string[] = []
  on('prompt.submit', (_: any, e: any) => { submitted.push(e.text); return { text: e.text } })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'needs-attention' })
  await $.command.run({ command: 'needs-attention' })
  for (let i = 0; i < 3; i++) await clock.advance(2000)
  expect(submitted.filter(t => t.startsWith('Needs Attention pane opened in a new session'))).toHaveLength(0)
})
