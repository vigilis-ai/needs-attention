// The attention_publish input schema, shared by every host (hooks/register.tsx for Claude Code,
// codex/mcp.mjs for Codex), so the two cannot drift. The links field follows the active world.
export const publishSchema = WORLD => ({
  type: 'object',
  required: ['kind', 'title', 'ask', 'blocked', 'continues', 'defer_consequence'],
  properties: {
    kind: { enum: ['action', 'decision', 'checkin'], description: 'action: the user must do something (e.g. refresh MFA). decision: the user must choose. Approval cards are disabled until participant binding is fixed. checkin: optional FYI.' },
    title: { type: 'string', description: 'One line, e.g. "AWS MFA session expired (profile dev)"' },
    ask: { type: 'string', description: 'Exactly what the user must do or answer. For credentials: ask the user to refresh in their own terminal; never ask for codes or secrets.' },
    blocked: { type: 'string', description: 'What is blocked for you until this is handled' },
    continues: { type: 'string', description: 'What you will keep doing meanwhile' },
    defer_consequence: { type: 'string', description: 'What happens if the user defers' },
    task_ref: { type: 'string', description: 'Related project task (e.g. a bead id), if any' },
    dedupe_key: { type: 'string', description: 'Stable key for a shared blocker so several lanes share one card, e.g. "aws-mfa:<profile>". Only same-kind requests merge. Approval cards are disabled.' },
    self_check: { type: 'string', description: "Optional: how the user can confirm the fix themselves before pressing Done, especially where an easy check misleads, e.g. \"YouTube working doesn't prove backend reachability; open ipv4.google.com\". No secrets." },
    verify_command: { type: 'string', description: 'action only (required): ONE simple read-only command whose exit status shows the capability works, e.g. "aws sts get-caller-identity --profile x". No pipes, ;, &&, ||, redirections, $(), comments or wrappers like bash -c / echo.' },
    options: { type: 'array', items: { type: 'string' }, description: 'decision only: the choices' },
    supersedes: { type: 'string', description: 'id of an earlier request of yours this one replaces' },
    ask_type: { enum: ['go-ahead'], description: "decision only: set when you are asking for a yes to go ahead as you proposed; the card gets a one-press Go ahead (and Reply for anything else). For a push, merge, deploy or release, the ask names the exact target (repository, branch and commit, or service and stage) and, when it reaches production, what it sets off there, such as an automatic deployment: the yes covers that and nothing more." },
    situation: { type: 'string', description: 'Brief, up to 600 characters: what you were doing and how far you got, so the person can decide without opening this session. No secrets.' },
    recommendation: { type: 'string', description: 'The option you recommend (normally one of options), one line.' },
    confidence: { enum: ['low', 'med', 'high'], description: 'How sure you are of the recommendation.' },
    stage: { enum: ['early', 'mid', 'late'], description: 'How far through the work: early (direction still open), mid, late (finishing or shipping).' },
    impact: { enum: ['local', 'repo', 'prod', 'customer'], description: 'What the decision touches: this machine, the repo, production, or customers. Set prod whenever it reaches production, such as a push to a branch that deploys itself: the card then says that is why it asks.' },
    reversible: { type: 'boolean', description: 'Whether the outcome can be undone cheaply.' },
    work_type: { enum: ['bugfix', 'feature', 'design', 'ops', 'security', 'research', 'docs'], description: 'The kind of work that waits.' },
    domain: { enum: ['development', 'release-ops', 'product-design', 'security', 'comms', 'business'], description: 'Optional: what kind of work waits. development: code, tests, architecture. release-ops: builds, deploys, stores, infrastructure, credentials. product-design: what a person sees or how it behaves. security: access, identity, data exposure. comms: posts, emails, announcements. business: priorities, customers, pricing, scope.' },
    ...(WORLD.kinds.length ? {
      links: {
        type: 'object',
        description: `Optional: what the blocked work belongs to${WORLD.linksNote ? `, ${WORLD.linksNote}` : ''}. Ids or short "id title" strings only; no secrets, no ask text.`,
        properties: Object.fromEntries(WORLD.kinds.map(k => [k.key, { type: 'array', items: { type: 'string' }, ...(k.describe ? { description: k.describe } : {}) }])),
        additionalProperties: false,
      },
    } : {}),
  },
})

