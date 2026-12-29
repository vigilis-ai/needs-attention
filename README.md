# Needs Attention

A Claude Code mod for people who run many Claude Code sessions at once, with a plugin that lets Codex sessions use the same queue. When a session needs a person (a decision, a go-ahead, a login only you can do), it posts a card to one queue that every session on the machine shares. You answer from a pane beside the chat in any session, and the answer reaches the session that asked. An action card ("refresh your login") closes only after the session reruns its check and it passes.

It runs only on your machine: the queue is a local SQLite file, and nothing is sent anywhere unless you turn on a sink or a broker (below).

## Try it

Needs Claude Code in a terminal and Node 22.13 or later on the PATH.

```bash
git clone https://github.com/vigilis-ai/needs-attention
claude --plugin-dir ./needs-attention
```

Type `/needs-attention` to open the pane. Then paste this into the session:

> Publish one synthetic check-in titled "Needs Attention trial" using `attention_publish`. Ask me to acknowledge that I can see the card. Nothing real is blocked. When the acknowledgement arrives, call `attention_resolve` for that request. Do not change any files.

Acknowledge the card in the pane, and check that the session receives the answer and closes its side.

## Codex

Codex sessions can post to the same queue. Install this repository as a Codex plugin from a local marketplace (a folder whose `.agents/plugins/marketplace.json` lists it), then `codex plugin add needs-attention@<marketplace>`. Codex agents get `attention_publish`, `attention_status` and `attention_resolve`; each Codex thread is a lane of its own, named after its folder and thread id, or `AQ_LANE`.

- **Trust the hooks.** Codex runs a plugin's hooks only after you review and trust them, and again after each update. With them, answers reach the thread when it starts and with your next prompt, after a tool call during a turn, or keep the turn going when they arrive as it ends; an action card closes when the agent reruns its check and it passes (read from the exit code in Codex's record of the session); with `"auto_cards": true` a turn that ends on a question becomes a card, and typing your answer in the session closes it. Without them, answers wait for the agent's next Needs Attention call and an action is withdrawn rather than closed on its check.
- **You answer in Claude Code.** Codex has no pane: Codex cards show under **All lanes** in the pane of any Claude Code session, or reach you through a broker. Nothing wakes an idle Codex thread; an answer waits for its next turn.
- **Approvals stay Codex's.** `attention_status` is pre-approved. `attention_publish` and `attention_resolve` ask as any MCP tool does, unless you approve them in your Codex config. `codex exec` cannot ask, so it refuses them.
- **Not in Codex:** the status line and the `/needs-attention` commands.

## What agents get

| Tool | Does |
|---|---|
| `attention_publish` | Post an action, a decision or a check-in: what is blocked, what continues meanwhile, what happens if you defer. Optional: options and a recommendation, a domain, links to the work, a check command for actions. |
| `attention_status` | This lane's open cards and the answers so far. |
| `attention_resolve` | Close the agent's side once it has acted on the answer. An action closes only after its check passed in the foreground. |
| `attention_propose_dismiss` | Propose closing cards nobody needs any more. Nothing closes until you press Dismiss. |
| `attention_request_push` | In a Claude Code terminal, ask to push the current commit to one configured remote branch. |

Native Claude Code permissions still apply. General approval cards in the shared queue are disabled.

For a push that needs your go-ahead, open **Needs Attention** in the terminal that asked. The push card shows the repository, remote address, branch, and exact commit. Press **Push this commit** to submit the scoped instruction through Claude Code's own consent API. The approval applies to a single foreground, non-force push and expires after ten minutes. If the commit, destination or session changes, ask for a fresh review. The same terminal reports the result. Shared panes and brokers continue to carry ordinary queue replies.

An ordinary card works too. Press **Go ahead** or an option, or send a **Reply**, in the terminal of the session that asked, and your answer starts a turn that Claude Code counts as yours, so Auto mode can take it as your approval of what the card asked. If the session is mid-turn, an answer that may approve an action waits for that turn to end; any other reaches the running turn. An answer from another session's pane, a broker or a phone arrives as a message from the plugin, which Auto mode may not accept for a push; the card says so. Your explicit permission rules still apply either way.

When Auto mode still refuses an action after you answered a card, a notice names the action. Approve it by typing in that session: the notice has text you can copy, and closes when you type.

## What you get

