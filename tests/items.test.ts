// Open items through the Claude Code hooks (docs/scenarios.md, Open items), against a store double.
import { expect, mock, test } from 'claude-code/testing'
import { endTurn, start } from './fixtures/turn-end.ts'

function world(on: any, openItems: boolean) {
  const clock = mock.clock(on)
  mock.env(on, { AQ_LANE: 'web' })
  const items: any[] = [], calls: { cmd: string; args: any }[] = [], tools: string[] = []
  const w = { clock, items, calls, tools, told: '' }
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'sess' }))
  on('session.messages', () => ({ value: [] }))
  on('tool.register', (_: any, e: any) => { tools.push(e.name); return { value: undefined } })
  on('command.register', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('prompt.submit', (_: any, e: any) => { w.told = (e.context ?? []).join('\n'); return { text: e.text } })
  on('turn.complete', () => ({ text: '' }))
  on('session.end', () => ({ sessionId: 'sess' }))
  on('process.run', (_: any, e: any) => {
    const cmd = e.argv[3], a = JSON.parse(e.argv[4])
    calls.push({ cmd, args: a })
    const open = items.filter(i => i.state === 'open')
    let data: any = { ok: true }
    const overlay = { ok: true, active: true, text: 'Guidance.', profile: { version: 1, enabled: true, name: 'Pat', preferences: [], reminders: [], auto_cards: true, open_items: openItems } }
    if (cmd === 'sync') data = { ok: true, owner: true, now: '2026-11-18T10:00:01Z', requests: [], pending: [], watch: [], items: open.length, overlay }
    if (cmd === 'overlay') data = overlay
    if (cmd === 'items') data = { ok: true, items: open }
    if (cmd === 'items-raise') { for (const t of a.raise) items.push({ id: `it-${items.length}`, text: t.text ?? t, proposal: t.proposal, state: 'open' }); data = { ok: true, raised: [] } }
    if (cmd === 'item-settle') { const i = items.find(x => x.id === a.id); if (i) i.state = a.state }
    return { value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '' } }
  })
  return w
}

test('with open_items, an Open line becomes items, the next message brings them back, and the agent settles one', async ($, on) => {
  const w = world(on, true)
  await start($, w)
  await w.clock.advance(12000)
  expect(w.tools).toContain('attention_item')
  await endTurn($, 'Merged.\n\n**Open:** Update the toolkit; File the resume gap')
  expect(w.items.map(i => i.text)).toEqual(['Update the toolkit', 'File the resume gap'])
  expect(w.calls.some(c => c.cmd === 'publish')).toBe(false)
  await endTurn($, 'Done.\n\n**Open:** update the toolkit')
  expect(w.items.length).toBe(2)
  await $.prompt.submit({ text: 'what is left?', origin: { kind: 'composer' } })
  expect(w.told).toContain('it-0: Update the toolkit')
  expect(w.calls.find(c => c.cmd === 'items-carried')?.args).toMatchObject({ typed: 'what is left?' })
  const r: any = await ($ as any).tool.run({ tool: 'mcp__needs-attention__attention_item', id: 'it-1', state: 'filed', filed_as: 'PROJ-7' })
  expect(JSON.parse(r.result).ok).toBe(true)
  expect(w.calls.find(c => c.cmd === 'item-settle')?.args).toMatchObject({ id: 'it-1', state: 'filed', filed_as: 'PROJ-7', by: 'agent' })
  await ($ as any).tool.run({ tool: 'mcp__needs-attention__attention_item', id: 'it-0', state: 'dropped', quote: 'drop the toolkit one' })
  expect(w.calls.filter(c => c.cmd === 'item-settle').at(-1)?.args).toMatchObject({ id: 'it-0', state: 'dropped', quote: 'drop the toolkit one', by: 'agent' })
})

test('without open_items nothing is kept, given back or registered', async ($, on) => {
  const w = world(on, false)
  await start($, w)
  await w.clock.advance(12000)
  expect(w.tools).not.toContain('attention_item')
  await endTurn($, 'Merged.\n\n**Open:** Update the toolkit')
  await $.prompt.submit({ text: 'what is left?', origin: { kind: 'composer' } })
  expect(w.calls.filter(c => c.cmd.startsWith('item')).map(c => c.cmd)).toEqual([])
})

test('each item carries the proposal written after it; the session ending sends its items to a wrap-up card, a /clear does not', async ($, on) => {
  const w = world(on, true)
  await start($, w)
  await w.clock.advance(12000)
  await endTurn($, 'Merged.\n\n**Open:** Update the toolkit [do]; Rename the helper (drop); File the resume gap')
  expect(w.items.map(i => [i.text, i.proposal])).toEqual([['Update the toolkit', 'do'], ['Rename the helper', 'drop'], ['File the resume gap', undefined]])
  await $.session.end({ reason: 'clear' })
  expect(w.calls.some(c => c.cmd === 'wrapup')).toBe(false)
  await $.session.end({ reason: 'exit' })
  expect(w.calls.find(c => c.cmd === 'wrapup')?.args).toMatchObject({ lane: 'web', ended: true })
})

test('without open_items the session ending raises no wrap-up', async ($, on) => {
  const w = world(on, false)
  await start($, w)
  await w.clock.advance(12000)
  await $.session.end({ reason: 'exit' })
  expect(w.calls.some(c => c.cmd === 'wrapup')).toBe(false)
})

test('a turn that ends without the block is still recorded while items are open, so the store counts what went unnamed', async ($, on) => {
  const w = world(on, true)
  await start($, w)
  await w.clock.advance(12000)
  const raises = () => w.calls.filter(c => c.cmd === 'items-raise').map(c => [c.args.raise.length, c.args.again.length])
  await endTurn($, 'Nothing left to do.')
  expect(raises()).toEqual([])
  await endTurn($, 'Merged.\n\n**Open:** Update the toolkit; File the resume gap')
  await endTurn($, 'It is the second file.')
  await endTurn($, 'Done.\n\n**Open item, nothing needed from you:** Do: File the resume gap')
  expect(raises()).toEqual([[2, 0], [0, 0], [0, 1]])
})

test('the agent closes an item that repeats another as a duplicate of it, and is told which items it stopped naming', async ($, on) => {
  const w = world(on, true)
  await start($, w)
  await w.clock.advance(12000)
  await endTurn($, 'Merged.\n\n**Open:** Apply your comments; Apply review comments from the thread')
  w.items[0].unlisted = 4
  await $.prompt.submit({ text: 'what is left?', origin: { kind: 'composer' } })
  expect(w.told).toContain('it-0: Apply your comments (not listed at the end of your last 4 turns)')
  expect(w.told).toContain('settle it as duplicate with duplicate_of')
  const r: any = await ($ as any).tool.run({ tool: 'mcp__needs-attention__attention_item', id: 'it-0', state: 'duplicate', duplicate_of: 'it-1' })
  expect(JSON.parse(r.result).ok).toBe(true)
  expect(w.calls.find(c => c.cmd === 'item-settle')?.args).toMatchObject({ id: 'it-0', state: 'duplicate', duplicate_of: 'it-1', by: 'agent' })
})
