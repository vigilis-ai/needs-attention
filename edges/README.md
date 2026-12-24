# Edges: the broker protocol

A broker lets a person answer a session's asks from somewhere other than that session's pane: another machine, a phone, a board. The mod reaches it as an MCP connector, named by the profile's `"broker"` (the connector's name as `/mcp` lists it). The mod calls these tools itself and denies them, and the broker's `attention_answer`, to the agent in every session: only a person answers an ask.

`active.mjs` picks the edge this build uses; `default.mjs` is the edge for any broker that speaks the protocol and nothing more.

## Tools the broker serves to the mod

| Tool | Does |
|---|---|
| `edge_put_ask({ ask })` | Create or update an ask, by its `id`. Sent when an ask opens or changes, and every open ask again every ten minutes. An update may change `lane` and `sessionId`: the card went to the copy of its conversation (sent to the background, or branched), which now sends it and asks for its answers under its own session id. |
| `edge_moved_on({ sessionId, marker })` | The person typed into the session. Its open end-of-turn asks (`attrs.source = turn-end`) whose marker differs are closed as moved on; later answers to them are refused. |
| `edge_answers({ sessionId, marker })` | Returns at once: `{ answers: [{ answerId, askId, marker, response, text, via }], known: [askId…] }`, `known` being this session's asks the broker holds (an ask it does not know is sent again). |
| `edge_ack({ answerId, result, marker })` | `result` is `delivered` (applied in the session) or `stale` (refused: the ask was no longer open there). |

An ask the broker refuses is tried again after a minute, then less and less often, and does not hold back the others. When a card closes after its session has ended, another session with the same broker sends its final state.

### Cards that outlive their session

A wrap-up card is often raised as its session ends, so nobody is left to send it or collect its answer. When the edge sets `standIn: true`, one running session at a time does both for every such card up to a week old. The broker must then accept:

- `standIn: true` on `edge_put_ask`, `edge_answers` and `edge_ack`: the call is made for a session that has ended, so it says nothing about that session being alive.
- `edge_answers({ sessionIds, standIn })`: the answers and known asks of up to 20 sessions in one call. Called once a minute, in several calls when there are more.

Without it these cards are answered from the pane only.

Nothing is held open. While a session waits at the prompt with an open ask of its own, it calls `edge_answers` every 20 s (every 60 s once the ask has waited ten minutes), and not at all otherwise. While the network is out, every call is held (see `hooks/broker.ts`).

Optional, when the edge sets `stats: true`: `attention_stats({ since, groupBy })`, `attention_overview()` and `attention_sessions()`, read by `/needs-attention stats` and the Insights view.

## An ask

| Field | Notes |
|---|---|
| `id` | `na-<install>-<card id>`, the same id a ledger sink gets |
| `askedAt`, `answeredAt`, `closedAt` | ISO times |
| `repo`, `lane`, `sessionId` | labels |
| `remote` | the session's Remote Control id, when on |
| `marker` | the session's position when it asked: `m<messages in the conversation>`; it changes the moment the person types. A card raised without a position, such as a wrap-up card, has `c:<card id>` |
| `kind` | go-ahead, choice, hands-on, check-in |
| `options`, `recommendation` | short labels; the recommendation is one of the options or null |
| `state` | open, answered (the person answered at the session, which has yet to finish with it; it can go back to open, as when a check fails), closed, withdrawn |
| `links` | the world's link kinds, ids only |
| `attrs` | labels: `domain`, `stage`, `impact`, `reversible`, `work_type`, `confidence`, `source` (agent, turn-end or wrap-up), `closed_by` (items-settled, on a wrap-up card whose items were settled while it waited) |
| `brief` | private text: `{ situation, decision, options: [{ label, consequence }] }` |

## An edge

```js
export const edge = {
  name: 'my-broker',
  label: 'my team',            // "Across <label>" heads the broker's figures
  connectorExample: 'My Broker', // what the setup hints suggest for profile "broker"
  guardTools: null,            // a RegExp of tool names agents must never call, beyond the named connector's
  probeUrl: null,              // a plain GET that answers whenever the network is up
  limits: null,                // { optionMax, maxOptions, briefMax } the broker refuses beyond
  stats: false,                // the broker serves attention_stats, attention_overview, attention_sessions
  standIn: false,              // the broker takes calls for sessions that have ended
}
```
