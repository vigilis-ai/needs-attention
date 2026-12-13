// aq-voc.15: hand a card (or the whole view) to another agent without retyping.
import { expect, mock, test } from 'claude-code/testing'

const lane = (name: string, extra: Record<string, unknown> = {}) => ({
  lane: name, task_ref: null, blocked: null, continues: null, verify_command: null, redelivered: false, claimed_at: null,
  delivery: 'none', outcome: 'open', delivered_at: null, outcome_at: null, session: `sess-${name}`, cwd: `/w/${name}`,
  last_seen: '2026-11-14T11:59:59Z', busy: false, ...extra,
})
const OWN = {
  id: 'nk-own', kind: 'action', title: 'Phone backend unreachable', ask: 'Join the phone to office Wi-Fi.',
  blocked: 'capture upload', continues: 'docs', defer_consequence: 'capture stays blocked',
  verify_command: 'probe-net backend', scope: null, options: null, origin_lane: 'worker-a', state: 'deferred', rev: 4,
  note: 'verification failed in lane worker-a at 2026-11-14T11:58:00Z (`probe-net backend` failed).',
  response: 'defer', response_text: 'phone still on cellular', responded_at: '2026-11-14T11:59:00Z',
  created_at: '2026-11-14T11:00:00Z', updated_at: '2026-11-14T11:59:00Z',
  lanes: [lane('worker-a', { task_ref: 'wv-7', blocked: 'TestFlight upload', continues: 'unit tests', verify_command: 'probe-net backend' })],
}
const SHARED = {
  id: 'nk-shared', kind: 'decision', title: 'Pick the release train', ask: 'Which train?', blocked: 'tagging', continues: 'notes',
  defer_consequence: 'tag waits', verify_command: null, scope: null, options: ['Nov', 'Dec'], origin_lane: 'worker-b',
  state: 'awaiting_human', rev: 1, note: null, response: null, response_text: null, responded_at: null,
  created_at: '2026-11-14T10:00:00Z', updated_at: '2026-11-14T10:00:00Z',
  lanes: [lane('worker-b', { blocked: 'release tag', continues: 'changelog' }), lane('worker-a', { blocked: 'capture tag', continues: 'fixtures' })],
}
const OTHER = { ...SHARED, id: 'nk-other', title: 'Unrelated card', origin_lane: 'worker-c', lanes: [lane('worker-c')] }

function fixture(on: any, mode?: string) {
  const clock = mock.clock(on)
  mock.env(on, { AQ_LANE: 'worker-a', AQ_PANE: '1', ...(mode ? { AQ_VIEW: mode } : {}) })
  let cards: any[] = [OWN, SHARED, OTHER]
  const copies: string[] = []
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'test-session' }))
  on('session.messages', () => ({ value: [] }))
  on('tool.register', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.notify', () => ({ value: { isSent: true, channel: 'client' } }))
  on('ui.copy', (_: any, e: any) => { copies.push(e.text); return { value: { isCopied: true } } })
  on('process.run', (_: any, e: any) => {
    const cmd = e.argv[3]
    const data = cmd === 'sync' ? { ok: true, owner: true, now: '2026-11-14T12:00:00Z', requests: cards, pending: [], watch: [] } : { ok: true }
    return { value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '' } }
  })
  return { clock, copies, setCards: (next: any[]) => { cards = next } }
}
async function mount($: any, f: any) {
  await $.session.start({ cwd: '/synthetic', surface: 'terminal', isInteractive: true })
  await f.clock.advance(2000)
  return $.ui.mount({ plugin: 'needs-attention', surface: 'terminal', component: 'Pane', requestId: 'needs-attention', props: { bodyColumns: 75 } })
}
const missing = (text: string, parts: string[]) => parts.filter(p => !text.includes(p))

test('Copy for agent copies a self-contained brief of one card', async ($, on) => {
  const f = fixture(on), ui = await mount($, f)
  await ui.press({ key: 'brief-nk-own' })
  expect(f.copies.length).toBe(1)
  const text = f.copies[0]
  expect(missing(text, [
    'nk-own', 'action', 'DEFERRED', 'Phone backend unreachable', 'Join the phone to office Wi-Fi.',
    'TestFlight upload', 'unit tests', 'capture stays blocked', 'probe-net backend',
    'defer', 'phone still on cellular', 'verification failed in lane worker-a',
    'worker-a', 'wv-7', '/w/worker-a', 'sess-worker-a', '--resume',
    '2026-11-14T11:00:00Z', '2026-11-14T11:59:00Z',
  ])).toEqual([])
  expect(text.includes('Unrelated card')).toBe(false)
  expect(text.includes('Pick the release train')).toBe(false)
  await ui.unmount()
})

test("Copy for agent on a shared card carries every affected lane's own blocked/continues, cwd and session", async ($, on) => {
  const f = fixture(on), ui = await mount($, f)
  await ui.press({ key: 'brief-nk-shared' })
  expect(missing(f.copies[0], [
    'nk-shared', 'decision', 'AWAITING YOU', 'Which train?', 'Nov', 'Dec', 'tag waits',
    'worker-b', 'release tag', 'changelog', '/w/worker-b', 'sess-worker-b',
    'capture tag', 'fixtures', '/w/worker-a', 'sess-worker-a',
  ])).toEqual([])
  await ui.unmount()
})

test('Copy all copies every card in This lane view, separated, and only those', async ($, on) => {
  const f = fixture(on), ui = await mount($, f)
  await ui.press({ key: 'brief-nk-own' })
  await ui.press({ key: 'brief-nk-shared' })
  await ui.press({ key: 'copy-all' })
  const [own, shared, all] = f.copies
  expect(all.includes(own)).toBe(true)
  expect(all.includes(shared)).toBe(true)
  expect(all.includes('Unrelated card')).toBe(false)
  expect(all.includes('This lane')).toBe(true)
  expect(all.includes('2 cards')).toBe(true)
  // Each card follows its own separator line.
  expect(all.split(/^=+ card \d+ of \d+ =+$/m).length).toBe(3)
  await ui.unmount()
})

test('Copy all in All lanes copies every open card; an empty view copies nothing', async ($, on) => {
  const f = fixture(on, 'all'), ui = await mount($, f)
  await ui.press({ key: 'copy-all' })
  expect(missing(f.copies[0], ['All lanes', '3 cards', 'nk-own', 'nk-shared', 'nk-other', 'Unrelated card'])).toEqual([])
  f.setCards([]); await f.clock.advance(2000)
  await ui.press({ key: 'copy-all' })
  expect(f.copies.length).toBe(1)
  expect(await ui.find({ type: 'Text', text: /Nothing to copy/ })).toBeDefined()
  await ui.unmount()
})

test("'Copy resume' is renamed 'Copy lane command', explained, and copies the command that reopens the origin lane's session", async ($, on) => {
  const f = fixture(on), ui = await mount($, f)
  expect(await ui.find({ type: 'Button', text: 'Copy resume' })).toBeUndefined()
  expect(await ui.find({ type: 'Button', text: 'Copy lane command' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Copy lane command.*reopens/ })).toBeDefined()
  await ui.press({ key: 'lanecmd-nk-shared' })
  expect(f.copies[0]).toMatch(/^cd '\/w\/worker-b' && '.*\/bin\/needs-attention' 'worker-b' --resume 'sess-worker-b'$/)
  await ui.unmount()
})
