import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { PushCard } from '../types'
import * as diag from './diag.ts'

const card = atom({ plugin: 'needs-attention', key: 'pushCard' } as const, null)
const REVIEW_MS = 10 * 60_000
const SAFE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_./-]{0,254}$/
const SAFE_PUSH_URL = /^(?:https:\/\/[A-Za-z0-9.-]+(?::\d+)?\/[A-Za-z0-9_./-]+|(?:ssh:\/\/)?[A-Za-z0-9_.-]+@[A-Za-z0-9.-]+[:/][A-Za-z0-9_./-]+|(?:file:\/\/)?\/[A-Za-z0-9_./ -]+)$/
const PUSH_MARK = /(?:^| )needsattention\.approval=([a-f0-9-]+)(?: |$)/
const quote = (word: string) => "'" + word.replaceAll("'", "'\"'\"'") + "'"

type Review = {
  card: PushCard
  session: string
  command: string
  text: string
  turn?: string
  called?: true
}

// The permission-bearing state lives in the requesting Claude process only.
let review: Review | null = null
let preparing = false

async function git($: any, cwd: string, args: string[]) {
  const result = await $.process.run(['git', '-C', cwd, ...args], { timeoutMs: 3000 })
  if (result.exitCode !== 0) throw new Error('Could not verify the Git repository, branch or remote.')
  return result.stdout.trim()
}

async function inspect($: any, remote: string, branch: string) {
  if (!SAFE_NAME.test(remote) || !SAFE_NAME.test(branch) || branch.startsWith('refs/'))
    throw new Error('Supply a remote name and one destination branch name.')
  const cwd = await $.session.cwd()
  const root = await git($, cwd, ['rev-parse', '--show-toplevel'])
  const [commit, url] = await Promise.all([
    git($, root, ['rev-parse', '--verify', 'HEAD^{commit}']),
    git($, root, ['remote', 'get-url', '--push', '--all', remote]),
    git($, root, ['check-ref-format', 'refs/heads/' + branch]),
  ])
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(commit) || !SAFE_PUSH_URL.test(url))
    throw new Error('A push needs a commit and one HTTPS, SSH or local remote address without embedded credentials.')
  if (!root.startsWith('/') || /[\u0000-\u001f\u007f]/.test(root))
    throw new Error('The repository path could not be verified.')
  return { root, remote, url, branch, commit }
}

function commandFor(p: PushCard) {
  return ['git', '-C', quote(p.root), '-c', 'remote.' + p.remote + '.mirror=false',
    '-c', 'push.pushOption=', '-c', 'needsattention.approval=' + p.id,
    'push', '--no-force', '--no-mirror', '--no-tags', '--no-follow-tags', '--recurse-submodules=no',
    '--', quote(p.remote), quote(p.commit + ':refs/heads/' + p.branch)].join(' ')
}

async function finish($: any, request: Review, status: 'pushed' | 'closed', note: string) {
  if (review !== request) return
  review = null
  await update($, card, () => ({ ...request.card, status, note }))
}

async function matchesReview($: any, request: Review) {
  if (Date.now() >= request.card.expires || request.session !== await $.session.id()) return false
  const now = await inspect($, request.card.remote, request.card.branch)
  return now.root === request.card.root && now.commit === request.card.commit && now.url === request.card.url
}

async function approve($: any, id: string) {
  const request = review
  if (!request || request.card.id !== id) {
    void $.ui.toast('This push review ended. Ask Claude for a new push card.')
    return
  }
  if (request.card.status !== 'review') return
  diag.note('push-review', 'approval pressed')
  if (Date.now() >= request.card.expires) return finish($, request, 'closed', 'Review expired. Ask Claude for a new push card.')
  request.card.status = 'approved' // Consumed before the first await, including repeated presses.
  await update($, card, () => ({ ...request.card }))
  try {
    const submitted = await $.prompt.submit({
      text: request.text,
      asUser: true,
      consent: 'I pressed Push this commit for ' + request.card.commit + ' in ' + request.card.root +
        ' to ' + request.card.url + ' branch ' + request.card.branch + '.',
    })
    if (submitted?.drop) {
      await finish($, request, 'closed', 'Claude did not accept the approval prompt. Ask for a new push card.')
    }
  } catch {
    await finish($, request, 'closed', 'Claude could not accept this approval. Ask for a new push card.')
  }
}

