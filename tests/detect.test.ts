import { expect, test } from 'claude-code/testing'
import { domainOf, missedCardOf, notAReply, offerOf, subcommandOf, turnEndCardOf, workLinksFromConversation, workLinksOf } from '../hooks/detect.ts'

test('an offer without a "?" is a go-ahead card titled by the offer', async () => {
  for (const [text, title] of [
    ['Nothing to fix.\n\nI edited no files. If you want, I can look into the iOS exits separately. They are unrelated.', 'If you want, I can look into the iOS exits separately.'],
    ['Done. I can open an issue for that if you\'d like.', "I can open an issue for that if you'd like."],
    ['Say the word and I\'ll commit and push.', "Say the word and I'll commit and push."],
    ['I haven\'t pushed; say if you want me to.', "I haven't pushed; say if you want me to."],
  ]) {
    const c = turnEndCardOf(text)
    expect(c?.title).toBe(title)
    expect(c?.goAhead).toBe(true)
  }
})

test('an instruction to the person, or a statement of what was done, is not an offer', async () => {
  expect(offerOf('Delete it from the dev reports page if you want dev clean.')).toBe(null)
  expect(turnEndCardOf('I can see the deploy finished. Everything passed.')).toBe(null)
  expect(turnEndCardOf('Pushed to main; CI is green.')).toBe(null)
})

test('a version number or file name does not cut a question short', async () => {
  expect(turnEndCardOf('Built and tested.\n\nShould I release it as 2.15.3?')?.title).toBe('Should I release it as 2.15.3?')
  expect(turnEndCardOf('Want me to stage and commit just the bulk-update.ts fix now?')?.title).toBe('Want me to stage and commit just the bulk-update.ts fix now?')
  expect(turnEndCardOf('It could say: "This one is private." Want me to make that change?')?.title).toBe('Want me to make that change?')
})

test('/needs-attention missed titles the card by the offer, not the sentence after it', async () => {
  const c = missedCardOf('Report is closed.\n\nI edited no files and have nothing to commit. If you want, I can check the iOS exits. They\'re unrelated to this.')
  expect(c?.title).toBe('If you want, I can check the iOS exits.')
  const plain = missedCardOf('The build is waiting on the signing key. Rotate it in the console before Friday.')
  expect(plain?.title).toBe('Rotate it in the console before Friday.')
})

test('a closing list of what is left for the person is a card titled by its lead and first item', async () => {
  const text = 'Everything is pushed.\n\n**Still open:**\n- Moving the requirement into this week\'s cycle was blocked by the permission check.\n- The old stash is safe to drop.'
  const c = turnEndCardOf(text)
  expect(c?.title).toBe("Still open: Moving the requirement into this week's cycle was blocked by the permission check.")
  expect(c?.goAhead).toBe(false)
  expect(turnEndCardOf('Done.\n\nTwo steps need your yes:\n\n- Promote to prod.\n- Post the note.')?.goAhead).toBe(true)
  expect(turnEndCardOf('Done.\n\nTwo things to know:\n- The build took 9 minutes.\n- Lint passed.')).toBe(null)
  expect(turnEndCardOf('Still running:\n- the e2e suite')).toBe(null)
})

test('an ask a paragraph or two above a closing caveat list still raises a card', async () => {
  const c = turnEndCardOf('Fixed and pushed. The report only gets it next release; tell me if you want it.\n\n**Not covered by this fix:**\n- The daily scan still fails in another repo.')
  expect(c?.title).toBe('Not covered by this fix: The daily scan still fails in another repo.')
  const d = turnEndCardOf('Done.\n\nWant me to run that dry run now?\n\nIt is dev-only and reversible.')
  expect(d?.title).toBe('Want me to run that dry run now?')
  expect(d?.goAhead).toBe(true)
  expect(turnEndCardOf('Can the service receive mail for a verified domain?\n\nThat is the open research question; I am reading the docs next.')).toBe(null)
})

test('suggestions offered as a closing list, and a turn that stopped mid-step, raise a card', async () => {
  expect(turnEndCardOf('Released.\n\nTwo small CLI fixes I\'d suggest:\n- A --quiet flag.\n- Field-name aliases.')?.title).toBe("Two small CLI fixes I'd suggest: A --quiet flag.")
  const s = turnEndCardOf('The domain is half set up; I will gate on a deliverability check.\n\nWriting the final plan.')
  expect(s?.title).toBe('Stopped at: Writing the final plan.')
  expect(turnEndCardOf('Pushed.\n\nWaiting on the verification run.')).toBe(null)
  expect(turnEndCardOf('Done.\n\nNothing committed this turn.')).toBe(null)
})

test('a shell line or a lone path is not a reply; words are', async () => {
  for (const t of ['claude --resume abc', '! npm test', 'cd /tmp', 'git status', '/Users/me/shot.png', '~/x.png', 'https://example.com/a'])
    expect(notAReply(t)).toBe(true)
  for (const t of ['yes', 'Both', 'claude should do it', 'open the PR', 'code it up', 'git it done\nand push', 'do the #57 comment only', ''])
    expect(notAReply(t)).toBe(false)
})

test('subcommands resolve their near-misses and flag unknown words', async () => {
  expect(subcommandOf('missing')).toEqual({ name: 'missed' })
  expect(subcommandOf('Missed')).toEqual({ name: 'missed' })
  expect(subcommandOf('reviews')).toEqual({ name: 'review' })
  expect(subcommandOf(undefined)).toEqual({ name: null })
  expect(subcommandOf('foo')).toEqual({ name: null, unknown: 'foo' })
})
