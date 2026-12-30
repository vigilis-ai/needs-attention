// A queue that cannot be read is not a lane held by someone else. The tools, the pane and the doctor
// say what is wrong, so nobody goes looking for a session that does not exist.
import { expect, mock, test } from 'claude-code/testing'

const OLD_NODE = `node:internal/modules/esm/translators:391
    throw new ERR_UNKNOWN_BUILTIN_MODULE(url);
          ^

Error [ERR_UNKNOWN_BUILTIN_MODULE]: No such built-in module: node:sqlite
    at ModuleLoader.builtinStrategy (node:internal/modules/esm/translators:391:11) {
  code: 'ERR_UNKNOWN_BUILTIN_MODULE'
}

Node.js v20.20.2
`
const crash = (stderr: string) => ({ value: { exitCode: 1, stdout: '', stderr } })
const says = (data: any) => ({ value: { exitCode: 0, stdout: JSON.stringify(data), stderr: '' } })
const synced = (over: any = {}) => ({ ok: true, owner: true, now: '2026-12-29T12:00:00Z', requests: [], pending: [], watch: [], ...over })

async function open($: any, on: any, store: () => any) {
  const clock = mock.clock(on), toasts: string[] = []
  mock.env(on, { AQ_LANE: 'web', AQ_PANE: '1' })
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'sess' }))
  on('session.messages', () => ({ value: [] }))
  on('tool.register', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', (_: any, e: any) => { toasts.push(JSON.stringify(e)); return { value: undefined } })
  on('process.run', () => store())
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await clock.advance(6000)
  const ui = await $.ui.mount({ plugin: 'needs-attention', surface: 'terminal', component: 'Pane', requestId: 'needs-attention', props: { bodyColumns: 100 } })
  const publish = async () => JSON.parse((await $.tool.call({ tool: 'mcp__needs-attention__attention_publish', kind: 'checkin', title: 't', ask: 'a', blocked: 'b', continues: 'c', defer_consequence: 'd' } as any)).result)
  return { clock, toasts, ui, publish }
}

test('a Node without SQLite is named, with the version found and what to do', async ($, on) => {
  const f = await open($, on, () => crash(OLD_NODE))
  const out = await f.publish()
  expect(out.ok).toBe(false)
  expect(out.error).toContain('Node 22.13 or later')
  expect(out.error).toContain('v20.20.2')
  expect(out.error).not.toContain('another')
  expect(out.next).toMatch(/nothing was recorded/i)
  expect(out.next).toMatch(/tell the user directly/i)
  expect(await f.ui.find({ type: 'Text', text: /Node 22\.13 or later.*v20\.20\.2/ })).toBeDefined()
  expect(await f.ui.find({ type: 'Text', text: /not owner/ })).toBeUndefined()
  const doctor: any = await ($ as any).command.run({ command: 'needs-attention', args: 'doctor' })
  expect(doctor.text).toMatch(/Local queue[^\n]*Node 22\.13 or later/)
  expect(f.toasts.filter(t => /Node 22\.13/.test(t)).length).toBe(1)
})

test('any other store failure gives its own error, and clears once the queue reads again', async ($, on) => {
  let isBroken = true
  const f = await open($, on, () => isBroken ? crash('file:///x/aq.mjs:9\n\nError: unable to open database file\n    at open (x)\n\nNode.js v24.19.0\n') : says(synced()))
  const out = await f.publish()
  expect(out.error).toContain('unable to open database file')
  expect(out.error).not.toContain('another')
  expect(await f.ui.find({ type: 'Text', text: /unable to open database file/ })).toBeDefined()
  isBroken = false
  await f.clock.advance(2000)
  expect(await f.ui.find({ type: 'Text', text: /unable to open database file/ })).toBeUndefined()
  expect((await f.publish()).ok).toBe(true)
})

test('a lane another session holds is still reported as that', async ($, on) => {
  const f = await open($, on, () => says(synced({ owner: false, holder: 'other' })))
  expect((await f.publish()).error).toContain('held by another live session')
})

test('an error kept across a reload clears once the queue reads again', async ($, on) => {
  // The reloaded module knows of no error; the pane still shows the kept one.
  let kept: any = { value: 'unable to open database file', version: 1 }
  on('state.get', (_: any, e: any, next: any) => (e.key === 'queueFault' ? { value: kept } : next(e)))
  on('state.set', (_: any, e: any, next: any) => {
    if (e.key !== 'queueFault') return next(e)
    kept = { value: e.value, version: kept.version + 1 }
    return { value: { isSet: true, version: kept.version } }
  })
  const f = await open($, on, () => says(synced()))
  expect((await f.publish()).ok).toBe(true)
  expect(kept.value).toBeNull()
  expect(await f.ui.find({ type: 'Text', text: /unable to open database file/ })).toBeUndefined()
})
