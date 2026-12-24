import { expect, mock, test } from 'claude-code/testing'

const card = (id: string, lanes: string[], origin = lanes[0], state = 'awaiting_human') => ({
  id, kind: 'checkin', title: `Card ${id}`, ask: 'Synthetic question', blocked: 'synthetic work', continues: 'docs',
  defer_consequence: 'test waits', origin_lane: origin, state, rev: 1, created_at: '2026-11-14T12:00:00Z', updated_at: '2026-11-14T12:00:00Z',
  lanes: lanes.map(lane => ({ lane, delivery: 'none', outcome: 'open', last_seen: null, busy: false })),
})
function fixture(on: any, mode?: string, responded: any = { ok: true, rev: 2, state: 'human_responded' }) {
  const clock = mock.clock(on)
  mock.env(on, { AQ_LANE: 'worker-a', AQ_PANE: '1', ...(mode ? { AQ_VIEW: mode } : {}) })
  let cards = [card('own', ['worker-a']), card('shared', ['worker-b', 'worker-a'], 'worker-b'), card('other', ['worker-b'])]
  const calls: any[] = [], notices: string[] = [], opens: any[] = []
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'test-session' }))
  on('session.messages', () => ({ value: [] }))
  on('tool.register', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  on('ui.open', (_: any, e: any) => { opens.push(e); return { value: { isPlaced: true } } })
  on('ui.notify', (_: any, e: any) => { notices.push(e.text); return { value: { isSent: true, channel: 'client' } } })
  on('process.run', (_: any, e: any) => {
    const cmd = e.argv[3], args = JSON.parse(e.argv[4]); calls.push({ cmd, args })
    const data = cmd === 'sync' ? { ok: true, owner: true, now: '2026-11-14T12:00:00Z', requests: cards, pending: [], watch: [] }
      : cmd === 'respond' ? responded
      : cmd === 'brief' ? { ok: true, text: 'Only worker-a dependencies' } : { ok: true }
    return { value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '' } }
  })
  return { clock, calls, notices, opens, cards: () => cards, setCards: (next: any[]) => { cards = next } }
}
async function mount($: any, f: any) {
  await $.session.start({ cwd: '/synthetic', surface: 'terminal', isInteractive: true })
  await f.clock.advance(2000)
  return $.ui.mount({ plugin: 'needs-attention', surface: 'terminal', component: 'Pane', requestId: 'needs-attention', props: { bodyColumns: 75 } })
}

test('worker defaults to This lane, includes shared non-origin cards, counts only its view and retains affected names', async ($, on) => {
  const f = fixture(on), ui = await mount($, f)
  expect(await ui.find({ type: 'Text', text: 'Card own' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Card shared' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Card other' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: '[(!2) This lane]' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '[(!3) All lanes]' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '2 awaiting you · 2 open' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'worker-b' })).toBeDefined()
  await ui.press({ key: 'view-all' })
  expect(await ui.find({ type: 'Text', text: 'Card other' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '3 awaiting you · 3 open' })).toBeDefined()
  const status = await $.tool.call({ tool: 'mcp__needs-attention__attention_status' } as any)
  expect(JSON.stringify(status).includes('Only worker-a dependencies')).toBe(true)
  expect(f.calls.find(c => c.cmd === 'brief').args.lane).toBe('worker-a')
  await ui.press({ key: 'view-lane' })
  expect(await ui.find({ type: 'Text', text: 'Card other' })).toBeUndefined()
  // View selection is local state, never a queue mutation or a delivery filter.
  expect(f.calls.some(c => !['sync', 'brief'].includes(c.cmd))).toBe(false)
  await ui.unmount()
})

