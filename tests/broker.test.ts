// The broker edge (opt-in through profile "broker", the connector's name): asks are published,
// answers are checked for only while this session waits on an open ask of its own, an answer to
// a question the conversation has moved past is refused as stale, and an agent can never answer
// an ask itself. Without "broker" nothing is sent.
import { expect, mock, test } from 'claude-code/testing'
import { BROKER_ONLY, DEFAULT_PROBE_URL, isNetworkFailure } from '../hooks/register.tsx'
import { card, fixture, start } from './fixtures/broker.ts'

test('without a broker in the profile nothing is sent', async ($, on) => {
  const f = fixture(on, { broker: false, cards: [card()] })
  await start($, f)
  expect(f.http).toEqual([])
})

test('an open ask is published once and the idle session listens for its answer', async ($, on) => {
  const f = fixture(on, { cards: [card()] })
  await start($, f)
  const puts = f.http.filter(h => h.tool === 'edge_put_ask')
  expect(puts.length).toBe(1)
  expect(puts[0].args.ask.id).toBe('na-abcd1234-nk-b')
  expect(f.http.find(h => h.tool === 'edge_answers')?.args).toEqual({ sessionId: 'sess', marker: 'm3' })
  // A quick check every 20 s, not every poll.
  const n = f.http.filter(h => h.tool === 'edge_answers').length
  await f.clock.advance(2000)
  expect(f.http.filter(h => h.tool === 'edge_answers').length).toBe(n)
  await f.clock.advance(20000)
  expect(f.http.filter(h => h.tool === 'edge_answers').length).toBe(n + 1)
})

test('a current answer is applied and acked as delivered', async ($, on) => {
  const f = fixture(on, { cards: [card()], answers: [{ answerId: 'ans1', askId: 'na-abcd1234-nk-b', marker: 'm3', response: 'reply', text: 'B', via: 'duet' }] })
  await start($, f)
  expect(f.cmds('respond')).toEqual([{ id: 'nk-b', rev: 3, response: 'reply', text: 'B', via: 'duet' }])
  expect(f.http.find(h => h.tool === 'edge_ack')?.args).toEqual({ answerId: 'ans1', result: 'delivered', marker: 'm3' })
})

test('a restart that changes the message count does not make a current answer stale', async ($, on) => {
  const f = fixture(on, { cards: [card()], messages: 5, answers: [{ answerId: 'ans2', askId: 'na-abcd1234-nk-b', marker: 'm3', response: 'reply', text: 'A', via: 'duet' }] })
  await start($, f)
  expect(f.cmds('respond')).toEqual([{ id: 'nk-b', rev: 3, response: 'reply', text: 'A', via: 'duet' }])
  expect(f.http.find(h => h.tool === 'edge_ack')?.args).toEqual({ answerId: 'ans2', result: 'delivered', marker: 'm5' })
})

test('an answer to an ask already answered here is refused as stale', async ($, on) => {
  const f = fixture(on, { cards: [card(), card({ id: 'nk-c', state: 'closed' })], answers: [{ answerId: 'ans3', askId: 'na-abcd1234-nk-c', marker: 'm3', response: 'reply', text: 'A', via: 'duet' }] })
  await start($, f)
  expect(f.cmds('respond')).toEqual([])
  expect(f.http.find(h => h.tool === 'edge_ack')?.args).toEqual({ answerId: 'ans3', result: 'stale', marker: 'm3' })
})

test('a session with no open ask of its own never listens', async ($, on) => {
  const f = fixture(on, { cards: [card({ origin_lane: 'other', lanes: [] })] })
  await start($, f)
  expect(f.http.some(h => h.tool === 'edge_answers')).toBe(false)
})

test('a turn ending on a brief line becomes a card carrying the brief and the marker', async ($, on) => {
  const f = fixture(on, { broker: false })
  await start($, f)
  await $.turn.complete({ turnId: 't', reason: 'answer', durationMs: 5, isAborted: false, answer:
    'The ledger sender is built and 23 records reached prod.\n\n**Decision:** Promote acme-web? · **Options:** Promote now; Wait for review · **Recommend:** Promote now · **Impact:** prod, reversible · **Stage:** late · **Type:** ops' })
  const [p] = f.cmds('publish')
  expect(p.title).toBe('Promote acme-web?')
  expect(p.options).toEqual(['Promote now', 'Wait for review'])
  expect(p.recommendation).toBe('Promote now')
  expect(p.impact).toBe('prod')
  expect(p.reversible).toBe(true)
  expect(p.stage).toBe('late')
  expect(p.work_type).toBe('ops')
  expect(p.situation).toBe('The ledger sender is built and 23 records reached prod.')
  expect(p.marker).toBe('m3')
  expect(p.links).toBeUndefined()
})

