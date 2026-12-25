/** Bots module entry: persona bots as a peer of dsh-superagent. Without a state directory the module stays inactive. */
import type { Context } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { registerBotsHttp, type BotsHttpHost } from './http.ts'
import { BotsRuntime } from './runtime.ts'

const absolute = (description: string) => s.string().pattern(/^\//).description(`${description} Absolute path.`)
/**
 * Plugin configuration of the dsh-bots entry. Every field is optional, so a deployment without Bots keeps starting;
 * without `stateDir` the module stays inactive and creates nothing.
 */
export const Config = s.object({
  stateDir: absolute('Directory of the Bots database, its lock, its App keys and the per-binding workspaces.'),
  github: s.object({
    repository: s.string().pattern(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).description('The repository persona bots act on, as owner/name.'),
    cli: s.string().description('The `gh` command, by name or absolute path, that Bots reads and discovers Apps with.'),
  }).description('The GitHub surface. Without a repository and a CLI no GitHub bot runs.'),
  forum: s.object({
    url: s.string().description('The forum server URL.'),
    token: s.string().description('The access token of the forum account Bots manages and runs bots with.'),
  }).description('The forum surface. Without a URL and a token no forum bot runs.'),
  importFrom: absolute('A SuperAgent state directory to import existing GitHub bot definitions, bindings and App keys from, once.'),
})
export type BotsConfig = ReturnType<typeof Config>

/** Reject configuration keys the entry does not use, so a misspelled key cannot silently leave a surface or the import off. */
export function botsConfigOf(config: BotsConfig): BotsConfig {
  const unknown = Object.keys(config).filter(key => !(key in (Config.dict ?? {})))
  if (unknown.length) throw new Error(`dsh-bots configuration has keys it does not use: ${unknown.join(', ')}`)
  return config
}

export const name = 'dsh-bots'
export async function apply(ctx: Context, config: BotsConfig): Promise<void> {
  const settings = botsConfigOf(config)
  const { stateDir } = settings
  if (!stateDir) {
    ctx.logger.info('dsh-bots is not configured: without stateDir no persona bot runs and nothing is created')
    return
  }
  const runtime = new BotsRuntime(ctx, { ...settings, stateDir })
  const host: BotsHttpHost = {
    store: runtime.store,
    get health() { return runtime.health.all },
    github: runtime.githubApi,
    discover: () => runtime.discover(),
    forum: () => runtime.forumApi,
  }
  const dispose = registerBotsHttp(ctx, host)
  // Discovery runs at activation in the background; it reports its outcome on the Bots health board and never throws.
  void runtime.discover()
  ctx.effect(() => async () => { dispose(); await runtime.stop() })
  ctx.logger.info('dsh-bots is active; its state directory is %s', stateDir)
}