// The two blocks a turn can end with, asked for in the agent's context and read by hooks/detect.ts
// (parseBriefLine, openLineOf). Both are a bold heading over a short list, never a table: a table
// breaks when a narrow terminal wraps it, and a list item only wraps.
// A decision, when the profile's auto_cards is on. The recommended option is first, so "1" picks it.
export const briefPrompt = WORLD =>
  'Needs Attention: when you end a turn with a question the user must answer before you can continue, finish with this block, ' +
  'so it becomes a card the user can answer from anywhere:\n\n' +
  '**Decision needed:** <the question>\n' +
  '1. (Recommended) <option>\n' +
  '2. <option>\n\n' +
  `*<local|repo|prod|customer>, <reversible|irreversible> · <early|mid|late> · <bugfix|feature|design|ops|security|research|docs>${WORLD.briefLinks ? ' · <links>' : ''}*\n\n` +
  'Put the option you recommend first and start it with "(Recommended)"; if you recommend none, leave the word out. Two to four options, each on its own numbered line and short enough ' +
  'to fit on it (about 60 characters): explain them above the block, not in it. A yes/no question gets the same list. A question with no set answers has no list. ' +
  'The user may reply with just a number, or "as recommended". The last line says what the decision touches, how far along the work is and its type' +
  (WORLD.briefLinks ? `, then links: ${WORLD.briefLinks}. Leave links out when no id is known` : '') +
  '. No table. Leave the whole block out when the turn does not end on such a question.'

// Open items (profile open_items): work a turn leaves open that is not a decision for the person.
// The agent settles them with attention_item. Only the person drops one. An item is recognised from
// turn to turn by its words, so the agent is asked to keep them, and has a way to close one it named
// twice (duplicate).
export const itemsPrompt =
  'Needs Attention open items: before you end a turn, do the work that is yours to do: what the user asked for, and whatever does not depend on ' +
  'a question you are asking them. An open item is not a way to stop early: nothing starts one but the user. When work is left that waits for ' +
  'their go-ahead and must not be lost (a next stage they have not asked for, a follow-up, something to file, work that cannot be done in this turn), ' +
  'finish with this block:\n\n' +
  '**Open items, waiting for your go-ahead:**\n' +
  '- **Do:** <item>\n' +
  '- **File:** <item>\n' +
  '- **Drop:** <item>\n\n' +
  'Start each item with what you propose: Do to do it once they say so, File to put it in a tracker, Drop if it is not worth doing. List them in that order, one per line, ' +
  'each a task in a few words (about 60 characters). For a single item use one line: **Open item, waiting for your go-ahead:** Do: <item>. ' +
  'For more than seven, join related ones so none is lost. No table. The block replaces a list of next steps: do not also write the same steps above it. ' +
  'The user gives the go-ahead by saying so in the session, or by accepting your proposals on one card, which they get when the session goes quiet or ends. ' +
  'Before you write the block, settle with attention_item each item you finished in this turn: one you leave off the block stays open, the user still sees it, and you are asked about it. Leave the block out ' +
  'when nothing is left open, and do not put a question for the user there: a question still ends the turn as a question. ' +
  'While an item stays open, repeat it in the same words each turn: reworded, it is taken for a new item and the old one stays open. ' +
  'With each message from the user you get this session\'s open items back: when you finish one, or file it in a tracker, call ' +
  'attention_item (done, or filed with the id). When two of them name the same work, close the one you no longer list as duplicate, with duplicate_of the one you keep. ' +
  'Never drop an item on your own judgement, or mark it done or duplicate instead: when the user tells you to drop one, ' +
  'use state dropped with quote, their exact words. Its result says whether a wrap-up card still waits on the user: say so if one does.'
export const ITEM_SCHEMA = {
  type: 'object', required: ['id', 'state'],
  properties: {
    id: { type: 'string', description: 'The item, e.g. it-3f2a1c.' },
    state: { enum: ['done', 'filed', 'duplicate', 'dropped'], description: 'done: the work is finished. filed: it is now tracked elsewhere (give filed_as). duplicate: another open item of this session names the same work (give duplicate_of); that one stays open. dropped: the user told you in this session to drop it (give quote).' },
    filed_as: { type: 'string', description: 'filed only: the id it was filed as, e.g. an issue or bead id.' },
    duplicate_of: { type: 'string', description: 'duplicate only: the id of the open item that names the same work and stays open, e.g. it-7a8b9c.' },
    quote: { type: 'string', description: 'dropped only: the words the user typed that tell you to drop it, copied exactly (two words or more, or the whole message). Checked against what they typed; not kept with the item.' },
  },
}
export const ITEM_TOOL_DESCRIPTION =
  "Settle one of this session's open items (raised in an open items block): done when the work is finished, filed when it is now tracked elsewhere, " +
  'duplicate when another open item here names the same work (it stays open). ' +
  'Only the user drops an item: use dropped when they told you to, with their words in quote. Never mark one done that is not, or duplicate of work that differs. ' +
  'The result says what became of the wrap-up card the item is on (closed, or how many items it still waits on) and how many items this session has open.'
