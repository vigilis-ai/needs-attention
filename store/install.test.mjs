// The install id is kept beside the queue, so a hostname that changes with the network does
// not give the same machine a new id (and the ledger a second copy of every ask).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { derivedInstallId, installId } from './install.mjs'

const env = () => ({ AQ_DATA_DIR: mkdtempSync(join(tmpdir(), 'na-install-')) })

test('the first call derives the id from the machine and writes it beside the queue; later calls read the file', () => {
  const e = env()
  const first = installId(e)
  assert.match(first, /^[0-9a-f]{8}$/)
  assert.equal(first, derivedInstallId())
  assert.equal(readFileSync(join(e.AQ_DATA_DIR, 'install-id'), 'utf8').trim(), first)
  writeFileSync(join(e.AQ_DATA_DIR, 'install-id'), 'cafe1234\n')
  assert.equal(installId(e), 'cafe1234')
})

test('a file that does not hold an id is replaced, and AQ_LEDGER_INSTALL always wins', () => {
  const e = env()
  writeFileSync(join(e.AQ_DATA_DIR, 'install-id'), 'not an id')
  assert.equal(installId(e), derivedInstallId())
  assert.equal(installId({ ...e, AQ_LEDGER_INSTALL: 'feedbeef' }), 'feedbeef')
})
