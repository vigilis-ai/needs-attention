# Scenarios: what a session leaves open, and who closes it

How an agent session and a person hand work back and forth, and what Needs Attention does in each case. It applies to any agent host; where Claude Code and Codex differ, it says so. Check a change to detection, to when a card closes, or to the end-of-turn prompt against every row.

Each scenario is played by the tests from invented conversations in `tests/samples/scenarios.mjs`, through the Claude Code hooks (`tests/scenarios.test.ts`) and the Codex hooks (`codex/scenarios.test.mjs`).

## Four kinds of open work

1. **A decision the session waits on.** It gets a card.
2. **A go-ahead between stages.** It gets a card, and continuing settles it. What is easily lost is the stages after the next one.
3. **Items listed along the way**: follow-ups, things not checked, smaller questions. The person often answers one and passes over the rest.
4. **Questions in a plan.** One that blocks writing or approving the plan is a decision (1). The plan carries the others.

## The scenarios

| | The person or the agent | What should happen | Status |
|---|---|---|---|
| S1 | Answers the decision | The card closes | Works |
| S2 | Asks a question back ("why?") | The card stays open. An answer later closes it; the same question asked again replaces it | Works |
| S3 | Moves on to something else | The decision stays open | Gap |
| S4 | Says yes to one stage of several | The card closes; the stages left stay listed | Gap |
| S5 | Answers the decision, not the items beside it | The card closes; the items stay listed | Gap |
| S6 | Answers part of a list ("1 yes, 3 skip") | Those close; the others stay listed | Gap |
| S7 | Background work ends on a different question first | Both cards stay open. A reply answers the newer; the agent is told of the older | Works |
| S8 | Clears, compacts or ends the session | Cards stay open; items stay listed | Gap |
| S9 | Has an item filed in a tracker or moved to another session | It closes with where it went | Works |
| S10 | Gets a plan with blocking and other questions | A card for the blocking one; the plan carries the others | Works |
| S11 | Answers a host's question dialog in part, or dismisses it | What was not answered stays open | No test yet |
| S12 | Answers from the pane while typing in the session | The pane's answer is delivered; nothing closes twice | Works |
| S13 | Types a terminal command or a path | Not a reply: the card stays open | Works |
| S14 | Sends the conversation to the background, or branches it, so it goes on under a new session id | Its cards and items go with it, or both sessions show them | Works |
| S15 | Answers a card, and Auto mode refuses what the session then tries | A notice on this machine sends them to the session; nothing asks for it again by card | Works |
| S16 | Says yes on a card in the terminal of the session that asked | The answer starts a turn that counts as theirs, so the push or other action can go ahead | Works (29 Dec 2026, a push to a test repo in Auto mode) |

A **Gap** has at least one sample showing what is missed today (`items` and `gap` in the samples). S3 works when the person moves on with a question. An instruction about something else still reads as an answer.

S14: a lane belongs to a session id, and the copy gets a lane of its own. The mod keeps the conversation's lane and session with the conversation, so the copy finds them when it starts and joins the open cards of the session it came from. Both sessions then show those cards, and an answer in either closes them. Claude Code does not say whether a copy was sent to the background or branched, so both are handled the same way. A resume inside a running process (`/resume`) is not covered yet.

Open items go to the copy, where the work goes on, and so does what the person typed, so a drop they asked for before the copy was made can still be checked. A wrap-up card goes with its items: once everything it still lists is in the copy, the card is the copy's alone. Its title names the copy, the copy sends it to the broker and takes its answer, and the session it left is off it. The original of a conversation sent to the background keeps running and keeps its lane, but can no longer reach a broker, so a card left with it showed an old list there and an answer given there was never collected. A card already answered stays with both until its answer arrives. One card for several ended sessions moves only when no other session still has an item on it. Each sync puts right a card that an older version left behind. Other cards a copy joins stay with both sessions, and the original sends them to the broker, as long as the original has a session. Once one closes, either session closes it at the broker.

The original of a conversation sent to the background has no session any more: the host refuses its calls, so it can neither reach a broker nor take an answer. It finds that out when a call is refused and refused again most of a minute later (one refusal alone is an ordinary failure), says so with each sync, leaves the broker alone but for one try every ten minutes, and does not offer to stand in for ended sessions. The store then hands every open card of that lane to the copy of its conversation, which is on it: the copy sends it, collects its answer, and the card closes on the copy's word alone. Before, an answer given at the broker was never collected, and one given from the pane reached the copy but left the card answered for good, waiting on the original. A card goes only to that conversation's own copy, never to another session that shares it; of several copies, to one that is running before one that has ended; and only on the process's own word: a lapsed lease, which every session has after the machine slept, moves nothing. If the original gets a session back it stops saying so and is itself again; what moved stays with the copy.

