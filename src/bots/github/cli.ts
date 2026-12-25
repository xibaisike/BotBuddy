/**
 * The Bots module's own `gh` runner: it calls the GitHub API with the configured CLI, which discovery and the issue snapshot
 * read with. It exists because SuperAgent's `Commands` rewrites every call into the configured repository and refuses
 * absolute paths, which App discovery needs (`/user`, `/user/installations…`, `/apps/{slug}`). Every path is checked against
 * an allowlist before a process starts, and a failure becomes a sanitized error that never echoes the arguments.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { z } from 'zod'
import { CliError, commandError, validItems, type Tally } from '../../infra/commands.ts'
import type { GithubIssueReader } from '../../sources/github-read.ts'

const exec = promisify(execFile)
/** How long one `gh` call may take before it is terminated. */
const TIMEOUT_MS = 60_000
/** The repository Bots acts on, as `owner/name`. */
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
/** The query string an allowlisted path may carry. */
const QUERY = /^\?[\w=&%.,+-]*$/
/** The absolute API paths Bots may call besides the watched repository: the signed-in user, its App installations and an App's metadata. */
const ABSOLUTE = [/^\/user$/, /^\/user\/installations$/, /^\/user\/installations\/\d+$/, /^\/user\/installations\/\d+\/repositories$/, /^\/apps\/[A-Za-z0-9-]+$/]
/** What a refused path reports: the path itself is not echoed, so nothing a caller passed reaches a log or a health entry. */
const REFUSED = 'The Bots gh runner refused an API path outside the watched repository, the signed-in user, its App installations and App metadata'

/** What the Bots `gh` runner is configured with: the CLI to run and the repository bots act on. */
export interface BotsGhConfig {
  /** The `gh` command, by name or absolute path, signed in to the account Bots reads and discovers Apps with. */
  readonly cli: string
  /** The watched repository, as `owner/name`; every relative path is read inside it. */
  readonly repository: string
  /** How long one call may take before it is terminated; a minute by default. */
  readonly timeoutMs?: number
}

/**
 * Calls the GitHub API through the configured `gh`, with a timeout, an abort signal, JSON parsing and sanitized errors.
 * A relative path is read inside the watched repository and an absolute path must be one of the allowlisted endpoints;
 * anything else is refused before a process starts.
 */
export class BotsGh implements GithubIssueReader {
  private readonly timeoutMs: number
  private readonly allowed: RegExp[]
  /**
   * @param config - the CLI, the watched repository and the timeout of every call.
   * @param lifetime - aborted when the Bots module stops, which ends a running call.
   */
  constructor(private readonly config: BotsGhConfig, private readonly lifetime?: AbortSignal) {
    if (!REPOSITORY.test(config.repository)) throw new Error('The Bots gh runner needs the watched repository as owner/name')
    this.timeoutMs = config.timeoutMs ?? TIMEOUT_MS
    this.allowed = [...ABSOLUTE, new RegExp(`^/repos/${config.repository.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(/[^/]+)*$`)]
  }
  /** Calls an allowlisted API path and validates its JSON output against `schema`. */
  async api<T>(schema: z.ZodType<T>, path: string, ...flags: string[]): Promise<T> {
    return schema.parse(await this.json(['api', this.resolve(path), ...flags]))
  }
  /** Fetches every page of an allowlisted list endpoint, skipping items that fail validation and counting them in `tally`. */
  async pages<T>(item: z.ZodType<T>, path: string, tally?: Tally): Promise<T[]> {
    const pages = z.array(z.array(z.unknown())).parse(await this.json(['api', this.resolve(path), '--paginate', '--slurp']))
    return validItems(item, pages.flat(), tally)
  }
  /** The JSON `gh` prints for `args`, or a sanitized error when the call fails or prints something that is not JSON. */
  private async json(args: string[]): Promise<unknown> {
    const text = await this.run(args)
    try { return JSON.parse(text) as unknown } catch { throw new CliError('The Bots gh runner got output that is not JSON') }
  }
  private async run(args: string[]): Promise<string> {
    try {
      const { stdout } = await exec(this.config.cli, args, { signal: this.lifetime, timeout: this.timeoutMs, maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, GH_PROMPT_DISABLED: '1' } })
      return stdout
    } catch (error) { throw commandError(error, this.config.cli) }
  }
  /** The API path `gh` is called with: a relative path inside the watched repository, or an allowlisted absolute path as written. */
  private resolve(path: string): string {
    if (/[\s\0]/.test(path)) throw new Error(REFUSED)
    const at = path.indexOf('?'), pathname = at < 0 ? path : path.slice(0, at), query = at < 0 ? '' : path.slice(at)
    if ((query && !QUERY.test(query)) || pathname.split('/').some(segment => segment === '.' || segment === '..')) throw new Error(REFUSED)
    if (!pathname.startsWith('/')) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(pathname)) throw new Error(REFUSED)
      return `repos/${this.config.repository}${pathname ? `/${pathname}` : ''}${query}`
    }
    if (!this.allowed.some(pattern => pattern.test(pathname))) throw new Error(REFUSED)
    return path
  }
}
