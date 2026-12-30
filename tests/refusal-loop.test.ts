// Auto mode refuses an action after the person answered a card. A card answer cannot clear that, so
// the session must not ask again by card: one notice on this machine, and nothing answerable.
import { expect, test } from 'claude-code/testing'
import { afterReply, endTurn, refuse, typed } from './fixtures/refusal.ts'

const PUSH = { command: 'git push origin HEAD:main 2>&1 | tail -15', description: 'Push the fix to main, deploying widgets 2.4.1 to prod and dev' }
const ASK = 'Auto mode blocked the push.\n\nDo you approve pushing 1234abc28 to main?'

test('a card reply, a refusal and a closing question give one notice and no answerable card', async ($, on) => {
  const f = await afterReply($, on)
  await refuse($, 'Bash', PUSH)
  await endTurn($, ASK)
  expect(f.sent('refused').length).toBe(1)
  expect(f.sent('refused')[0].reply_to).toBe('nk-1234')
  expect(f.sent('publish')).toEqual([])
  expect(f.sent('refusal-question').map(q => q.question)).toEqual(['Do you approve pushing 1234abc28 to main?'])
})

test('a later turn still asks nothing by card while the notice is open', async ($, on) => {
  const f = await afterReply($, on)
  await endTurn($, 'Started a background agent.')
  await refuse($, 'Bash', PUSH, { agent_id: 'a1' })
  await $.turn.start({ text: 'task finished', turnId: 't2' } as any)
  await endTurn($, ASK)
  expect(f.sent('refused')[0].refusal.subagent).toBe(true)
  expect(f.sent('publish')).toEqual([])
})

test('the question is a card again once the person has typed, or has dismissed the notice', async ($, on) => {
  const f = await afterReply($, on)
  await refuse($, 'Bash', PUSH)
  await typed($, 'Yes, I approve pushing 1234abc28 to main')
  expect(f.sent('refusals-close').length).toBe(1)
  await endTurn($, 'Pushed.\n\nShould I close the ticket?')
  expect(f.sent('publish').map(p => p.title)).toEqual(['Should I close the ticket?'])
})

test('a notice dismissed from the pane no longer holds the question', async ($, on) => {
  const f = await afterReply($, on, { isDismissed: true })
  await refuse($, 'Bash', PUSH)
  await endTurn($, ASK)
  expect(f.sent('publish').length).toBe(1)
})

for (const [tool, input] of [['Agent', { description: 'Second pass release steps', subagent_type: 'general-purpose', prompt: 'x' }],
  ['mcp__claude_ai_Linear__save_issue', { team: 'Demo', title: 'A bug' }]] as const)
  test(`a refused ${tool} call gives a notice`, async ($, on) => {
    const f = await afterReply($, on)
    await refuse($, tool, input)
    expect(f.sent('refused').length).toBe(1)
  })

test('no notice without a card reply, after the person typed, or for a deferral', async ($, on) => {
  const f = await afterReply($, on, { response: 'defer' })
  await refuse($, 'Bash', PUSH)
  expect(f.sent('refused')).toEqual([])
})
test('no notice once the person has typed since the reply', async ($, on) => {
  const f = await afterReply($, on)
  await typed($, 'hold on, show me the diff first')
  await refuse($, 'Bash', PUSH)
  expect(f.sent('refused')).toEqual([])
})
test('a shell line, or a message from the plugin, is not the person typing', async ($, on) => {
  const f = await afterReply($, on)
  await typed($, '! npm test')
  await $.prompt.submit({ text: 'Needs Attention: responses arrived', origin: { kind: 'plugin', name: 'needs-attention' } } as any)
  await refuse($, 'Bash', PUSH)
  expect(f.sent('refused').length).toBe(1)
})

test('an outage or a denial with no verdict gives no notice', async ($, on) => {
  const f = await afterReply($, on)
  await refuse($, 'Bash', PUSH, { reason: 'Classifier unavailable' })
  await refuse($, 'Bash', PUSH, { reason: 'Auto mode could not evaluate this action and is blocking it for safety: x' })
  expect(f.sent('refused')).toEqual([])
})

test('the same call refused again carries the same key; a different one does not', async ($, on) => {
  const f = await afterReply($, on)
  await refuse($, 'Bash', PUSH, { tool_use_id: 't1' })
  await refuse($, 'Bash', PUSH, { tool_use_id: 't2' })
  await refuse($, 'Bash', { command: 'git push origin HEAD:release' }, { tool_use_id: 't3' })
  const keys = f.sent('refused').map(r => r.key)
  expect(keys[0]).toBe(keys[1])
  expect(keys[2] === keys[0]).toBe(false)
})

