import { expect, mock, test } from 'claude-code/testing'

const card = (id: string, lanes: string[], origin = lanes[0], state = 'awaiting_human') => ({
  id, kind: 'checkin', title: `Card ${id}`, ask: 'Synthetic question', blocked: 'synthetic work', continues: 'docs',
  defer_consequence: 'test waits', origin_lane: origin, state, rev: 1, created_at: '2026-11-14T12:00:00Z', updated_at: '2026-11-14T12:00:00Z',
  lanes: lanes.map(lane => ({ lane, delivery: 'none', outcome: 'open', last_seen: null, busy: false })),
})
function fixture(on: any, mode?: string) {
  const clock = mock.clock(on)
  mock.env(on, { AQ_LANE: 'worker-a', AQ_PANE: '1', ...(mode ? { AQ_VIEW: mode } : {}) })
  let cards = [card('own', ['worker-a']), card('shared', ['worker-b', 'worker-a'], 'worker-b'), card('other', ['worker-b'])]
  const calls: any[] = [], notices: string[] = []
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'test-session' }))
  on('session.messages', () => ({ value: [] }))
  on('tool.register', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.notify', (_: any, e: any) => { notices.push(e.text); return { value: { isSent: true, channel: 'client' } } })
  on('process.run', (_: any, e: any) => {
    const cmd = e.argv[3], args = JSON.parse(e.argv[4]); calls.push({ cmd, args })
    const data = cmd === 'sync' ? { ok: true, owner: true, now: '2026-11-14T12:00:00Z', requests: cards, pending: [], watch: [] }
      : cmd === 'respond' ? { ok: true, rev: 2, state: 'human_responded' }
      : cmd === 'brief' ? { ok: true, text: 'Only worker-a dependencies' } : { ok: true }
    return { value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '' } }
  })
  return { clock, calls, notices, cards: () => cards, setCards: (next: any[]) => { cards = next } }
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

test('outside fullscreen the pane is read-only: no buttons, options as text, and a hint to bring fullscreen back', async ($, on) => {
  const f = fixture(on)
  f.setCards([{ ...card('own', ['worker-a']), kind: 'decision', options: ['Ship now', 'Wait'] }])
  await $.session.start({ cwd: '/synthetic', surface: 'terminal', isInteractive: true })
  await f.clock.advance(2000)
  const mountIn = (isFullscreen: boolean) => $.ui.mount({ plugin: 'needs-attention', surface: 'terminal', component: 'Pane', requestId: 'needs-attention',
    props: { bodyColumns: 75 }, viewport: { columns: 127, rows: 36, isFullscreen } })
  const main = await mountIn(false)
  expect(await main.findAll({ type: 'Button' })).toEqual([])
  expect(await main.find({ type: 'Text', text: /run \/tui fullscreen and restart/ })).toBeDefined()
  expect(await main.find({ type: 'Text', text: 'Options: Ship now · Wait' })).toBeDefined()
  expect(await main.find({ type: 'Text', text: 'Card own' })).toBeDefined()
  await main.unmount()
  const full = await mountIn(true)
  expect((await full.findAll({ type: 'Button' })).length).toBeGreaterThan(0)
  expect(await full.find({ type: 'Text', text: /tui fullscreen/ })).toBeUndefined()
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
