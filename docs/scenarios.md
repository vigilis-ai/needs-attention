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

## Closing blocks

A turn that leaves something open ends with one of two blocks. They share a shape, so the heading alone says whether the person is needed:

```markdown
**Decision needed:** Send a daily summary of low stock?
1. (Recommended) Yes, by email to me
2. Yes, on the shop page
3. No, only when it runs out

*prod, reversible · late · feature*
```

```markdown
**Open items, nothing needed from you:**
- **Do:** Update the price list
- **File:** The paper size bug
```

- **The recommended option is first**, so `1` picks it. `(1)`, `option 2` and `as recommended` are answers too; `1?` is a question back.
- **The shape follows the length.** One open item is a single line. Two to seven are a list, in the order Do, File, Drop. More than seven are joined, so none is lost.
- **Never a table.** A narrow terminal breaks one; a list item only wraps.
- The one-line forms before these (`**Decision:** … · **Options:** …`, `**Open:** a [do]; b`) are still read, for sessions already running.

The prompts are in `store/tools.mjs`, the parser in `hooks/detect.ts`, the tests in `tests/closing.test.ts`.

## Open items (dogfooding)

Built, behind the profile switch `open_items` (off by default; turn it on in your own profile): getting on and off the list, the agent's turn (grooming step 1), the wrap-up card (step 2), the digest (step 3), and a count in the status line. Not built yet: tracing to sinks and brokers, and an item that becomes a card on its own; until then the agent publishes a card itself for an item that blocks work.

Items outnumber decisions, so a card each would bury the decisions. They would go in a list per session, kept in the same local store.

**Getting on the list.** The agent ends a turn with its open items in a fixed form; the hooks read it, as they read the decision block (Closing blocks, below).

**Getting off it.** Every item ends in a named state: done, answered, filed (with its id), moved to another session, dropped by the person, or a duplicate of another item that stays open. Silence and session end never close one, and neither does the agent no longer naming it: the list the store keeps is the record, not the last closing block.

**Grooming.** Nobody should have to remember to look:

1. **The agent, each turn.** It gets the list back with the person's message, and marks what that message or its own work settled. The agent may mark an item done or filed. Only the person drops one. When they say so in chat, the agent passes it on with their exact words (`attention_item`, `dropped` with `quote`). The store checks that they typed those words in that session since the item was raised, and records the drop as the person's, given in chat. To check, it keeps what is typed while the session has open items, on this machine only, for at most a day. In Codex this needs the hooks trusted.

   An item is known from turn to turn by its words. The agent is asked to repeat an open item as written; reworded far enough, it is taken for a new one and the old one stays open with nobody naming it. Two things keep that from lasting. The store counts the turns that end without naming an open item, also turns with no block at all, and from the third the list given back marks it ("not listed at the end of your last 3 turns") and says what to do: list it again, mark it done or filed, or close it as a duplicate. And the agent may close an item as a `duplicate` of another open item of its session (`duplicate_of`), which stays open and takes what the person agreed to for the one that closes. It cannot close one against an item that is already settled, so no work leaves the list this way. The count closes nothing.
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

**Answering the card.** "Accept the proposals" drops the items proposed for dropping, and marks the rest agreed. "Keep them all open" changes nothing. A reply settles items one by one: `drop it-1a2b3c, done it-4d5e6f, file it-7a8b9c`. A live session gets the answer and does the agreed items; agreed items of a session that has ended go to the next session in that folder. Items a reply passes over stay on the list and come back on a card after another quiet half hour. An item already on a card otherwise goes on a new one only once a later turn has touched it, or, when the person kept it open and nothing has touched it since, after a week.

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
