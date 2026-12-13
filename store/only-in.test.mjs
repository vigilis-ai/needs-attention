import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { loadOverlay, scopeOf } from './overlay.mjs'

const dirs = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
const base = { version: 1, enabled: false, name: 'Tester', preferences: [], reminders: [] }
function setup(onlyIn) {
  const home = mkdtempSync(join(tmpdir(), 'aq-only-in-'))
  dirs.push(home)
  const path = join(home, 'profile.json')
  writeFileSync(path, JSON.stringify(onlyIn === undefined ? base : { ...base, only_in: onlyIn }))
  const repo = (name, remote) => {
    const d = join(home, name)
    mkdirSync(d, { recursive: true })
    execFileSync('git', ['init', '-q', d])
    if (remote) execFileSync('git', ['-C', d, 'remote', 'add', 'origin', remote])
    return d
  }
  return { home, path, repo }
}

test('no only_in, or no profile: active everywhere', () => {
  const { home, path } = setup()
  assert.equal(scopeOf(home, path, home).active, true)
  assert.equal(scopeOf(home, join(home, 'missing.json'), home).active, true)
})

test('a ~/ folder covers itself and everything below it, not a sibling with the same prefix', () => {
  const { home, path } = setup(['~/dev/work'])
  mkdirSync(join(home, 'dev/work/app/src'), { recursive: true })
  mkdirSync(join(home, 'dev/workshop'), { recursive: true })
  assert.equal(scopeOf(join(home, 'dev/work'), path, home).active, true)
  assert.equal(scopeOf(join(home, 'dev/work/app/src'), path, home).active, true)
  assert.equal(scopeOf(join(home, 'dev/workshop'), path, home).active, false)
})

test('a GitHub org matches https and ssh remotes, case-insensitively; others stay off', () => {
  const { home, path, repo } = setup(['github.com/Acme-Co'])
  assert.equal(scopeOf(repo('a', 'https://github.com/acme-co/web.git'), path, home).active, true)
  assert.equal(scopeOf(repo('b', 'git@github.com:ACME-CO/api'), path, home).active, true)
  assert.equal(scopeOf(repo('c', 'git@github.com:acme-colab/api.git'), path, home).active, false)
  assert.equal(scopeOf(repo('d'), path, home).active, false)
})

test('only_in applies whether or not the overlay is enabled, and bad entries are refused', () => {
  const { home, path } = setup(['/nowhere'])
  assert.equal(loadOverlay(path).ok, true)
  assert.equal(scopeOf(home, path, home).active, false)
  for (const bad of [[], 'github.com/acme', ['relative/dir'], ['https://github.com/acme']]) {
    writeFileSync(path, JSON.stringify({ ...base, only_in: bad }))
    assert.match(loadOverlay(path).error, /only_in/)
  }
})