// How many turns in a row may end without naming an open item before it is pointed out.
export const ITEM_UNLISTED_TURNS = 3
const isUnlisted = i => (i.unlisted ?? 0) >= ITEM_UNLISTED_TURNS
// Not on the last open items block the agent wrote: said from the first turn, since a block is its own list.
const isLeftOut = i => !!i.left_out && !isUnlisted(i)
const isMarked = i => isUnlisted(i) || isLeftOut(i)
// The open items given back to the agent with the person's message. One it has stopped naming at the
// end of its turns is still open, and is marked so: nothing reconciles the list but the agent and
// the person, so the agent is told what to do about each.
export const itemsText = (items, lane) => items.length
  ? `Needs Attention: open items in this session (settle any you finished with attention_item; drop one only when the user says so, quoting them):\n${items.map(i =>
    `- ${i.id}: ${i.text}${i.accepted ? ` (the user agreed: ${i.proposal === 'file' ? 'file it' : 'do it next'}${lane && i.lane !== lane ? `; left by an earlier session in this folder` : ''})` : ''}` +
    `${isUnlisted(i) ? ` (not listed at the end of your last ${i.unlisted} turns)` : isLeftOut(i) ? ' (left off your last open items block)' : ''}`).join('\n')}` +
    (items.some(isMarked) ? '\nAn item you stopped listing is still open, and the user still sees it. For each one marked so: list it again, in the same words, if the work is still open; ' +
      'settle it done or filed if it is finished or tracked; or, when it is the same work as another item above under other words, settle it as duplicate with duplicate_of that item. ' +
      'Do not drop it yourself.' : '')
  : ''

// Asked of the agent the moment a turn ends with an open items block that leaves open items off it
// (items-raise, left_out): it alone knows whether the work is finished. Claude Code starts a short turn
// with it; Codex holds the turn open once. The reply is one line, so the closing blocks the turn ended
// with, and the card made from them, stand. With `withAnswer` the question goes in beside an answer the
// turn is held open for (Codex): the answer is the work, so the turn ends as any other.
export const LEFT_OUT_HEAD = 'Needs Attention: the open items block you just ended your turn with leaves off'
export const leftOutText = (items, withAnswer = false) =>
  `${LEFT_OUT_HEAD} ${items.length === 1 ? 'an item that is' : 'items that are'} still open, and that the user still sees:\n` +
  `${items.map(i => `- ${i.id}: ${i.text}`).join('\n')}\n` +
  'For each: if the work is finished, call attention_item with done (filed, with its id, if it is tracked elsewhere); ' +
  'if it is the same work as an item you did list, under other words, call it with duplicate and duplicate_of that item; ' +
  'if it is still open, say so, and list it again in the same words from your next block on. Do not drop one yourself. ' +
  (withAnswer
    ? 'Do that first, then act on the answer above, and end the turn as you would any other, with its closing blocks.'
    : 'Then reply in one line, with no closing block and no question: the blocks you ended your turn with stand, and the user has not typed anything.')

// A failed command whose output looks like an expired or missing credential.
export const AUTH_FAILURE =
  /ExpiredToken|RequestExpired|security token included in the request is (expired|invalid)|InvalidClientTokenId|SSO session[^\n]*(expired|invalid)|Token has expired|MFA (session|token)[^\n]*(expired|required)|UnrecognizedClientException/i
export const AUTH_HINT =
  'Needs Attention: this command reported an expired or missing credential. If you need the credential to proceed, call attention_publish ' +
  'as your next tool call, before investigating workarounds or moving on. Ask the user to refresh in their own terminal and provide one read-only ' +
  'verify_command such as aws sts get-caller-identity for the affected profile. Continue only independent work the user already requested. ' +
  'If nothing can proceed, tell the user what is blocked and yield the turn.'

