/**
 * One-time import of existing GitHub persona-bot definitions, issue bindings and App keys from a SuperAgent state
 * directory into the Bots store. The source database is opened read-only and is never written; a copy that fails leaves the
 * Bots state as it was, and once the import marker is set the source is never opened again.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { APP_LOGIN, type BotsStore, type GithubBot } from './store.ts'

/** The key of the import marker in the Bots store's own key-value table; while it is set, the source is never read again. */
export const IMPORT_KEY = 'import'

/** What one import attempt did: `skipped` when there is nothing to copy, `unavailable` when it could not run and wrote nothing. */
export interface ImportOutcome {
  status: 'imported' | 'skipped' | 'unavailable'
  detail: string
  bots: number
  bindings: number
  secrets: number
}

interface SourceBot { id: string; value: string; app_login: string }
interface SourceBinding { id: string; value: string; repository: string; issue_number: number; state: string }

/** A Bot id becomes a secret file name, so an id that is not a plain name is never used as one. */
const SAFE_ID = /^[A-Za-z0-9-]+$/
const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)

/**
 * Whether this Node version's SQLite opens a database read-only and refuses writes. It is probed on a database of our own,
 * never on the source, so an import can report that it cannot run instead of risking a write to the orchestrator database.
 */
function readOnlyOpenRefusesWrites(): boolean {
  const directory = mkdtempSync(join(tmpdir(), 'bots-import-probe-'))
  try {
    const path = join(directory, 'probe.sqlite')
    const writable = new DatabaseSync(path)
    writable.exec('CREATE TABLE probe (id TEXT PRIMARY KEY)')
    writable.close()
    const readOnly = new DatabaseSync(path, { readOnly: true })
    try { readOnly.prepare('INSERT INTO probe VALUES (?)').run('x'); return false }
    catch { return true }
    finally { readOnly.close() }
  } catch { return false }
  finally { rmSync(directory, { recursive: true, force: true }) }
}

/**
 * Copies the orchestrator's `github_bots`, `github_issue_bindings` and `github-bot-secrets/*.pem` into the Bots store, in one
 * Bots transaction that also records the import marker. It runs only while the Bots store has no marker and no definition,
 * and it reports instead of failing whenever it cannot run.
 */
export function importFromSuperAgent(store: BotsStore, importFrom: string): ImportOutcome {
  const outcome = (status: ImportOutcome['status'], detail: string, counts: Partial<ImportOutcome> = {}): ImportOutcome =>
    ({ status, detail, bots: 0, bindings: 0, secrets: 0, ...counts })
  if (store.get(IMPORT_KEY) !== undefined) return outcome('skipped', 'the Bots store was imported before, so the source is not read again')
  if (store.listBots().length > 0) return outcome('skipped', 'the Bots store already has Bot definitions, so nothing was imported')
  if (!readOnlyOpenRefusesWrites())
    return outcome('unavailable', 'this Node version cannot open the orchestrator database read-only, so the import cannot run; recreate the Bots through discovery')
  const path = join(importFrom, 'orchestrator.sqlite')
  if (!existsSync(path)) return outcome('unavailable', `there is no orchestrator database at ${path}`)

  const bots: GithubBot[] = []
  const bindings: SourceBinding[] = []
  const keys = new Map<string, string>()
  let source: DatabaseSync | undefined
  try {
    source = new DatabaseSync(path, { readOnly: true })
    source.exec('PRAGMA query_only = ON')
    const rows = source.prepare('SELECT id, value, app_login FROM github_bots ORDER BY rowid').all() as unknown as SourceBot[]
    bindings.push(...source.prepare('SELECT id, value, repository, issue_number, state FROM github_issue_bindings ORDER BY rowid').all() as unknown as SourceBinding[])
    const secretDir = join(importFrom, 'github-bot-secrets')
    const names = existsSync(secretDir) ? readdirSync(secretDir) : []
    for (const row of rows) {
      if (!SAFE_ID.test(row.id)) return outcome('unavailable', `the orchestrator database holds a Bot id that is not a plain name, so nothing was imported`)
      const bot = JSON.parse(row.value) as GithubBot
      if (!APP_LOGIN.test(bot.appLogin ?? '')) return outcome('unavailable', `the orchestrator database holds a Bot whose login is not a GitHub App bot login, so nothing was imported`)
      bots.push({ ...bot, id: row.id, credentialReady: names.includes(`${row.id}.pem`) })
      if (names.includes(`${row.id}.pem`)) keys.set(row.id, readFileSync(join(secretDir, `${row.id}.pem`), 'utf8'))
    }
  } catch (error) {
    return outcome('unavailable', `the orchestrator state could not be read, so nothing was imported: ${reason(error)}`)
  } finally { source?.close() }

  const written: string[] = []
  try {
    store.atomic(() => {
      for (const bot of bots) {
        const key = keys.get(bot.id)
        if (key !== undefined) { store.writeSecret(bot.id, key); written.push(join(store.stateDir, 'secrets', `${bot.id}.pem`)) }
        store.db.prepare('INSERT INTO github_bots (id, value, app_login) VALUES (?, ?, ?)').run(bot.id, JSON.stringify(bot), bot.appLogin)
      }
      for (const binding of bindings)
        store.db.prepare('INSERT INTO github_issue_bindings (id, value, repository, issue_number, state) VALUES (?, ?, ?, ?, ?)')
          .run(binding.id, binding.value, binding.repository, binding.issue_number, binding.state)
      store.set(IMPORT_KEY, { from: importFrom, at: new Date().toISOString(), bots: bots.length, bindings: bindings.length, secrets: keys.size })
    })
  } catch (error) {
    // The transaction undid the rows and the marker; the secret files it wrote are outside it, so they are removed here.
    for (const path of written) { try { unlinkSync(path) } catch { /* Nothing to remove. */ } }
    return outcome('unavailable', `the import could not be written to the Bots store, so nothing was imported: ${reason(error)}`)
  }
  return outcome('imported', `imported ${bots.length} Bot definitions, ${bindings.length} bindings and ${keys.size} App keys from ${importFrom}`,
    { bots: bots.length, bindings: bindings.length, secrets: keys.size })
}