## Rules the cards follow

- **An answer closes one card**, the question the person was looking at. Older ones are set aside, and no later reply closes them by accident.
- **A question back closes nothing.**
- **A new question replaces a card only when it asks the same thing.** Otherwise it gets a card of its own.
- **The agent is told what is still unanswered** with the person's next message, so it can close what that message settled or the work has made moot, with a note.

When a rule cannot tell, the card stays open: an extra card costs a dismissal, a lost one costs the decision.

## When a yes on a card counts as approval

Claude Code lets a prompt submitted from the person's own press start a turn that counts as theirs (S16).

- **What counts.** Go ahead, an option or a Reply, given in the terminal pane of the session that asked. The message quotes the question as the card showed it and the person's answer, and says it covers nothing more. The card shows the question and long options in full, so nothing is agreed to unseen.
- **Production.** The yes counts there too. The card says it asks because the action reaches production, and the message carries that line. The agent marks it (impact prod); a go-ahead that only names production says "may". Shown live on 29 Dec 2026: a push to the `production` branch of a test repo, in Auto mode, with settings that said such a press counts. Settings that say card replies cannot approve production may still stop it.
- **What does not.** An answer from another session's pane, a desktop pane, a broker or a phone. It arrives as a message from this mod, as before, and a card that may need approval says to answer in the asking session. Defer, Done and Ack approve nothing and go the same way.
- **Mid-turn.** An answer that may approve an action waits for the running turn to end and then starts its own, because one slipped into a running turn could not count as the person's. That means any answer to a go-ahead or wrap-up card, to a decision marked as touching production or customers, or to a decision where the question, an option or the answer names an action such as push, merge or deploy. Any other answer reaches the running turn. This is a guess from the words: an approval it misses still arrives, as a message from the plugin.
- **What the approval is not.** The answer's turn asks the agent to do what the card asked and nothing more. The plugin does not tie later tool calls to that action; Auto mode and your permission rules still judge each one. **Push this commit** is the one that checks the exact command.
- **Once.** The store counts the answer as delivered when its turn starts. If Claude Code drops it, or its turn has not started after a minute of an idle session, the queue delivers it as an ordinary message.
- **Who decides.** Claude Code decides whether a person pressed, and Auto mode and the person's rules decide whether the action runs. An explicit rule can still refuse it.

## When Auto mode refuses

An answer that arrived as a message does not count as the person's approval, and an explicit rule can refuse even one that does. Answering a second card about the same action rarely changes that, so the mod stops asking by card and says where approval counts (S15).

- **When.** From the delivery of a card reply until the person next types in the session, a call Auto mode refuses gives one notice. That holds for any tool, and for subagents. The timing says when to tell them, never what they approved. A deferral does not count, and neither does an outage or a denial with no verdict.
- **What it does to other cards.** While a notice is open, a question about the refused action (it names the same work, or nothing else it could mean) is shown on the notice, whether a turn ends on it or the agent posts it. Any other question gets its own card, also when it asks to approve something, or asks for the same kind of action on another branch, repository or pull request. The match is on words, so it can be wrong either way. The session's open items wait for the notice to close before they go on a wrap-up card.
- **What it can do.** Copy. No queue can answer it, it never leaves this machine, and nothing in it submits, retries or approves.
- **Copy approval text** is offered when the whole action is one readable command or one named target and its own words state its effect. What Claude said of the call is marked as Claude's words, and never stands in for an effect: a command the mod cannot read an effect from gets the review prompt. A production flag is named, but it says where a command acts, not what it does, so it is not enough either. A push names its destination, and the text holds only while the commit and the remote address are the ones it gives. The same push refused again after either moved replaces the notice. A pull request merge has to state its repository, number and commit.
- **Copy review prompt** is offered for the rest: scripts, compound commands, agent launches, file changes, a connector call with content too long to show, a pull request merge that leaves out its repository, number or commit, and anything that may hold a credential, which is not shown at all.
- **When it closes.** When the person next types in the session, when the session ends, or when they dismiss it. If the session died without ending, its notice closes when its open items go on a wrap-up card.

Two limits. A reload of the mod forgets the last reply, so a refusal before the next one gives no notice. Items held for a session that has ended go on a wrap-up card later, as those of any ended session do.