// AWS can print this error even when a shell pipeline or a following command exits successfully.
// Match the CLI/SDK diagnostic itself, never a bare error name printed by an arbitrary command.
const AWS_CREDENTIAL_ERROR =
  /^\s*(?:aws: \[ERROR\]: |botocore\.exceptions\.ClientError: )?An error occurred \((?:ExpiredToken(?:Exception)?|InvalidClientTokenId|UnrecognizedClientException)\) when calling the [\w-]+ operation\b|^\s*Error loading SSO Token: (?:Token (?:has expired and refresh failed|for .+ does not exist))/im

// A script can catch an AWS SDK exception and report it as JSON while exiting successfully.
// This is enough to alert the agent, but only the CLI diagnostic can trigger automatic posting.
const AWS_JSON_ERROR = /(?:^|[{,])\s*"message"\s*:\s*"[^"\r\n]*\b(?:ExpiredToken(?:Exception)?|InvalidClientTokenId|UnrecognizedClientException)\b/im
const AWS_EXPIRY_HINT = /^\s*(?:(?:aws: \[ERROR\]: )?An error occurred \(RequestExpired\) when calling the [\w-]+ operation\b|(?:The )?SSO session[^\r\n]*(?:expired|invalid)\b|Error when retrieving token from sso: Token has expired\b)/im
export const authFailureReported = (output, failed) =>
  AWS_CREDENTIAL_ERROR.test(output) || AWS_JSON_ERROR.test(output) || AWS_EXPIRY_HINT.test(output) || (failed && AUTH_FAILURE.test(output))

// A single AWS invocation, optionally with common output-only shell filters. A compound command
// can print a real AWS error too, but it can be ambiguous which credential it used.
const AWS_COMMAND = /^aws[ \t]+((?:[^\s'"\x60$;&|<>()#\\]|'[^'\r\n]*'|"[^"\r\n\x60$\\]*"|[ \t])+?)(?:[ \t]+2>&1)?(?:[ \t]*\|[ \t]*(?:head|tail)(?:[ \t]+(?:-n[ \t]+)?-?\d+)?)?$/
const PROFILE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/

export function awsCredentialAction(command, output) {
  if (!AWS_CREDENTIAL_ERROR.test(output)) return null
  const match = String(command ?? '').trim().match(AWS_COMMAND)
  if (!match) return null
  const args = (match[1].match(/(?:[^\s'"]|'[^']*'|"[^"]*")+/g) ?? [])
    .map(arg => arg.replace(/'([^']*)'|"([^"]*)"/g, (_, single, double) => single ?? double))
  const profiles = args.flatMap((arg, index) => {
    if (arg === '--profile') return [args[index + 1] ?? '']
    return arg.startsWith('--profile=') ? [arg.slice('--profile='.length)] : []
  })
  if (profiles.length > 1 || args.some(arg => /^--(?:endpoint-url|no-sign-request)(?:=|$)/.test(arg))) return null
  const profile = profiles[0]
  if (profile !== undefined && !PROFILE_NAME.test(profile)) return null
  const label = profile ? `AWS profile "${profile}"` : 'the AWS credentials used by this session'
  const check = `aws sts get-caller-identity${profile ? ` --profile ${profile}` : ''}`
  return {
    kind: 'action',
    title: profile ? `Refresh AWS credentials for ${profile}` : 'Refresh AWS credentials',
    ask: `Refresh ${label} in your own terminal using your usual MFA or SSO sign-in, then choose Done.`,
    blocked: 'Work that needs these AWS credentials',
    continues: 'Requested work that can proceed without AWS',
    defer_consequence: 'Work that needs these credentials stays blocked.',
    verify_command: check,
    reuse_check: true,
    domain: 'release-ops',
  }
}

export function openActionForCheck(requests, lane, check) {
  return requests.find(r => r.kind === 'action' && r.state !== 'superseded' &&
    r.lanes.some(l => l.lane === lane && l.outcome === 'open' && l.verify_command === check))
}

export function credentialCardHint(id) {
  return `Needs Attention: action card ${id} is open for this AWS credential failure. Keep the AWS-dependent work paused. ` +
    'Continue only independent work the user already requested. Yield if nothing can proceed. When they respond, rerun the check before resuming AWS-dependent work.'
}
