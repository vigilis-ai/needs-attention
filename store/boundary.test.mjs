// The line between the core and a layer of your own. The core is the folders below; a layer
// (your world, sink and edge) lives in a folder of its own, and the core reaches it only through
// the three selectors (world/active.mjs, sinks/active.mjs, edges/active.mjs), so pointing them
// at the generic world, sink and edge gives a build that carries none of it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, normalize, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const MOD = join(dirname(fileURLToPath(import.meta.url)), '..')
const SELECTORS = ['world/active.mjs', 'sinks/active.mjs', 'edges/active.mjs']
const CORE = ['hooks', 'codex', 'types', 'tests', 'store', 'world', 'sinks', 'edges', 'bin', 'examples']

function* files(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) { if (name !== 'node_modules') yield* files(p) }
    else yield relative(MOD, p).split(sep).join('/')
  }
}
const core = [...files(MOD)].filter(rel => CORE.includes(rel.split('/')[0]))

test('the core reaches a layer only through the three selectors', () => {
  const leaks = []
  for (const rel of core) {
    if (SELECTORS.includes(rel) || !/\.(m?[jt]sx?|d\.mts)$/.test(rel)) continue
    const text = readFileSync(join(MOD, rel), 'utf8')
    for (const [, spec] of text.matchAll(/(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g)) {
      const top = normalize(join(dirname(rel), spec)).split(sep)[0]
      if (top !== '..' && !CORE.includes(top)) leaks.push(`${rel} → ${spec}`)
    }
  }
  assert.deepEqual(leaks, [], `import a layer only from ${SELECTORS.join(', ')}`)
})

test('each selector is one export line', () => {
  for (const rel of SELECTORS) {
    const code = readFileSync(join(MOD, rel), 'utf8').split('\n').filter(l => l.trim() && !l.trim().startsWith('//'))
    assert.equal(code.length, 1, `${rel}: one export line`)
    assert.match(code[0], /^export \{ (world|sink|edge) \} from '\.\.?\/[\w/.-]+\.mjs'$/, rel)
  }
})