test('console defaults to All lanes and may select This lane with a scoped empty state', async ($, on) => {
  const f = fixture(on, 'all'), ui = await mount($, f)
  expect(await ui.find({ type: 'Text', text: 'Card other' })).toBeDefined()
  f.setCards([card('other', ['worker-b'])])
  await f.clock.advance(2000)
  await ui.press({ key: 'view-lane' })
  expect(await ui.find({ type: 'Text', text: 'Nothing needs you in this lane.' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '0 awaiting you · 0 open' })).toBeDefined()
  await ui.press({ key: 'view-all' })
  expect(await ui.find({ type: 'Text', text: 'Card other' })).toBeDefined()
  f.setCards([]); await f.clock.advance(2000)
  expect(await ui.find({ type: 'Text', text: 'Nothing needs you across all lanes.' })).toBeDefined()
  await ui.unmount()
})

test('another worker session still defaults to This lane; pane state is not shared through the queue', async ($, on) => {
  const f = fixture(on), ui = await mount($, f)
  expect(await ui.find({ type: 'Text', text: 'Card other' })).toBeUndefined()
  await ui.unmount()
})

test('notifications follow the selected view, including joining an existing shared card; switching does not notify old cards', async ($, on) => {
  const f = fixture(on), ui = await mount($, f)
  f.setCards([...f.cards(), card('hidden-new', ['worker-b'])]); await f.clock.advance(2000)
  expect(f.notices.length).toBe(0)
  f.setCards([...f.cards(), card('visible-new', ['worker-a'])]); await f.clock.advance(2000)
  expect(f.notices.length).toBe(1)
  f.setCards(f.cards().map(c => c.id === 'other' ? card('other', ['worker-b', 'worker-a'], 'worker-b') : c)); await f.clock.advance(2000)
  expect(f.notices.length).toBe(2)
  await ui.press({ key: 'view-all' }); await f.clock.advance(2000)
  expect(f.notices.length).toBe(2)
  f.setCards([...f.cards(), card('all-new', ['worker-b'])]); await f.clock.advance(2000)
  expect(f.notices.length).toBe(3)
  await ui.unmount()
})

test('answering a shared card sends its original id/rev, without a lane or display filter', async ($, on) => {
  const f = fixture(on), ui = await mount($, f)
  await ui.press({ key: 'ack-shared' })
  const response = f.calls.find(c => c.cmd === 'respond')
  expect(response.args).toEqual({ id: 'shared', rev: 1, response: 'ack', via: 'pane' })
  await ui.unmount()
})


test('approval cards are disabled: no answer buttons, actionable count, or notifications', async ($, on) => {
  const f = fixture(on)
  f.setCards([])
  const ui = await mount($, f)
  f.setCards([{ ...card('legacy-approval', ['worker-a']), kind: 'approval', scope: 'Synthetic only' }])
  await f.clock.advance(2000)
  expect(await ui.find({ type: 'Text', text: 'Approvals disabled until participant binding is fixed. Do not act on prior queue approvals.' })).toBeDefined()
  for (const key of ['approve-legacy-approval', 'deny-legacy-approval', 'reply-legacy-approval', 'defer-legacy-approval'])
    expect(await ui.find({ type: 'Button', key })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: '0 awaiting you · 1 open' })).toBeDefined()
  expect(f.notices.length).toBe(0)
  await ui.unmount()
})

test('an end-of-turn decision card shows plain text once, its buttons first, and hotkeys on the first card', async ($, on) => {
  const f = fixture(on)
  const line = '**Decision:** Ship it now? · **Options:** Go; Wait · **Recommend:** Go'
  f.setCards([
    { ...card('turn', ['worker-a']), kind: 'decision', source: 'turn-end', title: 'Ship it now?', ask: line, options: ['Go', 'Wait'] },
    { ...card('own', ['worker-a']) },
  ])
  const ui = await mount($, f)
  expect(await ui.find({ type: 'Text', text: line })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Ship it now?' })).toBeDefined()
  const go: any = await ui.find({ type: 'Button', key: 'opt-turn-0' })
  expect(go.props.hotkey).toBe('1')
  expect((await ui.find({ type: 'Button', key: 'reply-turn' }) as any).props.hotkey).toBe('r')
  expect((await ui.find({ type: 'Button', key: 'ack-own' }) as any).props.hotkey).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /ctrl\+x tab/ })).toBeDefined()
  await ui.unmount()
})

