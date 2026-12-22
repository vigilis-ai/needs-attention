// The closing blocks a turn can end with (store/tools.mjs asks for them, hooks/detect.ts reads them),
// the one-line forms before them, and a reply that picks an option by its number.
import { expect, test } from 'claude-code/testing'
import { itemsOfTurn, openLineOf, parseBriefLine, replyKind, turnEndCardOf, withoutOpenLine } from '../hooks/detect.ts'
import { briefPrompt, itemsPrompt } from '../store/tools.mjs'

const DECISION = 'Low stock is never reported.\n\n**Decision needed:** Send a daily summary of low stock?\n1. (Recommended) Yes, by email to me\n2. Yes, on the shop page\n3. No, only when it runs out\n\n*prod, reversible · late · feature*'
const ITEMS = 'Merged.\n\n**Open items, nothing needed from you:**\n- **Do:** Update the price list\n- **File:** The paper size bug; it needs an owner\n- **Drop:** Rename the helper'
const proposals = (text: string) => itemsOfTurn([], openLineOf(text)).raise.map(r => [r.text, r.proposal])

test('a decision block makes the card: options in order, the recommended one named, the footer read', async () => {
  const c = turnEndCardOf(DECISION)!
  expect(c.title).toBe('Send a daily summary of low stock?')
  expect(c.options).toEqual(['Yes, by email to me', 'Yes, on the shop page', 'No, only when it runs out'])
  expect(c.situation).toBe('Low stock is never reported.')
  expect(c.brief).toMatchObject({ recommendation: 'Yes, by email to me', impact: 'prod', reversible: true, stage: 'late', work_type: 'feature' })
})

test('the block and the old one line make the same card', async () => {
  const old = 'Low stock is never reported.\n\n**Decision:** Send a daily summary of low stock? · **Options:** Yes, by email to me; Yes, on the shop page; No, only when it runs out · **Recommend:** Yes, by email to me · **Impact:** prod, reversible · **Stage:** late · **Type:** feature'
  expect(turnEndCardOf(old)).toEqual(turnEndCardOf(DECISION))
})

test('a decision block is read however it drifts: spacing, emphasis, a wrapped option, no footer, no options', async () => {
  const b = parseBriefLine('**Decision needed**: Ship it?\n\n1. **(Recommended)** Ship today,\n   before the freeze\n\n2. Wait (it can slip)\n\ncustomer, irreversible · mid · ops')!
  expect(b.options).toEqual(['Ship today, before the freeze', 'Wait (it can slip)'])
  expect(b).toMatchObject({ recommendation: 'Ship today, before the freeze', impact: 'customer', reversible: false, stage: 'mid', work_type: 'ops' })
  expect(parseBriefLine('**Decision needed:** Ship it?\n1. Now (recommended)\n2. Later')).toMatchObject({ options: ['Now', 'Later'], recommendation: 'Now' })
  expect(parseBriefLine('**Decision needed:** Which zone?\n1. UTC\n2. Local')!.recommendation).toBe(undefined)
  const open = turnEndCardOf('Built.\n\n**Decision needed:** What should it be called?\n\n*repo, reversible · early · design*')!
  expect([open.title, open.options, open.situation, open.brief!.impact]).toEqual(['What should it be called?', undefined, 'Built.', 'repo'])
  // Prose after the block is not its footer.
  expect(parseBriefLine('**Decision needed:** Ship it?\n1. Now\n2. Later\n\nProd is healthy.')!.impact).toBe(undefined)
})

test('open items are read from the list, a single line and the old line, each with its proposal', async () => {
  expect(proposals(ITEMS)).toEqual([['Update the price list', 'do'], ['The paper size bug; it needs an owner', 'file'], ['Rename the helper', 'drop']])
  expect(proposals('Merged.\n\n**Open item, nothing needed from you:** Do: Update the price list')).toEqual([['Update the price list', 'do']])
  expect(proposals('Merged.\n\n**Open items (2):**\n\n- **Do:** Bump main\n  once it is open\n- Update the docs [file]')).toEqual([['Bump main once it is open', 'do'], ['Update the docs', 'file']])
  expect(proposals('Merged.\n\n**Open:** Bump main [do]; Rename the helper (drop); The gap')).toEqual([['Bump main', 'do'], ['Rename the helper', 'drop'], ['The gap', undefined]])
  expect(openLineOf('**Open questions:**\n- Which zone?')).toEqual([])
})

test('the open items block is taken out whole, and leaves a decision beside it as it was', async () => {
  expect(withoutOpenLine(ITEMS)).toBe('Merged.')
  expect(turnEndCardOf(withoutOpenLine(ITEMS))).toBe(null)
  const items = ITEMS.slice(ITEMS.indexOf('**Open'))
  expect(turnEndCardOf(withoutOpenLine(`${DECISION}\n\n${items}`))).toEqual(turnEndCardOf(DECISION))
  expect(turnEndCardOf(withoutOpenLine(DECISION.replace('**Decision', `${items}\n\n**Decision`)))).toEqual(turnEndCardOf(DECISION))
})

test('a reply that picks an option by number or as recommended is an answer; a bare "1?" or a count is not', async () => {
  const options = ['Yes, by email to me', 'Yes, on the shop page', 'No']
  for (const t of ['1', '(1)', '1.', 'option 2', '#3', '1, but can you also log it?', '2 and why is it slow?', 'as recommended', 'as recommended, and what is next?', 'go with the recommendation', 'recommended'])
    expect([t, replyKind(t, options)]).toEqual([t, 'answer'])
  for (const t of ['1?', '2 questions: is it safe?', '7, is that one?', 'why is 1 recommended?'])
    expect([t, replyKind(t, options)]).toEqual([t, 'question'])
})

test('the forms the prompts show are the forms the hooks read', async () => {
  const brief = parseBriefLine(briefPrompt({ briefLinks: null } as any))!
  expect(brief.options).toEqual(['<option>', '<option>'])
  expect(brief.recommendation).toBe('<option>')
  expect(proposals(itemsPrompt.slice(0, itemsPrompt.indexOf('Start each')))).toEqual([['<item>', 'do']])
})