## Closing blocks

A turn that leaves something open ends with one of two blocks. They share a shape, and the heading alone says what the session waits for: an answer it cannot go on without, or a go-ahead for work it will not start by itself:

```markdown
**Decision needed:** Send a daily summary of low stock?
1. (Recommended) Yes, by email to me
2. Yes, on the shop page
3. No, only when it runs out

*prod, reversible · late · feature*
```

```markdown
**Open items, waiting for your go-ahead:**
- **Do:** Update the price list
- **File:** The paper size bug
```

- **The recommended option is first**, so `1` picks it. `(1)`, `option 2` and `as recommended` are answers too; `1?` is a question back.
- **The shape follows the length.** One open item is a single line. Two to seven are a list, in the order Do, File, Drop. More than seven are joined, so none is lost.
- **Never a table.** A narrow terminal breaks one; a list item only wraps.
- **The heading does not say nothing is needed.** Before 1.11.1 it read "Open items, nothing needed from you", over items marked Do, and half an hour later the same items were a card awaiting the person. Each item is a proposal, and nothing starts one but the person (Open items, What goes on the list).
- The one-line forms before these (`**Decision:** … · **Options:** …`, `**Open:** a [do]; b`) and the heading before 1.11.1 are still read, for sessions already running. Any short words after "Open items," are read, so a heading that drifts still counts.

The prompts are in `store/tools.mjs`, the parser in `hooks/detect.ts`, the tests in `tests/closing.test.ts`.

## Open items (dogfooding)

Built, behind the profile switch `open_items` (off by default; turn it on in your own profile): getting on and off the list, the agent's turn (grooming step 1), the wrap-up card (step 2), the digest (step 3), and a count in the status line. Not built yet: tracing to sinks and brokers, and an item that becomes a card on its own; until then the agent publishes a card itself for an item that blocks work.

Items outnumber decisions, so a card each would bury the decisions. They would go in a list per session, kept in the same local store.

**Getting on the list.** The agent ends a turn with its open items in a fixed form; the hooks read it, as they read the decision block (Closing blocks, below).

**What goes on the list.** Work that waits for the person's go-ahead, not work the agent could have done. Before it ends a turn the agent does what is its to do: what was asked for, and whatever does not depend on a question it is asking. What is left is a proposal: Do (once they say so), File, or Drop. Nothing starts an item but the person, by saying so in the session or by accepting the wrap-up card, and the heading says so.

| | The turn ends with | Before 1.11.1 | Now |
|---|---|---|---|
| I1 | A step inside what was asked, that the agent could do now | Listed as Do; the agent stops; nothing happens | The agent does it; it is not listed |
| I2 | A next stage the person has not asked for | Listed under "nothing needed from you"; it waits for them all the same | Listed under "waiting for your go-ahead" |
| I3 | A decision, and steps that do not depend on it | The agent stops for the decision; the steps wait with it | The agent does those steps, then ends on the decision |
| I4 | A decision, and steps that follow from it | Listed as Do beside the decision | The same: the answer is the go-ahead for them |
| I5 | Something to file, or not worth doing | Listed as File or Drop | The same, and the heading is now true of it |
| I6 | Work that cannot be done in this turn (data not there yet, a wait) | Listed as Do | The same |
| I7 | The person says "go ahead" in the session | The items come back with the message; the agent does them | The same, and the prompt names it as one of the two ways |
| I8 | The person is away: the session goes quiet or ends | The wrap-up card; accepting starts a turn, or hands the items to the next session in the folder | The same |
| I9 | A session started before the update, or a heading that drifts | The old heading is read | Both headings are read |

Not chosen: items that start by themselves after the quiet half hour unless the person says no. It would make the old heading true, at the price of turns nobody asked for in every idle session, also one stopped on a decision still unanswered.

**Getting off it.** Every item ends in a named state: done, answered, filed (with its id), moved to another session, dropped by the person, or a duplicate of another item that stays open. Silence and session end never close one, and neither does the agent no longer naming it: the list the store keeps is the record, not the last closing block.

**Grooming.** Nobody should have to remember to look:

1. **The agent, each turn.** It gets the list back with the person's message, and marks what that message or its own work settled. The agent may mark an item done or filed. Only the person drops one. When they say so in chat, the agent passes it on with their exact words (`attention_item`, `dropped` with `quote`). The store checks that they typed those words in that session since the item was raised, and records the drop as the person's, given in chat. To check, it keeps what is typed while the session has open items, on this machine only, for at most a day. In Codex this needs the hooks trusted.

   An item is known from turn to turn by its words. The agent is asked to repeat an open item as written; reworded far enough, it is taken for a new one and the old one stays open with nobody naming it. The same happens when the agent finishes an item and writes its next block without it, never having marked it done: the person's count and their wrap-up card then carry work that is finished. Three things keep either from lasting. A block is the agent's own list of what is open, so an open item it leaves off is asked about at once (below). The store counts the turns that end without naming an open item, also turns with no block at all, and from the third the list given back marks it ("not listed at the end of your last 3 turns") and says what to do: list it again, mark it done or filed, or close it as a duplicate. And the agent may close an item as a `duplicate` of another open item of its session (`duplicate_of`), which stays open and takes what the person agreed to for the one that closes. It cannot close one against an item that is already settled, so no work leaves the list this way. The count closes nothing.

   **An item left off a block.** When a turn ends with a block and an open item of the session is not on it, the store hands that item to the host, once (`items-raise`, `left_out`), and the host asks the agent which it is: finished (done, or filed), the same work under other words (duplicate), or still open. Only the agent knows, and asking then, before the person looks, is what keeps the count and the card right. Claude Code starts a short turn with the question; Codex holds the turn open once. The reply is one line with no closing block, so the blocks the turn ended with stand, and that reply is not counted as a turn that went by without naming the items. Until the agent lists the item again or settles it, the list given back with each message marks it ("left off your last open items block"). Being left off closes nothing.

   | | The turn ends | Before 1.11.1 | Now |
   |---|---|---|---|
   | L1 | The agent finished an item and marked it done | It closes | The same |
   | L2 | It finished an item and wrote a block without it | Open; pointed out after three more turns, and only with a typed message. A session gone quiet first put it on the wrap-up card, where accepting agreed to do it again | Asked at once; marked done, it leaves the count and never reaches the card |
   | L3 | It reworded an item in its block | Two items; the old one pointed out after three turns | Asked at once; closed as a duplicate |
   | L4 | It left an item off that is still open | Pointed out after three turns | Asked once; marked in the list given back until it is listed again |
   | L5 | No block at all (a short answer) | Counted | The same, and nothing asked: no block is not a list |
   | L6 | On a decision, with a block that leaves an item off | As L2 | The decision's card is made first and stays open; the question follows it |
   | L7 | The question cannot be put (the lane is paused, the host drops it) | | Not put again; the item is marked with the next typed message |
   | L8 | The agent does not act on the question | | The item stays open and marked; after three turns the count says so as well |
   | L9 | An answer to a card arrives as a Codex turn ends | The answer holds the turn open | The question goes in with the answer, and does not ask for a one-line reply: the answer is the work |
   | L11 | A message the person had queued runs before the question's turn | | That turn is counted as any other; the question's turn is the one that ends once the question is in the conversation |
   | L10 | Another session's items, or agreed ones taken over from an ended session | Not counted against this session's blocks | The same: only the session's own items are asked about |

   What it costs: one short turn the person did not ask for, when a block leaves something off, and a line under the closing block in the terminal. Not chosen: closing an item the agent stops naming (silence would then lose work), and marking such items on the wrap-up card for the person to sort out (the person cannot know either).
2. **The person, when a session wraps up or goes quiet.** One card for the whole list, never one per item: "4 open items left in web", with the agent's proposal for each (do now, file, drop). One press accepts them all. The agent starts each item with its proposal (Do, File, Drop), so the card needs no extra turn. The card comes when the session ends, or when its items have gone 30 minutes without anything typed and it is not mid-turn. Any running session checks, so a Codex session, or one that crashed, is covered too.
3. **A digest across sessions.** Items whose session is gone come back as one card per folder, oldest first. Until then the pane and the status line show only a count.

**When its items are settled first.** The card follows its items, in the same step that settles them. While some are open it lists only those, with the right count. When the last one is settled it closes by itself, whoever settled it, for every session on it, deferred or not, and with `open_items` since switched off. Its state is `resolved` and each session's outcome `settled`, with a note of how they ended ("its items were settled: 3 done, 1 filed, 2 duplicate"). The ledger, which takes a fixed set of outcomes, gets `withdrawn` with the attr `closed_by: items-settled`. `attention_item` answers with what became of the card (closed, or how many items it still waits on) and how many items the session has open, so an agent does not report that nothing is open while a card waits. Each sync also puts right a card that no longer matches its items, as one left by a session still running an older version.