test('typing into the session moves its open asks on with a marker no ask carries', async ($, on) => {
  const f = fixture(on, { cards: [card()] })
  await start($, f)
  await ($ as any).prompt.submit({ text: 'B', origin: { kind: 'composer' } })
  await f.clock.advance(100)
  const args = f.http.find(h => h.tool === 'edge_moved_on')?.args
  expect(args.sessionId).toBe('sess')
  expect(args.marker).toMatch(/^typed-\d+$/)
})

test('a reply that leaves an older question open does not move it on at the broker; a question back moves nothing', async ($, on) => {
  const f = fixture(on, { cards: [card(), card({ id: 'nk-c', title: 'Delete the old branches?', ask: 'Delete the old branches?', created_at: '2026-11-20T10:05:00Z' })] })
  await start($, f)
  await ($ as any).prompt.submit({ text: 'why?', origin: { kind: 'composer' } })
  expect(f.cmds('answered-here')).toEqual([])
  await ($ as any).prompt.submit({ text: 'yes', origin: { kind: 'composer' } })
  await f.clock.advance(100)
  expect(f.cmds('answered-here').map(a => a.ids)).toEqual([['nk-c']])
  expect(f.http.some(h => h.tool === 'edge_moved_on')).toBe(false)
})

test('an ask that closes drops out of the sync, and its final state is sent once', async ($, on) => {
  const cards = [card()]
  const f = fixture(on, { cards })
  await start($, f)
  expect(f.http.filter(h => h.tool === 'edge_put_ask').length).toBe(1)
  cards.splice(0)
  await f.clock.advance(12000)
  const asked = f.cmds('broker-asks').at(-1)
  expect(asked.ids).toEqual(['nk-b'])
  expect(f.http.filter(h => h.tool === 'edge_put_ask').length).toBe(2)
  await f.clock.advance(12000)
  expect(f.http.filter(h => h.tool === 'edge_put_ask').length).toBe(2)
})

test('/needs-attention stats without a broker shows this machine only', async ($, on) => {
  const f = fixture(on, { broker: false })
  await start($, f)
  const r: any = await ($ as any).command.run({ command: 'needs-attention', args: 'stats --text' })
  expect(f.http).toEqual([])
  expect(r.text).toMatch(/No broker in profile\.json/)
})

test('network failures are told apart from a tool that answered with an error', () => {
  expect(isNetworkFailure(new Error('Task failed: The operation timed out.'))).toBe(true)
  expect(isNetworkFailure(new Error('fetch failed'))).toBe(true)
  expect(isNetworkFailure(new Error('getaddrinfo ENOTFOUND broker.example.com'))).toBe(true)
  expect(isNetworkFailure(new Error('edge_answers: unknown session'))).toBe(false)
})

test('doctor says when the network has paused the broker edge', async ($, on) => {
  const link = { up: true }
  const f = fixture(on, { cards: [card()], link })
  await start($, f)
  link.up = false
  await f.clock.advance(20000)
  await f.clock.advance(2000)
  const r: any = await ($ as any).command.run({ command: 'needs-attention', args: 'doctor' })
  expect(r.text).toMatch(/↻ Network\s+paused/)
})

test('a card the broker refuses does not hold back the others, and is tried again less and less often', async ($, on) => {
  const f = fixture(on, { cards: [card({ id: 'nk-bad' }), card()], refuse: ['nk-bad'] })
  await start($, f)
  const puts = (id: string) => f.http.filter(h => h.tool === 'edge_put_ask' && h.args.ask.id.endsWith(id)).length
  expect(puts('nk-b')).toBe(1)
  expect(f.cmds('broker-sent')).toEqual([{ sent: [{ id: 'nk-b', state: 'open' }] }])
  expect(f.http.some(h => h.tool === 'edge_answers')).toBe(true)
  const n = puts('nk-bad')
  for (let i = 0; i < 20; i++) await f.clock.advance(2000)
  expect(puts('nk-bad')).toBe(n)
  for (let i = 0; i < 15; i++) await f.clock.advance(2000)
  expect(puts('nk-bad')).toBe(n + 1)
})

