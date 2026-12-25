/** Composition root of the Bots module: it owns the Bots state directory, the lock that keeps a second runtime from writing the same state, the Bots database, Bot Sessions, its own health board, GitHub App discovery and the GitHub and forum runners. */
import type { Context } from '@deepseek-ai/cordis'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { HealthBoard } from '../infra/health.ts'
import { BotsHealthEntry } from './health.ts'
import { ForumBotRunner } from './forum/runner.ts'
import { GithubApp } from './github/app.ts'
import { BotsGh } from './github/cli.ts'
import { GithubDiscovery, type DiscoveryReport } from './github/discovery.ts'
import { GithubBotRunner } from './github/runner.ts'
import type { BotsConfig } from './index.ts'
import { importFromSuperAgent, type ImportOutcome } from './import.ts'
import { BotSessions } from './sessions.ts'
import { BotsStore } from './store.ts'
import type { ForumConnection } from '../sources/forum-api.ts'

/** The configuration of an activated Bots module: the entry's configuration, every key of which is optional, with the state directory it required. */
export type ActiveBotsConfig = Partial<BotsConfig> & { stateDir: string }

/** One line for the health entry: what discovery created or reconciled, what it skipped, and what it could not find or read. */
function summarize(report: DiscoveryReport): string {
  const notes = [`${report.created.length} Bot(s) created`, `${report.reconciled.length} reconciled`]
  if (report.skipped.length) notes.push(`skipped ${report.skipped.join(', ')}`)
  if (report.missing.length) notes.push(`not found ${report.missing.join(', ')}`)
  return [...notes, ...report.problems].join('; ')
}

