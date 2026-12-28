#!/usr/bin/env node
// The Codex host's hooks (codex/hooks.json): one short process per hook, reading Codex's JSON on
// stdin and answering on stdout. Codex runs a plugin's hooks only once the person has trusted them,
// and again after each change to the plugin; without them the MCP server (codex/mcp.mjs) still
// works, and answers wait for the agent's next Needs Attention call.
//
//   session-start  take the thread's lane; give the agent the profile's guidance, the lane's open
//                  requests and any answer waiting for it. After /clear, answers this thread
//                  received but never closed are sent again.
//   prompt         the person typed into the session: open end-of-turn cards were answered here.
//                  The profile's guidance and any waiting answer go with the prompt.
//   post-tool      a Bash call that is exactly an open action's check: whether it passed, read
//                  from the session's record of that call (its exit code), closes or reopens the
//                  card. Any waiting answer goes in after the call.
//   stop           an answer that arrived during the turn keeps the turn going with it. Otherwise,
//                  with auto_cards on, a turn that ends on a question becomes a card.
//
// A hook never blocks the session on its own failure: it writes the error to diag.log and exits.
import { readFileSync, realpathSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { run, normalizeCommand } from '../store/aq.mjs'
import { dataPaths } from '../store/paths.mjs'
import { appendDiag } from '../store/diag.mjs'
import { AUTH_HINT, authFailureReported, awsCredentialAction, credentialCardHint, briefPrompt, itemsPrompt, itemsText, leftOutText } from '../store/tools.mjs'
import { world } from '../world/active.mjs'
import { claim, deliver, resync } from './lane.mjs'

const SHELL_TOOLS = /^(Bash|shell|local_shell|exec_command)$/
const CLOSED = ['resolved', 'superseded', 'withdrawn']
const SLASH_COMMAND = /^\s*\/[A-Za-z][\w:-]*(\s|$)/
const turnMarker = id => id ? `t:${String(id).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 58)}` : undefined
// How long post-tool waits for Codex to write the finished call to the session's record.
const RECORD_WAIT_MS = () => Number(process.env.AQ_CODEX_RECORD_WAIT_MS || 1500)

const context = (event, parts) => {
  const text = parts.filter(Boolean).join('\n\n')
  return text ? { hookSpecificOutput: { hookEventName: event, additionalContext: text } } : null
}
const answersText = answers => answers.length
  ? `Needs Attention: the user answered from their queue. Act on each answer now:\n${answers.join('\n\n')}`
  : ''
// What the profile adds to every turn: its personal guidance, and with auto_cards the decision block.
const guidance = overlay => overlay?.ok && overlay.active
  ? [overlay.text, overlay.profile?.auto_cards === true ? briefPrompt(world) : '', overlay.profile?.open_items === true ? itemsPrompt : '']
  : []

// The exit code of a finished command call, from the session's record (Codex writes an
// item_completed CommandExecution with the call's id). null while it is still running, ran in the
// background, or is not recorded: then it does not count as a check.
export function exitCodeOf(transcript, callId) {
  if (!transcript || !callId) return null
  let text
  try { text = readFileSync(transcript, 'utf8') } catch { return null }
  for (const line of text.split('\n').reverse()) {
    if (!line.includes(callId)) continue
    let j
    try { j = JSON.parse(line) } catch { continue }
    const item = j?.payload?.item
    if (j?.payload?.type === 'item_completed' && item?.id === callId && Number.isInteger(item.exit_code)) return item.exit_code
  }
  return null
}

async function exitCodeWithin(transcript, callId, ms) {
  const until = Date.now() + ms
  for (;;) {
    const code = exitCodeOf(transcript, callId)
    if (code !== null || Date.now() >= until) return code
    await new Promise(r => setTimeout(r, 100))
  }
}

// --- events ---------------------------------------------------------------------------
export async function handle(event, input, env = process.env) {
  const l = claim({ thread: String(input.session_id ?? ''), cwd: String(input.cwd ?? ''), busy: event === 'prompt' || event === 'post-tool', env })
  if (!l.ok || l.off) return null
  const s = l.sync
  const paused = !!s.paused

  if (event === 'session-start') {
    let pending = s.pending ?? []
    if (input.source === 'clear') {
      run('lane-reset', { lane: l.lane, token: l.token })
      pending = resync(l).pending ?? []
    }
    if (paused) return null
    const brief = run('brief', { lane: l.lane, token: l.token })
    return context('SessionStart', [...guidance(s.overlay), brief.ok ? brief.text : '', answersText(deliver(l, pending, [], { via: 'codex-start' }))])
  }

  if (event === 'prompt') {
    const { settledBy, leftNote } = await import('../hooks/detect.ts')
    const typed = String(input.prompt ?? '')
    // A slash command (/clear, /compact focus on tests) is not an answer to the card.
    // A question back is not one either, and an answer closes only the question it answers.
    const settled = SLASH_COMMAND.test(typed) ? { close: [], left: [] } : settledBy(openTurnEndCards(l), typed)
    if (settled.close.length) run('answered-here', { lane: l.lane, token: l.token, ids: settled.close.map(r => r.id) })
    if (paused) return null
    // The thread's open items, back with each typed message, so the agent settles what it finished.
    let items = ''
    if (itemsOn(s) && !SLASH_COMMAND.test(typed)) {
      const its = run('items', { lane: l.lane, cwd: l.cwd })
      if (its.ok && its.items.length) { items = itemsText(its.items, l.lane); run('items-carried', { lane: l.lane, token: l.token, typed }) }
    }
    return context('UserPromptSubmit', [...guidance(s.overlay), leftNote(settled.left), items, answersText(deliver(l, s.pending ?? [], [], { via: 'codex-prompt' }))])
  }

  if (event === 'post-tool') {
    if (!SHELL_TOOLS.test(String(input.tool_name ?? ''))) {
      return paused ? null : context('PostToolUse', [answersText(deliver(l, s.pending ?? [], [], { via: 'codex-tool' }))])
    }
    const raw = input.tool_input?.command
    const command = Array.isArray(raw) ? raw.join(' ') : raw
    const cmd = normalizeCommand(command)
    const parts = []
    const verifiesCard = cmd && (s.watch ?? []).some(w => w.verify_command === cmd)
    let finished = true
    let observed
    if (verifiesCard) {
      const code = await exitCodeWithin(input.transcript_path, input.tool_use_id, RECORD_WAIT_MS())
      finished = code !== null
      // Only the command and whether it passed are recorded; never its output.
      if (finished) observed = run('observe', { lane: l.lane, token: l.token, command: cmd, ok: code === 0 })
      else note(`${cmd} did not finish in the foreground; not counted as a check`)
    }
    const response = input.tool_response
    const out = typeof response === 'string' ? response : [
      response?.stdout, response?.stderr, response?.output, response?.text, response?.message,
      ...(Array.isArray(response?.content) ? response.content.map(block => block?.text) : []),
      JSON.stringify(response ?? ''),
    ].filter(value => typeof value === 'string').join('\n')
    if (!observed?.matched?.length && authFailureReported(out, true)) {
      const action = finished && s.overlay?.ok && s.overlay.active && s.overlay.profile?.auto_cards === true
        ? awsCredentialAction(command, out) : null
      const posted = action && run('publish', {
        ...action, lane: l.lane, token: l.token, session: l.session, cwd: l.cwd,
      })
      parts.push(posted?.ok ? credentialCardHint(posted.id) : AUTH_HINT)
    }
    if (!paused) parts.push(answersText(deliver(l, resync(l).pending ?? [], [], { via: 'codex-tool' })))
    return context('PostToolUse', parts)
  }

  if (event === 'stop') {
    const text = String(input.last_assistant_message ?? '')
    const { openLineOf, withoutOpenLine, itemsOfTurn } = await import('../hooks/detect.ts')
    // The turn's items are kept first, even when the turn goes on to take an answer or the lane is
    // paused (a pause keeps cards local; items never leave the machine).
    // A turn that ends without the block is recorded too while the thread has open items: the store
    // counts the turns an item went unnamed.
    const texts = itemsOn(s) ? openLineOf(text) : []
    // A turn this hook held open (stop_hook_active) has been counted once already: its second ending
    // is recorded only when it carries a block.
    const held = input.stop_hook_active === true
    let leftOut = []
    if (texts.length || (itemsOn(s) && s.items && !held)) {
      const open = run('items', { lane: l.lane, cwd: l.cwd })
      const res = run('items-raise', { lane: l.lane, token: l.token, session: l.session, cwd: l.cwd, ...itemsOfTurn(open.ok ? open.items : [], texts) })
      if (!res.ok) note(`open items not recorded: ${res.error}`)
      // Open items the block leaves off: the agent is asked about them before the turn ends, once
      // (docs/scenarios.md, Open items, Grooming). Not in a turn already held open: a hook that holds
      // every ending never lets go.
      else if (!held && Array.isArray(res.left_out)) leftOut = res.left_out
    }
    if (paused) return null
    const answers = deliver(l, s.pending ?? [], [], { via: 'codex-stop' })
    // Beside an answer the question does not ask for a one-line reply: the answer is the work.
    if (answers.length) return { decision: 'block', reason: [answersText(answers), leftOut.length ? leftOutText(leftOut, true) : ''].filter(Boolean).join('\n\n') }
    const ask = leftOut.length ? leftOutText(leftOut) : ''
    // The open items block is not part of the question the turn ended on.
    const ending = itemsOn(s) ? withoutOpenLine(text) : text
    // The card first: the ask's one-line reply is not what the turn ended on.
    if (ending && s.overlay?.ok && s.overlay.active && s.overlay.profile?.auto_cards === true) await turnEndCard(l, input, ending)
    if (ask) return { decision: 'block', reason: ask }
    return null
  }
  return null
}

// Profile open_items: the agent names work it leaves open in a closing block (docs/scenarios.md).
const itemsOn = s => s.overlay?.ok && s.overlay.active && s.overlay.profile?.open_items === true

const openTurnEndCards = l => (l.sync.requests ?? []).filter(r =>
  r.source === 'turn-end' && (r.lanes ?? []).some(x => x.lane === l.lane && x.outcome === 'open') && (!r.response || r.response === 'defer') && !CLOSED.includes(r.state))

// A turn that ended on a question, unless the agent published a card itself this turn.
async function turnEndCard(l, input, text) {
  const { turnEndCardOf, endingTail, workLinksOf, domainOf, replacedBy } = await import('../hooks/detect.ts')
  const marker = turnMarker(input.turn_id)
  const requests = l.sync.requests ?? []
  if (marker && requests.some(r => r.origin_lane === l.lane && r.marker === marker)) return
  const c = turnEndCardOf(text)
  if (!c) return
  const open = replacedBy(openTurnEndCards(l), c)
  const work = workLinksOf({ brief: c.brief?.links, lane: l.lane, messages: [{ role: 'assistant', text }] })
  const kind = domainOf({ title: c.title, ask: c.ask, lane: l.lane, work_type: c.brief?.work_type })
  const res = run('publish', {
    kind: 'decision', ask_type: c.goAhead ? 'go-ahead' : 'choice', source: 'turn-end',
    title: c.title, ask: c.ask,
    blocked: 'this conversation', continues: 'nothing: the session waits for your answer',
    defer_consequence: 'this conversation stays paused', supersedes: open?.id,
    ...(c.options ? { options: c.options } : {}),
    ...(c.brief ? {
      recommendation: c.brief.recommendation, impact: c.brief.impact, reversible: c.brief.reversible, stage: c.brief.stage, work_type: c.brief.work_type,
      ...(c.situation ? { situation: c.situation } : {}),
    } : {}),
    ...(work ? { links: work.links, links_from: work.from } : {}),
    domain: kind.domain, domain_from: kind.from,
    marker, lane: l.lane, token: l.token, session: l.session, cwd: l.cwd,
  })
  if (!res.ok) note(`turn-end card not posted: ${res.error}`)
  else run('ending', { id: res.id, text: endingTail(text) })
}

function note(line) {
  try { appendDiag(dirname(dataPaths().db), [{ at: new Date().toISOString(), host: 'codex', msg: `needs-attention: ${line}` }]) } catch { /* best effort */ }
}

async function main() {
  const event = process.argv[2]
  let input = {}
  try { input = JSON.parse(readFileSync(0, 'utf8') || '{}') } catch { /* no input */ }
  try {
    const out = await handle(event, input)
    if (out) process.stdout.write(JSON.stringify(out))
  } catch (err) {
    note(`hook ${event} failed: ${String(err?.message ?? err).slice(0, 300)}`)
  }
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) await main()