test('an end-of-turn card has a Not a question button (n) that closes it without delivering anything', async ($, on) => {
  const f = fixture(on)
  f.setCards([
    { ...card('turn', ['worker-a']), kind: 'decision', source: 'turn-end', title: 'Public?', ask: 'Public?', options: [] },
    { ...card('own', ['worker-a']) },
  ])
  const ui = await mount($, f)
  const naq: any = await ui.find({ type: 'Button', key: 'naq-turn' })
  expect(naq.props.label).toBe('Not a question')
  expect(naq.props.hotkey).toBe('n')
  // An agent's own card has no such button: it asked on purpose.
  expect(await ui.find({ type: 'Button', key: 'naq-own' })).toBeUndefined()
  await ui.press({ key: 'naq-turn' })
  const call = f.calls.find(c => c.cmd === 'not-a-question')
  expect(call?.args).toEqual({ id: 'turn', rev: 1 })
  expect(f.calls.some(c => c.cmd === 'respond')).toBe(false)
  await ui.unmount()
})

test('All lanes narrows to one repo from the Repo row; counts per repo; This lane is unaffected', async ($, on) => {
  const f = fixture(on, 'all')
  const at = (c: any, cwd: string) => ({ ...c, lanes: c.lanes.map((l: any) => ({ ...l, cwd })) })
  f.setCards([
    at(card('web1', ['worker-a']), '/dev/acme-web'),
    at(card('web2', ['worker-b']), '/dev/acme-web/'),
    at(card('api1', ['worker-b']), '/dev/acme-api'),
    card('lanename', ['acme-mobile:Board']),
  ])
  const ui = await mount($, f)
  expect(await ui.find({ type: 'Text', text: '[(!2) acme-web]' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '[(!1) acme-api]' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '[(!1) acme-mobile]' })).toBeDefined()
  await ui.press({ key: 'repo-acme-web' })
  expect(await ui.find({ type: 'Text', text: 'Card web1' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Card web2' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Card api1' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: '2 awaiting you · 2 open' })).toBeDefined()
  await ui.press({ key: 'view-lane' })
  expect(await ui.find({ type: 'Button', key: 'repo-acme-web' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Card web1' })).toBeDefined()
  await ui.press({ key: 'view-all' })
  await ui.press({ key: 'repo-all' })
  expect(await ui.find({ type: 'Text', text: 'Card api1' })).toBeDefined()
  // Filtering is display state only: nothing but reads reached the store.
  expect(f.calls.some(c => !['sync', 'brief'].includes(c.cmd))).toBe(false)
  await ui.unmount()
})

test('cards taller than a short pane keep one row per long line, so their bottoms stay in view', async ($, on) => {
  const f = fixture(on)
  const long = { ...card('own', ['worker-a']), kind: 'action', ask: 'Run the refresh. '.repeat(20), verify_command: 'true',
    brief: { situation: 'Building a service; the session expired. '.repeat(10) } }
  f.setCards([long])
  await $.session.start({ cwd: '/synthetic', surface: 'terminal', isInteractive: true })
  await f.clock.advance(2000)
  const mountAt = (rows: number) => $.ui.mount({ plugin: 'needs-attention', surface: 'terminal', component: 'Pane', requestId: 'needs-attention',
    props: { bodyColumns: 75, scroll: { bodyRows: rows, contentRows: 0, offset: 0 } } })
  const short = await mountAt(12)
  const situation = await short.find({ type: 'Text', text: /^Situation:/ })
  expect(situation?.props.wrap).toBe('truncate-end')
  expect(await short.find({ type: 'Text', text: 'Agent will recheck: true' })).toBeDefined()
  expect(await short.find({ type: 'Text', text: /^If deferred/ })).toBeUndefined()
  await short.unmount()
  const tall = await mountAt(200)
  expect((await tall.find({ type: 'Text', text: /^Situation:/ }))?.props.wrap).toBeUndefined()
  expect(await tall.find({ type: 'Text', text: /^If deferred/ })).toBeDefined()
})

const inline = ($: any, isFullscreen = false, isFocused = false) => $.ui.mount({ plugin: 'needs-attention', surface: 'terminal', component: 'Pane', requestId: 'needs-attention',
  props: { bodyColumns: 75, isFocused }, viewport: { columns: 127, rows: 36, isFullscreen } })
async function startWith($: any, f: any, cards: any[]) {
  f.setCards(cards)
  await $.session.start({ cwd: '/synthetic', surface: 'terminal', isInteractive: true })
  await f.clock.advance(2000)
}

test('outside fullscreen the pane answers by keyboard: every control has its own key, and the way in and out is shown', async ($, on) => {
  const f = fixture(on)
  await startWith($, f, [{ ...card('own', ['worker-a']), kind: 'decision', options: ['Ship now', 'Wait'], source: 'turn-end' }, card('two', ['worker-a'])])
  const ui = await inline($)
  expect(await ui.find({ type: 'Text', text: /ctrl\+x tab to answer here · ctrl\+x x to close/ })).toBeDefined()
  const buttons = await ui.findAll({ type: 'Button' })
  const keys = buttons.map((b: any) => b.props.hotkey)
  expect(keys.every((k: any) => typeof k === 'string' && k.length === 1)).toBe(true)
  expect(new Set(keys).size).toBe(keys.length)
  expect(buttons.every((b: any) => b.props.plain === true)).toBe(true)
  await ui.press({ key: 'opt-own-1' })
  const sent = f.calls.find(c => c.cmd === 'respond')
  expect([sent.args.id, sent.args.response, sent.args.text]).toEqual(['own', 'reply', 'Wait'])
  await ui.unmount()
  const focused = await inline($, false, true)
  expect(await focused.find({ type: 'Text', text: /Esc: back to the prompt · ctrl\+x x: close/ })).toBeDefined()
  await focused.unmount()
  const full = await inline($, true)
  expect(await full.find({ type: 'Button', key: 'card-next' })).toBeUndefined()
  expect(await full.find({ type: 'Text', text: '[(!2) This lane]' })).toBeDefined()
})

test('outside fullscreen j and k choose the card the keys answer, and v switches lanes', async ($, on) => {
  const f = fixture(on)
  await startWith($, f, [card('one', ['worker-a']), card('two', ['worker-a']), card('other', ['worker-b'])])
  const ui = await inline($)
  expect(await ui.find({ type: 'Button', key: 'ack-one' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'ack-two' })).toBeUndefined()
  await ui.press({ key: 'card-next' })
  expect(await ui.find({ type: 'Button', key: 'ack-one' })).toBeUndefined()
  await ui.press({ key: 'ack-two' })
  expect(f.calls.filter(c => c.cmd === 'respond').map(c => c.args.id)).toEqual(['two'])
  await ui.press({ key: 'view-all' })
  expect(await ui.find({ type: 'Text', text: /checkin · Card other/ })).toBeDefined()
  await ui.press({ key: 'card-prev' })
  expect(await ui.find({ type: 'Button', key: 'ack-other' })).toBeDefined()
  expect((await ui.find({ type: 'Button', key: 'view-lane' }))?.props.hotkey).toBe('v')
})

test('outside fullscreen one key never dismisses many cards: it asks first, and only the confirm keys are live', async ($, on) => {
  const f = fixture(on)
  const old = (id: string) => { const c = card(id, ['worker-a']); return { ...c, lanes: c.lanes.map((l: any) => ({ ...l, last_seen: '2026-11-11T12:00:00Z' })) } }
  await startWith($, f, [old('a'), old('b')])
  const ui = await inline($)
  await ui.press({ key: 'dismiss-gone' })
  expect(f.calls.some(c => c.cmd === 'dismiss')).toBe(false)
  expect((await ui.findAll({ type: 'Button' })).map((b: any) => b.props.hotkey)).toEqual(['y', 'n'])
  await ui.press({ key: 'dismiss-cancel' })
  expect(await ui.find({ type: 'Button', key: 'dismiss-a' })).toBeDefined()
  await ui.press({ key: 'dismiss-gone' })
  await ui.press({ key: 'dismiss-confirm' })
  expect(f.calls.filter(c => c.cmd === 'dismiss').map(c => c.args.id)).toEqual(['a', 'b'])
})

test('outside fullscreen a reply in progress keeps its card when the queue changes or an agent proposes a dismissal', async ($, on) => {
  const f = fixture(on)
  await startWith($, f, [card('one', ['worker-a'])])
  const ui = await inline($)
  await ui.press({ key: 'reply-one' })
  f.setCards([{ ...card('nk-zero', ['worker-a']), created_at: '2026-11-14T11:00:00Z' }, card('one', ['worker-a'])])
  await f.clock.advance(2000)
  expect(await ui.find({ type: 'Text', text: /checkin · Card nk-zero/ })).toBeDefined()
  expect(await ui.find({ type: 'Input', key: 'input-one' })).toBeDefined()
  f.opens.length = 0
  await $.tool.call({ tool: 'mcp__needs-attention__attention_propose_dismiss', ids: ['nk-zero'], reason: 'shipped' } as any)
  expect(f.opens.length).toBeGreaterThan(0)
  expect(f.opens.some(o => o.focus)).toBe(false)
  expect(await ui.find({ type: 'Input', key: 'input-one' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'dismiss-confirm' })).toBeUndefined()
  await ui.press({ key: 'reply-one' })
  const confirm = await ui.find({ type: 'Button', key: 'dismiss-confirm' })
  expect(confirm).toBeDefined()
  expect(confirm?.props.hotkey).toBeUndefined()
})

test('outside fullscreen a session that comes back before the confirm keeps its card', async ($, on) => {
  const f = fixture(on)
  const at = (id: string, seen: string) => { const c = card(id, ['worker-a']); return { ...c, lanes: c.lanes.map((l: any) => ({ ...l, last_seen: seen })) } }
  await startWith($, f, [at('a', '2026-11-11T12:00:00Z'), at('b', '2026-11-11T12:00:00Z')])
  const ui = await inline($)
  await ui.press({ key: 'dismiss-gone' })
  f.setCards([at('a', '2026-11-14T11:59:59Z'), at('b', '2026-11-11T12:00:00Z')])
  await f.clock.advance(2000)
  await ui.press({ key: 'dismiss-confirm' })
  expect(f.calls.filter(c => c.cmd === 'dismiss').map(c => c.args.id)).toEqual(['b'])
})

test('cards from sessions not seen for a day go first, in their own colour, and can be dismissed', async ($, on) => {
  const f = fixture(on)
  const seen = (c: any, at: string | null) => ({ ...c, lanes: c.lanes.map((l: any) => ({ ...l, last_seen: at })) })
  f.setCards([
    seen(card('fresh', ['worker-a']), '2026-11-14T11:59:59Z'),
    { ...seen(card('old', ['worker-a']), '2026-11-11T12:00:00Z'), created_at: '2026-11-14T12:00:00Z' },
    seen(card('noheartbeat', ['worker-a']), null),
  ])
  const ui = await mount($, f)
  const titles = (await ui.findAll({ type: 'Text' })).map((t: any) => t.text).filter((t: string) => /^Card /.test(t))
  expect(titles[0]).toBe('Card old')
  expect(await ui.find({ type: 'Text', text: 'SESSION NOT SEEN FOR 3d' })).toBeDefined()
  expect(await ui.find({ type: 'Button', label: '[Dismiss 1 not seen]' })).toBeDefined()
  await ui.press({ key: 'dismiss-old' })
  expect(f.calls.filter(c => c.cmd === 'dismiss').map(c => c.args.id)).toEqual(['old'])
})

test('a card that closes while its reply is written stays until it is sent, and the words are shown back', async ($, on) => {
  const f = fixture(on, undefined, { ok: false, error: 'stale', closed: true, detail: 'the card closed by itself' })
  await startWith($, f, [card('one', ['worker-a'])])
  const ui = await inline($)
  await ui.press({ key: 'reply-one' })
  f.setCards([])
  await f.clock.advance(2000)
  const input = await ui.find({ type: 'Input', key: 'input-one' })
  expect(input).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /closed while you were writing/ })).toBeDefined()
  await ui.input({ key: 'input-one', text: 'please wait for Monday' })
  await f.clock.advance(2000)
  await f.clock.advance(2000)
  expect(await ui.find({ type: 'Text', text: /you wrote: please wait for Monday/ })).toBeDefined()
  expect(await ui.find({ type: 'Input', key: 'input-one' })).toBeUndefined()
})

