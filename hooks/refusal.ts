// What a notice says about a tool call Auto mode refused after the person answered a card, and the
// text its button copies. Pure: nothing here reads, runs or sends anything.
//
// Text that approves the action is offered only when the whole action is one readable command or one
// named target, and its own words state its effect. Everything else gets a prompt that asks the session
// to show the action first. What Claude said of it is shown as Claude's words, and never stands in for
// an effect.
import { actsIn } from '../store/approval.mjs'
import { SECRET_PATTERNS } from '../store/secrets.mjs'
import { namingWords } from './detect.ts'

export type Refusal = {
  title: string
  action: string
  /** Read off the action itself. */
  effect: string | null
  /** Claude's own description of the call: not checked by anything. */
  says: string | null
  copy: 'approval' | 'review'
  text: string
}
type Call = { tool: string; input: unknown; cwd: string; target?: PushTarget }
/** What a push would send and to where, as git had it when the call was refused. */
export type PushTarget = { commit?: string; url: string }

const MAX_COMMAND = 400
const LOOKS_SECRET = [
  ...SECRET_PATTERNS,
  /(?:password|passwd|passphrase|token|secret|api[-_]?key|authorization|credentials?)["']?\s*[=:]\s*\S/i,
  /--(?:password|passwd|token|secret|api-key)[ =]\S/i,
  /\bbearer\s+\S{8,}/i,
  /:\/\/[^\s/:@]+:[^\s@]+@/,
  /(?:^|\s)(?:-u\s*|--user[ =])["']?[^\s:"']+:[^\s"']/,
  /\b(?:mysql|mariadb)\w*\b.*\s-p\S/,
  /\b(?=\w*\d)(?=\w*[A-Z])(?=\w*[a-z])[A-Za-z0-9_-]{40,}\b/,
]
const isSecret = (t: string) => LOOKS_SECRET.some(p => p.test(t))
// Control, zero-width and text-direction characters: what is shown would not be what is approved.
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/
const oneLine = (t: unknown, max: number) => {
  const s = String(t ?? '').replace(/\s+/g, ' ').replace(new RegExp(HIDDEN, 'g'), '').trim()
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

// A verdict, not an outage or a check that could not be made: those say nothing about approval.
export const wasRefused = (reason: unknown) => {
  const r = String(reason ?? '').trim()
  return !!r && !/^(Classifier unavailable|Auto mode could not evaluate)/i.test(r)
}

// --- one readable shell command -------------------------------------------------------------
// The words of `[cd dir &&] program … [| tail …]`, or null for anything a reader could not take in
// whole: other operators, substitutions, variables, redirects to files, quoting left open.
const FILTERS = new Set(['tail', 'head', 'grep', 'wc', 'cat'])
// Programs that run something the command line does not show.
const OPAQUE = new Set(['bash', 'sh', 'zsh', 'fish', 'eval', 'exec', 'source', '.', 'env', 'xargs', 'sudo', 'ssh', 'python', 'python3', 'node', 'deno', 'bun', 'ruby', 'perl', 'osascript', 'nohup', 'time', 'command',
  'timeout', 'nice', 'npm', 'npx', 'pnpm', 'yarn', 'bunx', 'make', 'gmake', 'just', 'task', 'rake', 'gradle', 'gradlew', 'mvn'])
function split(command: string): string[][] | null {
  const parts: string[][] = [[]]
  const ops: string[] = []
  let word: string | null = null
  const end = () => { if (word !== null) parts[parts.length - 1].push(word); word = null }
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (c === "'" || c === '"') {
      const close = command.indexOf(c, i + 1)
      const inner = close < 0 ? null : command.slice(i + 1, close)
      if (inner === null || (c === '"' && /[$`\\]/.test(inner)) || /[\r\n]/.test(inner)) return null
      word = (word ?? '') + inner
      i = close
    } else if (c === ' ' || c === '\t') end()
    else if (command.startsWith('2>&1', i) && word === null) i += 3
    else if (command.startsWith('&&', i) || (c === '|' && command[i + 1] !== '|')) {
      end()
      ops.push(c)
      parts.push([])
      if (c === '&') i++
    } else if (/[;&|<>$`\\\r\n(){}*?~#!]/.test(c)) return null
    else word = (word ?? '') + c
  }
  end()
  if (parts.some(p => !p.length)) return null
  while (ops.length && ops[ops.length - 1] === '|') {
    if (!FILTERS.has(parts[parts.length - 1][0])) return null
    parts.pop()
    ops.pop()
  }
  return ops.length === 0 || (ops.length === 1 && ops[0] === '&' && parts[0][0] === 'cd' && parts[0].length === 2) ? parts : null
}
const programOf = (words: string[]) => words[0].split('/').pop()!
function readable(command: unknown): { dir: string | null; words: string[] } | null {
  if (typeof command !== 'string' || command.length > MAX_COMMAND || HIDDEN.test(command)) return null
  const parts = split(command.trim())
  if (!parts) return null
  const words = parts[parts.length - 1]
  const program = words[0]
  if (OPAQUE.has(programOf(words)) || /\.(sh|bash|zsh|py|rb|pl|[cm]?[jt]s)$/.test(program) || /^\w+=/.test(program) || /(^|\/)(tmp|scratchpad)\//.test(program)) return null
  // Content read from a file is part of the action, and is not on the line.
  if (words.some(w => /^@|=@|^-\w@/.test(w) || /^--?[\w-]*file(=|$)/.test(w))) return null
  if (programOf(words) === 'gh' && words[1] !== 'api' && words.some(w => /^-F/.test(w))) return null
  return { dir: parts.length > 1 ? parts[0][1] : null, words }
}

type Push = { cwds: string[]; remote: string; force: boolean; wide: boolean; isDry: boolean; refs: { from: string; to: string }[]; deletes: string[] }
function pushOf(command: unknown, cwd: string): Push | null {
  const r = readable(command)
  if (!r || r.words[0] !== 'git') return null
  const cwds = [cwd, ...(r.dir ? [r.dir] : [])]
  let i = 1
  for (; r.words[i]?.startsWith('-'); i += 2) {
    // Any other setting can change where a push goes.
    if (r.words[i] !== '-C' || !r.words[i + 1]) return null
    cwds.push(r.words[i + 1])
  }
  if (r.words[i] !== 'push') return null
  const p: Push = { cwds, remote: '', force: false, wide: false, isDry: false, refs: [], deletes: [] }
  const names: string[] = []
  let deleting = false
  for (const w of r.words.slice(i + 1)) {
    if (!w.startsWith('-')) names.push(w)
    else if (/^--force/.test(w)) p.force = true
    else if (w === '--delete') deleting = true
    else if (w === '--dry-run') p.isDry = true
    else if (/^-[a-z]+$/.test(w) && !/[^ufdqvn]/.test(w.slice(1))) { p.force ||= w.includes('f'); deleting ||= w.includes('d'); p.isDry ||= w.includes('n') }
    else if (!['--set-upstream', '--no-verify', '--verbose', '--quiet', '--porcelain', '--progress', '--atomic'].includes(w)) p.wide = true
  }
  p.remote = names[0] ?? ''
  for (const spec of names.slice(1)) {
    const plain = spec.replace(/^\+/, '')
    if (plain !== spec) p.force = true
    const [from, to = from] = plain.split(':')
    if (deleting) p.deletes.push(plain)
    else if (!from) p.deletes.push(to)
    else p.refs.push({ from, to })
  }
  return p
}
// Where to look up what a push sends and where to: the folders in order, the ref (null when it only
// deletes) and the remote. Null when that is not one ref on one named remote.
export function pushSource(command: unknown, cwd: string): { cwds: string[]; ref: string | null; remote: string } | null {
  const p = pushOf(command, cwd)
  if (!p || p.wide || !p.remote || (p.refs.length === 1 ? p.deletes.length > 0 : p.refs.length > 0 || !p.deletes.length)) return null
  return { cwds: p.cwds, ref: p.refs[0]?.from ?? null, remote: p.remote }
}

// --- one pull request merge -------------------------------------------------------------------
// Read flag by flag, as gh does: a flag's value is not a flag. Null for anything not listed here, or
// said twice. A pull request can gain commits, and gh takes the repository from the folder when the
// command names none, so only a merge that states all three is one exact action.
type Merge = { pr?: string; repo?: string; commit?: string; isAdmin: boolean; isAuto: boolean; isDeleting: boolean }
const isMergeCall = (words: string[]) => programOf(words) === 'gh' &&
  ((words.includes('pr') && words.includes('merge')) || words.some(w => /\bpulls\/[^/]+\/merge\b/.test(w)))
const MERGE_VALUES: Record<string, string> = { '-R': 'repo', '--repo': 'repo', '--match-head-commit': 'commit', '-b': 'body', '--body': 'body', '-t': 'subject', '--subject': 'subject', '-A': 'email', '--author-email': 'email' }
const MERGE_SWITCHES = new Set(['-s', '--squash', '-m', '--merge', '-r', '--rebase', '-d', '--delete-branch', '--auto', '--admin'])
function mergeOf(words: string[]): Merge | null {
  if (words[0] !== 'gh') return null
  const names: string[] = [], on = new Set<string>(), values: Record<string, string> = {}
  for (let i = 1; i < words.length; i++) {
    const w = words[i]
    if (!w.startsWith('-')) { names.push(w); continue }
    const [flag, ...rest] = w.startsWith('--') ? w.split('=') : [w]
    const name = MERGE_VALUES[flag]
    if (name) {
      const value = rest.length ? rest.join('=') : words[++i]
      if (value === undefined || name in values) return null
      values[name] = value
    } else if (MERGE_SWITCHES.has(w)) on.add(w)
    else return null
  }
  if (names[0] !== 'pr' || names[1] !== 'merge' || names.length > 3) return null
  const url = /^https:\/\/([\w.-]+\/[\w.-]+\/[\w.-]+)\/pull\/(\d+)$/.exec(names[2] ?? '')
  // An address names its own repository: a second one would leave it unclear which is meant.
  if (url && values.repo !== undefined) return null
  const repo = url ? url[1].replace(/^github\.com\//, '') : values.repo
  return {
    pr: url ? url[2] : /^\d+$/.test(names[2] ?? '') ? names[2] : undefined,
    repo: repo && /^([\w.-]+\/)?[\w.-]+\/[\w.-]+$/.test(repo) ? repo : undefined,
    commit: /^[0-9a-f]{40}$/.test(values.commit ?? '') ? values.commit : undefined,
    isAdmin: on.has('--admin'), isAuto: on.has('--auto'), isDeleting: on.has('-d') || on.has('--delete-branch'),
  }
}

const PRODUCTION = /^(prod|production|live)$/
const STAGE_FLAG = /^(-s|--stage|--env|--environment|--target)$/
// Word by word: a flag quoted inside a note is only text.
const isOnProduction = (words: string[]) =>
  words.some((w, i) => w === '--prod' || (STAGE_FLAG.test(w) && PRODUCTION.test(words[i + 1] ?? '')) ||
    (w.includes('=') && STAGE_FLAG.test(w.split('=')[0]) && PRODUCTION.test(w.slice(w.indexOf('=') + 1))))
function effectOf(words: string[], push: Push | null, merge: Merge | null): string | null {
  const out: string[] = []
  if (push?.isDry && !push.wide) out.push(`Dry run: changes nothing on ${push.remote}.`)
  else if (push) {
    for (const d of push.deletes) out.push(`Deletes ${d} on ${push.remote}.`)
    for (const r of push.refs) out.push(`Updates ${r.to === 'HEAD' ? 'the branch of the same name' : r.to.replace(/^refs\/heads\//, '')} on ${push.remote}.`)
    if (push.force) out.push('Can overwrite history there.')
    if (push.refs.length) out.push('Needs Attention did not check whether that starts a deployment.')
  } else if (programOf(words) === 'rm' || words.slice(1, 4).some(w => /^(delete|remove|destroy|drop|purge)(-[\w-]+)?$/i.test(w))) out.push('Deletes what it names.')
  const [program, group, verb] = words
  if (merge?.pr) {
    out.push(`Merges pull request ${merge.pr}${merge.repo ? ` in ${merge.repo}` : ''}${merge.isAuto ? ', once its checks pass' : ''}.`)
    if (merge.isAdmin) out.push('Skips the merge requirements of the repository.')
    if (merge.isDeleting) out.push('Deletes its branch.')
  }
  const target = program === 'gh' && group === 'workflow' && verb === 'run'
    ? words.find((w, i) => i > 2 && !w.startsWith('-') && !/^(-R|--repo|-r|--ref|-f|--raw-field|-F|--field)$/.test(words[i - 1])) : undefined
  if (target) out.push(`Starts the workflow ${target}.`)
  return out.join(' ') || null
}

function bash(call: Call): Omit<Refusal, 'title' | 'text'> & { where?: string } {
  const input = (call.input ?? {}) as Record<string, unknown>
  const command = typeof input.command === 'string' ? input.command.trim() : ''
  const says = saysOf(input.description)
  if (isSecret(command)) return { action: 'a Bash command that may contain a credential', effect: null, says, copy: 'review' }
  const r = readable(command)
  if (!r) return { action: says ? 'a Bash command that is not one readable step' : `a Bash command starting: ${oneLine(command, 80)}`, effect: null, says, copy: 'review' }
  const push = pushOf(command, call.cwd)
  const isPush = programOf(r.words) === 'git' && r.words.includes('push')
  const isMerge = isMergeCall(r.words)
  const merge = isMerge ? mergeOf(r.words) : null
  const stated = effectOf(r.words, push, merge)
  // Where it acts or runs is said too, but is not what it does.
  const effect = [isOnProduction(r.words) && 'Acts on production.', stated, input.dangerouslyDisableSandbox === true && 'Runs outside the sandbox.'].filter(Boolean).join(' ') || null
  // The commit and the address are part of a push: the command only names them, and both can move
  // while the notice is open. Without them it is not one exact action.
  const source = isPush ? pushSource(command, call.cwd) : null
  const to = call.target && !isSecret(call.target.url) ? call.target : null
  const isExact = isPush ? !!source && !!to && (source.ref === null || !!to.commit) : !isMerge || !!(merge?.pr && merge.repo && merge.commit)
  const where = `in ${call.cwd}` + (isPush && source && to
    ? `\n\nOnly while ${source.ref !== null ? `${source.ref} is commit ${to.commit} and ` : ''}${source.remote} is ${to.url}. If either has changed, stop and ask me here.` : '')
  return { action: command, effect, says, copy: isExact && stated ? 'approval' : 'review', where }
}

// --- connector tools --------------------------------------------------------------------------
const TARGETS = ['id', 'identifier', 'title', 'name', 'issue', 'issueId', 'issue_id', 'url', 'channel', 'channel_id', 'path', 'key', 'slug']
function connector(call: Call): Omit<Refusal, 'title' | 'text'> {
  const [, server = '', ...rest] = call.tool.split('__')
  const service = server.replace(/^claude_ai_/, '').replace(/_/g, ' ')
  const verb = rest.join(' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ')
  const input = call.input && typeof call.input === 'object' && !Array.isArray(call.input) ? call.input as Record<string, unknown> : {}
  const shown: string[] = [], left: string[] = []
  for (const [k, v] of Object.entries(input)) {
    const t = Array.isArray(v) && v.every(x => typeof x === 'string' || typeof x === 'number') ? v.join(', ') : ['string', 'number', 'boolean'].includes(typeof v) ? String(v) : null
    if (t !== null && t.length <= 120 && !/[\r\n]/.test(t) && !HIDDEN.test(t)) shown.push(`${oneLine(k, 40)}: ${t}`)
    else left.push(oneLine(k, 40))
  }
  const named = shown.some(s => TARGETS.includes(s.split(':')[0]))
  const does = verb.toLowerCase()
  const isSending = /\b(send|post|reply|publish|share|comment|schedule|forward)\b/.test(does)
  const effect = /\b(delete|remove|archive|trash|purge)\b/.test(does) ? `Deletes or removes this in ${service}.`
    : isSending ? `Sends this to other people through ${service}.`
    : /\b(create|save|update|add|set|edit|merge|close|resolve)\b/.test(does) ? `Creates or changes this in ${service}.` : null
  const details = shown.join('; ')
  if (isSecret(details)) return { action: `${service}: ${verb}, with details that may contain a credential`, effect, says: null, copy: 'review' }
  const action = `${service}: ${verb}${details ? ` (${oneLine(details, 500)})` : ''}${left.length ? `. Not shown: ${left.join(', ')}` : ''}`
  // Content left out is part of what would be approved.
  const isWhole = named && details.length <= 500 && !left.length
  return { action, effect, says: null, copy: isWhole && effect ? 'approval' : 'review' }
}

const saysOf = (description: unknown) => {
  const s = oneLine(description, 200)
  return s && !isSecret(s) ? s : null
}
function other(call: Call): Omit<Refusal, 'title' | 'text'> {
  const input = (call.input ?? {}) as Record<string, unknown>
  if (call.tool === 'Agent' || call.tool === 'Task') {
    const kind = oneLine(input.subagent_type, 60)
    return { action: `start the agent “${saysOf(input.description) ?? 'unnamed'}”${kind ? ` (${kind})` : ''}`, effect: null, says: null, copy: 'review' }
  }
  const path = oneLine(input.file_path, 200)
  return { action: `use ${oneLine(call.tool, 60)}${path && !isSecret(path) ? ` on ${path}` : ''}`, effect: null, says: saysOf(input.description), copy: 'review' }
}

export function describeRefusal(call: Call): Refusal {
  const r: ReturnType<typeof bash> = call.tool === 'Bash' ? bash(call) : call.tool.startsWith('mcp__') ? connector(call) : other(call)
  const risk = [r.effect, r.says && `Claude says: “${r.says}”`].filter(Boolean).join(' ') || 'not known'
  const text = r.copy === 'approval'
    ? `I approve this one action, which Auto mode blocked:\n\n${r.action}\n${r.where ? `${r.where}\n` : ''}\nRiskiest effect: ${risk}\n\nDo it once, exactly as written. If anything about it has changed, stop and ask me here.`
    : `Auto mode blocked this: ${r.action}.${r.says ? ` You described it as: “${r.says}”.` : ''}\n\nShow me exactly what it would do, to which target, and its riskiest effect. Do not run it or try another way. Wait for me to approve it here.`
  return { title: `Auto mode blocked: ${oneLine(r.action, 90)}`, action: r.action, effect: r.effect, says: r.says, copy: r.copy, text }
}

// Whether a question is about a refused action: it names the same work. One that does not gets its
// own card, as ever, even when it asks for approval. The words are the action's, what Claude said of
// it, and the question already shown on the notice, so asking again in other words is caught too.
const ASKS_APPROVAL = /\b(approv(e|al|ing)|authori[sz](e|ation|ing)|permission|auto mode|type (it |this |that |your approval )?here)\b/gi
// Verbs too common to tie two pieces of work together by themselves.
const BROAD = new Set(['run', 'start', 'launch', 'send', 'post'])
const REPORTS_BLOCK = /\b(auto mode|blocked|refused|denied)\b/i
// The notice's own words for a call, which name no work.
const FRAME = /^(start the agent|a Bash command (that is not one readable step|that may contain a credential|starting:))/
// The branches, repositories, places and pull requests a question names, each as the words that have to
// be in the action too. "to use" and "to the new commit" name none.
const UNNAMED = new Set(['a', 'an', 'the', 'this', 'that', 'these', 'those', 'it', 'its', 'our', 'my', 'your', 'you', 'me', 'them', 'here', 'there', 'same', 'new', 'latest', 'current', 'other', 'which',
  'commit', 'commits', 'version', 'branch', 'tag', 'repo', 'repository', 'remote', 'one', 'now', 'proceed', 'continue', 'go', 'change', 'changes', 'fix', 'fixes', 'work', 'code', 'update', 'both', 'all', 'everything', 'directly', 'straight', 'again', 'and', 'or'])
const NAME = String.raw`#?[a-z0-9][\w./:@-]*`
const PLACES = [
  new RegExp(String.raw`\b(${NAME})\s+(?:branch|repo|repository|remote|environment)\b`, 'g'),
  new RegExp(String.raw`\b(?:to|into|onto|on)\s+((?:the|our|your)\s+${NAME}(?:\s+${NAME})?|${NAME})(?=\s*(?:[?.,;:!)]+(?:\s|$)|$)|\s+(?:and|now|on|in|from|for|with|so|branch|repo|repository|remote)\b)`, 'g'),
  new RegExp(String.raw`\b(?:push|merg)(?:e|ing)?\s+(?:the\s+)?(${NAME})(?=\s*(?:[?.,;:!)]+(?:\s|$)|$)|\s+(?:to|into|in|on)\b)`, 'g'),
  new RegExp(String.raw`\b(?:tag|branch)\s+(${NAME})(?=\s*(?:[?.,;:!)]+(?:\s|$)|$)|\s+(?:to|into|in|on)\b)`, 'g'),
  /\b(?:pull requests?|prs?)\s*#?(\d+)\b/g,
  /#(\d+)\b/g,
  // owner/repository or remote/branch, but not a file's path.
  /(?:^|\s)(?!\S*\.[a-z]{1,4}[?.,;:!)]*(?:\s|$))([a-z0-9][\w.-]*\/[\w./-]+)/g,
]
const partsOf = (t: string) => t.toLowerCase().match(/[a-z0-9_-]+/g) ?? []
function placesIn(question: string): string[][] {
  // An address is its repository, and its pull request when it has one.
  const text = question.toLowerCase().replace(/[`*"“”]/g, '').replace(/\bhttps?:\/\/[^\s/]+\//g, '').replace(/\/pull\/(\d+)/g, ' #$1').replace(/\.git\b/g, '')
  const acts = actsIn(text)
  // "permission to release" is the action; in "pushing to release" it is a branch.
  const isVerb = (w: string) => actsIn(w).size > 0 && acts.size === 1
  return PLACES.flatMap(p => [...text.matchAll(p)].map(m => partsOf(m[1]).filter(w => !UNNAMED.has(w) && !/^[0-9a-f]{7,40}$/.test(w) && !isVerb(w)))).filter(ws => ws.length)
}

// `reply` is the turn the question ended, or undefined when the agent posts it and there is none to read.
export function isAboutRefusal(notices: { action: string; says?: string | null; text?: string; question?: string | null }[], question: string, reply?: string): boolean {
  const isApproval = question.search(ASKS_APPROVAL) >= 0
  const isReported = REPORTS_BLOCK.test(`${question} ${reply ?? ''}`)
  const asked = [...namingWords(question.replace(ASKS_APPROVAL, ' '))]
  const acts = isApproval ? actsIn(question) : new Set<string>()
  const places = placesIn(question)
  return notices.some(n => {
    // "Do you approve?" names nothing else it could be about.
    if (!asked.length) return isApproval || isReported
    const work = `${n.action.replace(FRAME, '')} ${n.says ?? ''} ${n.question ?? ''}`
    // The same verb on another target is another action. The notice's text has the address and the
    // folder. An agent launch does not say what it would act on.
    if (!n.action.startsWith('start the agent')) {
      const known = new Set(partsOf(`${work} ${n.text ?? ''}`))
      // A merge does not say which branch it goes into, and that is nearly always the main one.
      if (/\bpr\b.*\bmerge\b/.test(n.action)) for (const w of ['main', 'master']) known.add(w)
      if (places.some(ws => !ws.every(w => known.has(w)))) return false
    }
    const named = namingWords(work)
    const shared = asked.filter(w => named.has(w))
    if (shared.some(w => w.length >= 6 && /\d/.test(w))) return true
    if ([...actsIn(work)].some(a => acts.has(a) && !BROAD.has(a))) return true
    // An agent's name need not say what it was to do, and the notice never shows its prompt.
    if (acts.size && n.action.startsWith('start the agent') && (isReported || reply === undefined)) return true
    // Asking approval, or reporting the block, needs less to tie the question to the action.
    return shared.length >= Math.min(2, asked.length) && (isApproval || isReported || shared.length * 2 >= asked.length)
  })
}
