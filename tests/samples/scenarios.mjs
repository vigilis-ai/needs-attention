// Invented conversations, one or more per scenario in docs/scenarios.md, played through the Claude
// Code hooks (tests/scenarios.test.ts) and the Codex hooks with the real store
// (codex/scenarios.test.mjs). Written from the shape of real sessions, never from their text.
//
// steps   ['agent', text]          a turn ends on this reply
//         ['you', text]            the person types this in the session
//         ['pane', title, text]    the person answers that card from the pane
//         ['clear']                /clear
// open    the titles of the cards open at the end, oldest first
// told    titles the agent is told are still unanswered, with the last thing typed
// items   what else a person would want still tracked at the end. No card carries it, and nothing
//         tracks it yet: gap says what is missing. Building the open items list (docs/scenarios.md)
//         turns these into checks.
// not     hosts the scenario does not run on, with why
export default [
  { id: 'S1', name: 'the decision is answered', steps: [
    ['agent', 'The importer test is fixed.\n\nShould I merge the importer branch?'],
    ['you', 'yes merge it'],
  ], open: [] },
  { id: 'S1', name: 'an answer with a question in it is still an answer', steps: [
    ['agent', 'The importer test is fixed.\n\nShould I merge the importer branch?'],
    ['you', 'yes, but why did it take so long?'],
  ], open: [] },
  { id: 'S1', name: 'naming an option as a question is an answer', steps: [
    ['agent', 'Both caches work.\n\n**Decision:** Where should thumbnails be cached? · **Options:** In memory; On disk · **Recommend:** On disk · **Impact:** repo, reversible · **Stage:** mid · **Type:** feature'],
    ['you', 'can we go with on disk?'],
  ], open: [] },
  { id: 'S2', name: 'a question back leaves the decision open', steps: [
    ['agent', 'The nightly export is slow.\n\nShould I move the nightly export to the queue worker?'],
    ['you', 'why is it slow?'],
  ], open: ['Should I move the nightly export to the queue worker?'] },
  { id: 'S2', name: 'a question back that repeats "go ahead"', steps: [
    ['agent', 'The nightly export is slow.\n\nShould I move the nightly export to the queue worker?'],
    ['you', 'what happens to running exports if you go ahead?'],
  ], open: ['Should I move the nightly export to the queue worker?'] },
  { id: 'S2', name: 'an acknowledgement, then a question back', steps: [
    ['agent', 'The nightly export is slow.\n\nShould I move the nightly export to the queue worker?'],
    ['you', 'ok, why is it slow?'],
  ], open: ['Should I move the nightly export to the queue worker?'] },
  { id: 'S2', name: 'a short question with no question mark', steps: [
    ['agent', 'Two exports are slow.\n\nShould I move one of them to the queue worker?'],
    ['you', 'which one'],
  ], open: ['Should I move one of them to the queue worker?'] },
  { id: 'S2', name: 'please explain', steps: [
    ['agent', 'The nightly export is slow.\n\nShould I move the nightly export to the queue worker?'],
    ['you', 'please explain the queue worker'],
  ], open: ['Should I move the nightly export to the queue worker?'] },
  { id: 'S2', name: 'a remark, then a question back', steps: [
    ['agent', 'The nightly export is slow.\n\nShould I move the nightly export to the queue worker?'],
    ['you', 'It was fast last month. What changed?'],
  ], open: ['Should I move the nightly export to the queue worker?'] },
  { id: 'S2', name: 'explained without asking again, then answered', steps: [
    ['agent', 'The nightly export is slow.\n\nShould I move the nightly export to the queue worker?'],
    ['you', 'what does the queue worker do'],
    ['agent', 'It runs long jobs outside the web process, so an export no longer blocks page loads.'],
    ['you', 'ok do it'],
  ], open: [] },
  { id: 'S2', name: 'the same question asked again replaces its card', steps: [
    ['agent', 'The nightly export is slow.\n\nShould I move the nightly export to the queue worker?'],
    ['you', 'why is it slow?'],
    ['agent', 'It builds the whole file in memory.\n\nDo you want the nightly export moved to the queue worker now?'],
  ], open: ['Do you want the nightly export moved to the queue worker now?'] },
  { id: 'S3', name: 'the person moves on with a question; both decisions stay', steps: [
    ['agent', 'The recipe pages load twice as fast.\n\nShould I publish the recipe pages?'],
    ['you', 'can you check the search page for the same problem?'],
    ['agent', 'The search page had it too, and it is fixed.\n\nShould I add a speed test for search results?'],
  ], open: ['Should I publish the recipe pages?', 'Should I add a speed test for search results?'] },
  { id: 'S3', name: 'the person moves on with an instruction; the card closes unanswered', steps: [
    ['agent', 'The recipe pages load twice as fast.\n\nShould I publish the recipe pages?'],
    ['you', 'look at the search page next.'],
  ], open: [], items: ['Publish the recipe pages'], gap: 'an instruction about something else reads as an answer' },
  { id: 'S4', name: 'yes to one stage of several', steps: [
    ['agent', 'Stage 2 of 4 is done: the new table is filled.\n\nShould I start stage 3, switching reads to the new table?'],
    ['you', 'yes'],
  ], open: [], items: ['Stage 4 of 4'], gap: 'the stages left after the next one are not tracked' },
  { id: 'S5', name: 'one decision answered, three open items beside it', steps: [
    ['agent', 'The label printer works.\n\nStill open:\n\n- The paper size is fixed at A6.\n- Nobody has tried it on a real printer.\n- The old print page still exists.\n\n**Decision:** Release the label printer to the shop? · **Options:** Release; Wait · **Recommend:** Release · **Impact:** customer, reversible · **Stage:** late · **Type:** feature'],
    ['you', 'release'],
  ], open: [], items: ['The paper size is fixed at A6', 'Try it on a real printer', 'Remove the old print page'], gap: 'the card carries the decision only' },
  { id: 'S6', name: 'a numbered list answered in part', steps: [
    ['agent', 'The signup form is ready for review.\n\nFour things need your yes:\n\n1. Shorten the welcome email.\n2. Drop the phone field.\n3. Ask for a birthday.\n4. Turn on the captcha.'],
    ['you', '1 yes, 3 skip'],
  ], open: [], items: ['Drop the phone field', 'Turn on the captcha'], gap: 'a reply to part of a list closes the whole card' },
  { id: 'S7', name: 'background work ends on a different question', steps: [
    ['agent', 'The old photo folder holds 4 GB.\n\nShould I delete the old photo folder?'],
    ['agent', 'The background link check finished with two broken links.\n\nShould I fix the broken footer links?'],
  ], open: ['Should I delete the old photo folder?', 'Should I fix the broken footer links?'] },
  { id: 'S7', name: 'a yes answers the newest; the agent is told of the older one', steps: [
    ['agent', 'The old photo folder holds 4 GB.\n\nShould I delete the old photo folder?'],
    ['agent', 'The background link check finished with two broken links.\n\nShould I fix the broken footer links?'],
    ['you', 'yes'],
  ], open: ['Should I delete the old photo folder?'], told: ['Should I delete the old photo folder?'] },
  { id: 'S7', name: 'a later reply never closes a question already answered past', steps: [
    ['agent', 'The old photo folder holds 4 GB.\n\nShould I delete the old photo folder?'],
    ['agent', 'The background link check finished with two broken links.\n\nShould I fix the broken footer links?'],
    ['you', 'yes'],
    ['agent', 'Both footer links are fixed.'],
    ['you', 'ok thanks. now tidy the header'],
  ], open: ['Should I delete the old photo folder?'], told: ['Should I delete the old photo folder?'] },
  { id: 'S7', name: 'a short question is not replaced by one about something else', steps: [
    ['agent', 'The importer tests pass.\n\nShould I merge?'],
    ['agent', 'The background link check finished.\n\nShould I fix the broken footer links?'],
  ], open: ['Should I merge?', 'Should I fix the broken footer links?'] },
  { id: 'S7', name: 'the newer is answered from the pane; a later reply leaves the older', steps: [
    ['agent', 'The old photo folder holds 4 GB.\n\nShould I delete the old photo folder?'],
    ['agent', 'The background link check finished.\n\nShould I fix the broken footer links?'],
    ['pane', 'Should I fix the broken footer links?', 'Go ahead'],
    ['you', 'now tidy the header.'],
  ], open: ['Should I delete the old photo folder?'], told: ['Should I delete the old photo folder?'], not: { claude: 'the test double has no pane; store/turn-end.test.mjs covers it' } },
  { id: 'S7', name: 'two questions that share a verb and a noun', steps: [
    ['agent', 'The old photo folder holds 4 GB.\n\nShould I delete the old photo folder?'],
    ['agent', 'The old backup folder holds 9 GB.\n\nShould I delete the old backup folder?'],
  ], open: ['Should I delete the old photo folder?', 'Should I delete the old backup folder?'] },
  { id: 'S8', name: '/clear leaves the card open', steps: [
    ['agent', 'Not done yet:\n\n- The French text is missing.\n\nShould I order the French translation?'],
    ['clear'],
  ], open: ['Should I order the French translation?'], items: ['The French text is missing'], gap: 'items in the last reply go with the conversation' },
  { id: 'S9', name: 'an item is filed elsewhere', steps: [
    ['agent', 'The map view is done.\n\nStill open:\n\n- The map has no keyboard controls.\n\nShould I file the keyboard controls as a ticket?'],
    ['you', 'yes file it'],
    ['agent', 'Filed as ticket 12.'],
  ], open: [] },
  { id: 'S10', name: 'a plan with a blocking question and others it can carry', steps: [
    ['agent', 'The plan is in plans/search.md, with two open questions it can carry: the result count and the empty page.\n\nShould search cover archived recipes? The plan depends on it.'],
  ], open: ['Should search cover archived recipes?'] },
  { id: 'S12', name: 'answered from the pane while typing in the session', steps: [
    ['agent', 'The draft is ready.\n\nShould I send the newsletter draft?'],
    ['pane', 'Should I send the newsletter draft?', 'Send it Monday'],
    ['you', 'fix the typo in the header first.'],
  ], open: [], not: { claude: 'the test double has no pane; tests/delivery.test.ts covers the delivery' } },
  { id: 'S13', name: 'a terminal command or a path is not a reply', steps: [
    ['agent', 'The build passed.\n\nShould I tag the release?'],
    ['you', 'git status'],
  ], open: ['Should I tag the release?'] },
  { id: 'S14', name: 'the conversation goes on under a new session id', steps: [
    ['agent', 'The old photo folder holds 4 GB.\n\nShould I delete the old photo folder?'],
    ['copy'],
    ['you', 'yes'],
  ], open: [], not: { claude: 'tests/carry.test.ts plays the copy', codex: 'Codex does not copy a thread; store/turn-end.test.mjs covers the store' } },
  { id: 'S15', name: 'Auto mode refuses what a card reply asked for', steps: [
    ['agent', 'The fix is committed.\n\nShould I push it to main?'],
    ['pane', 'Should I push it to main?', 'Yes, push it'],
    ['agent', 'Auto mode blocked the push.\n\nDo you approve the push to main?'],
  ], open: [], not: { claude: 'tests/refusal-loop.test.ts plays the refusal', codex: 'Codex has no Auto mode; store/refusal.test.mjs covers the store' } },
  { id: 'S16', name: 'a yes in the session that asked counts as the person', steps: [
    ['agent', 'The recipe index is committed.\n\nShould I push it to main?'],
    ['pane', 'Should I push it to main?', 'Yes, push it'],
  ], open: [], not: { claude: 'the test double has no pane; tests/answer-here.test.ts plays the press', codex: 'Codex has no Auto mode; store/answer-here.test.mjs covers the store' } },
]