| Order of events | What happens |
|---|---|
| The person answers, then the agent settles an item | The answer stands and is delivered; it closes the card |
| Items are settled, then the person answers the longer list they saw | The answer applies to the items still open, and says which were already settled. `rev` does not change when a list only shrinks, so the answer is not refused |
| The last item is settled, then the person answers | Refused, saying why. A reply being written keeps its card for up to five minutes, and its words are shown back |
| The agent changes a proposal while the card waits | Accepting applies the proposal the card showed |
| An item is settled, then raised again | A new item, which goes on a new card; the closed card stays closed |
| The agent closes the card's last item as a duplicate of one not on it | The card closes; the item kept comes on a card of its own after the quiet half hour |
| The conversation is copied while the card waits | The card goes to the copy with its items (S14) |

**Answering the card.** "Accept the proposals" drops the items proposed for dropping, and marks the rest agreed. "Keep them all open" changes nothing. A reply settles items one by one: `drop it-1a2b3c, done it-4d5e6f, file it-7a8b9c`. A live session gets the answer and does the agreed items: the answer names each one it has the go-ahead for (do it, or file it) and says to start in that turn, and names what stays open without one. Before 1.11.1 the answer said the agreed items would come back with the person's next message, since the session's list is given back only with a message they type; the turn the answer started had nothing to go on, and the work waited for them to type. The list is read when the answer is delivered, so an item settled meanwhile is not on it. Only what this answer agreed to is a go-ahead (`items.agreed_on`): an item agreed to on an earlier card and listed again is named apart, so keeping a card open starts nothing. An answer that agrees to nothing ("Keep them all open", or drops alone) says there is nothing to start. Agreed items of a session that has ended go to the next session in that folder. Items a reply passes over stay on the list and come back on a card after another quiet half hour. An item already on a card otherwise goes on a new one only once a later turn has touched it, or, when the person kept it open and nothing has touched it since, after a week.

An item that blocks work, or carries a date or a risk to customers, becomes a decision card straight away.

**Tracing.** An item is traced through the same three places as a card, so a team can see what never got resolved and how long the rest took:

| Place | For a card today | For an item, a wrap-up card and a digest |
|---|---|---|
| `world/` | Names the kinds of work a card links to | The same links, read the same way. An item takes its session's links when it names none. A digest carries the links of every item in it, and a filed item links to what it was filed as |
| `sinks/` | One record per card, sent again as it changes | One record per item, under its own id, sent again as it changes. A wrap-up or digest is a card with its own record; each item names the last one that raised it, so nothing is counted twice |
| `edges/` | Carries cards to a broker, and answers back | Carries the wrap-up and digest cards, so they can be answered from anywhere, also after their session has ended when the broker takes that (`edges/README.md`). Single items stay on the machine, as counts |

An item's record holds labels, ids and times, never its words:

- **Times:** raised, first shown to the person, settled.
- **How it ended:** done, answered, filed, moved, dropped or duplicate (with the item it repeated); or still open.
- **Who settled it:** the agent or the person, and where (session, wrap-up, digest).
- **How it traveled:** how many turns it was carried, how often it was raised again, and how many turns in a row ended without naming it.

That answers: what is still open and for how long, by repo, domain or linked work; how long items take to be seen, and then settled; how many the agent cleared without a person; how many only the digest caught, which measures what the earlier steps miss.

Cards need two additions for the same questions. A replaced card is recorded as withdrawn, the same as one nobody needed, so the record should say which. (A wrap-up card closed because its items were settled already says so.) One set aside should say so while it waits.

A sink or broker that does not know items must keep working: items are sent only to one that declares it takes them.

## Hosts

| | Claude Code | Codex |
|---|---|---|
| End of a turn, and what the person types | Hooks see both | Hooks see both, once trusted |
| Question dialog | `AskUserQuestion`: tool hooks see the question. What they see of a partial or dismissed answer is not documented | `request_user_input`: not confirmed that hooks see it |
| Plan approval | `ExitPlanMode`: tool hooks see the plan and its file | Not confirmed |
| Reaching an idle session | The mod can start a turn | An answer waits for the next turn |

## Adding a scenario

Add the row here and a sample with invented text. Keep the shape of what happened (who spoke, what was listed, what was passed over) and change everything else: the product, the names, the numbers. A test refuses samples that hold an email, a link, a ticket id or a home folder path. It cannot recognize a customer or a product name, so read a sample for those before you commit it.
