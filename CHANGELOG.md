# Changelog

## 1.12.0 — 2026-12-30

Saying yes on a card can now clear a push or another action Auto mode checks. Answer in the terminal
of the session that asked (Go ahead, an option or a Reply) and the answer starts a turn that Claude
Code counts as yours. Before, every answer arrived as a message from the plugin, which Auto mode may
not take as your word. Mid-turn, an answer that may approve an action waits for the running turn to
end; any other still reaches that turn. Answers from another session, a broker or a phone still
arrive as messages, and a card that may need approval says where to answer. Your explicit rules still
apply. A card that asks because the action reaches production says so. The pane also shows long options in full
(`docs/scenarios.md`, When a yes on a card counts as approval).

When Auto mode still refuses an action after you answered a card, a notice now says so and sends you to the
session. An answer that came as a message cannot clear that refusal, but the session's next question used to become
another card, and answering it led to the same refusal. A question that names the refused action is now
shown on the notice instead; other questions still get their own card, also when they ask for the same kind of action on another branch, repository or pull request. The notice has two buttons, and both only copy: approval text for one exact
action whose own words state its effect (or a prompt to review anything else), and the command that resumes the session
(`docs/scenarios.md`, When Auto mode refuses). The notice is covered by tests, but has not yet been seen with a
refusal in everyday use. It never approves or runs anything.

When the queue cannot be read, the tools, the pane and `/needs-attention doctor` now give the real
reason. Before, the agent was told that another live session held the lane, and the doctor called the
queue fine. The usual cause is a terminal on a Node older than 22.13: the message names the version found.

## 1.11.1 — 2026-12-28

The open items block no longer says nothing is needed from you. Its heading was "Open items, nothing
needed from you", over items marked Do, and half an hour later the same items were a card awaiting
you: nothing starts an item but you, so the session sat until you noticed. The heading is now "Open
items, waiting for your go-ahead", and the agent is told that you give it by saying so in the
session or by accepting the wrap-up card.

The agent is also asked to do its own work before it lists anything: what you asked for, and
whatever does not depend on a question it ends the turn on. An open item is for work that waits for
you (a next stage you have not asked for, a follow-up, something to file), not a way to stop early.

The heading before this one is still read, for sessions already running, and so are any short words
after "Open items," (`docs/scenarios.md`, What goes on the list).

An item the agent finished, but never marked done, no longer reaches you as open. When a turn ends
with an open items block that leaves an open item off it, the agent is asked about that item at once:
finished, the same work under other words, or still open. Before, it was pointed out only after three
more turns, and only with a message you typed, so a session that went quiet first put finished work
on its wrap-up card, where accepting agreed to do it again. Claude Code starts a short turn with the
question; Codex holds the turn open once. The blocks the turn ended with stand, and a decision it
ended on keeps its card. Each item is asked about once; after that the list the agent gets back with
your messages marks it until it is listed again or settled. Nothing closes by being left off. The
agent is also asked to settle what it finished before it writes the block.

Accepting a wrap-up card starts the work in a session that is still running. The answer now names
each item it has the go-ahead for, and says to start in that turn. Before, it told the agent that the
agreed items would come back with your next message, so the turn the answer started did nothing and
the work waited until you typed. An answer that agrees to nothing says there is nothing to start,
also when the card lists an item you agreed to on an earlier one.

The store gains two columns for this (`items.left_out` and `items.agreed_on`, schema 7). Sessions
still on an older version share the store as before and ignore them.
## 1.11.0 — 2026-12-25

Claude Code can request a push review from Needs Attention. The card shows the repository,
remote, branch and exact commit. Choose **Push this commit** in the requesting terminal to
approve that push with Claude Code's native consent and tool permissions. The card shows
whether the push completed or needs a new review.

## 1.10.0 — 2026-12-24

With automatic cards enabled, a clear AWS credential failure raises a refresh card when the
command returns, even if a shell pipeline reports success. If a script reports a credential
failure and the affected credentials are unclear, the agent is prompted to publish before doing
other work. After you choose Done, the running session gets your answer and checks its AWS identity.