- **The pane.** **This lane** shows the cards of the session you are in, **All lanes** every session's, narrowed by repo if you like. Reply, Go ahead, Done or Defer on each card. Cards from sessions not seen for a day go first and can be dismissed.
- **Without fullscreen.** The pane sits above the prompt and takes keys, not clicks: `ctrl+x tab` to use it, then the key beside each action (`j` and `k` change card), `Esc` back to the prompt, `ctrl+x x` to close. `/tui fullscreen` gives the clickable side pane.
- **Lanes.** A session's lane is its repo and the name you gave the conversation (`/name`), or `AQ_LANE` when launched with one.
- **AWS credentials during a turn** (`"auto_cards": true`). When a direct AWS CLI command reports expired credentials, the session posts a refresh card as soon as the command returns. Choose **Done** after refreshing in your terminal. The session receives the reply during its current turn at a tool boundary, or when it next runs, and verifies with `aws sts get-caller-identity` for the affected profile. For more complex commands, the hook prompts the agent to post the card as its next action.
- **Questions at the end of a turn** (`"auto_cards": true`). A turn that ends on a question to you becomes a card by itself. It ends with **Decision needed**, the question and numbered options, the recommended one first. Typing your answer in the session (`1`, `as recommended`, or your own words) closes it instead; asking something back ("why?") leaves it open, and a different question gets a card of its own. A card that asked you nothing has **Not a question**; a question that raised no card is raised with `/needs-attention missed`.
- **Open items** (`"open_items": true`, off by default while it is tried out). Work a turn leaves open that is not a question the session is stopped on (a next stage you have not asked for, a follow-up, something to file) is kept as an item in a list per session, not a card. The agent first does what is its to do, then lists the rest under **Open items, waiting for your go-ahead** at the end of a turn, one per line, each starting with what it proposes (Do, File or Drop). Nothing starts an item but you: say so in the session, or accept the wrap-up card. The agent gets them back with each message you type, and marks them done or filed with `attention_item`; only you drop one, from the card or by telling the agent, which passes on your words to be checked against what you typed. An item the agent stops listing stays open: when a block leaves one off, the agent is asked about it at once (finished, reworded or still open), and after three turns without naming it the list it gets back points it out, so it lists it again, settles it, or closes it as a duplicate of another item that stays open. When the session ends, or its items have gone 30 minutes without anything typed, one wrap-up card lists them with the proposals, and one press accepts them; sessions already gone share one card per folder. The card lists only what is still open, and closes by itself once everything on it is settled. The status line counts them. Other cards are unchanged (`docs/scenarios.md`, Open items).
- **A line above the prompt** (`"status_band": true`): how many cards wait here and across lanes.
- **Insights** (`/needs-attention stats`): how long your sessions waited on you, on what, and how often you went with the agent's recommendation. Worked out from this machine's queue and transcripts; a small model on your own Claude account judges each reply once, and only its verdict is kept.
- **Commands:** `/needs-attention pause` and `resume` for one session, `dismiss <id…>`, `doctor`, `trace`.

## The profile

Optional settings live in `profile.json` beside the queue (`~/.local/share/needs-attention/`); `examples/profile.json` is a starting point. Without one, every opt-in above is off. `"only_in"` limits the mod to some folders or GitHub orgs. A field the running version does not know is ignored.

## Fitting it to your team

Three folders hold everything that depends on where you work. Each has an `active.mjs` that picks one, and a generic one this repo uses.

- **`world/`**: the work your cards link to. A world names its kinds of id (issues, tickets, requirements) and how to find them in a lane name, a conversation or a commit trailer, plus words that hint at a card's domain. The default world links nothing. See `world/README.md`.
- **`sinks/`**: where a record of each ask goes, so a team can count what its sessions wait on people for. A record carries ids, times, labels and the outcome, never what was asked or answered. The default is none; `"ledger": "jsonl"` writes a local file. See `sinks/README.md`.
- **`edges/`**: a broker, an MCP connector that lets you answer asks from somewhere else (another machine, a phone), named by the profile's `"broker"`. The mod calls the broker's tools itself and denies them to agents: only a person answers an ask. See `edges/README.md`.

Keep your own layer in its own folder, point the three `active.mjs` files at it, and the core stays as it is. `store/boundary.test.mjs` checks that nothing else in the core reaches into it.

## Data

- The queue is `~/.local/share/needs-attention/queue.db`. `AQ_DATA_DIR`, `AQ_DB` and `AQ_OVERLAY` move it, the folder or the profile (absolute paths).
- Cards and answers enter your Claude Code conversations, and copied briefs can hold project paths and session ids. The queue is one per user, not a boundary between projects.
- `diag.log` beside the queue is a local debug record, capped at about 2 MB. `/needs-attention doctor` shows its end.

## Tests

```bash
node --test store/*.test.mjs      # the store
node --test codex/*.test.mjs      # the Codex host
claude plugin test .              # the hooks, the pane and detection
```

[docs/scenarios.md](docs/scenarios.md) sets out how sessions and people hand work back and forth and what should happen in each case; `tests/samples/scenarios.mjs` plays them through both hosts. `tests/samples/turn-endings.mjs` holds invented turn endings, each with the card a person would want and the card detection makes today. A change to detection that alters one fails the tests until you update it.

Both run on every push and pull request, with CodeQL and a gitleaks scan of the history. To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Limits

- Each session runs a short Node process every two seconds while it polls the queue.
- Approval cards and claims are off until a session can be bound to the person answering.
- Tested in the local terminal. Remote Control pane rendering is not verified.

## Issues

Report bugs as GitHub issues. Report a security problem privately: see [SECURITY.md](SECURITY.md).

## License

Apache 2.0. See `LICENSE` and `NOTICE`.