/** Composition root of the Bots module: it prepares and locks the Bots state directory, opens the Bots database, runs the one-time import, reports on its own health board, and closes everything when the plugin unloads. */
export class BotsRuntime {
  readonly store: BotsStore
  /** What the one-time import from a SuperAgent state directory did, when `importFrom` is configured. */
  readonly imported?: ImportOutcome
  /** The Bots module's own health board, so no entry name can collide with a SuperAgent entry. */
  readonly health = new HealthBoard()
  /** Bot Sessions of every binding, in workspaces under the Bots state directory. */
  readonly sessions: BotSessions
  /** GitHub App discovery, present when the GitHub surface is configured. */
  readonly discovery?: GithubDiscovery
  /** The GitHub runner, present when the GitHub surface is configured. */
  readonly github?: GithubBotRunner
  /** The forum runner, present when the forum surface is configured; the forum server keeps every forum bot definition and binding. */
  readonly forum?: ForumBotRunner
  /** The watched repository and the App client a manual creation is verified with; absent when the GitHub surface is not configured. */
  readonly githubApi?: { repository: string; app: GithubApp }
  /** The forum account Bots manages and runs bots with; absent when the forum surface is not configured. */
  readonly forumApi?: ForumConnection
  private readonly moduleHealth: BotsHealthEntry
  private readonly githubHealth: BotsHealthEntry
  private readonly forumHealth: BotsHealthEntry
  private readonly discoveryHealth: BotsHealthEntry
  private readonly lifetime = new AbortController()
  private releaseLock?: () => Promise<void>
  private stopping?: Promise<void>
  constructor(ctx: Context, readonly config: ActiveBotsConfig) {
    const { stateDir, importFrom, github, forum } = config
    const at = () => new Date().toISOString()
    // One entry per part of the module, on the module's own board: `bots`, `bots-github`, `bots-forum` and `bots-discovery`.
    this.moduleHealth = new BotsHealthEntry(this.health.claim('bots'))
    this.githubHealth = new BotsHealthEntry(this.health.claim('bots-github'))
    this.forumHealth = new BotsHealthEntry(this.health.claim('bots-forum'))
    this.discoveryHealth = new BotsHealthEntry(this.health.claim('bots-discovery'))
    try {
      // Lock the state directory before anything opens it, so a second runtime cannot post the same round twice.
      mkdirSync(stateDir, { recursive: true, mode: 0o700 })
      const release = lockSync(stateDir, { stale: 30_000, onCompromised: error => {
        ctx.logger.error('dsh-bots lost the lock of its state directory: %s', error.message)
        this.moduleHealth.set({ state: 'error', detail: `Lost the lock of the Bots state directory: ${error.message}`, at: at() })
      } })
      try {
        this.store = new BotsStore(join(stateDir, 'bots.sqlite'))
        if (importFrom) {
          const outcome = this.imported = importFromSuperAgent(this.store, importFrom)
          ctx.logger.info('dsh-bots import from %s: %s (%s)', importFrom, outcome.status, outcome.detail)
        }
        this.sessions = new BotSessions({ context: ctx, stateDir, lifetime: this.lifetime.signal })
        this.sessions.install()
      } catch (error) { release(); throw error }
      this.releaseLock = async () => { release() }
    } catch (error) { this.releaseHealth(); throw error }
    const repository = github?.repository, cli = github?.cli
    const githubConfigured = Boolean(repository && cli)
    const forumConfigured = Boolean(forum?.url && forum?.token)
    const notes = [
      `Bots module active in ${stateDir}`,
      githubConfigured ? `GitHub surface on ${repository}` : 'GitHub surface not configured (github.repository and github.cli)',
      forumConfigured ? 'forum surface configured' : 'forum surface not configured (forum.url and forum.token)',
    ]
    // An import that could not run is a standing problem of the module, not a failed cycle: it is named until the next start retries it.
    if (this.imported?.status === 'unavailable') notes.push(`import from ${importFrom} unavailable: ${this.imported.detail}`)
    this.moduleHealth.set({ state: 'ready', detail: notes.join('; '), at: at() })
    if (repository && cli) {
      const gh = new BotsGh({ cli, repository }, this.lifetime.signal)
      const app = new GithubApp()
      this.githubApi = { repository, app }
      this.discovery = new GithubDiscovery({ gh, store: this.store, repository })
      // A turn runs only when SuperAgent's read-only intake advisory reports that bot comments can reach it; reading it writes nothing.
      this.github = new GithubBotRunner({ sessions: this.sessions, store: this.store, gh, app, intake: () => ctx.get('orchestrator')?.intake(),
        health: this.githubHealth, lifetime: this.lifetime.signal, closing: () => this.stopping !== undefined })
      this.githubHealth.set({ state: 'starting', detail: 'The GitHub runner has not run a cycle yet', at: at() })
      this.discoveryHealth.set({ state: 'starting', detail: 'GitHub App discovery has not run yet', at: at() })
      this.github.start()
    } else {
      this.githubHealth.set({ state: 'paused', detail: 'The GitHub surface is not configured (github.repository and github.cli)', at: at() })
      this.discoveryHealth.set({ state: 'paused', detail: 'The GitHub surface is not configured (github.repository and github.cli)', at: at() })
    }
    if (forum?.url && forum?.token) {
      const connection = { url: forum.url, token: forum.token }
      this.forumApi = connection
      // A turn runs only when SuperAgent's read-only intake advisory reports that forum conversations can reach it; reading it writes nothing.
      this.forum = new ForumBotRunner({ sessions: this.sessions, health: this.forumHealth, lifetime: this.lifetime.signal,
        closing: () => this.stopping !== undefined, forum: () => connection, intake: () => ctx.get('orchestrator')?.intake() })
      this.forumHealth.set({ state: 'starting', detail: 'The forum runner has not run a cycle yet', at: at() })
      this.forum.start()
    } else {
      this.forumHealth.set({ state: 'paused', detail: 'The forum surface is not configured (forum.url and forum.token)', at: at() })
    }
  }
  /**
   * Runs GitHub App discovery now and reports it on the `bots-discovery` health entry. It never throws and never leaves a
   * partial definition: an account that cannot list installations is reported and the store stays as it was.
   */
  async discover(): Promise<DiscoveryReport | undefined> {
    const at = () => new Date().toISOString()
    const discovery = this.discovery
    if (!discovery) {
      this.discoveryHealth.set({ state: 'paused', detail: 'The GitHub surface is not configured (github.repository and github.cli)', at: at() })
      return undefined
    }
    try {
      const report = await discovery.discover()
      this.discoveryHealth.set({ state: report.problems.length ? 'error' : 'ready', detail: summarize(report), at: at() })
      return report
    } catch (error) {
      this.discoveryHealth.set({ state: 'error', detail: error instanceof Error ? error.message : String(error), at: at() })
      return undefined
    }
  }
  /** Ends a running `gh` call and Bot Session turn, closes the database and releases the state directory lock; a second call does nothing. */
  async stop(): Promise<void> {
    this.stopping ??= this.release()
    return this.stopping
  }
  private async release(): Promise<void> {
    this.lifetime.abort()
    await this.github?.stop()
    await this.forum?.stop()
    this.sessions.dispose()
    this.releaseHealth()
    const release = this.releaseLock
    this.releaseLock = undefined
    try { this.store.close() } finally { await release?.() }
  }
  private releaseHealth(): void {
    for (const entry of [this.moduleHealth, this.githubHealth, this.forumHealth, this.discoveryHealth]) entry.release()
  }
}