export function pushApprovalTool($: any) {
  return $.tool.register({
    name: 'attention_request_push',
    isDeferred: false,
    description: 'Ask the person to approve one ordinary git push of this repository’s current commit to one remote branch. ' +
      'Use when their explicit instruction is needed, after tests and repository policy checks. ' +
      'The requesting terminal shows the exact scope and the person can press Push this commit there. Once proposed, yield and let the approval start the push turn.',
    inputSchema: {
      type: 'object', required: ['remote', 'branch'], additionalProperties: false,
      properties: {
        remote: { type: 'string', description: 'Configured remote name, for example origin.' },
        branch: { type: 'string', description: 'Destination branch without refs/heads/.' },
      },
    },
  })
}

export function registerPushApproval(on: Parameters<Register>[0]) {
  on('ui.press', { element: 'approve-push' }, ($, e, next) => {
    if (e.surface === 'terminal' && e.component === 'Pane' && e.requestId === 'needs-attention' &&
        next.origin.plugin === 'engine' && next.origin.tier === 'core') return next(e)
    void $.ui.toast('Approve this push from the requesting terminal.')
    return { element: e.element }
  })

  on('tool.run', { tool: 'mcp__needs-attention__attention_request_push' }, async ($, e) => {
    const input = e as { remote?: string; branch?: string; agentId?: string }
    if (input.agentId !== undefined) return { result: 'Ask for the push review from the main conversation.' }
    if (preparing || (review && review.card.expires > Date.now()))
      return { result: 'This terminal already has a push card. Ask the user to finish or cancel it.' }
    if (typeof input.remote !== 'string' || typeof input.branch !== 'string')
      return { result: 'A configured remote and destination branch are required.' }
    preparing = true
    try {
      const session = await $.session.id()
      const scope = await inspect($, input.remote, input.branch)
      if (session !== await $.session.id()) return { result: 'The conversation changed while preparing the push.' }
      const proposed: PushCard = { ...scope, id: crypto.randomUUID(), expires: Date.now() + REVIEW_MS, status: 'review' }
      const command = commandFor(proposed)
      const text = 'Needs Attention push review. Use only the exact Bash command below and report its result. If the command is refused, stop and report why.\n\n' + command
      review = { card: proposed, session, command, text }
      await update($, card, () => ({ ...proposed }))
      void $.ui.toast('Push review ready in /needs-attention in this terminal.')
      return { result: 'Push review is ready. Ask the person to choose Push this commit in /needs-attention in this terminal. Do not run the push yourself.' }
    } catch {
      return { result: 'Could not prepare a verified push. Check the repository, current commit, remote and destination branch.' }
    } finally { preparing = false }
  })
}

export function rejectUnapprovedPushPrompt(e: any, isByPerson: boolean) {
  if (!isReviewedPush(e.text)) return
  const request = review
  if (!request || e.text !== request.text || request.card.status !== 'approved' || request.turn ||
      !isByPerson || Date.now() >= request.card.expires)
    return { drop: 'This push requires a new approval in the requesting terminal.' }
}

export function startPushTurn(e: any) {
  if (review?.card.status === 'approved' && !review.turn && e.agentId === undefined &&
      e.text === review.text && Date.now() < review.card.expires) {
    review.turn = e.turnId
    diag.note('push-review', 'reviewed push turn started')
  }
}

export function isReviewedPush(command: unknown) {
  return typeof command === 'string' && PUSH_MARK.test(command)
}

