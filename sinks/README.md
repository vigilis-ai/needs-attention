# Sinks: where asks are recorded

A sink receives a record of each ask: once when its card opens, and again, under the same id, each time it changes (answered, closed). It is how a team counts what its sessions wait on people for, without seeing what was asked. Nothing is sent unless the profile turns it on:

| `profile.json` | Sends to |
|---|---|
| no `ledger`, or `false` | nothing |
| `"ledger": true` | this build's own sink, `active.mjs` (`none.mjs` in a build without one) |
| `"ledger": "jsonl"` | `jsonl.mjs`: one JSON line per record in `ledger.jsonl` beside the queue, or `AQ_LEDGER_FILE` |
| `"ledger": "<name>"` | the sink of that name, if this build has it; otherwise nothing, and `ledger.mjs status` says so |

## A record

| Field | Notes |
|---|---|
| `id` | `na-<install>-<card id>`; the install id is written once per machine, beside the queue |
| `askedAt`, `answeredAt` | ISO times; `answeredAt` is null while open |
| `repo`, `lane`, `sessionId` | labels |
| `domain` | development, release-ops, product-design, security, comms or business |
| `kind` | go-ahead, choice, hands-on, check-in |
| `outcome` | yes-as-is, changed-course, deferred, withdrawn, or null |
| `links` | the world's link kinds (`world/`), ids only |
| `source` | `needs-attention` or `needs-attention/turn-end` |
| `answeredVia`, `attrs` | optional: where it was answered, and labels and numbers (verdict, turns before, wait; `closed_by: items-settled` on a wrap-up card whose items were settled while it waited, sent as withdrawn) |

A record never carries a title, the ask, a reply, or the words after an id in a link. A reader keeps the last record for each id.

## A sink

```js
export const sink = {
  name: 'my-sink',                 // what "ledger": "my-sink" names
  describe: 'our team dashboard',  // shown by ledger.mjs status
  post(records, env) {             // up to 200 records; return how many were saved
    // throw to have them all kept and retried on the next send
  },
}
```

`store/ledger.mjs` decides what is sent and when (at most once a minute per lane owner, one send at a time across sessions, nothing sent twice); the sink only carries records. A sink that runs a tool reads two settings the hooks pass to the store: `AQ_LEDGER_TOOL`, another path to that tool, and `AQ_LEDGER_TARGET`, the place it posts to (a stage, a URL). To use your sink, point `active.mjs` at it, or add it to the list in `index.mjs` to be named in the profile.

`node <plugin>/store/ledger.mjs preview` prints the records that would be sent, `send --force` sends now and `status` shows the last result.
