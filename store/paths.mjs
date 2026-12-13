// Durable data belongs to the user, never to a versioned plugin cache.
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

export function dataPaths(env = process.env, home = homedir()) {
  const dataDir = env.AQ_DATA_DIR || join(home, '.local', 'share', 'needs-attention')
  const db = env.AQ_DB || join(dataDir, 'queue.db')
  const overlay = env.AQ_OVERLAY || join(dataDir, 'profile.json')
  for (const [name, value] of [['AQ_DATA_DIR', dataDir], ['AQ_DB', db], ['AQ_OVERLAY', overlay]])
    if (!isAbsolute(value)) throw new Error(`${name} must be an absolute path`)
  return { dataDir, db, overlay }
}
