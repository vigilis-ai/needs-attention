// The mod credits a lane's check only from its own exact, foreground, completed Bash run (aq-voc.9).
import { expect, mock, test } from 'claude-code/testing'
import { authFailureReported } from '../store/tools.mjs'

const CHECK = 'fake-aws sts get-caller-identity'

function harness(on: any, bash: { isError?: boolean; result?: Record<string, unknown> }) {
  const observes: any[] = []
  const ok = (v: unknown) => ({ value: { exitCode: 0, stdout: JSON.stringify(v), stderr: '' } })
  on('process.run', (_: any, e: any) => {
    const cmd = e.argv[3]
    const args = JSON.parse(e.argv[4] ?? '{}')
    if (cmd === 'observe') observes.push(args)
    if (cmd === 'sync') return ok({ ok: true, owner: true, now: '2026-11-10T00:00:00Z', requests: [], pending: [], watch: [{ id: 'nk-v', verify_command: CHECK }] })
    return ok({ ok: true, matched: [] })
  })
  on('tool.run', { tool: 'Bash' }, () => ({ result: { stdout: '', stderr: '', interrupted: false, ...(bash.result ?? {}) }, ...(bash.isError ? { isError: true } : {}) }))
  on('session.id', () => ({ value: 's-test' }))
  on('env.get', (_: any, e: any) => ({ value: e.name === 'AQ_LANE' ? 'lane-v' : undefined }))
  on('tool.register', (_: any, e: any) => ({ value: { tool: `mcp__needs-attention__${e.name}` } }))
  on('command.register', () => ({ value: { command: 'needs-attention' } }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  return observes
}

async function run($: any, on: any, command: string, extra: Record<string, unknown>, bash: { isError?: boolean; result?: Record<string, unknown> } = {}) {
  const clock = mock.clock(on)
  const observes = harness(on, bash)
  await $.session.start({ cwd: '/w/lane-v', surface: 'terminal', isInteractive: true })
  await clock.advance(2000)
  await $.tool.call({ tool: 'Bash', command, ...extra } as any)
  return observes
}

for (const command of [`echo "${CHECK}"`, `# ${CHECK}`, `${CHECK} || true`, `${CHECK} | cat`, `bash -c "${CHECK}"`, `cd /tmp && ${CHECK}`]) {
  test(`not a check: ${command}`, async ($, on) => {
    expect((await run($, on, command, {})).length).toBe(0)
  })
}

test('not a check: the exact command run in the background', async ($, on) => {
  expect((await run($, on, CHECK, { run_in_background: true }, { result: { backgroundTaskId: 'b1' } })).length).toBe(0)
})

test('not a check: an exit code the tool reinterpreted as success', async ($, on) => {
  expect((await run($, on, CHECK, {}, { result: { returnCodeInterpretation: 'No matches found' } })).length).toBe(0)
})

test('not a check: an interrupted or timed-out run', async ($, on) => {
  expect((await run($, on, CHECK, {}, { result: { interrupted: true } })).length).toBe(0)
})

test('the exact check in the foreground is observed with its own success', async ($, on) => {
  const obs = await run($, on, `  ${CHECK} `, {})
  expect(obs.length).toBe(1)
  expect(obs[0].ok).toBe(true)
  expect(obs[0].command).toBe(CHECK)
  expect(JSON.stringify(obs[0]).includes('stdout')).toBe(false)
})

test('the exact check failing is observed as a failure', async ($, on) => {
  const obs = await run($, on, CHECK, {}, { isError: true })
  expect(obs.length).toBe(1)
  expect(obs[0].ok).toBe(false)
})

test('AWS request and SSO expiry diagnostics can reach a successful pipeline', () => {
  expect(authFailureReported('An error occurred (RequestExpired) when calling the ListBuckets operation', false)).toBe(true)
  expect(authFailureReported('The SSO session associated with this profile has expired or is otherwise invalid.', false)).toBe(true)
  expect(authFailureReported('Token has expired is an example error', false)).toBe(false)
})
