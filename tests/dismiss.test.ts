// `/needs-attention dismiss <id…>` and attention_propose_dismiss stage named cards; the person
// closes them with one press in the pane. Nothing closes before that press.
import { expect, mock, test } from 'claude-code/testing'
import { dismissNote, localIdOf, matchDismiss, parseDismissArgs } from '../hooks/dismiss.ts'

const card = (id: string, lanes: string[], extra: Record<string, unknown> = {}) => ({
  id, kind: 'decision', title: `Card ${id}`, ask: 'Synthetic question', blocked: 'synthetic work', continues: 'docs',
  defer_consequence: 'test waits', origin_lane: lanes[0], state: 'awaiting_human', rev: 1, created_at: '2026-11-14T12:00:00Z', updated_at: '2026-11-14T12:00:00Z',
  lanes: lanes.map(lane => ({ lane, delivery: 'none', outcome: 'open', last_seen: '2026-11-14T11:59:00Z', busy: false })),
  ...extra,
})

test('ids in pane, broker and bare form all name the same card', async () => {
  expect(localIdOf('nk-bcc0')).toBe('nk-bcc0')
  expect(localIdOf('na-d0bb1764-nk-bcc0')).toBe('nk-bcc0')
  expect(localIdOf('BCC0,')).toBe('nk-bcc0')
  expect(localIdOf('"nk-fba6"')).toBe('nk-fba6')
})

test('arguments: ids, commas and a quoted or bare reason', async () => {
  expect(parseDismissArgs('nk-1 na-ab12-nk-2, nk-1')).toEqual({ ids: ['nk-1', 'nk-2'], reason: null })
  expect(parseDismissArgs('nk-1 --reason "API promoted in 3.5.0"')).toEqual({ ids: ['nk-1'], reason: 'API promoted in 3.5.0' })
  expect(parseDismissArgs('nk-1 nk-2 --reason=shipped already')).toEqual({ ids: ['nk-1', 'nk-2'], reason: 'shipped already' })
  expect(parseDismissArgs('--reason nothing named')).toEqual({ ids: [], reason: 'nothing named' })
})

test('only open, non-approval cards are matched; the rest are named with why', async () => {
  const rs: any[] = [card('nk-1', ['a']), card('nk-2', ['b'], { kind: 'approval' }), card('nk-3', ['b'], { state: 'withdrawn' })]
  const m = matchDismiss(rs, ['nk-1', 'nk-2', 'nk-3', 'nk-9'])
  expect(m.found.map(r => r.id)).toEqual(['nk-1'])
  expect(m.missing).toEqual(['nk-9'])
  expect(m.refused.map(x => x.id)).toEqual(['nk-2', 'nk-3'])
  expect(dismissNote('API promoted', 'agent')).toBe("dismissed by the person on an agent's proposal: API promoted")
})

function fixture(on: any) {
  const clock = mock.clock(on)
  mock.env(on, { AQ_LANE: 'worker-a', AQ_PANE: '1' })
  const cards = [card('nk-own', ['worker-a']), card('nk-other', ['worker-b']), card('nk-third', ['worker-b'])]
  const calls: any[] = []
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'test-session' }))
  on('session.messages', () => ({ value: [] }))
  on('tool.register', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.status', () => ({ value: undefined }))
  on('process.run', (_: any, e: any) => {
    const cmd = e.argv[3], args = JSON.parse(e.argv[4]); calls.push({ cmd, args })
    const data = cmd === 'sync' ? { ok: true, owner: true, now: '2026-11-14T12:00:00Z', requests: cards, pending: [], watch: [] }
      : cmd === 'dismiss' ? { ok: true, id: args.id, state: 'withdrawn' } : { ok: true }
    return { value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '' } }
  })
  return { clock, calls }
}
async function start($: any, f: any) {
  await $.session.start({ cwd: '/synthetic', surface: 'terminal', isInteractive: true })
  await f.clock.advance(2000)
}
const hasKey = async (ui: any, key: string) => (await ui.findAll({ type: 'Button' })).some((b: any) => b.key === key)
const mount = ($: any) => $.ui.mount({ plugin: 'needs-attention', surface: 'terminal', component: 'Pane', requestId: 'needs-attention', props: { bodyColumns: 80 } })

test('the command stages cards from any lane; they close only on the Dismiss press, with the reason kept', async ($, on) => {
  const f = fixture(on)
  await start($, f)
  const out: any = await $.command.run({ command: 'needs-attention', args: 'dismiss na-d0bb1764-nk-other nk-third nk-nope --reason "API promoted in 3.5.0"' } as any)
  expect(out.text).toMatch(/2 cards \(nk-other, nk-third\) waiting for your confirmation/)
  expect(out.text).toMatch(/skipped nk-nope: no open card/)
  expect(f.calls.some(c => c.cmd === 'dismiss')).toBe(false)
  const ui = await mount($)
  expect(await ui.find({ type: 'Text', text: /^Dismiss 2 cards\?/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Why: API promoted in 3.5.0' })).toBeDefined()
  await ui.press({ key: 'dismiss-confirm' })
  const done = f.calls.filter(c => c.cmd === 'dismiss')
  expect(done.map(c => c.args.id)).toEqual(['nk-other', 'nk-third'])
  expect(done[0].args.note).toBe('dismissed by the person: API promoted in 3.5.0')
  expect(await hasKey(ui, 'dismiss-confirm')).toBe(false)
})

test('Cancel drops the proposal and closes nothing', async ($, on) => {
  const f = fixture(on)
  await start($, f)
  await $.command.run({ command: 'needs-attention', args: 'dismiss nk-other' } as any)
  const ui = await mount($)
  expect(await hasKey(ui, 'dismiss-confirm')).toBe(true)
  await ui.press({ key: 'dismiss-cancel' })
  expect(await hasKey(ui, 'dismiss-confirm')).toBe(false)
  expect(f.calls.some(c => c.cmd === 'dismiss')).toBe(false)
})

test('the agent tool only proposes, and says so', async ($, on) => {
  const f = fixture(on)
  await start($, f)
  const res: any = await $.tool.call({ tool: 'mcp__needs-attention__attention_propose_dismiss', ids: ['nk-other'], reason: 'decided elsewhere' } as any)
  const body = JSON.parse(res.result)
  expect(body.staged).toEqual(['nk-other'])
  expect(body.next).toMatch(/Proposed only/)
  expect(f.calls.some(c => c.cmd === 'dismiss')).toBe(false)
  const ui = await mount($)
  expect(await ui.find({ type: 'Text', text: /proposed by an agent/ })).toBeDefined()
  await ui.press({ key: 'dismiss-confirm' })
  expect(f.calls.find(c => c.cmd === 'dismiss').args.note).toBe("dismissed by the person on an agent's proposal: decided elsewhere")
})

test('a command naming nothing explains itself', async ($, on) => {
  const f = fixture(on)
  await start($, f)
  const out: any = await $.command.run({ command: 'needs-attention', args: 'dismiss' } as any)
  expect(out.text).toMatch(/name the cards to dismiss/)
})
