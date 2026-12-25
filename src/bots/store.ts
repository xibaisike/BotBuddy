/**
 * Bots-owned persistence: its own SQLite database, schema version and migrations, and the GitHub persona-bot control plane —
 * bot definitions backed by GitHub App identities, issue bindings with a required Gate bot, and the reserve→post→confirm
 * round state machine that bounds actor activity across retries and crashes. App private keys live in restricted secret
 * files and never in a row or a response. GitHub posting is external and non-transactional, so a reserved round carries an
 * epoch-scoped marker and every owner-notifying pause records a pending escalation delivered by the runner. The Bots
 * runtime locks the state directory before opening this database, so these operations are the single-writer control plane.
 */
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join } from 'node:path'
import { z } from 'zod'

/** Why a bot control-plane operation failed; the management API maps these onto HTTP status codes. */
export type GithubBotErrorCode = 'validation' | 'conflict' | 'not_found' | 'stale' | 'forbidden'
/** A control-plane refusal carrying its {@link GithubBotErrorCode}, which the management API maps onto an HTTP status. */
export class GithubBotError extends Error {
  constructor(readonly code: GithubBotErrorCode, message: string) { super(message); this.name = 'GithubBotError' }
}
const fail = (code: GithubBotErrorCode, message: string): never => { throw new GithubBotError(code, message) }
const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const result = schema.safeParse(value)
  if (!result.success) return fail('validation', result.error.issues[0]?.message ?? 'Invalid request')
  return result.data
}

/** A GitHub App bot login (`name[bot]`); the GitHub kind's Policy `bots` list admits no dots or underscores. */
export const APP_LOGIN = /^[A-Za-z0-9-]+\[bot\]$/
const REPOSITORY = /^[A-Za-z0-9_.\-]+\/[A-Za-z0-9_.\-]+$/
export const IDLE_DEFAULT = 180
export const ROUNDS_DEFAULT = 6
const idleSeconds = z.number().int().min(1).max(86400)
const maxRounds = z.number().int().min(1).max(20)

/**
 * A persona Bot definition. The App private key lives in a restricted secret file, never in this row or any API response;
 * `credentialReady` records whether a key was supplied, which is what discovery-created Bots lack until an operator gives one.
 */
export interface GithubBot {
  id: string; owner: string; appLogin: string; appId: string; installationId: string; persona: string
  idleSeconds: number; maxRounds: number; credentialReady: boolean; createdAt: string; updatedAt: string
}
/** Bot fields exposed through the API and panel: the definition itself carries no secret. */
export type GithubBotView = GithubBot
export interface BotCreateInput {
  appLogin: string; appId: string; installationId: string; persona: string; privateKey?: string
  idleSeconds?: number; maxRounds?: number; owner?: string
}
export interface BotUpdateInput { appLogin?: string; persona?: string; idleSeconds?: number; maxRounds?: number; appId?: string; installationId?: string; privateKey?: string }

const BotCreateSchema = z.object({
  appLogin: z.string().regex(APP_LOGIN, 'appLogin must be a GitHub App bot login such as name[bot]'),
  appId: z.string().min(1), installationId: z.string().min(1), persona: z.string().trim().min(1), privateKey: z.string().min(1).optional(),
  idleSeconds: idleSeconds.default(IDLE_DEFAULT), maxRounds: maxRounds.default(ROUNDS_DEFAULT), owner: z.string().min(1).default('operator'),
})
const BotUpdateSchema = z.object({
  appLogin: z.string().regex(APP_LOGIN, 'appLogin must be a GitHub App bot login such as name[bot]').optional(),
  persona: z.string().trim().min(1).optional(), idleSeconds: idleSeconds.optional(), maxRounds: maxRounds.optional(),
  appId: z.string().min(1).optional(), installationId: z.string().min(1).optional(), privateKey: z.string().min(1).optional(),
})

/** Why a binding paused; every reason except `user` owes the owner an escalation comment. */
export type PauseReason = 'user' | 'gate_escalation' | 'gate_error' | 'max_rounds' | 'post_error'
export type StopReason = 'owner' | 'issue_closed'
export type GateDecision = 'continue' | 'escalate' | 'error'
const ESCALATING: readonly PauseReason[] = ['gate_escalation', 'gate_error', 'max_rounds', 'post_error']

