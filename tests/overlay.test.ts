import { test, expect, mock } from 'claude-code/testing'

test('personal guidance survives clear, reloads on prompts, and renders above an empty queue', async ($, on) => {
  mock.clock(on)
  mock.env(on, { AQ_LANE: 'tester', AQ_PANE: '0' })
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.end', () => ({ sessionId: 'test-session' }))
  on('session.id', () => ({ value: 'test-session' }))
  on('tool.register', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  let active = true
  let guidance = 'Reuse the existing flow; ship the smallest useful step.'
  const overlay = () => ({
    ok: true, active, path: '/private/profile.json', text: active ? guidance : '',
    profile: active ? { name: 'Tester', preferences: [guidance], reminders: [] } : null,
  })
  on('process.run', (_$, e) => {
    const command = e.argv[3]
    const data = command === 'overlay' ? overlay()
      : command === 'brief' ? { ok: true, text: 'Open dependency brief' }
      : command === 'sync' ? { ok: true, owner: true, now: '2026-11-10T18:00:00Z', requests: [], pending: [], watch: [], overlay: overlay() }
      : { ok: true }
    return { value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  const contexts: string[][] = []
  on('prompt.submit', (_$, e) => {
    contexts.push([...(e.context ?? [])])
    return { text: e.text }
  })
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await $.prompt.submit({ text: 'Plan the next step', origin: { kind: 'composer' } })
  expect(contexts[0]).toEqual([guidance, 'Open dependency brief'])

  const ui = await $.ui.mount({ plugin: 'needs-attention', surface: 'terminal', component: 'Pane', requestId: 'needs-attention', props: { bodyColumns: 60 } })
  expect(await ui.find({ type: 'Text', text: 'My attention' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: guidance })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Nothing needs you in this lane.' })).toBeDefined()
  await ui.unmount()

  guidance = 'Share a draft early.'
  await $.prompt.submit({ text: 'Continue', origin: { kind: 'plugin', name: 'needs-attention' } })
  expect(contexts[1]).toEqual([guidance])
  await $.session.end({ reason: 'clear' })
  await $.prompt.submit({ text: 'Start again', origin: { kind: 'composer' } })
  expect(contexts[2]).toEqual([guidance, 'Open dependency brief'])
  active = false
  await $.prompt.submit({ text: 'Continue', origin: { kind: 'composer' } })
  expect(contexts[3]).toEqual([])
})
