import { expect, mock, test } from 'claude-code/testing'

// The beads workflow, pinned. A lane launched with AQ_LANE (bin/aq-lane, bin/needs-attention)
// and no personal profile must keep working exactly as in 0.10.2 while new, opt-in behaviour
// is added for other ways of working. Tighten these only on purpose.
const TOOLS = ['attention_publish', 'attention_claim', 'attention_resolve', 'attention_status', 'attention_propose_dismiss', 'attention_request_push']
const PUBLISH_REQUIRED = ['kind', 'title', 'ask', 'blocked', 'continues', 'defer_consequence']

function fixture(on: any) {
  const clock = mock.clock(on)
  mock.env(on, { AQ_LANE: 'beads-release' })
  const tools: any[] = []
  const commands: string[] = []
  const calls: { cmd: string; args: any }[] = []
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'beads-session' }))
  on('session.messages', () => ({ value: [] }))
  on('tool.register', (_: any, e: any) => { tools.push(e); return { value: undefined } })
  on('command.register', (_: any, e: any) => { commands.push(e.name); return { value: undefined } })
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('process.run', (_: any, e: any) => {
    const cmd = e.argv[3], args = JSON.parse(e.argv[4])
    calls.push({ cmd, args })
    const data = cmd === 'sync' ? { ok: true, owner: true, now: '2026-11-18T12:00:00Z', requests: [], pending: [], watch: [] }
      : cmd === 'overlay' ? { ok: true, active: false, text: '' }
      : cmd === 'brief' ? { ok: true, text: '', owner: true }
      : cmd === 'publish' ? { ok: true, id: 'nk-1', rev: 1, deduped: false }
      : { ok: true }
    return { value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '' } }
  })
  return { clock, tools, commands, calls }
}

async function start($: any, f: any) {
  await $.session.start({ cwd: '/work/beads-project', surface: 'terminal', isInteractive: true })
  await f.clock.advance(2000)
}

test('an AQ_LANE launch preserves the original tools and publish schema, and the /needs-attention command', async ($, on) => {
  const f = fixture(on)
  await start($, f)
  expect(f.tools.map(t => t.name)).toEqual(TOOLS)
  const publish = f.tools.find(t => t.name === 'attention_publish')
  expect(publish.inputSchema.required).toEqual(PUBLISH_REQUIRED)
  for (const field of ['task_ref', 'dedupe_key', 'verify_command', 'self_check', 'options', 'supersedes'])
    expect(publish.inputSchema.properties[field]).toBeDefined()
  // /needs-kev, 0.10.2's alias for /needs-attention, was removed in 0.10.10.
  expect(f.commands).toEqual(['needs-attention'])
  expect(f.calls.some(c => c.cmd === 'identify')).toBe(false)
  expect(f.calls.find(c => c.cmd === 'sync').args.lane).toBe('beads-release')
})

test('a bead id in task_ref reaches the store unchanged, under the AQ_LANE lane', async ($, on) => {
  const f = fixture(on)
  await start($, f)
  const out = JSON.parse((await $.tool.call({
    tool: 'mcp__needs-attention__attention_publish',
    kind: 'decision', title: 'Which region?', ask: 'Pick a region', blocked: 'infra plan',
    continues: 'code', defer_consequence: 'plan waits', options: ['us-east-1', 'eu-west-1'],
    task_ref: 'aq-0o7.12',
  } as any)).result)
  expect(out.ok).toBe(true)
  expect(out.next).toMatch(/Continue independent work now/)
  const sent = f.calls.find(c => c.cmd === 'publish').args
  expect(sent.lane).toBe('beads-release')
  expect(sent.task_ref).toBe('aq-0o7.12')
  expect(sent.kind).toBe('decision')
})

test('with no personal profile, a prompt gets no added guidance', async ($, on) => {
  const f = fixture(on)
  const contexts: string[][] = []
  on('prompt.submit', (_$: any, e: any) => { contexts.push([...(e.context ?? [])]); return { text: e.text } })
  await start($, f)
  await $.prompt.submit({ text: 'Carry on with the bead', origin: { kind: 'composer' } })
  expect(contexts[0]).toEqual([])
})

test('/needs-attention opens the pane', async ($, on) => {
  const f = fixture(on)
  await start($, f)
  const r: any = await $.command.run({ command: 'needs-attention' })
  expect(r.text).toBe('Needs Attention pane opened.')
})
