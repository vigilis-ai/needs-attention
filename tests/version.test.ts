// The pane header names the version of the plugin this session runs, so a person can tell at a
// glance whether a session was restarted (or reloaded) onto a new build.
import { expect, mock, test } from 'claude-code/testing'

function fixture(on: any, manifest: string | null) {
  const clock = mock.clock(on)
  mock.env(on, { AQ_LANE: 'worker-a', AQ_PANE: '1' })
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'test-session' }))
  on('session.messages', () => ({ value: [] }))
  on('tool.register', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('fs.read', (_: any, e: any) => {
    if (manifest !== null && String(e.path).endsWith('/.claude-plugin/plugin.json')) return { value: manifest }
    throw new Error(`ENOENT ${e.path}`)
  })
  on('process.run', (_: any, e: any) => {
    const data = e.argv[3] === 'sync' ? { ok: true, owner: true, now: '2026-11-14T12:00:00Z', requests: [], pending: [], watch: [] } : { ok: true }
    return { value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '' } }
  })
  return clock
}
async function mount($: any, clock: any) {
  await $.session.start({ cwd: '/synthetic', surface: 'terminal', isInteractive: true })
  await clock.advance(2000)
  return $.ui.mount({ plugin: 'needs-attention', surface: 'terminal', component: 'Pane', requestId: 'needs-attention', props: { bodyColumns: 75 } })
}

test('the pane header shows the installed plugin version from its manifest', async ($, on) => {
  const ui = await mount($, fixture(on, JSON.stringify({ name: 'needs-attention', version: '0.16.2' })))
  expect(await ui.find({ type: 'Text', text: ' 0.16.2' })).toBeDefined()
  await ui.unmount()
})

test('a dev copy with no version in its manifest shows no version suffix', async ($, on) => {
  const ui = await mount($, fixture(on, JSON.stringify({ name: 'needs-attention' })))
  expect(await ui.find({ type: 'Text', text: 'Needs Attention' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: ' 0.16.2' })).toBeUndefined()
  await ui.unmount()
})