test('a push names the commit it would send', async ($, on) => {
  const f = await afterReply($, on)
  await refuse($, 'Bash', PUSH)
  expect(f.sent('refused')[0].refusal.text).toContain('1234abc28' + 'a'.repeat(31))
})

test('ending the session closes the notice', async ($, on) => {
  const f = await afterReply($, on)
  await refuse($, 'Bash', PUSH)
  await $.session.end({ reason: 'exit' } as any)
  expect(f.sent('refusals-close').length).toBe(1)
})

test('an unrelated question still gets its own card, in the refused turn or a later one', async ($, on) => {
  const f = await afterReply($, on)
  await refuse($, 'Bash', PUSH)
  await endTurn($, 'Auto mode blocked the push, so it waits for you.\n\nWhich of the two layouts do you prefer, the table or the cards?')
  await $.turn.start({ text: 'task finished', turnId: 't2' } as any)
  await endTurn($, 'The report is ready.\n\nShould the thumbnail use the first frame?')
  expect(f.sent('publish').map(p => p.title).length).toBe(2)
  expect(f.sent('refusal-question')).toEqual([])
})

const publish = ($: any, title: string, kind = 'decision') => $.tool.call({ tool: 'mcp__needs-attention__attention_publish', kind, title, ask: title, blocked: 'x', continues: 'y', defer_consequence: 'z',
  ...(kind === 'action' ? { verify_command: 'git ls-remote origin main' } : {}) } as any)
test('the agent cannot ask for the refused action by card either; other cards go through', async ($, on) => {
  const f = await afterReply($, on)
  await refuse($, 'Bash', PUSH)
  const r: any = await publish($, 'Do you approve the push to main?')
  expect(f.sent('publish')).toEqual([])
  expect(JSON.stringify(r)).toContain('typ')
  await publish($, 'Which of the two layouts do you prefer?')
  // Work the person does by hand needs no approval from Auto mode.
  await publish($, 'Push the fix to main yourself', 'action')
  expect(f.sent('publish').length).toBe(2)
})

test('the same push after HEAD or the remote moved is a different action', async ($, on) => {
  const f = await afterReply($, on)
  await refuse($, 'Bash', PUSH)
  f.git.commit = 'b'.repeat(40)
  await refuse($, 'Bash', PUSH)
  f.git.url = 'https://github.com/demo/other.git'
  await refuse($, 'Bash', PUSH)
  const keys = f.sent('refused').map(r => r.key)
  expect(new Set(keys).size).toBe(3)
  // The same call: the store replaces the notice that describes the older state.
  expect(new Set(keys.map(k => k.split(':')[0])).size).toBe(1)
})

test('after a refused push, approving something else is its own card, on a turn\'s end or from the agent', async ($, on) => {
  const f = await afterReply($, on)
  await refuse($, 'Bash', PUSH)
  await endTurn($, 'Auto mode blocked the push.\n\nDo you approve the revised thumbnail?')
  await publish($, 'Do you approve the revised banner?')
  expect(f.sent('publish').map(p => p.title)).toEqual(['Do you approve the revised thumbnail?', 'Do you approve the revised banner?'])
  expect(f.sent('refusal-question')).toEqual([])
})

test('after a refused agent launch, approval for its work goes on the notice, however the agent asks', async ($, on) => {
  const f = await afterReply($, on)
  await refuse($, 'Agent', { description: 'Second pass release steps', subagent_type: 'general-purpose', prompt: 'x' })
  await publish($, 'Do you approve pushing the production branch?')
  await endTurn($, 'Auto mode blocked the agent.\n\nDo you approve pushing the production branch to the new commit?')
  expect(f.sent('publish')).toEqual([])
  expect(f.sent('refusal-question').length).toBe(2)
})

test('the same command described in other words is the same call', async ($, on) => {
  const f = await afterReply($, on)
  await refuse($, 'Bash', PUSH)
  await refuse($, 'Bash', { ...PUSH, description: 'Send the fix' })
  await refuse($, 'Bash', { ...PUSH, dangerouslyDisableSandbox: true })
  const keys = f.sent('refused').map(r => r.key)
  expect([keys[0] === keys[1], keys[0] === keys[2]]).toEqual([true, false])
})

test('after one refused push, a push to another target is its own card', async ($, on) => {
  const f = await afterReply($, on)
  await refuse($, 'Bash', PUSH)
  await endTurn($, 'Auto mode blocked the push.\n\nDo you approve pushing the docs branch to release?')
  expect(f.sent('publish').map(p => p.title)).toEqual(['Do you approve pushing the docs branch to release?'])
  expect(f.sent('refusal-question')).toEqual([])
  await endTurn($, ASK)
  expect(f.sent('refusal-question').length).toBe(1)
})
