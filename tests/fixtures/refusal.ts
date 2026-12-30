// A session that has just been given the person's answer to card nk-1234 (tests/refusal-*.test.ts).
import { mock } from 'claude-code/testing'

export const notice = (refusal: Record<string, unknown> = {}, lane = 'web', session = 'sess') => ({
  id: 'nk-r', kind: 'refusal', ask_type: 'hands-on', source: 'refusal', title: 'Auto mode blocked: git push origin HEAD:main',
  ask: 'After you replied on nk-1234, Auto mode blocked this action. A reply here cannot clear it.', blocked: 'the action below', continues: 'the rest of the work',
  defer_consequence: 'the action stays blocked', verify_command: null, scope: null, options: null, origin_lane: lane, state: 'awaiting_human', rev: 1,
  note: null, response: null, response_text: null, responded_at: null, created_at: '2026-12-18T04:05:00Z', updated_at: '2026-12-18T04:05:00Z', local: 1,
  brief: { refusal: { reply_to: 'nk-1234', action: 'git push origin HEAD:main', effect: 'Updates main on origin.', says: 'deploys to prod', copy: 'approval', text: 'I approve this one action', ...refusal } },
  lanes: [{ lane, task_ref: null, links: null, blocked: null, continues: null, verify_command: null, redelivered: false, claimed_at: null, delivery: 'none',
    outcome: 'open', delivered_at: null, outcome_at: null, session, cwd: '/w', last_seen: '2026-12-18T04:05:00Z', busy: false }],
})

export async function open($: any, on: any, { response = 'reply', isDismissed = false, pending = true, cards = [] as any[] } = {}) {
  const clock = mock.clock(on)
  mock.env(on, { AQ_LANE: 'web' })
  const calls: { cmd: string; args: any }[] = []
  const submitted: string[] = []
  const copied: string[] = []
  let delivered = !pending
  // What git would say, and what the store holds: tests change them as a session goes on.
  const git = { commit: '1234abc28' + 'a'.repeat(31), url: 'https://github.com/demo/api.git' }
  let notices: any[] = []
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.end', () => ({ sessionId: 'sess' }))
  on('session.id', () => ({ value: 'sess' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('session.messages', () => ({ value: [] }))
  on('session.append', () => ({}))
  on('tool.register', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.copy', (_: any, e: any) => { copied.push(e.text); return { value: { isCopied: true } } })
  on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('classic.PermissionDenied', () => ({}))
  on('prompt.submit', (_: any, e: any) => { submitted.push(e.text); return { text: e.text } })
  on('process.run', (_: any, e: any) => {
    const ok = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '' } })
    if (e.argv[0] === 'git') return ok(`${e.argv.includes('remote') ? git.url : git.commit}\n`)
    const cmd = e.argv[3], args = JSON.parse(e.argv[4])
    calls.push({ cmd, args })
    const marker = '[needs-attention nk-1234 rev 2]'
    const profile = { version: 1, enabled: true, name: 'Pat', preferences: [], reminders: [], auto_cards: true }
    if (cmd === 'delivered') delivered = true
    if (cmd === 'refused') notices.push(notice({ ...args.refusal, reply_to: args.reply_to }))
    if (cmd === 'refusals-close') notices = []
    return ok(JSON.stringify(
      cmd === 'sync' ? { ok: true, owner: true, now: '2026-12-18T04:05:10Z', requests: cards, watch: [], paused: false, overlay: { active: true, profile },
        pending: delivered ? [] : [{ id: 'nk-1234', rev: 2, marker, kind: 'decision', response, message: `${marker} the user answered: "Yes, push it"` }] }
      : cmd === 'overlay' ? { ok: true, active: true, text: 'overlay', profile }
      : cmd === 'refused' ? { ok: true, id: 'nk-r', deduped: false }
      : cmd === 'list' ? { ok: true, requests: isDismissed ? [] : [...cards, ...notices] }
      : cmd === 'refusal-question' ? { ok: true, attached: 1 }
      : cmd === 'publish' ? { ok: true, id: 'nk-new', rev: 1, deduped: false } : { ok: true }))
  })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await clock.advance(2000)
  return { git, clock, calls, submitted, copied, sent: (cmd: string) => calls.filter(c => c.cmd === cmd).map(c => c.args) }
}
export async function afterReply($: any, on: any, options = {}) {
  const f = await open($, on, options)
  await $.turn.start({ text: 'the answer', turnId: 't' })
  return f
}
let n = 0
export const refuse = ($: any, tool_name: string, tool_input: unknown, extra: Record<string, unknown> = {}) =>
  $.classic.PermissionDenied({ tool_name, tool_input, tool_use_id: `toolu_${++n}`, reason: '[Destructive or Unwanted Actions]', cwd: '/w', permission_mode: 'auto', ...extra })
export const typed = ($: any, text: string) => $.prompt.submit({ text, origin: { kind: 'composer' } })
export const endTurn = ($: any, answer: string) =>
  $.turn.complete({ answer, reason: 'answer', durationMs: 5, isAborted: false, turnId: 't' })
