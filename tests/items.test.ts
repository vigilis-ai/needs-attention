// Open items through the Claude Code hooks (docs/scenarios.md, Open items), against a store double.
import { expect, mock, test } from 'claude-code/testing'
import { endTurn, start } from './fixtures/turn-end.ts'

function world(on: any, openItems: boolean) {
  const clock = mock.clock(on)
  mock.env(on, { AQ_LANE: 'web' })
  const items: any[] = [], calls: { cmd: string; args: any }[] = [], tools: string[] = []
  // prompts: what was submitted. conversation: what the session holds; with `queued` the mod's prompt waits behind a turn.
  const w = { clock, items, calls, tools, told: '', prompts: [] as string[], conversation: [] as string[], drop: false, queued: false }
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'sess' }))
  on('session.messages', () => ({ value: w.conversation.map(text => ({ role: 'user', text, toolUses: [] })) }))
  on('tool.register', (_: any, e: any) => { tools.push(e.name); return { value: undefined } })
  on('command.register', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('prompt.submit', (_: any, e: any) => { w.told = (e.context ?? []).join('\n'); w.prompts.push(e.text); if (!w.drop && !w.queued) w.conversation.push(e.text); return w.drop ? { drop: 'busy' } : { text: e.text } })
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
    if (cmd === 'items-raise') {
      for (const t of a.raise) items.push({ id: `it-${items.length}`, text: t.text ?? t, proposal: t.proposal, state: 'open', fresh: true })
      // As the store does: open items a block leaves off are handed over once each.
      const named = (i: any) => i.fresh || a.again.some((x: any) => (x.id ?? x) === i.id)
      const left = a.raise.length + a.again.length ? items.filter(i => i.state === 'open' && !named(i) && !i.left_out) : []
      for (const i of items) { if (named(i)) i.left_out = 0; i.fresh = false }
      for (const i of left) i.left_out = 1
      data = { ok: true, raised: [], left_out: left.map(i => ({ id: i.id, text: i.text })) }
    }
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

// The mod's own prompt is sent after the turn has completed.
const tick = () => new Promise(r => setTimeout(r, 0))

test('a block that leaves an open item off it has the agent asked at once, in a turn that is not counted', async ($, on) => {
  const w = world(on, true)
  await start($, w)
  await w.clock.advance(12000)
  const asks = () => w.prompts.filter(t => t.startsWith('Needs Attention: the open items block you just ended your turn with'))
  const raises = () => w.calls.filter(c => c.cmd === 'items-raise').length
  await endTurn($, 'Planned.\n\n**Open items, waiting for your go-ahead:**\n- **Do:** Build the map view\n- **Do:** Check the camera lens')
  expect(asks()).toEqual([])
  // The map is built, and the block no longer names it.
  await endTurn($, 'Built.\n\n**Decision needed:** Publish the help articles?\n1. (Recommended) Now\n2. Later\n\n**Open item, waiting for your go-ahead:** Do: Check the camera lens')
  await tick()
  expect(asks().length).toBe(1)
  expect(asks()[0]).toContain('- it-0: Build the map view')
  expect(asks()[0]).not.toContain('camera lens')
  expect(w.calls.filter(c => c.cmd === 'publish').length).toBe(1)
  // Its one-line reply is the mod's own turn: not a turn that went by without naming the items, and no card.
  const before = raises()
  await endTurn($, 'Settled it-0 as done.')
  expect(raises()).toBe(before)
  expect(w.calls.filter(c => c.cmd === 'publish').length).toBe(1)
  expect(asks().length).toBe(1)
  // The next turn of the person's is counted as before, and the item is not asked about twice.
  await endTurn($, 'It is the second file.')
  expect(raises()).toBe(before + 1)
  await endTurn($, 'Done.\n\n**Open item, waiting for your go-ahead:** Do: Check the camera lens')
  await tick()
  expect(asks().length).toBe(1)
})

test('an ask the host drops is not taken for asked: the next turn is counted', async ($, on) => {
  const w = world(on, true)
  await start($, w)
  await w.clock.advance(12000)
  const raises = () => w.calls.filter(c => c.cmd === 'items-raise').length
  await endTurn($, 'Planned.\n\n**Open:** Build the map view; Check the camera lens')
  w.drop = true
  await endTurn($, 'Built.\n\n**Open:** Check the camera lens')
  await tick()
  expect(w.prompts.length).toBe(1)
  const before = raises()
  await endTurn($, 'It is the second file.')
  expect(raises()).toBe(before + 1)
})

test('a turn the person had queued ends before the question\'s own: it is counted, and the question\'s reply is not', async ($, on) => {
  const w = world(on, true)
  await start($, w)
  await w.clock.advance(12000)
  const raises = () => w.calls.filter(c => c.cmd === 'items-raise').length
  await endTurn($, 'Planned.\n\n**Open:** Build the map view; Check the camera lens')
  w.queued = true
  await endTurn($, 'Built.\n\n**Open:** Check the camera lens')
  await tick()
  expect(w.prompts.length).toBe(1)
  const before = raises()
  // The person's queued message runs first: the question is not in the conversation yet.
  await endTurn($, 'It is the second file.')
  expect(raises()).toBe(before + 1)
  w.conversation.push(w.prompts[0]!)
  await endTurn($, 'Settled it-0 as done.')
  expect(raises()).toBe(before + 1)
  await endTurn($, 'Yes.')
  expect(raises()).toBe(before + 2)
})
