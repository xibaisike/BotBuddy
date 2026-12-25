/**
 * GitHub App REST adapter for persona bots: mints short-lived installation tokens from the App private key with
 * `node:crypto` (no `gh` CLI, which acts as the agent account), and posts issue comments under the Bot's own `name[bot]`
 * identity with an epoch-scoped marker. Posting is external and non-transactional, so a pre-post marker scan deduplicates
 * retries and lost responses, and failures are classified permanent (fail closed) versus transient (retry next cycle).
 */
import { createSign } from 'node:crypto'
import { z } from 'zod'
import { sameName } from '../../infra/text.ts'

/** The App credentials a Bot needs to mint tokens and post; the private key is read from the restricted secret file. */
export interface AppCredentials { appId: string; installationId: string; appLogin: string; privateKey: string }

/** Why an App REST call failed; the runner pauses on `permanent`, retries `transient`, and backs off on `rate_limit`. */
export type AppFailureKind = 'permanent' | 'transient' | 'rate_limit'
/** An App REST failure carrying its {@link AppFailureKind} and HTTP status so the runner can fail closed, retry, or back off. */
export class GithubAppError extends Error {
  constructor(readonly kind: AppFailureKind, readonly status: number, message: string) { super(message); this.name = 'GithubAppError' }
  get permanent(): boolean { return this.kind === 'permanent' }
}

const b64url = (value: string | Buffer): string => Buffer.from(value).toString('base64url')
/** Signs the short-lived RS256 JWT GitHub exchanges for an installation token; `iat` is backdated to tolerate clock drift. */
export function appJwt(creds: Pick<AppCredentials, 'appId' | 'privateKey'>, now: number): string {
  const seconds = Math.floor(now / 1000)
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const payload = b64url(JSON.stringify({ iat: seconds - 60, exp: seconds + 540, iss: creds.appId }))
  const signing = `${header}.${payload}`
  const signature = createSign('RSA-SHA256').update(signing).sign(creds.privateKey).toString('base64url')
  return `${signing}.${signature}`
}

const TokenSchema = z.looseObject({ token: z.string(), expires_at: z.string() })
const CommentSchema = z.looseObject({ body: z.string().nullish(), user: z.looseObject({ login: z.string() }).nullish() })
const InstallationSchema = z.looseObject({ id: z.number().int(), app_id: z.number().int(), app_slug: z.string().min(1) })
/** An App installation as GitHub reports it: the installation id, the App's id and the App's slug. */
export type AppInstallation = z.infer<typeof InstallationSchema>
const MAX_ATTEMPTS = 3
const PER_PAGE = 100

/** Classifies an HTTP failure: rate limits back off, deleted/locked/forbidden/missing fail closed, server and network errors retry. */
function classify(status: number, message: string): GithubAppError {
  if (status === 429 || (status === 403 && /rate limit|secondary rate|abuse/i.test(message))) return new GithubAppError('rate_limit', status, message)
  if (status >= 500 || status === 408) return new GithubAppError('transient', status, message)
  return new GithubAppError('permanent', status, message)
}

/**
 * A GitHub App REST client. `fetch`, `now` and `apiBase` are injectable so tests drive a fake API and a controlled clock;
 * installation tokens are cached per App/installation until near expiry. Reads of issue state stay on the agent account's
 * read path, so this client mints tokens, writes comments, and reads an App's own installations to verify a manual Bot.
 */
export class GithubApp {
  private readonly fetch: typeof fetch
  private readonly now: () => number
  private readonly apiBase: string
  private readonly tokens = new Map<string, { token: string; expiresAt: number }>()

  constructor(opts: { fetch?: typeof fetch; now?: () => number; apiBase?: string } = {}) {
    this.fetch = opts.fetch ?? ((...args) => globalThis.fetch(...args))
    this.now = opts.now ?? (() => Date.now())
    this.apiBase = (opts.apiBase ?? 'https://api.github.com').replace(/\/+$/, '')
  }

