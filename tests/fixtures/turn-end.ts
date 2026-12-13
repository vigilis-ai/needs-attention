// Shared by tests/turn-end.test.ts and the build's own tests of its layer.
import { mock } from 'claude-code/testing'

export const turnEndCard = (extra: Record<string, unknown> = {}) => ({
  id: 'nk-t', kind: 'decision', ask_type: 'go-ahead', source: 'turn-end', title: 'Should I go ahead?', ask: 'Should I go ahead?',
  blocked: 'this conversation', continues: 'nothing', defer_consequence: 'paused', verify_command: null, scope: null,
  options: ['Go ahead'], origin_lane: 'web', state: 'awaiting_human', rev: 1, note: null, response: null, response_text: null,
  responded_at: null, created_at: '2026-11-18T10:00:00Z', updated_at: '2026-11-18T10:00:00Z',
  lanes: [{ lane: 'web', task_ref: null, links: null, blocked: null, continues: null, verify_command: null, redelivered: false,
    claimed_at: null, delivery: 'none', outcome: 'open', delivered_at: null, outcome_at: null, session: 's', cwd: '/w',
    last_seen: '2026-11-18T10:00:00Z', busy: false }],
  ...extra,
})

export function fixture(on: any, { autoCards = false, profile = true, cards = [] as any[], messages = [] as any[], paused = false } = {}) {
  const clock = mock.clock(on)
  mock.env(on, { AQ_LANE: 'web' })
  const calls: { cmd: string; args: any }[] = []
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'sess' }))
  on('session.messages', () => ({ value: messages }))
  on('tool.register', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('prompt.submit', (_: any, e: any) => ({ text: e.text }))
  on('turn.complete', () => ({ text: '' }))
  on('process.run', (_: any, e: any) => {
    const cmd = e.argv[3]
    calls.push({ cmd, args: JSON.parse(e.argv[4]) })
    const data = cmd === 'sync' ? { ok: true, owner: true, now: '2026-11-18T10:00:01Z', requests: cards, pending: [], watch: [], paused }
      : cmd === 'overlay' ? (profile
        ? { ok: true, active: true, text: 'Personal attention overlay', profile: { version: 1, enabled: true, name: 'Pat', preferences: [], reminders: [], auto_cards: autoCards } }
        : { ok: true, active: false, profile: null, text: '' })
      : cmd === 'publish' ? { ok: true, id: 'nk-new', rev: 1, deduped: false }
      : cmd === 'pause' ? { ok: true, paused: (JSON.parse(e.argv[4]) as any).paused }
      : { ok: true }
    return { value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '' } }
  })
  return { clock, calls, published: () => calls.filter(c => c.cmd === 'publish').map(c => c.args) }
}
export async function start($: any, f: any) {
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await f.clock.advance(2000)
}
export async function endTurn($: any, answer: string) {
  return $.turn.complete({ answer, reason: 'answer', durationMs: 5, isAborted: false, turnId: 't' })
}

