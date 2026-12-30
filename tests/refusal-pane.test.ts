// The notice in the pane: what it says and its two buttons, neither of which does anything but copy.
import { expect, test } from 'claude-code/testing'
import { notice, open } from './fixtures/refusal.ts'

const pane = ($: any, isFullscreen = true) => $.ui.mount({ plugin: 'needs-attention', surface: 'terminal', component: 'Pane', requestId: 'needs-attention',
  props: { bodyColumns: 118 }, viewport: { columns: 140, rows: 60, isFullscreen } })

test('it names the reply, the action, its effect and Claude\'s question, and offers no answer', async ($, on) => {
  await open($, on, { pending: false, cards: [notice({ question: 'Do you approve?' })] })
  const ui = await pane($)
  for (const text of ['nk-1234', 'git push origin HEAD:main', 'Updates main on origin', 'Claude says', 'Do you approve?', 'Type your approval in this session'])
    expect(await ui.find({ type: 'Text', text: new RegExp(text) as any })).toBeDefined()
  for (const key of ['reply-nk-r', 'defer-nk-r', 'approve-nk-r', 'ack-nk-r', 'opt-nk-r-0', 'refusal-resume-nk-r'])
    expect(await ui.find({ type: 'Button', key })).toBeUndefined()
})

test('Copy approval text only copies: no prompt, no answer, no store write', async ($, on) => {
  const f = await open($, on, { pending: false, cards: [notice()] })
  const ui = await pane($)
  const before = f.calls.filter(c => !['sync', 'overlay', 'list'].includes(c.cmd)).length
  expect((await ui.find({ type: 'Button', key: 'refusal-copy-nk-r' }))?.props.label).toContain('Copy approval text')
  await ui.press({ key: 'refusal-copy-nk-r' })
  await f.clock.advance(100)
  expect(f.copied).toEqual(['I approve this one action'])
  expect(f.submitted).toEqual([])
  expect(f.calls.filter(c => !['sync', 'overlay', 'list'].includes(c.cmd)).length).toBe(before)
})

test('an unclear action offers a review prompt', async ($, on) => {
  await open($, on, { pending: false, cards: [notice({ copy: 'review', text: 'Show me exactly' })] })
  const ui = await pane($)
  expect((await ui.find({ type: 'Button', key: 'refusal-copy-nk-r' }))?.props.label).toContain('Copy review prompt')
})

test('seen from another session it offers the resume command, by keyboard too', async ($, on) => {
  const f = await open($, on, { pending: false, cards: [notice({}, 'worker', 'other-session')] })
  const ui = await pane($, false)
  if (!(await ui.find({ type: 'Button', key: 'refusal-resume-nk-r' }))) await ui.press({ key: 'view-all' })
  expect((await ui.find({ type: 'Button', key: 'refusal-resume-nk-r' }))?.props.label).toContain('Copy resume command')
  await ui.press({ key: 'refusal-resume-nk-r' })
  await f.clock.advance(100)
  expect(f.copied[0]).toContain("--resume 'other-session'")
  expect(f.submitted).toEqual([])
})

test('a notice is not counted as an ask', async ($, on) => {
  await open($, on, { pending: false, cards: [notice({}, 'web')].map(n => ({ ...n, created_at: new Date().toISOString() })) })
  const r: any = await ($ as any).command.run({ command: 'needs-attention', args: 'stats --text' })
  expect(r.text).toContain(': 0 asks')
})
