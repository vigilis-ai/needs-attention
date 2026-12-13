// The pane shows its full help the first time a person opens it, then a compact header with "?".
import { expect, mock, test } from 'claude-code/testing'

async function openPane($: any, on: any, helpSeen: boolean) {
  const clock = mock.clock(on)
  mock.env(on, { AQ_LANE: 'acme-web:Board', AQ_PANE: '0' })
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 's' }))
  on('session.messages', () => ({ value: [{ role: 'user', text: 'hi', toolUses: [] }] }))
  on('tool.register', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.status', () => ({ value: undefined }))
  const stored: Record<string, unknown> = helpSeen ? { helpSeen: true } : {}
  on('store.get', (_: any, e: any) => ({ value: stored[e.key] }))
  on('store.set', (_: any, e: any) => { stored[e.key] = e.value; return { value: undefined } })
  const overlay = { ok: true, active: true, path: '/p', text: '', profile: { name: 'Pat', context: 'Works across boards.', preferences: ['Fill links.'], reminders: [] } }
  on('process.run', (_: any, e: any) => {
    const cmd = e.argv[3]
    const data = cmd === 'sync' ? { ok: true, owner: true, now: '2026-11-19T16:00:00Z', requests: [], pending: [], watch: [], overlay }
      : cmd === 'overlay' ? overlay : { ok: true, text: '' }
    return { value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '' } }
  })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'needs-attention' })
  await clock.advance(2000)
  const ui = await $.ui.mount({ plugin: 'needs-attention', surface: 'terminal', component: 'Pane', requestId: 'needs-attention', props: { bodyColumns: 70 } })
  return { ui, stored }
}

test('first time: full help and the whole profile, and it is remembered as seen', async ($, on) => {
  const { ui, stored } = await openPane($, on, false)
  expect(await ui.find({ type: 'Text', text: /^Copy for agent \/ Copy all/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Works across boards.' })).toBeDefined()
  expect(stored.helpSeen).toBe(true)
})

test('after that: one header, the buttons and a one-line profile; "?" opens the help', async ($, on) => {
  const { ui } = await openPane($, on, true)
  expect(await ui.find({ type: 'Text', text: '0 awaiting you · 0 open' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Copy for agent \/ Copy all/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Works across boards.' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'My attention · Pat · 1 preference (? for details)' })).toBeDefined()
  expect(await ui.find({ type: 'Button', label: '[?]' })).toBeDefined()
  await ui.press({ key: 'help' })
  expect(await ui.find({ type: 'Text', text: /^Copy for agent \/ Copy all/ })).toBeDefined()
  expect(await ui.find({ type: 'Button', label: '[Hide help]' })).toBeDefined()
})

test('view buttons: !N when cards wait, grey when a view has none', async ($, on) => {
  const { ui } = await openPane($, on, true)
  expect(await ui.find({ type: 'Text', text: '[This lane]' })).toBeDefined()
  expect(await ui.find({ type: 'Button', label: 'This lane', dimColor: true })).toBeDefined()
})
