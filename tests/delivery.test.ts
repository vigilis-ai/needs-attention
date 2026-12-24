// Deterministic fault injection for delivery (aq-voc.11), run by `claude plugin test mod`.
// Everything beneath the mod is mocked here: the store (as `process.run` of aq.mjs),
// prompt submission, the conversation's messages and the clock that drives the poll.
import { expect, mock, test } from 'claude-code/testing'

type Call = { cmd: string; args: any }

function harness(on: any, opts: { dropSubmits?: number; dropAs?: string; failAcks?: number; alreadyInConversation?: boolean; legacyInConversation?: boolean }) {
  const D = { id: 'nk-t1', rev: 2, marker: '[needs-attention nk-t1 rev 2]', kind: 'action', response: 'done', message: '[needs-attention nk-t1 rev 2] the user selected DONE — RECHECK.' }
  const calls: Call[] = []
  const submits: string[] = []
  const conversation: string[] = opts.alreadyInConversation ? [D.message] : opts.legacyInConversation ? ['[needs-kev nk-t1 rev 2] the user selected DONE — RECHECK.'] : []
  let dropSubmits = opts.dropSubmits ?? 0
  let failAcks = opts.failAcks ?? 0
  let acked = false
  const ok = (v: unknown) => ({ value: { exitCode: 0, stdout: JSON.stringify(v), stderr: '' } })

  on('process.run', (_: any, e: any) => {
    const cmd = e.argv[3]
    const args = JSON.parse(e.argv[4] ?? '{}')
    calls.push({ cmd, args })
    if (cmd === 'sync') return ok({ ok: true, owner: true, now: '2026-11-10T00:00:00Z', requests: [], watch: [], pending: acked ? [] : [D] })
    if (cmd === 'delivered') {
      if (failAcks > 0) {
        failAcks -= 1
        return { value: { exitCode: 1, stdout: '', stderr: 'database is locked' } }
      }
      acked = true
      return ok({ ok: true })
    }
    return ok({ ok: true, text: '' })
  })
  on('prompt.submit', (_: any, e: any) => {
    submits.push(e.text)
    if (dropSubmits > 0) {
      dropSubmits -= 1
      return { drop: opts.dropAs ?? 'simulated submission failure' }
    }
    conversation.push(e.text)
    return { text: e.text }
  })
  on('session.messages', () => ({ value: conversation.map(text => ({ role: 'user', text, toolUses: [] })) }))
  on('session.id', () => ({ value: 's-test' }))
  on('env.get', (_: any, e: any) => ({ value: e.name === 'AQ_LANE' ? 'lane-t' : undefined }))
  on('tool.register', (_: any, e: any) => ({ value: { tool: `mcp__needs-attention__${e.name}` } }))
  on('command.register', () => ({ value: { command: 'needs-attention' } }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  const delivered = () => calls.filter(c => c.cmd === 'delivered')
  return { D, calls, submits, conversation, delivered, isAcked: () => acked }
}

async function start($: any, clock: any, polls: number) {
  await $.session.start({ cwd: '/w/lane-t', surface: 'terminal', isInteractive: true })
  for (let i = 0; i < polls; i++) await clock.advance(2000)
}

test('a failed submission is retried on the next poll, then acknowledged once', async ($, on) => {
  const clock = mock.clock(on)
  const h = harness(on, { dropSubmits: 1 })
  await start($, clock, 3)
  expect(h.submits.length).toBe(2) // first dropped, second entered
  expect(h.conversation.filter(t => t.includes(h.D.marker)).length).toBe(1)
  expect(h.delivered().length).toBe(1)
  expect(h.isAcked()).toBe(true)
})

test('a failed acknowledgement is retried without injecting the response again', async ($, on) => {
  const clock = mock.clock(on)
  const h = harness(on, { failAcks: 2 })
  await start($, clock, 4)
  expect(h.submits.length).toBe(1)
  expect(h.conversation.filter(t => t.includes(h.D.marker)).length).toBe(1)
  expect(h.delivered().length).toBe(3) // two failures, then success
  expect(h.isAcked()).toBe(true)
})

test('a response already in the conversation (e.g. after a hot reload) is acknowledged, not injected again', async ($, on) => {
  const clock = mock.clock(on)
  const h = harness(on, { alreadyInConversation: true })
  await start($, clock, 2)
  expect(h.submits.length).toBe(0)
  expect(h.isAcked()).toBe(true)
})

test('a response delivered before the rename, tagged [needs-kev …], is not injected again', async ($, on) => {
  const clock = mock.clock(on)
  const h = harness(on, { legacyInConversation: true })
  await start($, clock, 2)
  expect(h.submits.length).toBe(0)
  expect(h.isAcked()).toBe(true)
})

test('every store call that acts for the lane carries the session token', async ($, on) => {
  const clock = mock.clock(on)
  const h = harness(on, {})
  await start($, clock, 2)
  const acting = h.calls.filter(c => ['sync', 'delivered'].includes(c.cmd))
  expect(acting.length > 0).toBe(true)
  expect(acting.every(c => typeof c.args.token === 'string' && c.args.token.length > 10)).toBe(true)
})

// The original of a conversation sent to the background has no session: an answer cannot enter it.
// It says so at the next sync (parked), so the store gives the card to the copy; with a session again,
// it stops saying so.
test('a delivery refused for want of a session is reported to the store, until one succeeds', async ($, on) => {
  const clock = mock.clock(on)
  const h = harness(on, { dropSubmits: 30, dropAs: 'not available in this mode: no session is bound in this process' })
  on('ui.log', () => ({ value: undefined }))
  const parked = () => h.calls.filter(c => c.cmd === 'sync').map(c => c.args.parked === true)
  // Refused once is not enough; refused for most of a minute is.
  await start($, clock, 10)
  expect(parked().some(Boolean)).toBe(false)
  for (let i = 0; i < 18; i++) await clock.advance(2000)
  expect(parked().at(-1)).toBe(true)
  // The doctor says so, broker or none.
  const r: any = await ($ as any).command.run({ command: 'needs-attention', args: 'doctor' })
  expect(r.text).toContain('No session')
  for (let i = 0; i < 6; i++) await clock.advance(2000)
  expect(h.isAcked()).toBe(true)
  await clock.advance(2000)
  expect(parked().at(-1)).toBe(false)
})
