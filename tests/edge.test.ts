import { expect, test } from 'claude-code/testing'
import { BROKER_ONLY, DEFAULT_PROBE_URL, brokerOnly } from '../hooks/register.tsx'
import { edge as active } from '../edges/active.mjs'
import { edge as fallback } from '../edges/default.mjs'

test('the default edge has no guard, probe, limits or figures of its own', async () => {
  expect(fallback.guardTools).toBeNull()
  expect(fallback.probeUrl).toBeNull()
  expect(fallback.limits).toBeNull()
  expect(fallback.stats).toBe(false)
})

test('the guard also covers the answer and edge tools of whichever connector the profile names', async () => {
  // Any broker connector, by the name /mcp lists it under.
  expect(brokerOnly('mcp__claude_ai_Acme_Broker__attention_answer', 'Acme Broker')).toBe(true)
  expect(brokerOnly('mcp__acme-broker__edge_answers', 'Acme Broker')).toBe(true)
  expect(brokerOnly('mcp__claude_ai_Acme_Broker__attention_queue', 'Acme Broker')).toBe(false)
  expect(brokerOnly('mcp__claude_ai_Other__attention_answer', 'Acme Broker')).toBe(false)
  // With no broker named, only the edge's own guard applies (none in the default edge).
  expect(brokerOnly('mcp__claude_ai_Acme_Broker__attention_answer', null)).toBe(false)
})
