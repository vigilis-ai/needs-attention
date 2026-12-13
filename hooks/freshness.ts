// Which version this session runs against what is installed and what the marketplace
// publishes, and /needs-attention update. Session-wide state lives here; register.tsx reads it.
import * as trace from './trace.ts'
import * as diag from './diag.ts'

// --- version freshness -----------------------------------------------------------------------
// A session keeps the mod it started with, however long it runs, and Claude Code refreshes a
// marketplace only when its auto-update is on: in November 2026 every session on one Mac ran
// 0.12.13 for days while 0.12.15 had already fixed the broker timeouts they kept hitting. So the
// mod says when it is behind, in the doctor and on the band:
//   - "restart": a newer version is installed than this session runs (Claude Code updated it);
//   - "update": the marketplace publishes a newer version than is installed (`git fetch` of the
//     marketplace's checkout, at start and then hourly, read-only: it never pulls or installs).
// A dev copy (loaded from a plugin dir, no version in its manifest) is never behind.
export type Freshness = { running: string | null; installed: string | null; published: string | null; checkedAt: number; marketplace: string | null; plugin?: string | null }
const FRESHNESS_EVERY_MS = 3_600_000
export const freshness: Freshness = { running: null, installed: null, published: null, checkedAt: 0, marketplace: null }
let freshnessRunning = false
export function newerVersion(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false
  const pa = a.split('.').map(n => parseInt(n, 10) || 0)
  const pb = b.split('.').map(n => parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0)
  return false
}
export function staleness(f: Pick<Freshness, 'running' | 'installed' | 'published'>): { kind: 'restart' | 'update'; version: string } | null {
  if (!f.running) return null
  // Published beyond what is installed: update (which then needs the restart too).
  const have = newerVersion(f.installed, f.running) ? f.installed : f.running
  if (newerVersion(f.published, have)) return { kind: 'update', version: f.published! }
  if (newerVersion(f.installed, f.running)) return { kind: 'restart', version: f.installed! }
  return null
}
async function readJson($: any, path: string) { try { return JSON.parse(await $.fs.read(path)) } catch { return null } }
async function git($: any, location: string, args: string[], timeoutMs: number) {
  return $.process.run(['git', '-C', location, ...args], { timeoutMs })
}
async function claudeCli($: any, argv: string[]) {
  trace.count('claude plugin processes started')
  const r = await trace.timed<any>(`update: claude ${argv.slice(0, 2).join(' ')}`, () => $.process.run(['claude', ...argv], { timeoutMs: 120_000 }))
  if (r.exitCode !== 0) throw new Error(`claude ${argv.join(' ')} failed (exit ${r.exitCode}): ${String(r.stderr || r.stdout).trim().split('\n').slice(-2).join(' ').slice(0, 300)}`)
}
export async function checkFreshness($: any, now: number, force = false) {
  if (freshnessRunning || (!force && freshness.checkedAt && now - freshness.checkedAt < FRESHNESS_EVERY_MS)) return
  freshnessRunning = true
  try {
    freshness.checkedAt = now
    const root = String($.plugin.root ?? '')
    freshness.running = (await readJson($, `${root}/.claude-plugin/plugin.json`))?.version ?? null
    // Installed from a marketplace: <plugins>/cache/<marketplace>/<plugin>/<version>.
    const m = root.match(/^(.*)\/cache\/([^/]+)\/([^/]+)\/[^/]+$/)
    if (!freshness.running || !m) return
    const [, pluginsDir, marketplace, plugin] = m
    freshness.marketplace = marketplace
    freshness.plugin = plugin
    const installed = await readJson($, `${pluginsDir}/installed_plugins.json`)
    const entries = (installed?.plugins ?? installed)?.[`${plugin}@${marketplace}`]
    freshness.installed = Array.isArray(entries) ? (entries.map((x: any) => x?.version).filter(Boolean).sort((a: string, b: string) => (newerVersion(a, b) ? -1 : 1))[0] ?? null) : null
    const location = (await readJson($, `${pluginsDir}/known_marketplaces.json`))?.[marketplace]?.installLocation
    if (!location) return
    await trace.timed<any>('freshness: git fetch marketplace', () => git($, location, ['fetch', '--quiet', 'origin'], 20_000)).catch(() => null)
    const shown = await trace.timed<any>('freshness: git show', () => git($, location, ['show', `origin/HEAD:plugins/${plugin}/.claude-plugin/plugin.json`], 5_000)).catch(() => null)
    if (shown?.exitCode === 0) { try { freshness.published = JSON.parse(shown.stdout)?.version ?? null } catch { /* keep the last */ } }
  } finally {
    freshnessRunning = false
    // Which code this session runs against what is installed: a pane that misbehaves after an update
    // that was not yet loaded shows up here as "running X, installed Y".
    const v = `running ${freshness.running ?? 'dev copy'} · installed ${freshness.installed ?? '?'} · published ${freshness.published ?? '?'}`
    if (v !== lastVersionNote) { lastVersionNote = v; diag.note('version', v) }
  }
}
let lastVersionNote = ''
// /reload-plugins loads an installed version into a running session: no restart, no --resume.
export const freshnessNext = (s: NonNullable<ReturnType<typeof staleness>>, _marketplace: string | null) =>
  s.kind === 'restart'
    ? `/reload-plugins (or /needs-attention update) to load ${s.version}`
    : `/needs-attention update installs ${s.version} and reloads this session; turn on auto-update for the marketplace in /plugin so new sessions start current`

