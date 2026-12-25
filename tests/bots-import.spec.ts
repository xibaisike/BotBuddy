/** The one-time import from a SuperAgent state directory: what it copies, that a second start copies nothing, that a failure leaves the Bots state unchanged, and that the source is never written. */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { IMPORT_KEY, importFromSuperAgent } from '../src/bots/import.ts'
import { BotsStore } from '../src/bots/store.ts'

let root: string
let source: string
let target: string
let store: BotsStore
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'bots-import-'))
  source = join(root, 'superagent')
  target = join(root, 'bots')
  mkdirSync(source)
  mkdirSync(target)
  store = new BotsStore(join(target, 'bots.sqlite'))
})
afterEach(() => { store.close(); rmSync(root, { recursive: true, force: true }) })

const bot = (id: string, appLogin: string, fields: Record<string, unknown> = {}) => ({
  id, owner: 'operator', appLogin, appId: '123', installationId: `inst-${id}`, persona: `Persona of ${appLogin}`,
  idleSeconds: 180, maxRounds: 6, createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z', ...fields })
const binding = (id: string, fields: Record<string, unknown> = {}) => ({
  id, repository: 'acme/widgets', issueNumber: 7, owner: 'operator', ownerLogin: 'alice', actorBotId: 'actor', gateBotId: 'gate',
  state: 'active', idleSeconds: 180, maxRounds: 6, epoch: 1, rounds: 0, gateJudgedRounds: 0, pendingGateRound: null,
  postingState: 'idle', postingRound: null, pendingBody: null, pendingMarker: null, lastPostedRound: null,
  escalationState: 'none', escalationBody: null, escalationMarker: null,
  createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z', ...fields })
type BotRow = { id: string; appLogin: string }
type BindingRow = { id: string; repository: string; issueNumber: number; state: string }

/** A SuperAgent state directory holding the orchestrator's bot tables and App key files, written the way the orchestrator writes them. */
function writeSource(bots: BotRow[], bindings: BindingRow[], keys: Record<string, string> = {}): void {
  const db = new DatabaseSync(join(source, 'orchestrator.sqlite'))
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE github_bots (id TEXT PRIMARY KEY, value TEXT NOT NULL, app_login TEXT NOT NULL UNIQUE);
    CREATE TABLE github_issue_bindings (id TEXT PRIMARY KEY, value TEXT NOT NULL, repository TEXT NOT NULL, issue_number INTEGER NOT NULL, state TEXT NOT NULL);
    CREATE UNIQUE INDEX github_issue_bindings_live ON github_issue_bindings(repository, issue_number) WHERE state IN ('active', 'paused');`)
  for (const row of bots) db.prepare('INSERT INTO github_bots (id, value, app_login) VALUES (?, ?, ?)').run(row.id, JSON.stringify(row), row.appLogin)
  for (const row of bindings)
    db.prepare('INSERT INTO github_issue_bindings (id, value, repository, issue_number, state) VALUES (?, ?, ?, ?, ?)').run(row.id, JSON.stringify(row), row.repository, row.issueNumber, row.state)
  db.close()
  if (Object.keys(keys).length) {
    mkdirSync(join(source, 'github-bot-secrets'), { recursive: true })
    for (const [id, key] of Object.entries(keys)) writeFileSync(join(source, 'github-bot-secrets', `${id}.pem`), key)
  }
}
/** The database file and every App key file of the source, by content. */
function fingerprint(): string {
  const secretDir = join(source, 'github-bot-secrets')
  const files = [join(source, 'orchestrator.sqlite'), ...(existsSync(secretDir) ? readdirSync(secretDir).map(name => join(secretDir, name)) : [])]
  return files.map(path => `${path.slice(source.length)}:${createHash('sha256').update(readFileSync(path)).digest('hex')}`).join('\n')
}
/** The source's bot rows, read back to prove nothing was written to them. */
function sourceBots(): unknown[] {
  const db = new DatabaseSync(join(source, 'orchestrator.sqlite'), { readOnly: true })
  try { return db.prepare('SELECT id, value, app_login FROM github_bots ORDER BY id').all().map(row => ({ ...row as object })) }
  finally { db.close() }
}
const secretFiles = (): string[] => existsSync(join(target, 'secrets')) ? readdirSync(join(target, 'secrets')) : []

it('copies the definitions, bindings and App keys once, and marks the Bots store as imported', () => {
  writeSource([bot('actor', 'actor[bot]'), bot('gate', 'gate[bot]')],
    [binding('binding-1', { rounds: 2, epoch: 3, pendingGateRound: 2, state: 'paused', pauseReason: 'user' })], { actor: '-----BEGIN KEY-----\nactor\n-----END KEY-----' })
  const outcome = importFromSuperAgent(store, source)
  expect(outcome).toMatchObject({ status: 'imported', bots: 2, bindings: 1, secrets: 1 })
  expect(store.listBots().map(item => [item.id, item.appLogin, item.credentialReady])).toEqual([['actor', 'actor[bot]', true], ['gate', 'gate[bot]', false]])
  expect(store.getBot('actor')).toMatchObject({ persona: 'Persona of actor[bot]', idleSeconds: 180, maxRounds: 6, installationId: 'inst-actor' })
  expect(store.getBot('actor')).not.toHaveProperty('privateKey')
  // A binding keeps its whole round state, so a resumed budget continues where the orchestrator left it.
  expect(store.getBinding('binding-1')).toMatchObject({ repository: 'acme/widgets', issueNumber: 7, state: 'paused', pauseReason: 'user', rounds: 2, epoch: 3, pendingGateRound: 2 })
  expect(store.liveBindings().map(item => item.id)).toEqual(['binding-1'])
  const secret = join(target, 'secrets', 'actor.pem')
  expect(readFileSync(secret, 'utf8')).toContain('actor')
  expect(statSync(secret).mode & 0o777).toBe(0o600)
  expect(store.readPrivateKey('gate')).toBeUndefined()
  expect(store.get(IMPORT_KEY)).toMatchObject({ from: source, bots: 2, bindings: 1, secrets: 1 })
})

it('copies nothing on a second start, and never opens the source again', () => {
  writeSource([bot('actor', 'actor[bot]')], [binding('binding-1')], { actor: 'key' })
  expect(importFromSuperAgent(store, source).status).toBe('imported')
  const before = JSON.stringify([store.listBots(), store.listBindings()])
  expect(importFromSuperAgent(store, source).status).toBe('skipped')
  expect(JSON.stringify([store.listBots(), store.listBindings()])).toBe(before)
  // The marker, not the source, decides: a source that is gone no longer matters.
  rmSync(source, { recursive: true, force: true })
  expect(importFromSuperAgent(store, source)).toMatchObject({ status: 'skipped', bots: 0, bindings: 0, secrets: 0 })
})

it('skips an import into a store that already has definitions of its own', () => {
  store.createBot({ appLogin: 'own[bot]', appId: '1', installationId: '2', persona: 'Own', privateKey: 'key' })
  writeSource([bot('actor', 'actor[bot]')], [])
  expect(importFromSuperAgent(store, source)).toMatchObject({ status: 'skipped' })
  expect(store.listBots().map(item => item.appLogin)).toEqual(['own[bot]'])
  expect(store.get(IMPORT_KEY)).toBeUndefined()
})

it('leaves the Bots state unchanged when the copy fails part-way', () => {
  writeSource([bot('actor', 'actor[bot]'), bot('gate', 'gate[bot]')], [binding('binding-1')], { actor: 'actor key', gate: 'gate key' })
  // A stray directory where the second Bot's key belongs makes the copy fail after the first Bot, its key and its row were written.
  mkdirSync(join(target, 'secrets', 'gate.pem'), { recursive: true })
  const outcome = importFromSuperAgent(store, source)
  expect(outcome.status).toBe('unavailable')
  expect(store.listBots()).toEqual([])
  expect(store.listBindings()).toEqual([])
  expect(store.get(IMPORT_KEY)).toBeUndefined()
  expect(existsSync(join(target, 'secrets', 'actor.pem'))).toBe(false)
  // Nothing was imported and no marker was written, so a later start imports the same source.
  rmSync(join(target, 'secrets', 'gate.pem'), { recursive: true, force: true })
  expect(importFromSuperAgent(store, source).status).toBe('imported')
  expect(store.listBots().map(item => item.id)).toEqual(['actor', 'gate'])
})

it('reports instead of failing when the source cannot be read', () => {
  expect(importFromSuperAgent(store, source)).toMatchObject({ status: 'unavailable' })
  writeSource([bot('actor', 'actor[bot]')], [])
  rmSync(join(source, 'orchestrator.sqlite'))
  expect(importFromSuperAgent(store, source)).toMatchObject({ status: 'unavailable' })
  expect(store.listBots()).toEqual([])
  expect(store.get(IMPORT_KEY)).toBeUndefined()
})

it('refuses a Bot id that is not a plain name, writing nothing', () => {
  writeSource([bot('../../escape', 'actor[bot]')], [])
  expect(importFromSuperAgent(store, source).status).toBe('unavailable')
  expect(store.listBots()).toEqual([])
  expect(secretFiles()).toEqual([])
  expect(existsSync(join(target, '..', 'escape.pem'))).toBe(false)
})

it('never writes to the source database or its App key files', () => {
  writeSource([bot('actor', 'actor[bot]'), bot('gate', 'gate[bot]')], [binding('binding-1')], { actor: 'actor key' })
  const before = fingerprint()
  const rows = sourceBots()
  expect(importFromSuperAgent(store, source).status).toBe('imported')
  expect(fingerprint()).toBe(before)
  expect(sourceBots()).toEqual(rows)
})
