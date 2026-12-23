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

test('a card another session left open at the broker is closed there', async ($, on) => {
  const f = fixture(on, { cards: [], left: ['nk-old'] })
  await start($, f)
  expect(f.http.find(h => h.tool === 'edge_put_ask')?.args.ask.id).toBe('na-abcd1234-nk-old')
})