// /needs-attention update: install the newest published version (once: with 50 to 100 sessions on
// one machine, the first one to run it installs and the rest find it installed), then reload this
// session's plugins. Each open session still reloads by itself.
let updating = false
export async function updateCommand($: any): Promise<{ text: string }> {
  if (updating) return { text: 'needs-attention: an update is already running in this session.' }
  updating = true
  try {
    await checkFreshness($, Number(await $.clock.now()), true)
    const { marketplace, plugin } = freshness
    if (!freshness.running || !marketplace || !plugin)
      return { text: 'needs-attention: this session runs a dev copy, loaded from a folder rather than a marketplace. /reload-plugins loads its latest code.' }
    const lines: string[] = []
    let behind = staleness(freshness)
    if (behind?.kind === 'update') {
      try {
        await claudeCli($, ['plugin', 'marketplace', 'update', marketplace])
        await claudeCli($, ['plugin', 'update', `${plugin}@${marketplace}`])
      } catch (err) {
        return { text: `needs-attention: could not install ${behind.version}: ${String((err as Error)?.message ?? err)}\nIn a terminal: claude plugin marketplace update ${marketplace} && claude plugin update ${plugin}@${marketplace}, then /reload-plugins here.` }
      }
      await checkFreshness($, Number(await $.clock.now()), true)
      lines.push(`Installed ${freshness.installed ?? behind.version}.`)
      behind = staleness(freshness)
    }
    if (!behind) return { text: `needs-attention: ${freshness.running} is the newest version; nothing to do.` }
    if (behind.kind === 'update') return { text: `needs-attention: ${behind.version} is published but did not install (installed: ${freshness.installed ?? 'unknown'}). Try claude plugin update ${plugin}@${marketplace} in a terminal.` }
    // Queued by Claude Code until this command has finished and the session is idle.
    const version = behind.version
    void $.command.run({ command: 'reload-plugins' }).catch(() =>
      $.ui.toast(`needs-attention: ${version} is installed; run /reload-plugins to load it`))
    lines.push(`Reloading plugins to load ${version}. If nothing reloads, run /reload-plugins. Other open sessions load it with /needs-attention update or /reload-plugins.`)
    return { text: `needs-attention: ${lines.join(' ')}` }
  } finally {
    updating = false
  }
}