test('a wrap-up card whose list shrank is sent again, though its rev is the same', async ($, on) => {
  const cards = [card({ source: 'wrap-up' })]
  const f = fixture(on, { cards })
  await start($, f)
  cards[0] = card({ source: 'wrap-up', title: 'Fewer', updated_at: '2026-11-20T10:00:05Z' })
  await f.clock.advance(2000)
  await f.clock.advance(2000)
  expect(f.http.filter(h => h.tool === 'edge_put_ask').length).toBe(2)
})

// A wrap-up card goes to the copy of a conversation with its items (the store moves it): the copy,
// here lane web, sends it and collects its answer, and the session it left sends it no more.
const moved = (at: string) => card({ id: 'nk-w', source: 'wrap-up', marker: 'c:nk-w', updated_at: at })
test('a wrap-up card that moved to this session is sent by it, and its answer collected', async ($, on) => {
  const cards = [card({ id: 'nk-w', source: 'wrap-up', marker: 'c:nk-w', origin_lane: 'web-old', lanes: [{ ...card().lanes[0], lane: 'web-old' }, card().lanes[0]] })]
  const f = fixture(on, { cards, answers: [] as any[] })
  await start($, f)
  expect(f.http.filter(h => h.tool === 'edge_put_ask')).toEqual([])
  expect(f.http.filter(h => h.tool === 'edge_answers')).toEqual([])
  cards[0] = moved('2026-11-20T10:00:05Z')
  await f.clock.advance(2000)
  await f.clock.advance(2000)
  expect(f.http.filter(h => h.tool === 'edge_put_ask').map(h => h.args.ask.id)).toEqual(['na-abcd1234-nk-w'])
  await f.clock.advance(20000)
  expect(f.http.find(h => h.tool === 'edge_answers')?.args).toMatchObject({ sessionId: 'sess' })
})

test('the session a wrap-up card left stops sending it, and does not send it as closed', async ($, on) => {
  const cards = [moved('2026-11-20T10:00:00Z')]
  const f = fixture(on, { cards })
  await start($, f)
  expect(f.http.filter(h => h.tool === 'edge_put_ask').length).toBe(1)
  cards[0] = card({ id: 'nk-w', source: 'wrap-up', marker: 'c:nk-w', origin_lane: 'copy', title: 'Moved', updated_at: '2026-11-20T10:00:05Z', lanes: [{ ...card().lanes[0], lane: 'copy' }] })
  await f.clock.advance(2000)
  await f.clock.advance(2000)
  await f.clock.advance(600_000)
  expect(f.http.filter(h => h.tool === 'edge_put_ask').length).toBe(1)
})

// The original of a conversation sent to the background runs on with no session: the host refuses its
// calls. It leaves the broker alone, says so with each sync, and the store hands its cards to the copy.
test('a process left without a session stands down: it says so at each sync, offers no stand-in, and tries the broker again only every ten minutes', async ($, on) => {
  const session = { bound: false }
  const f = fixture(on, { cards: [card()], session, standIn: [] })
  await start($, f)
  const calls = () => f.http.length
  // The send and the first check, started together, both refused: an ordinary failure so far, in
  // case a session is refused while it is starting. Refused again a minute later, it stands down.
  expect(f.http.map(h => h.tool).sort()).toEqual(['edge_answers', 'edge_put_ask'])
  await f.clock.advance(50_000)
  expect(f.cmds('sync').some(a => a.parked)).toBe(false)
  await f.clock.advance(20_000)
  const confirmed = calls()
  expect(confirmed).toBeGreaterThan(2)
  await f.clock.advance(500_000)
  expect(calls()).toBe(confirmed)
  const later = f.cmds('sync').slice(-3)
  expect(later.every(a => a.parked === true && a.stand_in === undefined)).toBe(true)
  await f.clock.advance(120_000)
  expect(calls()).toBeGreaterThan(confirmed)
  // It has a session again: the next call goes through, and it is itself again.
  session.bound = true
  await f.clock.advance(602_000)
  expect(calls()).toBeGreaterThan(2)
  await f.clock.advance(4000)
  expect(f.cmds('sync').at(-1).parked).toBeUndefined()
  expect(f.cmds('sync').at(-1).stand_in).toBe(true)
})

