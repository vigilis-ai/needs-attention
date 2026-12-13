// /needs-attention stats opens the pane on Insights: figures from this machine's queue, plain
// findings, and each reply judged once against the agent's recommendation.
import { expect, mock, test } from 'claude-code/testing'
import { findingsOf } from '../hooks/register.tsx'

const g = (key: string, extra: Record<string, unknown> = {}) => ({
  key, asks: 20, sessions: 4, medianWaitMs: 300_000, over30m: 2, waitMs: 3 * 3600_000, judged: 16, asRecommended: 14,
  verdicts: { 'as-recommended': 14, 'other-option': 1, changed: 1, 'asked-back': 0, 'moved-on': 0 }, ...extra,
})
const REPORT = {
  ok: true, days: 7, unjudged: 0,
  overall: g('all', { asks: 60, judged: 40, asRecommended: 30 }),
  byRepo: [g('acme-web', { waitMs: 9 * 3600_000 }), g('acme-api', { medianWaitMs: 900_000 })],
  byWork: [g('design', { medianWaitMs: 7_200_000, asks: 6 })],
  byAsk: [g('go-ahead', { judged: 20, asRecommended: 19 }), g('choice')],
  byRisk: [g('local', { judged: 10, asRecommended: 9 })],
  byDepth: [g('turns 1–5', { medianWaitMs: 600_000 }), g('turn 61 on', { medianWaitMs: 120_000 })],
}

test('findings say what to act on, in plain words', () => {
  const f = findingsOf(REPORT, null).map(x => x.text)
  expect(f.some(t => /went with the agent's recommendation 75% of the time \(30 of 40\)/.test(t))).toBe(true)
  expect(f.some(t => /"Should I go ahead\?" got a plain yes 95%/.test(t))).toBe(true)
  expect(f.some(t => /Local-only, reversible asks went as recommended 90%/.test(t))).toBe(true)
  expect(f.some(t => /Most waiting is in acme-web \(9h/.test(t))).toBe(true)
  expect(f.some(t => /design asks wait longest: median 2h/.test(t))).toBe(true)
  expect(f.some(t => /Early in a conversation \(turns 1–5\) asks wait 10m/.test(t))).toBe(true)
})

test('/needs-attention stats opens Insights, judges new replies once and keeps only verdicts', async ($, on) => {
  const clock = mock.clock(on)
  mock.env(on, { AQ_LANE: 'web' })
  const calls: { file: string; cmd: string; args: any }[] = []
  let pending = [{ id: 'nk-1', title: 'Which rollout?', options: ['Staged', 'All'], recommendation: 'Staged', reply: 'staged, go' }]
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'sess' }))
  on('session.messages', () => ({ value: [] }))
  on('tool.register', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.status', () => ({ value: undefined }))
  const judged: string[] = []
  on('model.classify', (_: any, e: any) => { judged.push(e.text); return { value: 'went with the recommendation' } })
  on('process.run', (_: any, e: any) => {
    const file = String(e.argv[2]), cmd = e.argv[3], args = JSON.parse(e.argv[4]); calls.push({ file, cmd, args })
    const data = file.endsWith('insights.mjs')
      ? cmd === 'pending' ? { ok: true, items: pending.splice(0) } : cmd === 'report' ? REPORT : { ok: true, saved: 1 }
      : cmd === 'sync' ? { ok: true, owner: true, now: '2026-11-18T10:00:01Z', requests: [], pending: [], watch: [] } : { ok: true }
    return { value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '' } }
  })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const r: any = await ($ as any).command.run({ command: 'needs-attention', args: 'stats 30' })
  expect(r.text).toMatch(/Insights for the last 30 days/)
  for (let i = 0; i < 20 && !calls.some(c => c.cmd === 'verdict'); i++) await clock.advance(50)
  expect(calls.find(c => c.cmd === 'report')?.args).toEqual({ days: 30 })
  expect(judged[0]).toMatch(/Agent's recommendation: Staged/)
  expect(calls.find(c => c.cmd === 'verdict')?.args).toEqual({ items: [{ id: 'nk-1', verdict: 'as-recommended' }] })
  const ui = await $.ui.mount({ plugin: 'needs-attention', surface: 'terminal', component: 'Pane', requestId: 'needs-attention', props: { bodyColumns: 100 } })
  expect(await ui.find({ type: 'Text', text: 'What stands out' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Where the waiting is' })).toBeDefined()
})

test('plain /needs-attention after stats comes back to the cards, not Insights', async ($, on) => {
  mock.clock(on)
  mock.env(on, { AQ_LANE: 'web' })
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'sess' }))
  on('session.messages', () => ({ value: [] }))
  on('tool.register', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.status', () => ({ value: undefined }))
  on('model.classify', () => ({ value: 'went with the recommendation' }))
  on('process.run', (_: any, e: any) => {
    const file = String(e.argv[2]), cmd = e.argv[3]
    const data = file.endsWith('insights.mjs')
      ? cmd === 'pending' ? { ok: true, items: [] } : cmd === 'report' ? REPORT : { ok: true, saved: 0 }
      : cmd === 'sync' ? { ok: true, owner: true, now: '2026-11-18T10:00:01Z', requests: [], pending: [], watch: [] } : { ok: true }
    return { value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '' } }
  })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await ($ as any).command.run({ command: 'needs-attention', args: 'stats' })
  await ($ as any).command.run({ command: 'needs-attention', args: '' })
  const ui = await $.ui.mount({ plugin: 'needs-attention', surface: 'terminal', component: 'Pane', requestId: 'needs-attention', props: { bodyColumns: 100 } })
  expect(await ui.find({ type: 'Text', text: 'What stands out' })).toBeUndefined()
})
