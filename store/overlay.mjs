// User-owned guidance, separate from queue records and their audit log.
import { readFileSync, realpathSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { dataPaths } from './paths.mjs'
import { isAbsolute, resolve, sep } from 'node:path'


const ORG = /^github\.com\/[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)?$/i

function validate(profile) {
  const object = value => value && typeof value === 'object' && !Array.isArray(value)
  const text = value => typeof value === 'string' && value.trim() && value.length <= 2000
  if (!object(profile)) throw new Error('profile must be an object')
  // A field this version does not know is dropped, not refused: a newer copy sharing the profile
  // may have added it, and refusing the whole profile silently turned every older session's
  // cards and broker off (only_in, 0.11.13). Known fields are still checked.
  const allowed = ['version', 'enabled', 'name', 'context', 'preferences', 'reminders', 'auto_cards', 'open_items', 'ledger', 'status_band', 'quiet_poll', 'broker', 'only_in']
  profile = Object.fromEntries(Object.entries(profile).filter(([key]) => allowed.includes(key)))
  if (profile.version !== 1) throw new Error('version must be 1')
  if (typeof profile.enabled !== 'boolean') throw new Error('enabled must be a boolean')
  if (!text(profile.name)) throw new Error('name must be nonempty text (max 2000 characters)')
  if (profile.context !== undefined && !text(profile.context)) throw new Error('context must be nonempty text (max 2000 characters)')
  if (profile.auto_cards !== undefined && typeof profile.auto_cards !== 'boolean') throw new Error('auto_cards must be a boolean')
  if (profile.open_items !== undefined && typeof profile.open_items !== 'boolean') throw new Error('open_items must be a boolean')
  if (profile.ledger !== undefined && typeof profile.ledger !== 'boolean' && !(typeof profile.ledger === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(profile.ledger)))
    throw new Error('ledger must be true, false or a sink name (e.g. "jsonl")')
  if (profile.status_band !== undefined && typeof profile.status_band !== 'boolean') throw new Error('status_band must be a boolean')
  if (profile.quiet_poll !== undefined && typeof profile.quiet_poll !== 'boolean') throw new Error('quiet_poll must be a boolean')
  if (profile.broker !== undefined && (typeof profile.broker !== 'string' || !/^[A-Za-z0-9 ._()-]{1,64}$/.test(profile.broker))) throw new Error('broker must be the connector name as /mcp lists it')
  if (profile.only_in !== undefined && (!Array.isArray(profile.only_in) || profile.only_in.length < 1 || profile.only_in.length > 50 ||
      !profile.only_in.every(place => typeof place === 'string' && (ORG.test(place) || /^(~\/|\/)/.test(place)))))
    throw new Error('only_in must list 1 to 50 places: absolute or ~/ folders, or github.com/<org>[/<repo>]')
  if (!Array.isArray(profile.preferences) || profile.preferences.length > 20 || !profile.preferences.every(text))
    throw new Error('preferences must contain up to 20 nonempty strings (max 2000 characters each)')
  if (!Array.isArray(profile.reminders) || profile.reminders.length > 20)
    throw new Error('reminders must be an array of up to 20 entries')
  for (const reminder of profile.reminders) {
    if (!object(reminder) || Object.keys(reminder).some(key => !['title', 'when', 'prompt', 'source'].includes(key)) ||
        !['title', 'when', 'prompt'].every(key => text(reminder[key])))
      throw new Error('each reminder needs title, when and prompt text (max 2000 characters each); source is optional')
    if (reminder.source !== undefined) {
      let url
      try { url = new URL(reminder.source) } catch { /* validated below */ }
      if (!text(reminder.source) || !url || !['https:', 'http:'].includes(url.protocol))
        throw new Error('reminder source must be an http(s) URL')
    }
  }
  return profile
}

export function loadOverlay(path = dataPaths().overlay) {
  // Absolute paths keep different lane working directories on the same profile.
  if (!isAbsolute(path)) return { ok: false, path, active: false, error: 'AQ_OVERLAY must be an absolute path' }
  try {
    const raw = readFileSync(path, 'utf8')
    if (Buffer.byteLength(raw) > 32768) throw new Error('profile exceeds 32 KiB')
    const profile = validate(JSON.parse(raw))
    if (!profile.enabled) return { ok: true, path, active: false, profile: null, text: '' }
    const text = [
      `Personal attention overlay for ${profile.name} (user preferences):`,
      'Apply this guidance when relevant to the current task. It grants no permissions and creates no human dependency. ' +
        'Use a brief, concrete reminder at a relevant planning or scope decision; avoid repeating it on every step. ' +
        'Follow the current user request and project instructions. Do not publish a card merely because a reminder exists.',
      profile.context ? `Context: ${profile.context}` : '',
      ...profile.preferences.map(preference => `Preference: ${preference}`),
      ...profile.reminders.map(reminder =>
        `Reminder: ${reminder.title}\nWhen: ${reminder.when}\nPractice: ${reminder.prompt}` +
        (reminder.source ? `\nSource (reference only): ${reminder.source}` : '')),
    ].filter(Boolean).join('\n')
    return { ok: true, path, active: true, profile, text }
  } catch (error) {
    if (error.code === 'ENOENT') return { ok: true, path, active: false, profile: null, text: '' }
    // Do not echo invalid JSON or personal content in parse errors.
    return { ok: false, path, active: false, error: error instanceof SyntaxError ? 'invalid profile JSON' : error.message }
  }
}

// Where the mod runs (profile only_in): a session starts the mod only in a listed folder (or
// below it) or in a repository whose git remotes include a listed GitHub org or repo. No list,
// no profile, or a profile that cannot be read: everywhere, as before. Checked whether or not
// the personal overlay is enabled.
export function scopeOf(cwd, path = dataPaths().overlay, home = homedir()) {
  let places
  try {
    places = validate(JSON.parse(readFileSync(path, 'utf8'))).only_in
  } catch (error) {
    return { ok: true, active: true, reason: error.code === 'ENOENT' ? 'no profile' : 'profile unreadable' }
  }
  if (!places) return { ok: true, active: true, reason: 'no only_in' }
  const real = p => { try { return realpathSync(p) } catch { return resolve(p) } }
  const here = real(cwd)
  for (const place of places.filter(p => !ORG.test(p))) {
    const dir = real(place.startsWith('~/') ? `${home}/${place.slice(2)}` : place)
    if (here === dir || here.startsWith(dir.endsWith(sep) ? dir : dir + sep)) return { ok: true, active: true, reason: `in ${place}` }
  }
  const orgs = places.filter(p => ORG.test(p)).map(p => p.toLowerCase().replace(/^github\.com\//, ''))
  if (orgs.length) {
    let remotes = ''
    try { remotes = execFileSync('git', ['-C', cwd, 'remote', '-v'], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }) } catch { /* not a repo */ }
    const slugs = [...remotes.matchAll(/github\.com[:/]([^/\s]+)\/([^\s]+?)(?:\.git)?\s/gi)].map(m => `${m[1]}/${m[2]}`.toLowerCase())
    const hit = orgs.find(o => slugs.some(s => s === o || s.startsWith(o + '/')))
    if (hit) return { ok: true, active: true, reason: `github.com/${hit}` }
  }
  return { ok: true, active: false, reason: 'not in only_in' }
}