Codex can receive an answer after any supported tool call, including a file edit or an MCP call.

## 1.9.1 — 2026-12-24

A conversation sent to the background takes its open cards with it. The original process keeps
running without a session: it could neither reach a broker nor take an answer, yet the cards stayed
with it. An answer given at the broker was never collected, and one given from the pane reached the
copy but left the card showing as answered for good. Now the original notices when the host refuses
its calls twice, most of a minute apart, says so, and its open cards go to the copy, which sends
them, collects their answers and closes them. It also stops calling the broker every minute (one try
every ten minutes, in case it has a session again) and no longer offers to stand in for ended
sessions. `/needs-attention doctor` says when a process is in this state. Nothing moves on a lapsed
lease alone, as after the machine slept, and a card several sessions share goes only to that
conversation's own copy.

A broker should expect an ask's `lane` and `sessionId` to change in an update (`edges/README.md`).

Reply puts the keyboard in the reply field. Pressed with a click or `r` while the pane already had
the keyboard, it opened the field and left the keys on the Reply button. When the keyboard cannot
move there (text in the prompt, a dialog), the pane now says how to reach the field in place of
"Type the reply".

## 1.9.0 — 2026-12-23

Wrap-up cards of sessions that have ended can be answered through a broker. One running session at a
time sends them and collects their answers, about once a minute; before, only the session that raised
a card did, so one raised as its session ended was never sent, and an answer to one waited for a
resume. A broker opts in with `standIn: true` in its edge (`edges/README.md`); others see no change.

A wrap-up card goes with its items when a conversation is sent to the background or branched. The
copy sends it to the broker and takes its answer, and its title names the copy. Before, the card stayed
with the original session, which after being sent to the background can no longer reach a broker: the
broker kept showing an old list, with items already settled, and an answer given there was never
collected. Cards left this way are put right at the next sync. A card both sessions were on is closed
at the broker by the copy as well once it closes, so it no longer stays open there until the original
exits. What you typed goes to the copy too, so a drop you asked for before the copy was made still
counts.

An item the agent stops listing no longer stays open unnoticed. An item is known by its words, so one
the agent rewords becomes a second item and the first stays open. Now the agent is asked to repeat an
open item as written; one that three turns in a row end without is pointed out to it in the list it
gets back; and it can close an item as a `duplicate` of another open item (`attention_item` with
`duplicate_of`), which stays open and keeps what you agreed to. Nothing is closed by the count, and
only you drop an item.

## 1.8.0 — 2026-12-23

A wrap-up card follows its items. When the last one is settled the card closes by itself, recorded as
closed because its items were settled; until then it lists only what is still open. Before, it stayed
"AWAITING YOU" with the old list. Cards already stuck this way are put right at the next sync.
`attention_item` now says what became of the card and how many items are still open.

You can drop an item by telling the agent. It passes on your exact words, which are checked against
what you typed in that session, and the drop is recorded as yours. For that check, what you type while
a session has open items is kept on this machine for up to a day.

Also fixed:

- Replies to a wrap-up card such as "keep it-1, drop it-2", "accept all but it-3" and "don't drop it-3"
  are read as written.
- Accepting a wrap-up card applies the proposals it showed, not ones the agent changed since.
- Items a reply passes over come back on a card. Items you kept open come back after a week if nothing
  has touched them.
- A deferred wrap-up card whose sessions have ended can be dismissed.
- A reply you are writing is no longer lost when its card closes meanwhile.
- A broker that requires a marker accepts wrap-up cards. One card a broker refuses no longer holds back
  the session's others, and a card that closes after its session ended is closed at the broker too.

## 1.7.0 — 2026-12-22

The end of a turn is easier to read. A question now ends with **Decision needed** and numbered
options, the recommended one first, and open items are a list with one per line (a single item stays
on one line) instead of everything on one line. Replying `1`, `(1)`, `option 2` or `as recommended`
in the session counts as an answer even when the rest of the reply asks something. The one-line forms
are still read.

## 1.6.0 — 2026-12-21

