// The scenarios (tests/samples/scenarios.mjs) through the Claude Code hooks. The store is a small
// double that keeps cards between steps; codex/scenarios.test.mjs plays them on the real one.
import { expect, mock, test } from 'claude-code/testing'
import scenarios from './samples/scenarios.mjs'
import { endTurn, start, turnEndCard } from './fixtures/turn-end.ts'

function world(on: any) {
  const clock = mock.clock(on)
  mock.env(on, { AQ_LANE: 'web' })
  const cards: any[] = [], w = { clock, cards, told: '' }
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.end', () => ({ sessionId: 'sess' }))
  on('session.id', () => ({ value: 'sess' }))
  on('session.messages', () => ({ value: [] }))
  on('tool.register', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('prompt.submit', (_: any, e: any) => { w.told = (e.context ?? []).join('\n'); return { text: e.text } })
  on('turn.complete', () => ({ text: '' }))
  on('process.run', (_: any, e: any) => {
    const cmd = e.argv[3], a = JSON.parse(e.argv[4])
    const past = Math.max(-1, ...cards.map((c, i) => (c.state === 'resolved' ? i : -1)))
    const open = cards.filter(c => c.state === 'awaiting_human').map(c => Object.assign(c, { aside: cards.indexOf(c) < past }))
    let data: any = { ok: true }
    if (cmd === 'list') data = { ok: true, requests: open }
    if (cmd === 'sync') data = { ok: true, owner: true, now: '2026-11-18T10:00:01Z', requests: open, pending: [], watch: [] }
    if (cmd === 'overlay') data = { ok: true, active: true, text: 'Guidance.', profile: { version: 1, enabled: true, name: 'Pat', preferences: [], reminders: [], auto_cards: true } }
    if (cmd === 'publish') {
      const id = `nk-${cards.length}`
      for (const c of open) if (c.id === a.supersedes) c.state = 'superseded'
      cards.push(turnEndCard({ id, title: a.title, ask: a.ask, options: a.options ?? null, created_at: new Date(Date.UTC(2026, 10, 18, 10, cards.length)).toISOString() }))
      data = { ok: true, id, rev: 1, deduped: false }
    }
    if (cmd === 'answered-here') for (const c of open) if (a.ids.includes(c.id)) c.state = 'resolved'
    return { value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '' } }
  })
  return w
}

for (const s of (scenarios as any[]).filter(s => !s.not?.claude)) test(`${s.id} ${s.name}`, async ($, on) => {
  const w = world(on)
  await start($, w)
  for (const [who, text] of s.steps) {
    if (who === 'agent') { await ($ as any).turn.start({ turnId: 't' }).catch(() => {}); await endTurn($, text) }
    if (who === 'you') await $.prompt.submit({ text, origin: { kind: 'composer' } })
    if (who === 'clear') await ($ as any).session.end({ reason: 'clear' })
    await w.clock.advance(12000)
  }
  expect(w.cards.filter(c => c.state === 'awaiting_human').map(c => c.title)).toEqual(s.open)
  for (const t of s.told ?? []) expect(w.told).toContain(t)
  if (!s.told) expect(w.told).not.toContain('has not answered these earlier questions')
})