export async function guardPushCall($: any, e: any, next: any) {
  const request = review
  const command = e.tool === 'Bash' ? e.command : ''
  const marked = PUSH_MARK.test(command)
  if (!marked && (!request?.turn || e.agentId !== undefined)) return next(e)
  if (!request?.turn || request.called || e.agentId !== undefined || command !== request.command)
    return { deny: 'Only the exact push reviewed in Needs Attention can run in this approval turn.' }
  if (e.run_in_background === true || e.dangerouslyDisableSandbox === true)
    return { deny: 'The reviewed push must run in the foreground with normal sandbox permissions.' }
  request.called = true
  const result = await next(e)
  if (result.deny !== undefined)
    await finish($, request, 'closed', 'Claude denied the push. Review its native permission message.')
  return result
}

export async function runReviewedPush($: any, e: any, next: any) {
  if (!PUSH_MARK.test(e.command)) return next(e)
  const request = review
  if (!request?.turn || !request.called || e.command !== request.command)
    return { deny: 'This push no longer has a live Needs Attention approval.' }
  if (!(await matchesReview($, request).catch(() => false)) || review !== request) {
    await finish($, request, 'closed', 'The repository, commit, remote or session changed. Ask for a new review.')
    return { deny: 'The reviewed Git scope is no longer current.' }
  }
  const result = await next(e)
  const output = result.result
  const success = result.deny === undefined && result.isError !== true && output && typeof output === 'object' &&
    !output.interrupted && !output.timedOutAfterMs && !output.backgroundTaskId &&
    !output.backgroundedByUser && !output.backgroundedToDeliverMessage && !output.backgroundedByTurnAbort
  await finish($, request, success ? 'pushed' : 'closed', success ? 'Push completed.' : 'Push did not complete. Review the Bash result before retrying.')
  return result
}

export async function completePushTurn($: any, turnId: string) {
  if (review?.turn === turnId)
    await finish($, review, 'closed', 'Claude did not run the reviewed push. Ask for a new push card.')
}

export async function clearPushApproval($: any) {
  review = null
  await update($, card, () => null)
}

export async function renderPushApproval($: any, { Box, Text, Button }: any, keyOnly: boolean, surface: string) {
  const p = await read($, card)
  if (!p) return null
  const live = review?.card.id === p.id && Date.now() < p.expires
  const waiting = !!live && p.status === 'review'
  const canApprove = surface === 'terminal' && waiting
  const element = (
    <Box flexDirection="column" borderStyle="round" paddingX={1}>
      <Text bold>Review push</Text>
      <Text>Repository: {p.root}</Text>
      <Text>Remote: {p.remote} · {p.url}</Text>
      <Text>Branch: {p.branch}</Text>
      <Text>Commit: {p.commit}</Text>
      {canApprove && <Box flexDirection="row" columnGap={1}>
        <Button key="approve-push" variant="primary" {...(keyOnly ? { plain: true, hotkey: 'p' } : {})}
          label={keyOnly ? 'p: Push this commit' : 'Push this commit'} onPress={() => approve($, p.id)} />
        <Button key="cancel-push" {...(keyOnly ? { plain: true, hotkey: 's' } : {})}
          label={keyOnly ? 's: Cancel push' : 'Cancel push'} onPress={() => {
            const request = review
            if (request?.card.id === p.id && request.card.status === 'review')
              return finish($, request, 'closed', 'Push cancelled.')
          }} />
      </Box>}
      {p.status === 'review' && live && !canApprove && <Text dimColor>Approve in the requesting terminal.</Text>}
      {p.status === 'approved' && live && <Text>Approved · waiting for Claude to run this push</Text>}
      {(p.status === 'review' || p.status === 'approved') && !live && (
        <Text color="yellow">This push review ended. Ask Claude for a new push card.</Text>
      )}
      {p.note && <Text color={p.status === 'pushed' ? 'green' : 'yellow'}>{p.note}</Text>}
    </Box>
  )
  return { waiting, live: !!live, element }
}