/** An issue binding's full control-plane state, including the reserved-but-unconfirmed comment and any owed escalation. */
export interface GithubBinding {
  id: string; repository: string; issueNumber: number; owner: string; ownerLogin: string; actorBotId: string; gateBotId: string
  state: 'active' | 'paused' | 'stopped'; pauseReason?: PauseReason; stopReason?: StopReason
  idleSeconds: number; maxRounds: number; epoch: number; rounds: number; gateJudgedRounds: number
  pendingGateRound: number | null; postingState: 'idle' | 'posting'; postingRound: number | null
  pendingBody: string | null; pendingMarker: string | null; lastPostedRound: number | null
  escalationState: 'none' | 'pending'; escalationBody: string | null; escalationMarker: string | null
  createdAt: string; updatedAt: string
}
export interface BindingCreateInput {
  repository: string; issueNumber: number; actorBotId: string; gateBotId: string; issueOpen: boolean
  ownerLogin?: string; idleSeconds?: number; maxRounds?: number; owner?: string
}
const BindingCreateSchema = z.object({
  repository: z.string().regex(REPOSITORY, 'repository must be written owner/name'), issueNumber: z.number().int().positive(),
  actorBotId: z.string().min(1), gateBotId: z.string().min(1), issueOpen: z.boolean(),
  ownerLogin: z.string().default(''), idleSeconds: idleSeconds.optional(), maxRounds: maxRounds.optional(), owner: z.string().min(1).default('operator'),
})

/** Deterministic actor comment marker; the epoch keeps a resumed budget's rounds distinct from a previous budget's comments. */
export const actorMarker = (bindingId: string, epoch: number, round: number): string =>
  `<!-- dsh-github-bot:${bindingId}:epoch:${epoch}:round:${round} -->`
/** Deterministic owner escalation marker for a pause reason within a budget generation. */
export const escalationMarker = (bindingId: string, epoch: number, reason: PauseReason): string =>
  `<!-- dsh-github-bot:${bindingId}:epoch:${epoch}:escalation:${reason} -->`
const escalationText = (binding: GithubBinding, reason: PauseReason): string => {
  const who = binding.ownerLogin ? `@${binding.ownerLogin} ` : ''
  return `${who}The GitHub bot binding for ${binding.repository}#${binding.issueNumber} paused (${reason}). Please decide whether to end or resume it.`
}

/** A reserved round ready to post: its number, epoch-scoped marker, and the comment body. */
export interface ReservedRound { round: number; epoch: number; marker: string; body: string }

/** The schema version of the Bots database; the import marker and this version share its key-value table. */
export const BOTS_SCHEMA_VERSION = 1
const SCHEMA_KEY = 'schema'
const DISMISSED_KEY = 'dismissed-apps'

/**
 * The Bots module's own database and GitHub persona-bot control plane: bot definitions, issue bindings, and the round state
 * machine over `<stateDir>/bots.sqlite`, with App secrets under `<stateDir>/secrets/`. The runner and the management API
 * call the same methods, keeping validation and transitions identical across both surfaces. A Bot without an App private
 * key cannot be bound, and a dismissed App login keeps no definition and no secret.
 */