test('a card another session left open at the broker is closed there', async ($, on) => {
  const f = fixture(on, { cards: [], left: ['nk-old'] })
  await start($, f)
  expect(f.http.find(h => h.tool === 'edge_put_ask')?.args.ask.id).toBe('na-abcd1234-nk-old')
})

// A wrap-up card of a session that has ended: another running session sends it and collects its answer.
const orphan = () => card({ id: 'nk-w', source: 'wrap-up', origin_lane: 'ended', marker: 'c:nk-w', options: ['Accept the proposals', 'Keep them all open'] })
const standing = { standIn: [{ id: 'nk-w', session: 'sess-ended' }] }

test('a session stands in for an ended one: it sends the card, and applies and acks the answer', async ($, on) => {
  const cards = [orphan()], standIn = [...standing.standIn]
  const f = fixture(on, { cards, standIn, answers: [{ answerId: 'ans9', askId: 'na-abcd1234-nk-w', marker: 'c:nk-w', response: 'reply', text: 'Accept the proposals', via: 'duet' }] })
  await start($, f)
  await f.clock.advance(2000)
  const put = f.http.find(h => h.tool === 'edge_put_ask')
  expect(put?.args.ask.id).toBe('na-abcd1234-nk-w')
  expect(put?.args.standIn).toBe(true)
  expect(f.http.filter(h => h.tool === 'edge_answers').map(h => h.args)).toEqual([{ sessionIds: ['sess-ended'], standIn: true }])
  expect(f.cmds('respond')).toEqual([{ id: 'nk-w', rev: 3, response: 'reply', text: 'Accept the proposals', via: 'duet' }])
  expect(f.http.find(h => h.tool === 'edge_ack')?.args).toEqual({ answerId: 'ans9', result: 'delivered', standIn: true })
  // Once a minute, not at every sync.
  for (let i = 0; i < 20; i++) await f.clock.advance(2000)
  expect(f.http.filter(h => h.tool === 'edge_answers').length).toBe(1)
  for (let i = 0; i < 12; i++) await f.clock.advance(2000)
  expect(f.http.filter(h => h.tool === 'edge_answers').length).toBe(2)
  // Its closing is sent as a stand-in too.
  cards.splice(0)
  standIn.splice(0)
  f.http.splice(0)
  await f.clock.advance(2000)
  await f.clock.advance(2000)
  expect(f.http.filter(h => h.tool === 'edge_put_ask').map(h => h.args.standIn)).toEqual([true])
})

test('more ended sessions than one call takes are asked for in several', async ($, on) => {
  const n = [...Array(25).keys()]
  const f = fixture(on, { cards: n.map(i => ({ ...orphan(), id: `nk-w${i}` })), standIn: n.map(i => ({ id: `nk-w${i}`, session: `sess-ended-${i}` })) })
  await start($, f)
  await f.clock.advance(2000)
  expect(f.http.filter(h => h.tool === 'edge_answers').map(h => h.args.sessionIds.length)).toEqual([20, 5])
})

test('a broker that does not take such calls gets none', async ($, on) => {
  const f = fixture(on, { cards: [orphan(), card()], left: ['nk-old'] })
  await start($, f)
  await f.clock.advance(2000)
  const puts = f.http.filter(h => h.tool === 'edge_put_ask').map(h => h.args)
  expect(new Set(puts.map(p => p.ask.id))).toEqual(new Set(['na-abcd1234-nk-b', 'na-abcd1234-nk-old']))
  expect(puts.some(p => 'standIn' in p)).toBe(false)
})

test('a session whose own cards it sends does not flag them, and one that cannot check for ended sessions stops asking to', async ($, on) => {
  const f = fixture(on, { cards: [orphan(), card()], ...standing, refuseStandIn: true })
  await start($, f)
  await f.clock.advance(2000)
  expect(f.http.find(h => h.tool === 'edge_put_ask' && h.args.ask.id.endsWith('nk-b'))?.args.standIn).toBeUndefined()
  for (let i = 0; i < 40; i++) await f.clock.advance(2000)
  expect('stand_in' in f.cmds('sync').at(-1)).toBe(false)
  expect(f.http.filter(h => h.tool === 'edge_answers' && h.args.standIn).length).toBe(1)
  // Its own cards are checked every 20 s all along.
  expect(f.http.filter(h => h.tool === 'edge_answers' && !h.args.standIn).length >= 4).toBe(true)
})
