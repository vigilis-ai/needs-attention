# Worlds

A world tells Needs Attention what the work behind a card can belong to, and which words say what kind of work a question is. The core reads only this description; it never names a tracker, a backlog or a company system itself.

`active.mjs` picks the world this build runs with (this build's own lives outside the core). It is read when the mod and the store load, so changing it takes a rebuild and a session restart. `empty.mjs` is the world with nothing in it: cards carry no links, and a question's domain comes from its Type alone.

## Shape

```js
export const world = {
  name: 'my-world',
  kinds: [
    {
      key: 'issues',          // links.issues on attention_publish and in the queue
      ledger: 'issue',        // the kind a ledger sink sends it as (optional)
      describe: 'e.g. "#42"', // the publish tool's wording for it
      brief: '^#\\d+$',       // a whole token in a Decision line's Links field
      find: '(?<![\\w/])#\\d+\\b', // ids anywhere in conversation text
      url: '/issues/(\\d+)', urlPrefix: '#', // a link to one; the capture becomes urlPrefix + capture
      lane: '#\\d+',          // ids read from a lane name
      trailer: '\\bFixes:\\s*(#\\d+)', // a commit trailer naming one, weighted above a mention
      ledgerIds: '#\\d+',     // ids a ledger keeps from an "id title" string (else its first word)
      upper: false,           // ids are case-insensitive and kept in upper case
      max: 2,                 // how many a turn-end card keeps from the lane and the conversation
    },
  ],
  briefLinks: 'the #issue the work serves, if known', // the Decision line's Links field; null for none
  linksNote: null,            // added to the publish tool's description of links
  domainRules: [['comms', /\bannounce\b/i]], // first match wins; domains as in DOMAINS
  securityLane: null,         // a lane name that marks security work
  shellTools: ['gh'],         // commands a typed shell line may start with, besides cd, git, npm
  corpusReview: null,         // the command that adds labelled examples to your detection corpus, shown with them
}
```

Every field but `key` is optional on a kind. Patterns are strings so the hooks module and the store compile the same ones; `domainRules` and `securityLane` are RegExps.
