// Turn-end cards (opt-in, profile auto_cards): a turn that ends on a question to
// the person posts it as a card, so it can be answered from the pane or any other
// client; typing the answer in the session closes it instead. Off without a
// profile, so AQ_LANE/beads lanes see no change.
import { expect, mock, test } from 'claude-code/testing'
import { turnEndCard, fixture, start, endTurn } from './fixtures/turn-end.ts'

test('with no profile, a turn ending on a question posts nothing', async ($, on) => {
  const f = fixture(on, { profile: false })
  await start($, f)
  await endTurn($, 'Done.\n\nShould I go ahead with step 3?')
  expect(f.published()).toEqual([])
})

test('with a profile but auto_cards off, nothing is posted', async ($, on) => {
  const f = fixture(on, { autoCards: false })
  await start($, f)
  await endTurn($, 'Should I go ahead?')
  expect(f.published()).toEqual([])
})

test('a "should I go ahead" question becomes a go-ahead card from the end of the turn', async ($, on) => {
  const f = fixture(on, { autoCards: true })
  await start($, f)
  await endTurn($, 'Step 2 is pushed and CI passed.\n\nNext is step 3: turn-end cards. **Should I go ahead?** And do you want the Slack note drafted?')
  const [p] = f.published()
  expect(p.kind).toBe('decision')
  expect(p.ask_type).toBe('go-ahead')
  expect(p.source).toBe('turn-end')
  expect(p.lane).toBe('web')
  expect(p.title).toBe('Should I go ahead?')
  expect(p.ask).toContain('Should I go ahead?')
  expect(p.ask).toContain('Step 2 is pushed')
})

test('an open question becomes a choice card', async ($, on) => {
  const f = fixture(on, { autoCards: true })
  await start($, f)
  await endTurn($, 'Which of the two layouts do you prefer, the table or the cards?')
  expect(f.published()[0].ask_type).toBe('choice')
})

test('no card when the turn ends without a question, or the agent already posted one', async ($, on) => {
  const f = fixture(on, { autoCards: true })
  await start($, f)
  await endTurn($, 'All done. Tests pass.')
  expect(f.published()).toEqual([])
  await $.tool.call({ tool: 'mcp__needs-attention__attention_publish', kind: 'checkin', title: 'FYI', ask: 'ack', blocked: 'x', continues: 'y', defer_consequence: 'z' } as any)
  await endTurn($, 'Posted a card. Should I go ahead?')
  expect(f.published().map(p => p.source)).toEqual([undefined])
})

test('a question the turn answers itself, or a ? in a URL, is not a card; a question with more after it is', async ($, on) => {
  const f = fixture(on, { autoCards: true })
  await start($, f)
  await endTurn($, 'Renamed and released.\n\n**Public?** No. The plugin is only in our own marketplace, so only people with access can install it.')
  await endTurn($, 'Is it public? No, it is private.')
  await endTurn($, 'The report is at https://portal.example.com/admin/reports?tab=weekly and opens on the summary.')
  await endTurn($, 'Anyone can still reach the old page by adding `?legacy=1` to its address.')
  expect(f.published()).toEqual([])
  await endTurn($, 'Released.\n\n**Should I post it to the thread?**')
  // A question followed by more explanation is still a question for the person.
  await endTurn($, 'Step 2 is in.\n\nShould I build steps 3 and 4? They are bug fixes, so they need no requirement.')
  expect(f.published().map(p => p.title)).toEqual(['Should I post it to the thread?', 'Should I build steps 3 and 4?'])
})

test('a new turn-end question replaces the one still open from this lane', async ($, on) => {
  const f = fixture(on, { autoCards: true, cards: [turnEndCard()] })
  await start($, f)
  await endTurn($, 'Shall I push it?')
  expect(f.published()[0].supersedes).toBe('nk-t')
})

test('typing an answer in the session closes the open turn-end card; a queue delivery does not', async ($, on) => {
  const f = fixture(on, { autoCards: true, cards: [turnEndCard()] })
  await start($, f)
  await $.prompt.submit({ text: '[needs-attention nk-t rev 2] the user answered', origin: { kind: 'plugin', name: 'needs-attention' } } as any)
  expect(f.calls.some(c => c.cmd === 'answered-here')).toBe(false)
  // A delivery pasted back into the composer, in either tag, is not the person moving on.
  await $.prompt.submit({ text: '[needs-kev nk-t rev 2] the user answered', origin: { kind: 'composer' } })
  await $.prompt.submit({ text: '[needs-attention nk-t rev 2] the user answered', origin: { kind: 'composer' } })
  expect(f.calls.some(c => c.cmd === 'answered-here')).toBe(false)
  await $.prompt.submit({ text: 'yes go ahead', origin: { kind: 'composer' } })
  const closed = f.calls.find(c => c.cmd === 'answered-here')
  expect(closed?.args.lane).toBe('web')
})

