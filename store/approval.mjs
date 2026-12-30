// Whether a yes to this card may have to clear an action Auto mode checks. Only an answer pressed in
// the terminal of the session that asked can count for that (hooks/answer-here.ts), so a card shown
// anywhere else says so. Mid-turn it also decides whether an answer waits for a turn of its own.
// A guess: it approves nothing.
const ACTS = /\b(push|merg|deploy|releas|publish|promot|ship|delet|drop|send|post|install|roll ?back|run|launch|start)\w*\b/i
// The outward actions a text names, by the root: pushing and push are one.
export const actsIn = t => new Set([...String(t).matchAll(new RegExp(ACTS, 'gi'))].map(m => m[1].toLowerCase()))
// `answer` is what the person wrote or chose: "Blue, and push it" asks for an action too.
export const mayNeedApproval = (r, answer = '') => r.kind === 'decision' &&
  (r.ask_type === 'go-ahead' || r.source === 'wrap-up' || r.attrs?.impact === 'prod' || r.attrs?.impact === 'customer' ||
    ACTS.test([r.title, r.ask, ...(r.options ?? []), answer].join(' ')))
export const ANSWER_THERE = 'To approve a push or another action Auto mode checks, answer in the terminal of the session that asked. An answer from here reaches it as a message.'
// Why the card asks at all, when that is production. The agent says so (impact prod); a go-ahead that
// only names production is a guess, and reads as one.
export const whyItAsks = r => r.kind !== 'decision' ? ''
  : r.attrs?.impact === 'prod' ? 'Asking first because this reaches production. It goes ahead only on your yes.'
    : r.ask_type === 'go-ahead' && /\bprod(?:uction)?\b/i.test(`${r.title} ${r.ask}`) ? 'Asking first because this may reach production. It goes ahead only on your yes.' : ''
