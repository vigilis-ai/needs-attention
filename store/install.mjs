// A stable, anonymous id for this machine and account, so two people's card ids never collide
// in the ledger or the broker. Kept in a file beside the queue: the Mac's hostname changes
// with the network it is on, and an id derived from it alone sent every ask again under a
// new id each time it changed, so the ledger counted each ask twice.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, hostname, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { dataPaths } from './paths.mjs'

const ID_RE = /^[0-9a-f]{8}$/

export const derivedInstallId = () =>
  createHash('sha256').update(`${hostname()}\0${homedir()}\0${userInfo().uid}`).digest('hex').slice(0, 8)

export const installId = (env = process.env) => {
  if (env.AQ_LEDGER_INSTALL) return env.AQ_LEDGER_INSTALL
  const file = join(dataPaths(env).dataDir, 'install-id')
  try {
    const kept = readFileSync(file, 'utf8').trim()
    if (ID_RE.test(kept)) return kept
  } catch { /* first run on this machine */ }
  const id = derivedInstallId()
  try { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, id + '\n') } catch { /* read-only data dir: derive each time */ }
  return id
}

// The queue's own id, kept in the queue database. Every copy of the mod that reads this queue
// sends under it, whatever data folder or install-id file that copy sees: two copies that shared
// a queue but read the id from different files sent every ask once under each id, and again each
// time the other copy sent. The first copy to store an id keeps it; that id is taken from
// install-id (so a machine keeps the id it already had). A store that cannot be written (a
// read-only open) falls back to the file.
export function queueInstallId(db, env = process.env) {
  if (env.AQ_LEDGER_INSTALL) return env.AQ_LEDGER_INSTALL
  const stored = () => {
    try {
      const v = db.prepare("SELECT value FROM na_meta WHERE key = 'install_id'").get()?.value
      return ID_RE.test(String(v ?? '')) ? String(v) : null
    } catch { return null }
  }
  const kept = stored()
  if (kept) return kept
  const id = installId(env)
  try {
    db.exec('CREATE TABLE IF NOT EXISTS na_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    db.prepare("INSERT OR IGNORE INTO na_meta (key, value) VALUES ('install_id', ?)").run(id)
  } catch { return id }
  return stored() ?? id
}