  private async call(method: string, url: string, token: string, body?: unknown): Promise<unknown> {
    let response: Response
    try {
      response = await this.fetch(url, { method, headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json' },
        ...body === undefined ? {} : { body: JSON.stringify(body) } })
    } catch (error) { throw new GithubAppError('transient', 0, error instanceof Error ? error.message : 'network failure') }
    const raw = await response.text()
    let data: unknown
    if (raw) { try { data = JSON.parse(raw) } catch { data = undefined } }
    if (!response.ok) {
      const message = data && typeof data === 'object' && typeof (data as { message?: unknown }).message === 'string'
        ? (data as { message: string }).message : raw.slice(0, 300) || response.statusText
      throw classify(response.status, message)
    }
    return data
  }

  /** Mints (or reuses) an installation token for the Bot's App, cached until a minute before it expires. */
  async installationToken(creds: AppCredentials): Promise<string> {
    const key = `${creds.appId}:${creds.installationId}`
    const cached = this.tokens.get(key)
    if (cached && this.now() < cached.expiresAt - 60_000) return cached.token
    const jwt = appJwt(creds, this.now())
    const data = TokenSchema.parse(await this.call('POST', `${this.apiBase}/app/installations/${creds.installationId}/access_tokens`, jwt))
    this.tokens.set(key, { token: data.token, expiresAt: Date.parse(data.expires_at) })
    return data.token
  }

  /** This App's installation on `repository`, or undefined when the App is not installed there; it is signed with an App JWT. */
  async repositoryInstallation(creds: Pick<AppCredentials, 'appId' | 'privateKey'>, repository: string): Promise<AppInstallation | undefined> {
    return this.readInstallation(`${this.apiBase}/repos/${repository}/installation`, creds)
  }
  /** This App's own installation `installationId`, or undefined when no such installation belongs to this App. */
  async installation(creds: Pick<AppCredentials, 'appId' | 'privateKey'>, installationId: string): Promise<AppInstallation | undefined> {
    if (!/^\d+$/.test(installationId)) return undefined
    return this.readInstallation(`${this.apiBase}/app/installations/${installationId}`, creds)
  }
  private async readInstallation(url: string, creds: Pick<AppCredentials, 'appId' | 'privateKey'>): Promise<AppInstallation | undefined> {
    try { return InstallationSchema.parse(await this.call('GET', url, appJwt(creds, this.now()))) }
    catch (error) { if (error instanceof GithubAppError && error.status === 404) return undefined; throw error }
  }

  private async comments(creds: AppCredentials, token: string, repository: string, issueNumber: number): Promise<z.infer<typeof CommentSchema>[]> {
    const all: z.infer<typeof CommentSchema>[] = []
    for (let page = 1; ; page++) {
      const url = `${this.apiBase}/repos/${repository}/issues/${issueNumber}/comments?per_page=${PER_PAGE}&page=${page}`
      const items = z.array(CommentSchema).parse(await this.call('GET', url, token))
      all.push(...items)
      if (items.length < PER_PAGE) return all
    }
  }

  /** True when a comment authored by this Bot's `app_login` already carries the marker (not the agent login). */
  async hasMarker(creds: AppCredentials, repository: string, issueNumber: number, marker: string): Promise<boolean> {
    const token = await this.installationToken(creds)
    const comments = await this.comments(creds, token, repository, issueNumber)
    return comments.some(comment => sameName(comment.user?.login ?? '', creds.appLogin) && (comment.body ?? '').includes(marker))
  }

  /**
   * Posts a comment with the marker appended, deduplicating by a pre-post scan. A transient or lost response re-scans for
   * the marker (the post may have landed) and retries up to a bounded number of attempts; a permanent failure throws at once
   * so the runner pauses fail-closed. Returns `already` when the marker was present, `posted` when this call created it.
   */
  async postComment(creds: AppCredentials, repository: string, issueNumber: number, body: string, marker: string): Promise<'posted' | 'already'> {
    const token = await this.installationToken(creds)
    if (await this.hasMarker(creds, repository, issueNumber, marker)) return 'already'
    const url = `${this.apiBase}/repos/${repository}/issues/${issueNumber}/comments`
    for (let attempt = 1; ; attempt++) {
      try {
        await this.call('POST', url, token, { body: `${body}\n\n${marker}` })
        return 'posted'
      } catch (error) {
        if (!(error instanceof GithubAppError) || error.permanent || error.kind === 'rate_limit' || attempt >= MAX_ATTEMPTS) throw error
        if (await this.hasMarker(creds, repository, issueNumber, marker)) return 'already'
      }
    }
  }
}