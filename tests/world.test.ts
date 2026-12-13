import { expect, test } from 'claude-code/testing'
import { domainOf, linksOf, parseBriefLine, workLinksFromConversation, workLinksFromLane, workLinksOf, WORLD } from '../hooks/detect.ts'
import type { World } from '../hooks/detect.ts'
import { world as empty } from '../world/empty.mjs'

const EMPTY = empty as World

// A small world of its own: GitHub issues, to show a world is all the core needs.
const GITHUB: World = {
  name: 'github',
  kinds: [{ key: 'issues', ledger: 'issue', describe: 'e.g. "#42"', brief: String.raw`^#\d{1,7}$`, find: String.raw`(?<![\w/])#\d{1,7}\b`, lane: String.raw`#\d{1,7}`, max: 2 }],
  briefLinks: 'the #issue the work serves, if known',
  domainRules: [['comms', /\bannounce\b/i]],
  securityLane: null,
}

test('the empty world links nothing and infers domains from the Type alone', async () => {
  expect(linksOf('ABC-12 XYZ-abc123', EMPTY)).toBeUndefined()
  expect(workLinksFromLane('inv-XYZ-abc123ABC-7086', EMPTY)).toBeUndefined()
  expect(workLinksFromConversation([{ role: 'user', text: 'ABC-5 ABC-5 ABC-5' }], EMPTY)).toBeUndefined()
  expect(workLinksOf({ lane: 'x-ABC-1', messages: [{ role: 'user', text: 'ABC-1' }] }, EMPTY)).toBeUndefined()
  expect(domainOf({ title: 'Post it to #engineering?' }, EMPTY)).toEqual({ domain: 'development', from: 'inferred' })
  expect(domainOf({ title: 'x', work_type: 'ops' }, EMPTY)).toEqual({ domain: 'release-ops', from: 'brief' })
  expect(domainOf({ title: 'x', lane: 'sec/finding-1' }, EMPTY).domain).toBe('development')
})

test('a world of its own needs nothing but its description', async () => {
  expect(linksOf('#42, #7; ABC-1', GITHUB)).toEqual({ issues: ['#42', '#7'] })
  expect(workLinksFromLane('fix-#42', GITHUB)).toEqual({ issues: ['#42'] })
  expect(workLinksFromConversation([{ role: 'user', text: 'see #42, not a/b#9' }], GITHUB)).toEqual({ issues: ['#42'] })
  expect(domainOf({ title: 'Announce it?' }, GITHUB).domain).toBe('comms')
})