test('a card that closed under an abandoned reply is let go after five minutes', async ($, on) => {
  const f = fixture(on)
  await startWith($, f, [card('one', ['worker-a'])])
  const ui = await inline($)
  await ui.press({ key: 'reply-one' })
  f.setCards([])
  await f.clock.advance(2000)
  expect(await ui.find({ type: 'Input', key: 'input-one' })).toBeDefined()
  await f.clock.advance(300_000)
  await f.clock.advance(2000)
  expect(await ui.find({ type: 'Input', key: 'input-one' })).toBeUndefined()
})

test('Reply moves the keyboard to the reply field, and says what to do when the keyboard is elsewhere', async ($, on) => {
  const f = fixture(on), moves: any[] = []
  // The engine's part: ui.focus is an event, heard for this plugin's elements by naming it.
  let answer = (): { deny?: string } => ({})
  let paneHasKeys = false
  on('ui.focus', { plugin: 'needs-attention' }, (_: any, e: any) => { moves.push(e); return answer() })
  on('ui.panes', () => ({ value: [{ id: 'needs-attention', title: 'Needs Attention', isShown: true, isFocused: paneHasKeys, isPlaced: true }] }))
  const ui = await mount($, f)
  expect(await ui.find({ type: 'Input', key: 'input-own' })).toBeUndefined()
  // The pane holds the keys already after a click on Reply: autoFocus alone leaves the ring on the button.
  await ui.press({ key: 'reply-own' })
  expect((await ui.find({ type: 'Input', key: 'input-own' }))?.props.autoFocus).toBe(true)
  expect(f.opens.at(-1).focus).toBe(true)
  expect(moves.map(m => [m.requestId, m.element, m.origin?.kind])).toEqual([['needs-attention', 'input-own', 'plugin']])
  expect(await ui.find({ type: 'Text', text: /Type the reply, Enter sends/ })).toBeDefined()
  // A second press closes the field and moves nothing.
  await ui.press({ key: 'reply-own' })
  expect(await ui.find({ type: 'Input', key: 'input-own' })).toBeUndefined()
  expect(moves.length).toBe(1)
  // Text in the prompt keeps the keyboard there: the field opens and the pane says how to reach it.
  answer = () => ({ deny: 'the site holds no keyboard' })
  await ui.press({ key: 'reply-shared' })
  expect(await ui.find({ type: 'Input', key: 'input-shared' })).toBeDefined()
  expect(moves.length).toBe(2)
  expect(await ui.find({ type: 'Text', text: /Type the reply, Enter sends/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /click the reply field or press ctrl\+x tab, then type/ })).toBeDefined()
  // A move that came first (the field's own autoFocus as the keys arrived) refuses once: asked again while the pane holds the keys.
  moves.length = 0
  paneHasKeys = true
  answer = () => (moves.length === 1 ? { deny: 'another move came first' } : {})
  await ui.press({ key: 'reply-own' })
  expect(moves.map(m => m.element)).toEqual(['input-own', 'input-own'])
  expect(await ui.find({ type: 'Text', text: /Type the reply, Enter sends/ })).toBeDefined()
  await ui.unmount()
})
