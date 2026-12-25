import { expect, mock, test } from 'claude-code/testing'

const ROOT = '/work/demo'
const COMMIT = 'a'.repeat(40)
const REMOTE = 'git@example.invalid:team/demo.git'
const TOOL = 'mcp__needs-attention__attention_request_push'

async function open($: any, on: any, { url = REMOTE, isFullscreen = true, requests = [] as any[] } = {}) {
  const clock = mock.clock(on)
  const reachedBash: string[] = []
  const submitted: string[] = []
  mock.env(on, { AQ_LANE: 'push-test' })
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'push-session' }))
  on('session.cwd', () => ({ value: ROOT }))
  on('session.messages', () => ({ value: [] }))
  on('prompt.submit', (_: any, e: any) => { submitted.push(e.text); return { text: e.text } })
  on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
  on('tool.register', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('process.run', (_: any, e: any) => {
    if (e.argv[0] === 'git') {
      const subcommand = e.argv[3]
      const stdout = subcommand === 'remote' ? url : subcommand === 'rev-parse' && e.argv.includes('--show-toplevel') ? ROOT :
        subcommand === 'rev-parse' ? COMMIT : ''
      return { value: { exitCode: 0, stdout, stderr: '' } }
    }
    const data = { ok: true, owner: true, now: '2026-12-25T00:00:00Z', requests, watch: [], pending: [] }
    return { value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '' } }
  })
  on('tool.run', { tool: 'Bash' }, (_: any, e: any) => {
    reachedBash.push(e.command)
    return { result: { stdout: '', stderr: '', interrupted: false } }
  })
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await clock.advance(2000)
  const propose = (branch = 'feature/demo') => $.tool.call({ tool: TOOL, remote: 'origin', branch })
  const ui = await $.ui.mount({
    plugin: 'needs-attention', surface: 'terminal', component: 'Pane', requestId: 'needs-attention',
    props: { bodyColumns: 118 }, viewport: { columns: 140, rows: 40, isFullscreen },
  })
  return { propose, ui, reachedBash, submitted }
}

test('a push proposal shows its exact scope and can be cancelled without running Bash', async ($, on) => {
  const h = await open($, on)
  await h.propose()
  expect(await h.ui.find({ type: 'Text', text: 'Repository: ' + ROOT })).toBeDefined()
  expect(await h.ui.find({ type: 'Text', text: 'Remote: origin · ' + REMOTE })).toBeDefined()
  expect(await h.ui.find({ type: 'Text', text: 'Branch: feature/demo' })).toBeDefined()
  expect(await h.ui.find({ type: 'Text', text: 'Commit: ' + COMMIT })).toBeDefined()
  expect(await h.ui.find({ type: 'Button', key: 'approve-push' })).toBeDefined()
  await h.ui.press({ key: 'cancel-push' })
  expect(await h.ui.find({ type: 'Text', text: 'Push cancelled.' })).toBeDefined()
  expect(await h.ui.find({ type: 'Button', key: 'approve-push' })).toBeUndefined()
  expect(h.reachedBash).toEqual([])
})

test('keyboard cancellation has its own shortcut alongside Dismiss', async ($, on) => {
  const lastSeen = '2026-12-20T00:00:00Z'
  const stale = {
    id: 'stale', kind: 'checkin', title: 'Stale card', ask: 'Still waiting', blocked: 'test',
    continues: 'test', defer_consequence: 'test', origin_lane: 'push-test', state: 'awaiting_human',
    rev: 1, created_at: lastSeen, updated_at: lastSeen,
    lanes: [{ lane: 'push-test', delivery: 'none', outcome: 'open', last_seen: lastSeen, busy: false }],
  }
  const h = await open($, on, { isFullscreen: false, requests: [stale] })
  await h.propose()
  expect((await h.ui.find({ type: 'Button', key: 'dismiss-stale' }))?.props.hotkey).toBe('x')
  expect((await h.ui.find({ type: 'Button', key: 'cancel-push' }))?.props.hotkey).toBe('s')
  await h.ui.press({ key: 'cancel-push' })
  expect(await h.ui.find({ type: 'Text', text: 'Push cancelled.' })).toBeDefined()
  expect(h.reachedBash).toEqual([])
})

test('an untrusted replay cannot run a marked push through Bash', async ($, on) => {
  const h = await open($, on)
  await h.propose()
  const result = await $.tool.call({
    tool: 'Bash', command: 'git -c needsattention.approval=f00d push --force origin HEAD:refs/heads/main',
  })
  expect(result.deny).toContain('Only the exact push reviewed')
  expect(h.reachedBash).toEqual([])
})

test('a remote with credentials and arbitrary refspecs cannot make a push card', async ($, on) => {
  const h = await open($, on, { url: 'https://username:example-token@example.invalid/team/demo.git' })
  await h.propose('refs/heads/main:refs/heads/another')
  await h.propose()
  expect(await h.ui.find({ type: 'Button', key: 'approve-push' })).toBeUndefined()
  expect(h.reachedBash).toEqual([])
})


test('the terminal press binds one push to its own turn and rejects mutations and replays', async ($, on) => {
  const h = await open($, on)
  await h.propose()
  await h.ui.press({ key: 'approve-push' })
  expect(h.submitted.length).toBe(1)
  const text = h.submitted[0] ?? ''
  const command = text.split('\n').find(line => line.startsWith('git -C ')) ?? ''
  expect(command).toContain(COMMIT + ':refs/heads/feature/demo')
  expect(command).toContain('-c push.pushOption=')
  expect((await $.tool.call({ tool: 'Bash', command })).deny).toContain('Only the exact push reviewed')
  await $.turn.start({ text, turnId: 'push-turn' })
  const modified = await $.tool.call({ tool: 'Bash', command: command.replace('feature/demo', 'main') })
  expect(modified.deny).toContain('Only the exact push reviewed')
  const executed = await $.tool.call({ tool: 'Bash', command })
  expect(executed.deny).toBeUndefined()
  expect(await h.ui.find({ type: 'Text', text: 'Push completed.' })).toBeDefined()
  expect((await $.tool.call({ tool: 'Bash', command })).deny).toContain('Only the exact push reviewed')
  expect(h.reachedBash).toEqual([command])
})
