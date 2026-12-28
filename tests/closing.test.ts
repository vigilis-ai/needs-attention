// The closing blocks a turn can end with (store/tools.mjs asks for them, hooks/detect.ts reads them),
// the one-line forms before them, and a reply that picks an option by its number.
import { expect, test } from 'claude-code/testing'
import { itemsOfTurn, openLineOf, parseBriefLine, replyKind, turnEndCardOf, withoutOpenLine } from '../hooks/detect.ts'
import { briefPrompt, itemsPrompt } from '../store/tools.mjs'

const DECISION = 'Low stock is never reported.\n\n**Decision needed:** Send a daily summary of low stock?\n1. (Recommended) Yes, by email to me\n2. Yes, on the shop page\n3. No, only when it runs out\n\n*prod, reversible · late · feature*'
const ITEMS = 'Merged.\n\n**Open items, waiting for your go-ahead:**\n- **Do:** Update the price list\n- **File:** The paper size bug; it needs an owner\n- **Drop:** Rename the helper'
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
  expect(proposals('Merged.\n\n**Open item, waiting for your go-ahead:** Do: Update the price list')).toEqual([['Update the price list', 'do']])
  // The heading before 1.11.1, from a session still running, and one whose words have drifted.
  expect(proposals(ITEMS.replace('waiting for your go-ahead', 'nothing needed from you'))).toEqual(proposals(ITEMS))
  expect(proposals('Merged.\n\n**Open item, nothing needed from you:** Do: Update the price list')).toEqual([['Update the price list', 'do']])
  expect(proposals('**Open items (2), for your go-ahead:**\n- **Do:** Bump main\n- **File:** The gap')).toEqual([['Bump main', 'do'], ['The gap', 'file']])
  expect(openLineOf('**Open, as before:** the door stays open')).toEqual([])
  expect(proposals('Merged.\n\n**Open items (2):**\n\n- **Do:** Bump main\n  once it is open\n- Update the docs [file]')).toEqual([['Bump main once it is open', 'do'], ['Update the docs', 'file']])
  expect(proposals('Merged.\n\n**Open:** Bump main [do]; Rename the helper (drop); The gap')).toEqual([['Bump main', 'do'], ['Rename the helper', 'drop'], ['The gap', undefined]])
  expect(openLineOf('**Open questions:**\n- Which zone?')).toEqual([])
})

test('an indented list keeps its items apart, and a point under an item stays with it', async () => {
  expect(openLineOf('**Open items:**\n  - **Do:** Update the price list\n  - **File:** The paper size bug')).toEqual(['Do: Update the price list', 'File: The paper size bug'])
  expect(openLineOf('**Open items:**\n- Fix the labels:\n  - the small one\n- Update the docs')).toEqual(['Fix the labels: - the small one', 'Update the docs'])
  expect(parseBriefLine('**Decision needed:** Ship it?\n   1. Now\n   2. Later')!.options).toEqual(['Now', 'Later'])
})

test('items on the heading line are kept when a list follows them', async () => {
  const text = '**Open:** Update the price list [do]; The paper size bug [file]\n\n- Tests pass\n- Docs built'
  expect(proposals(text)).toEqual([['Update the price list', 'do'], ['The paper size bug', 'file']])
  expect(withoutOpenLine(`Merged.\n\n${text}`)).toContain('- Tests pass')
  expect(proposals('**Open items:** Do: Update the price list\n- **File:** The paper size bug')).toEqual([['Update the price list', 'do'], ['The paper size bug', 'file']])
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

test('a number or "recommended" picks nothing where no choice was offered, as a decimal, or as a question', async () => {
  expect(replyKind('1. Why would we deploy now?', ['Go ahead'])).toBe('question')
  for (const t of ['1.5 hours, is that enough?', 'as recommended? What does it cost?', 'go with the recommended one?'])
    expect([t, replyKind(t, ['Now', 'Later'])]).toEqual([t, 'question'])
})

test('a question wrapped onto the next line keeps its options and footer', async () => {
  for (const q of ['**Decision needed:** Send a summary\nof low stock?', '**Decision needed:**\nSend a summary of low stock?'])
    expect(parseBriefLine(`${q}\n1. *(Recommended)* Yes\n2. No\n\n*prod, reversible · late · feature*`)).toMatchObject({ decision: 'Send a summary of low stock?', options: ['Yes', 'No'], recommendation: 'Yes', impact: 'prod' })
  expect(parseBriefLine('**Decision needed:** What name?\n*repo, reversible · early · design*')).toMatchObject({ decision: 'What name?', impact: 'repo' })
  // The old line keeps its own fields when a list follows it.
  expect(parseBriefLine('**Decision:** Ship it? · **Options:** Now; Later\n\n- Tests pass')!.options).toEqual(['Now', 'Later'])
})

test('"Decision needed" as prose with a later question leaves the later question as the card', async () => {
  expect(turnEndCardOf('**Decision needed:** The price list is updated but not live. Should I publish it?\n\n**Next:** the label printer. Should I start on it?')!.title).toBe('Should I start on it?')
})

test('only the proposal at the end of an item is taken off it', async () => {
  expect(proposals('**Open:** Explain what [do] means [do]')).toEqual([['Explain what [do] means', 'do']])
})

test('the forms the prompts show are the forms the hooks read', async () => {
  const brief = parseBriefLine(briefPrompt({ briefLinks: null } as any))!
  expect(brief.options).toEqual(['<option>', '<option>'])
  expect(brief.recommendation).toBe('<option>')
  expect(proposals(itemsPrompt.slice(0, itemsPrompt.indexOf('Start each')))).toEqual([['<item>', 'do']])
})

test('the items prompt asks for the work first, and says who starts an item', async () => {
  expect(itemsPrompt).toContain('before you end a turn, do the work that is yours to do')
  expect(itemsPrompt).toContain('nothing starts one but the user')
  expect(itemsPrompt).toContain('**Open items, waiting for your go-ahead:**')
  expect(itemsPrompt).toContain('**Open item, waiting for your go-ahead:** Do: <item>')
  // It no longer says the person has nothing to do: a proposal waits for them.
  expect(itemsPrompt).not.toContain('nothing needed from you')
})
