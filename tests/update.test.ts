// /needs-attention update: install the newest version once, then /reload-plugins in this session.
import { expect, mock, test } from 'claude-code/testing'
import { freshnessNext } from '../hooks/register.tsx'
import { subcommandOf } from '../hooks/detect.ts'

test('the advice for a session behind says /reload-plugins and /needs-attention update, never restart', () => {
  const reload = freshnessNext({ kind: 'restart', version: '0.13.6' }, 'acme-toolkit')
  expect(reload).toContain('/reload-plugins')
  expect(reload).toContain('0.13.6')
  const update = freshnessNext({ kind: 'update', version: '0.13.6' }, 'acme-toolkit')
  expect(update).toContain('/needs-attention update')
  for (const text of [reload, update]) {
    expect(text).not.toContain('restart')
    expect(text).not.toContain('--resume')
  }
})

test('update, upgrade and reload all name the update subcommand', () => {
  for (const word of ['update', 'upgrade', 'reload', 'UPDATE']) expect(subcommandOf(word).name).toBe('update')
})

test('a dev copy says /reload-plugins loads its code, and runs no claude command', async ($, on) => {
  mock.clock(on)
  mock.env(on, { AQ_LANE: 'dev' })
  const argvs: string[][] = []
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'sess' }))
  on('session.messages', () => ({ value: [] }))
  on('tool.register', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  on('process.run', (_: any, e: any) => {
    argvs.push([...e.argv])
    const data = e.argv[3] === 'sync' ? { ok: true, owner: true, requests: [], pending: [], watch: [], overlay: {} } : { ok: true }
    return { value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '' } }
  })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const { text } = await ($ as any).command.run({ command: 'needs-attention', args: 'update' })
  expect(text).toContain('dev copy')
  expect(text).toContain('/reload-plugins')
  expect(argvs.some(a => a[0] === 'claude')).toBe(false)
})
