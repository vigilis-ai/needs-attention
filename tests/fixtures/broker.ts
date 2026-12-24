// Shared by tests/broker.test.ts and the build's own tests of its layer.
import { mock } from 'claude-code/testing'

export const card = (extra: Record<string, unknown> = {}) => ({
  id: 'nk-b', kind: 'decision', ask_type: 'choice', source: 'turn-end', title: 'Which one?', ask: 'Which one?',
  blocked: 'this conversation', continues: 'nothing', defer_consequence: 'paused', verify_command: null, scope: null,
  options: ['A', 'B'], origin_lane: 'web', state: 'awaiting_human', rev: 3, note: null, response: null, response_text: null,
  responded_at: null, created_at: '2026-11-20T10:00:00Z', updated_at: '2026-11-20T10:00:00Z', marker: 'm3',
  lanes: [{ lane: 'web', task_ref: null, links: null, blocked: null, continues: null, verify_command: null, redelivered: false,
    claimed_at: null, delivery: 'none', outcome: 'open', delivered_at: null, outcome_at: null, session: 's', cwd: '/w',
    last_seen: '2026-11-20T10:00:00Z', busy: false }],
  ...extra,
})

export function fixture(on: any, { broker = true, cards = [] as any[], messages = 3, answers = [] as any[], autoCards = true, link = { up: true }, refuse = [] as string[], left = [] as string[], standIn = null as { id: string; session: string }[] | null, refuseStandIn = false, session = { bound: true } } = {}) {
  const clock = mock.clock(on)
  mock.env(on, { AQ_LANE: 'web' })
  const calls: { cmd: string; args: any }[] = []
  const http: { tool: string; args: any; at?: number }[] = []
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'sess' }))
  on('session.messages', () => ({ value: Array.from({ length: messages }, (_, i) => ({ uuid: `u${i}` })) }))
  on('tool.register', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('prompt.submit', (_: any, e: any) => ({ text: e.text }))
  on('turn.complete', () => ({ text: '' }))
  const probes: string[] = []
  const probeOk: number[] = []
  on('ui.log', () => ({ value: undefined }))
  // The network: while link.up is false a connector call times out and the probe cannot connect.
  on('http.fetch', (_: any, e: any) => {
    probes.push(e.url)
    if (!link.up) throw new Error('fetch failed')
    probeOk.push(clock.now())
    return { value: { status: 200, ok: true, headers: {}, text: '{"status":"healthy"}' } }
  })
  on('mcp.call', (_: any, e: any) => {
    http.push({ tool: e.tool, args: e.args, at: clock.now() } as any)
    // The kit turns a throwing hook into "no implementation", so the timeout comes back as the
    // failed call's text, which edgeCall raises with the same message.
    if (!link.up) return { value: { content: [{ type: 'text', text: 'Task failed: The operation timed out.' }], isError: true } }
    // The original of a conversation sent to the background: the host refuses its calls.
    if (!session.bound) return { value: { content: [{ type: 'text', text: 'HooksError: needs-attention: $.mcp.call is not available in this mode: no session is bound in this process (the REPL has not mounted and no headless session is built)' }], isError: true } }
    if (e.tool === 'edge_put_ask' && refuse.some(id => e.args.ask.id.endsWith(id))) return { value: { content: [{ type: 'text', text: '{"error":"marker is required"}' }], isError: true } }
    if (refuseStandIn && e.tool === 'edge_answers' && e.args.standIn) return { value: { content: [{ type: 'text', text: '{"error":"unknown argument"}' }], isError: true } }
    const body = e.tool === 'edge_answers' ? { answers: answers.splice(0), known: cards.map(c => `na-abcd1234-${c.id}`) } : {}
    return { value: { content: [{ type: 'text', text: JSON.stringify(body) }], isError: false } }
  })
  on('process.run', (_: any, e: any) => {
    const cmd = e.argv[3]
    calls.push({ cmd, args: JSON.parse(e.argv[4]) })
    const data = cmd === 'sync' ? { ok: true, owner: true, now: '2026-11-20T10:00:01Z', requests: cards, pending: [], watch: [], install: 'abcd1234', broker_left: left, stand_in: standIn && (JSON.parse(e.argv[4]).stand_in ? standIn : []),
        overlay: { profile: { auto_cards: autoCards, ...(broker ? { broker: 'Team Broker' } : {}) } } }
      : cmd === 'overlay' ? { ok: true, active: true, text: 'overlay', profile: { version: 1, enabled: true, name: 'Pat', preferences: [], reminders: [], auto_cards: autoCards } }
      : cmd === 'broker-asks' ? { ok: true, records: (calls.at(-1)!.args.ids as string[]).map(id => ({ id: `na-abcd1234-${id}`, state: 'open' })) }
      : cmd === 'publish' ? { ok: true, id: 'nk-new', rev: 1, deduped: false }
      : { ok: true }
    return { value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '' } }
  })
  return { clock, calls, http, probes, probeOk, cmds: (c: string) => calls.filter(x => x.cmd === c).map(x => x.args) }
}
export async function start($: any, f: any) {
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await f.clock.advance(2000)
  await f.clock.advance(2000)
}