test('a shell line typed into the session does not close the open turn-end card', async ($, on) => {
  const f = fixture(on, { autoCards: true, cards: [turnEndCard()] })
  await start($, f)
  for (const text of ['claude --resume 529f0096-a143-4ef7-be55-3678fe38c3f1', '! npm test', 'git pull --rebase', '~/Desktop/shot.png'])
    await $.prompt.submit({ text, origin: { kind: 'composer' } })
  expect(f.calls.some(c => c.cmd === 'answered-here')).toBe(false)
})

test('/needs-attention missing is missed; an unknown subcommand says so instead of opening the pane', async ($, on) => {
  const reply = 'The draft is ready.\n\nTell me which of the two openings you prefer, then I will post it.'
  const f = fixture(on, { messages: [{ role: 'assistant', text: reply, toolUses: [] }] })
  await start($, f)
  const r: any = await ($ as any).command.run({ command: 'needs-attention', args: 'missing' })
  expect(r.text).toMatch(/raised nk-new/)
  const u: any = await ($ as any).command.run({ command: 'needs-attention', args: 'mised' })
  expect(u.text).toMatch(/no subcommand "mised"/)
  expect(u.text).toMatch(/missed/)
})

test('a turn-end card keeps the reply it came from, locally, for a later example', async ($, on) => {
  const f = fixture(on, { autoCards: true })
  await start($, f)
  await endTurn($, 'Step 2 is in.\n\nShould I build step 3?')
  const kept = f.calls.find(c => c.cmd === 'ending')
  expect(kept?.args).toEqual({ id: 'nk-new', text: 'Step 2 is in.\n\nShould I build step 3?' })
})

test('/needs-attention missed raises a card from the last reply now, kept as a missed example', async ($, on) => {
  const reply = 'The draft is ready.\n\nTell me which of the two openings you prefer, then I will post it.'
  const f = fixture(on, { messages: [{ role: 'user', text: 'draft it', toolUses: [] }, { role: 'assistant', text: reply, toolUses: [] }] })
  await start($, f)
  const r: any = await ($ as any).command.run({ command: 'needs-attention', args: 'missed' })
  const [p] = f.published()
  expect(p.source).toBe('turn-end')
  expect(p.title).toBe('Tell me which of the two openings you prefer, then I will post it.')
  expect(f.calls.find(c => c.cmd === 'ending')?.args).toEqual({ id: 'nk-new', text: reply, label: 'card' })
  expect(r.text).toMatch(/raised nk-new/)
  expect(r.text).toMatch(/kept it as a missed example/)
})

test('/needs-attention missed raises nothing while this session already has an end-of-turn card open', async ($, on) => {
  const f = fixture(on, { cards: [turnEndCard()], messages: [{ role: 'assistant', text: 'Which one?', toolUses: [] }] })
  await start($, f)
  const r: any = await ($ as any).command.run({ command: 'needs-attention', args: 'missed' })
  expect(f.published()).toEqual([])
  expect(r.text).toMatch(/nk-t is already open/)
})

test('/needs-attention review says how to label examples when none are waiting', async ($, on) => {
  const f = fixture(on)
  await start($, f)
  const r: any = await ($ as any).command.run({ command: 'needs-attention', args: 'review' })
  expect(f.calls.some(c => c.cmd === 'corpus-candidates')).toBe(true)
  expect(r.text).toMatch(/no labelled examples waiting/)
})

test('a paused session posts no end-of-turn card', async ($, on) => {
  const f = fixture(on, { autoCards: true, paused: true })
  await start($, f)
  await endTurn($, 'Done.\n\nShould I go ahead with step 3?')
  expect(f.published()).toEqual([])
})

test('/needs-attention pause and resume set this lane in the store', async ($, on) => {
  const f = fixture(on, { autoCards: true })
  await start($, f)
  const p: any = await ($ as any).command.run({ command: 'needs-attention', args: 'pause' })
  expect(f.calls.find(c => c.cmd === 'pause')?.args).toMatchObject({ lane: 'web', paused: true })
  expect(p.text).toMatch(/paused for this session/)
  const r: any = await ($ as any).command.run({ command: 'needs-attention', args: 'resume' })
  expect(f.calls.filter(c => c.cmd === 'pause').pop()?.args).toMatchObject({ lane: 'web', paused: false })
  expect(r.text).toMatch(/resumed/)
})
