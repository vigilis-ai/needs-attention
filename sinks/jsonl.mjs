// A sink that appends each record as one JSON line to a file: AQ_LEDGER_FILE, else ledger.jsonl
// in the data folder. A record is sent again, with the same id, each time it changes (opened,
// answered, closed), so a reader keeps the last line for each id.
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { dataPaths } from '../store/paths.mjs'

function post(records, env = process.env) {
  const file = env.AQ_LEDGER_FILE || join(dataPaths().dataDir, 'ledger.jsonl')
  appendFileSync(file, records.map(r => JSON.stringify(r) + '\n').join(''))
  return records.length
}

export const sink = { name: 'jsonl', describe: 'one JSON line per record, in a local file', post }