export class BotsStore {
  readonly db: DatabaseSync
  /** The directory of the database, the App secrets under `secrets/` and the per-binding workspaces. */
  readonly stateDir: string
  private depth = 0
  /** Opens or creates the Bots database, creating its schema when it is new and refusing one written by a newer version. */
  constructor(path: string) {
    this.stateDir = dirname(path)
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path)
    try {
      chmodSync(path, 0o600)
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
      const version = this.get<number>(SCHEMA_KEY)
      if (version !== undefined && version > BOTS_SCHEMA_VERSION) throw new Error(`Unsupported Bots database version ${version}`)
      this.atomic(() => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS github_bots (id TEXT PRIMARY KEY, value TEXT NOT NULL, app_login TEXT NOT NULL UNIQUE);
          CREATE TABLE IF NOT EXISTS github_issue_bindings (id TEXT PRIMARY KEY, value TEXT NOT NULL,
            repository TEXT NOT NULL, issue_number INTEGER NOT NULL, state TEXT NOT NULL);
          CREATE UNIQUE INDEX IF NOT EXISTS github_issue_bindings_live ON github_issue_bindings(repository, issue_number)
            WHERE state IN ('active', 'paused');
        `)
        if (version !== BOTS_SCHEMA_VERSION) this.set(SCHEMA_KEY, BOTS_SCHEMA_VERSION)
      })
    } catch (error) {
      this.db.close()
      throw error
    }
  }
  close(): void { this.db.close() }
  /** Reads a value of the store's own key-value table, such as its schema version or the import marker. */
  get<T>(key: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key)
    return row ? JSON.parse(String(row.value)) as T : undefined
  }
  /** Writes a value of the store's own key-value table. */
  set(key: string, value: unknown): void {
    this.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value))
  }
  /** Runs an operation in a savepoint, so a failed transition leaves the store as it was; nested calls nest their savepoints. */
  atomic<T>(operation: () => T): T {
    const name = `bots_atomic_${this.depth++}`
    this.db.exec(`SAVEPOINT ${name}`)
    try {
      const value = operation()
      this.db.exec(`RELEASE ${name}`)
      return value
    } catch (error) {
      this.db.exec(`ROLLBACK TO ${name}`)
      this.db.exec(`RELEASE ${name}`)
      throw error
    } finally { this.depth-- }
  }

  private secretPath(botId: string): string { return join(this.stateDir, 'secrets', `${botId}.pem`) }
  /** Writes a Bot's App private key into its restricted secret file, for the definition APIs and the one-time import. */
  writeSecret(botId: string, privateKey: string): void {
    const path = this.secretPath(botId)
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, privateKey, { mode: 0o600 })
    chmodSync(path, 0o600)
  }
  /** Reads a Bot's App private key for server-side token minting; never exposed through the API or panel. */
  readPrivateKey(botId: string): string | undefined {
    try { return readFileSync(this.secretPath(botId), 'utf8') } catch { return undefined }
  }

  private botRow(id: string): GithubBot | undefined {
    const row = this.db.prepare('SELECT value FROM github_bots WHERE id = ?').get(id)
    return row ? JSON.parse(String(row.value)) as GithubBot : undefined
  }
  private saveBot(bot: GithubBot): void {
    this.db.prepare('INSERT INTO github_bots (id, value, app_login) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value, app_login = excluded.app_login')
      .run(bot.id, JSON.stringify(bot), bot.appLogin)
  }
  /** Creates a persona Bot, storing its App private key as a restricted secret when one is supplied, and returning the secret-free definition. */
  createBot(input: BotCreateInput): GithubBotView {
    const data = parse(BotCreateSchema, input)
    if (this.db.prepare('SELECT 1 FROM github_bots WHERE app_login = ?').get(data.appLogin)) fail('conflict', `A Bot already uses the login ${data.appLogin}`)
    const now = new Date().toISOString()
    const bot: GithubBot = { id: randomUUID(), owner: data.owner, appLogin: data.appLogin, appId: data.appId, installationId: data.installationId,
      persona: data.persona, idleSeconds: data.idleSeconds, maxRounds: data.maxRounds, credentialReady: data.privateKey !== undefined, createdAt: now, updatedAt: now }
    return this.atomic(() => { if (data.privateKey !== undefined) this.writeSecret(bot.id, data.privateKey); this.saveBot(bot); return bot })
  }
  getBot(id: string): GithubBotView | undefined { return this.botRow(id) }
  listBots(): GithubBotView[] { return this.db.prepare('SELECT value FROM github_bots ORDER BY rowid').all().map(row => JSON.parse(String(row.value)) as GithubBot) }
  private botByLogin(appLogin: string): GithubBot | undefined {
    return this.listBots().find(bot => bot.appLogin.toLowerCase() === appLogin.toLowerCase())
  }
  /** App bot logins the operator dismissed, lower-cased; every later discovery skips them until they are restored. */
  dismissedLogins(): string[] { return this.get<string[]>(DISMISSED_KEY) ?? [] }
  /**
   * Dismisses a discovered App login: no Bot definition and no App key of it may remain, and every later discovery skips it.
   * A Bot that a binding still uses is refused, so a dismissal can never strand a binding.
   */
  dismissApp(appLogin: string): void {
    if (!APP_LOGIN.test(appLogin)) fail('validation', 'appLogin must be a GitHub App bot login such as name[bot]')
    this.atomic(() => {
      const bot = this.botByLogin(appLogin)
      if (bot && this.listBindings().some(binding => binding.actorBotId === bot.id || binding.gateBotId === bot.id))
        fail('conflict', 'Stop the bindings that use this Bot before dismissing its App')
      if (bot) { this.db.prepare('DELETE FROM github_bots WHERE id = ?').run(bot.id); rmSync(this.secretPath(bot.id), { force: true }) }
      this.set(DISMISSED_KEY, [...new Set([...this.dismissedLogins(), appLogin.toLowerCase()])])
    })
  }
  /** Restores a dismissed App login, so discovery may create a Bot for it again. */
  restoreApp(appLogin: string): void {
    if (!APP_LOGIN.test(appLogin)) fail('validation', 'appLogin must be a GitHub App bot login such as name[bot]')
    this.atomic(() => { this.set(DISMISSED_KEY, this.dismissedLogins().filter(login => login !== appLogin.toLowerCase())) })
  }
  /** Updates a Bot definition (operator-scoped); a supplied private key replaces the stored secret and makes the Bot credential-ready. */
  updateBot(id: string, input: BotUpdateInput): GithubBotView {
    const bot = this.botRow(id) ?? fail('not_found', `No Bot ${id}`)
    const data = parse(BotUpdateSchema, input)
    const appLogin = data.appLogin ?? bot.appLogin
    if (appLogin !== bot.appLogin && this.db.prepare('SELECT 1 FROM github_bots WHERE app_login = ?').get(appLogin))
      fail('conflict', `A Bot already uses the login ${appLogin}`)
    const updated: GithubBot = { ...bot, appLogin, persona: data.persona ?? bot.persona,
      idleSeconds: data.idleSeconds ?? bot.idleSeconds, maxRounds: data.maxRounds ?? bot.maxRounds, appId: data.appId ?? bot.appId,
      installationId: data.installationId ?? bot.installationId, credentialReady: bot.credentialReady || data.privateKey !== undefined,
      updatedAt: new Date().toISOString() }
    return this.atomic(() => { if (data.privateKey !== undefined) this.writeSecret(id, data.privateKey); this.saveBot(updated); return updated })
  }

  private bindingRow(id: string): GithubBinding | undefined {
    const row = this.db.prepare('SELECT value FROM github_issue_bindings WHERE id = ?').get(id)
    return row ? JSON.parse(String(row.value)) as GithubBinding : undefined
  }
  private saveBinding(binding: GithubBinding): void {
    this.db.prepare(`INSERT INTO github_issue_bindings (id, value, repository, issue_number, state) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET value = excluded.value, repository = excluded.repository, issue_number = excluded.issue_number, state = excluded.state`)
      .run(binding.id, JSON.stringify(binding), binding.repository, binding.issueNumber, binding.state)
  }
  /** Binds an actor Bot and a distinct Gate Bot to an open issue; one live binding per issue is enforced by a partial unique index. */
  createBinding(input: BindingCreateInput): GithubBinding {
    const data = parse(BindingCreateSchema, input)
    const actor = this.botRow(data.actorBotId) ?? fail('validation', `No actor Bot ${data.actorBotId}`)
    const gate = this.botRow(data.gateBotId) ?? fail('validation', `No Gate Bot ${data.gateBotId}`)
    if (data.actorBotId === data.gateBotId) fail('validation', 'The actor Bot and Gate Bot must be distinct')
    if (!actor.credentialReady) fail('validation', 'The actor Bot has no App private key yet')
    if (!gate.credentialReady) fail('validation', 'The Gate Bot has no App private key yet')
    if (!data.issueOpen) fail('validation', 'The issue must be open to bind bots')
    if (this.db.prepare("SELECT 1 FROM github_issue_bindings WHERE repository = ? AND issue_number = ? AND state IN ('active', 'paused')").get(data.repository, data.issueNumber))
      fail('conflict', `${data.repository}#${data.issueNumber} already has a live binding`)
    const now = new Date().toISOString()
    const binding: GithubBinding = { id: randomUUID(), repository: data.repository, issueNumber: data.issueNumber, owner: data.owner, ownerLogin: data.ownerLogin,
      actorBotId: data.actorBotId, gateBotId: data.gateBotId, state: 'active', idleSeconds: data.idleSeconds ?? actor.idleSeconds, maxRounds: data.maxRounds ?? actor.maxRounds,
      epoch: 1, rounds: 0, gateJudgedRounds: 0, pendingGateRound: null, postingState: 'idle', postingRound: null, pendingBody: null, pendingMarker: null,
      lastPostedRound: null, escalationState: 'none', escalationBody: null, escalationMarker: null, createdAt: now, updatedAt: now }
    return this.atomic(() => { this.saveBinding(binding); return binding })
  }
  getBinding(id: string): GithubBinding | undefined { return this.bindingRow(id) }
  listBindings(): GithubBinding[] { return this.db.prepare('SELECT value FROM github_issue_bindings ORDER BY rowid').all().map(row => JSON.parse(String(row.value)) as GithubBinding) }
  /** Active and paused bindings the runner reconciles and polls; stopped bindings are terminal and excluded. */
  liveBindings(): GithubBinding[] { return this.db.prepare("SELECT value FROM github_issue_bindings WHERE state IN ('active', 'paused') ORDER BY rowid").all().map(row => JSON.parse(String(row.value)) as GithubBinding) }

  /** Records a pause and, for every owner-notifying reason, the owed escalation comment in the same transaction. */
  private pauseFor(binding: GithubBinding, reason: PauseReason, body?: string): void {
    binding.state = 'paused'; binding.pauseReason = reason
    binding.postingState = 'idle'; binding.postingRound = null; binding.pendingBody = null; binding.pendingMarker = null
    if (ESCALATING.includes(reason)) {
      binding.escalationState = 'pending'; binding.escalationMarker = escalationMarker(binding.id, binding.epoch, reason)
      binding.escalationBody = body ?? escalationText(binding, reason)
    }
  }
  /** Owner pause: active→paused with reason `user`; no escalation is owed for a deliberate operator pause. */
  pause(id: string): GithubBinding {
    const binding = this.bindingRow(id) ?? fail('not_found', `No binding ${id}`)
    if (binding.state !== 'active') fail('stale', 'Only an active binding can be paused')
    return this.atomic(() => { binding.state = 'paused'; binding.pauseReason = 'user'; binding.updatedAt = new Date().toISOString(); this.saveBinding(binding); return binding })
  }
  /** Owner resume: paused→active with a fresh round budget and a new epoch so post-resume markers cannot match a previous budget. */
  resume(id: string): GithubBinding {
    const binding = this.bindingRow(id) ?? fail('not_found', `No binding ${id}`)
    if (binding.state !== 'paused') fail('stale', 'Only a paused binding can be resumed')
    return this.atomic(() => {
      Object.assign(binding, { state: 'active', epoch: binding.epoch + 1, rounds: 0, gateJudgedRounds: 0, pendingGateRound: null,
        postingState: 'idle', postingRound: null, pendingBody: null, pendingMarker: null, lastPostedRound: null,
        escalationState: 'none', escalationBody: null, escalationMarker: null, updatedAt: new Date().toISOString() })
      delete binding.pauseReason; delete binding.stopReason
      this.saveBinding(binding); return binding
    })
  }
  /** Owner stop: terminal; any later resume or stop is rejected. */
  stop(id: string, reason: StopReason = 'owner'): GithubBinding {
    const binding = this.bindingRow(id) ?? fail('not_found', `No binding ${id}`)
    if (binding.state === 'stopped') fail('stale', 'A stopped binding cannot change again')
    return this.atomic(() => { binding.state = 'stopped'; binding.stopReason = reason; binding.updatedAt = new Date().toISOString(); this.saveBinding(binding); return binding })
  }
  /** Stops a live binding whose issue closed; idempotent for an already-stopped binding. */
  closeIssue(id: string): GithubBinding {
    const binding = this.bindingRow(id) ?? fail('not_found', `No binding ${id}`)
    if (binding.state === 'stopped') return binding
    return this.stop(id, 'issue_closed')
  }

  /**
   * Reserves the next actor round after re-checking eligibility against a freshly fetched snapshot: active, open issue, no
   * pending Gate, idle posting, no owed escalation, remaining budget, and elapsed idle window. Increments rounds once and
   * stores the epoch-scoped marker so a retry or crash confirms the same comment without a second round.
   */
  reserveRound(id: string, snapshot: { body: string; issueOpen: boolean; lastActivityAt: string; now: number }): ReservedRound {
    const binding = this.bindingRow(id) ?? fail('not_found', `No binding ${id}`)
    return this.atomic(() => {
      if (binding.state !== 'active' || !snapshot.issueOpen || binding.pendingGateRound !== null || binding.postingState !== 'idle'
        || binding.escalationState !== 'none' || binding.rounds >= binding.maxRounds) fail('stale', 'The binding is not eligible for an actor round')
      if (snapshot.now - Date.parse(snapshot.lastActivityAt) < binding.idleSeconds * 1000) fail('stale', 'The idle threshold has not elapsed')
      const round = binding.rounds + 1
      const marker = actorMarker(binding.id, binding.epoch, round)
      Object.assign(binding, { rounds: round, postingState: 'posting', postingRound: round, pendingBody: snapshot.body, pendingMarker: marker, updatedAt: new Date().toISOString() })
      this.saveBinding(binding)
      return { round, epoch: binding.epoch, marker, body: snapshot.body }
    })
  }
  /**
   * Confirms a reserved round's comment post: returns posting to idle, records the posted round, then sets the pending Gate
   * or pauses at the round limit with an owed escalation. Idempotent — a second confirm of an already-idle binding changes nothing.
   */
  confirmPost(id: string, escalationBody?: string): GithubBinding {
    const binding = this.bindingRow(id) ?? fail('not_found', `No binding ${id}`)
    if (binding.postingState !== 'posting' || binding.postingRound === null) return binding
    return this.atomic(() => {
      const round = binding.postingRound!
      Object.assign(binding, { postingState: 'idle', postingRound: null, pendingBody: null, pendingMarker: null, lastPostedRound: round, updatedAt: new Date().toISOString() })
      if (round >= binding.maxRounds) this.pauseFor(binding, 'max_rounds', escalationBody)
      else binding.pendingGateRound = round
      this.saveBinding(binding); return binding
    })
  }
  /** Handles a failed post: a permanent failure pauses with `post_error` and owes an escalation; a transient one leaves the round reserved for retry. */
  failPost(id: string, permanent: boolean, escalationBody?: string): GithubBinding {
    const binding = this.bindingRow(id) ?? fail('not_found', `No binding ${id}`)
    if (!permanent) return binding
    return this.atomic(() => { this.pauseFor(binding, 'post_error', escalationBody); binding.updatedAt = new Date().toISOString(); this.saveBinding(binding); return binding })
  }
  /** Records a Gate decision for the pending round; a decision for any other round is rejected as stale. */
  recordGate(id: string, decision: { round: number; decision: GateDecision; body?: string }): GithubBinding {
    const binding = this.bindingRow(id) ?? fail('not_found', `No binding ${id}`)
    return this.atomic(() => {
      if (binding.pendingGateRound !== decision.round) fail('stale', 'The Gate decision is not for the pending round')
      binding.pendingGateRound = null
      if (decision.decision === 'continue') binding.gateJudgedRounds = decision.round
      else this.pauseFor(binding, decision.decision === 'escalate' ? 'gate_escalation' : 'gate_error', decision.body)
      binding.updatedAt = new Date().toISOString(); this.saveBinding(binding); return binding
    })
  }
  /** Clears an owed escalation once its comment has been posted (or its marker found). */
  clearEscalation(id: string): GithubBinding {
    const binding = this.bindingRow(id) ?? fail('not_found', `No binding ${id}`)
    if (binding.escalationState !== 'pending') return binding
    return this.atomic(() => { Object.assign(binding, { escalationState: 'none', escalationBody: null, escalationMarker: null, updatedAt: new Date().toISOString() }); this.saveBinding(binding); return binding })
  }
}
