/**
 * GitHub App discovery for the Bots module: it asks the configured `gh` CLI which App installations the signed-in account
 * can access, keeps the ones that reach the watched repository, and creates or reconciles one Bot definition per App —
 * the `<slug>[bot]` login, the App id, the installation id, the default limits and a persona derived from the App's name
 * and description. Discovery needs no App credential, never creates a binding, never posts and never touches a round.
 * Every read happens before the first write and the writes run in one store transaction, so a failure leaves no partial
 * definition; a Bot whose App is no longer discovered is reported and kept, never deleted. Only a token that a GitHub App
 * authorized can list installations, so an account that cannot is reported as such and nothing is created.
 */
import { z } from 'zod'
import type { Tally } from '../../infra/commands.ts'
import { sameName } from '../../infra/text.ts'
import { APP_LOGIN, IDLE_DEFAULT, ROUNDS_DEFAULT, type BotsStore } from '../store.ts'
import type { BotsGh } from './cli.ts'

const Account = z.looseObject({ login: z.string().min(1) })
const Installation = z.looseObject({
  id: z.number().int(), app_id: z.number().int(), app_slug: z.string().min(1),
  repository_selection: z.enum(['all', 'selected']).default('selected'),
  account: z.looseObject({ login: z.string() }).nullish(),
})
const RepositoryRef = z.looseObject({ full_name: z.string().min(1) })
const AppMetadata = z.looseObject({ name: z.string().nullish(), description: z.string().nullish() })
/** An App slug GitHub's `/apps/{slug}` path and the Policy `bots` login pattern both accept. */
const SLUG = /^[A-Za-z0-9-]+$/

/** What one discovery run did; every list holds App bot logins. */
export interface DiscoveryReport {
  /** The login the configured `gh` CLI is signed in to. */
  account: string
  /** Logins a Bot definition was created for. */
  created: string[]
  /** Logins whose App id or installation id was refreshed. */
  reconciled: string[]
  /** Existing Bot logins whose App this run did not discover; they are kept. */
  missing: string[]
  /** Logins this run skipped: a dismissed App, or a login the Policy `bots` pattern cannot hold. */
  skipped: string[]
  /** Per-App problems that left an App without a definition. */
  problems: string[]
}

/** The `gh` reads discovery uses; `BotsGh` satisfies it, and tests drive a fake. */
export type DiscoveryGh = Pick<BotsGh, 'api' | 'pages'>
/** The store operations discovery uses: reading definitions, the dismissed logins, and one transaction for its writes. */
export type DiscoveryStore = Pick<BotsStore, 'listBots' | 'createBot' | 'updateBot' | 'dismissedLogins' | 'atomic'>

/** Why a discovery run could not read what it needs; the caller reports it and every definition stays as it was. */
export class DiscoveryError extends Error {
  constructor(message: string) { super(message); this.name = 'DiscoveryError' }
}

/** The persona a discovered Bot starts with: the App's own name and description, and a neutral default when both are empty. */
function personaOf(name: string, description: string): string {
  const who = name ? `You are ${name}, a GitHub App installed on this repository.` : 'You are a GitHub App installed on this repository.'
  return description ? `${who} ${description}` : who
}

/**
 * Creates and reconciles Bot definitions from the App installations the configured `gh` account can list. `discover()`
 * throws a {@link DiscoveryError} — leaving the store untouched — when the account or its installations cannot be read.
 */
export class GithubDiscovery {
  /**
   * @param gh - the Bots `gh` runner, which refuses any path outside its allowlist before a process starts.
   * @param store - the Bots store the definitions live in.
   * @param repository - the watched repository, as `owner/name`; only installations that reach it are kept.
   */
  constructor(private readonly deps: { gh: DiscoveryGh; store: DiscoveryStore; repository: string }) {}

  /** One discovery run: read the account, its installations and each kept App's metadata, then write in one transaction. */
  async discover(): Promise<DiscoveryReport> {
    const { gh, store, repository } = this.deps
    const owner = repository.split('/')[0] ?? ''
    const tally: Tally = { skipped: 0 }
    const report: DiscoveryReport = { account: '', created: [], reconciled: [], missing: [], skipped: [], problems: [] }
    try { report.account = (await gh.api(Account, '/user')).login }
    catch (error) { throw new DiscoveryError(`The gh CLI cannot read the signed-in account: ${reason(error)}`) }

    let installations: z.infer<typeof Installation>[]
    try { installations = await gh.pages(Installation, '/user/installations?per_page=100', tally) }
    catch (error) { throw new DiscoveryError(`This gh account cannot list App installations: ${reason(error)}`) }

    const dismissed = new Set(store.dismissedLogins())
    const candidates: { login: string; appId: string; installationId: string; persona: string }[] = []
    for (const installation of installations) {
      try {
        if (!(await this.reaches(installation, owner, tally))) continue
      } catch (error) { throw new DiscoveryError(`This gh account cannot list the repositories of an App installation: ${reason(error)}`) }
      const slug = installation.app_slug
      const login = `${slug}[bot]`
      if (dismissed.has(login.toLowerCase())) { report.skipped.push(login); continue }
      if (!SLUG.test(slug) || !APP_LOGIN.test(login)) { report.skipped.push(login); continue }
      let metadata: z.infer<typeof AppMetadata>
      try { metadata = await gh.api(AppMetadata, `/apps/${slug}`) }
      catch (error) { report.problems.push(`${login}: the App metadata could not be read (${reason(error)})`); continue }
      candidates.push({ login, appId: String(installation.app_id), installationId: String(installation.id),
        persona: personaOf(metadata.name?.trim() ?? '', metadata.description?.trim() ?? '') })
    }
    if (tally.skipped > 0) report.problems.push(`${tally.skipped} installation records were unreadable and skipped`)

    store.atomic(() => {
      const existing = new Map(store.listBots().map(bot => [bot.appLogin.toLowerCase(), bot]))
      for (const candidate of candidates) {
        const bot = existing.get(candidate.login.toLowerCase())
        if (!bot) {
          store.createBot({ appLogin: candidate.login, appId: candidate.appId, installationId: candidate.installationId,
            persona: candidate.persona, idleSeconds: IDLE_DEFAULT, maxRounds: ROUNDS_DEFAULT, owner: 'discovery' })
          report.created.push(candidate.login)
        } else if (bot.appId !== candidate.appId || bot.installationId !== candidate.installationId) {
          // Identity only: an operator's persona, idle seconds and maximum rounds are never overwritten.
          store.updateBot(bot.id, { appId: candidate.appId, installationId: candidate.installationId })
          report.reconciled.push(candidate.login)
        }
      }
    })
    const discovered = new Set(candidates.map(candidate => candidate.login.toLowerCase()))
    report.missing = store.listBots().filter(bot => !discovered.has(bot.appLogin.toLowerCase())).map(bot => bot.appLogin)
    return report
  }

  /** Whether `installation` can reach the watched repository: it selects it, or it selects every repository of the owning account. */
  private async reaches(installation: z.infer<typeof Installation>, owner: string, tally: Tally): Promise<boolean> {
    const { gh, repository } = this.deps
    if (installation.repository_selection === 'all') return installation.account?.login !== undefined && sameName(installation.account.login, owner)
    const repositories = await gh.pages(RepositoryRef, `/user/installations/${installation.id}/repositories?per_page=100`, tally)
    return repositories.some(item => sameName(item.full_name, repository))
  }
}

/** The sanitized reason of a failed read; the Bots `gh` runner never echoes its arguments. */
function reason(error: unknown): string { return error instanceof Error ? error.message : String(error) }