Open items, to try out, behind a new profile switch `open_items` (off by default; turn it on in
your own profile): work a turn leaves open that is not a question (a next step, a follow-up,
something to file) is kept in a list per session instead of a card. The agent names it in an
`**Open:**` line with what it proposes (do, file or drop), gets the list back with each message you
type, and marks items done or filed with a new tool, `attention_item`, offered only where the switch
is on. Only you drop one. When the session ends, or its items have gone 30 minutes without anything
typed, one wrap-up card lists them with the proposals; one press accepts them, or a reply settles
them one by one. Items of sessions already gone come back as one card per folder. The status line
counts them, and other cards are unchanged.

## 1.5.1 — 2026-12-20

The pane shows the cards of a queue written by an older version again. 1.5.0 read a column such a
queue does not have, and listing it failed.

## 1.5.0 — 2026-12-20

A conversation that carries on under a new session id, as when it is sent to the background or
branched, keeps its open cards: it joins them, both sessions show them, and an answer in either
closes them. Before, the cards stayed with the old session, and the new one showed nothing waiting.

Two ways an end-of-turn card was lost are fixed, in Claude Code and Codex. A question typed back
("why?") no longer closes the card as answered: the decision stays open until you answer it. A new
question replaces an open card only when it asks the same thing; a different one gets its own card,
an answer closes the newest, and the agent is told which older ones are still unanswered.
`docs/scenarios.md` sets out how sessions and people hand work back and forth and what should happen
in each case, and invented conversations in `tests/samples/scenarios.mjs` play them through both
hosts.

## 1.4.0 — 2026-12-20

Outside fullscreen the pane can be answered from the keyboard. It was read-only there, since that
layout takes no clicks, but it does take keys. `ctrl+x tab` moves the keyboard to the pane, each action
shows its key (`1: Yes`, `r: Reply`, `f: Defer`), `j` and `k` choose the card, `v` switches between this
lane and all lanes, and `ctrl+x x` closes the pane (the ✕ cannot be clicked there). Dismissing every
card from sessions not seen for a day asks for confirmation first, and no single key confirms a
dismissal an agent proposed. The fullscreen pane works as before.

## 1.3.0 — 2026-12-15

The pane header shows the version of the plugin the session is running (`Needs Attention 1.2.0`), read from
its manifest, so you can tell at a glance whether a session has loaded a new build. A dev copy with no
version in its manifest shows none.

## 1.2.0 — 2026-12-13

Codex hooks (`codex/hook.mjs`, `codex/hooks.json`), once you trust them in Codex. Answers reach a
Codex thread at its start, with your prompt, after a tool call, or keep the turn going when they
arrive as it ends. An action card closes when the agent reruns its check and it passes, read from
the exit code Codex records for the call. With `auto_cards`, a turn that ends on a question
becomes a card, and typing your answer in the session closes it. The hooks and the MCP server
hold a thread's lane together (`codex/lane.mjs`). The end-of-turn brief prompt and the
credential hint move to `store/tools.mjs`, shared with the Claude Code host.

## 1.1.0 — 2026-12-13

Codex sessions can use the queue. A Codex plugin (`.codex-plugin/`, `codex/mcp.mjs`) gives Codex
agents `attention_publish`, `attention_status` and `attention_resolve` on the same local queue
as Claude Code, one lane per Codex thread. You answer Codex cards from the pane in any Claude Code
session (All lanes) or through a broker; the answer reaches the Codex thread in the result of its
next Needs Attention call. This first Codex release has no hooks: answers wait for the agent's next
call, end-of-turn questions don't become cards, and an action card is withdrawn rather than closed
as verified. The `attention_publish` schema now lives in `store/tools.mjs`, shared by both hosts.

## 1.0.0 — 2026-12-13

The first public release. One queue of cards for everything your Claude Code sessions wait on
you for, answered from a pane in any session; action cards close only after the session reruns
its check. Includes the local SQLite store, turn-end detection with the invented samples in
`tests/samples/`, and the three places a team fits it to its own tools: the world (links and
priorities), the sink (reporting) and the edge (a broker that carries cards off the machine).
