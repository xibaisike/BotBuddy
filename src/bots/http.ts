/** The Bots module's management routes under `/bots/api/…`: the shared loopback and same-origin check, write-only secrets, and the forum's own rejections surfaced as they are. */
import type { Context } from '@deepseek-ai/cordis'
import { isWildcardHost } from '@deepseek-ai/dsh-host-webserver'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { sameOrigin } from '../infra/same-origin.ts'
import { controlForumBinding, createForumBinding, createForumBot, ForumRequestError, getForumBinding, getForumBot,
  listForumBots, listForumPostBindings, updateForumBot, type BindingInput, type BotInput, type BotPatch,
  type ForumConnection } from '../sources/forum-api.ts'
import type { Health } from '../sources/host.ts'
import type { BotsApi, BotsApiResponse, BotsRouteParams } from './api.ts'
import { GithubApp, GithubAppError } from './github/app.ts'
import type { DiscoveryReport } from './github/discovery.ts'
import { verifyManualApp } from './github/verify.ts'
import { GithubBotError, type BindingCreateInput, type BotCreateInput, type BotUpdateInput, type BotsStore } from './store.ts'

/** What the Bots management routes are composed with; every surface is optional, so one that is not configured answers with its reason. */
export interface BotsHttpHost {
  readonly store: Pick<BotsStore, 'createBot' | 'getBot' | 'listBots' | 'updateBot' | 'createBinding' | 'getBinding' | 'listBindings'
    | 'pause' | 'resume' | 'stop' | 'dismissApp' | 'restoreApp' | 'dismissedLogins'>
  /** The entries of the Bots module's own health board. */
  readonly health: Record<string, Health>
  /** The watched repository and the App client a manual creation is verified with; absent when the GitHub surface is not configured. */
  readonly github?: { repository: string; app: GithubApp }
  /** Runs GitHub App discovery now and reports what it did; it never throws and never creates a partial definition. */
  readonly discover: () => Promise<DiscoveryReport | undefined>
  /** The forum account Bots manages and runs bots with, or undefined when the forum surface is not configured. */
  readonly forum: () => ForumConnection | undefined
}

/**
 * A client-facing 400 or 404 error raised while parsing a management request or looking a record up; the route handler
 * serializes its status and message in the HTTP response.
 */
class RouteError extends Error { constructor(readonly status: 400 | 404, message: string) { super(message) } }

async function readBody(req: IncomingMessage, maxBytes = 128 * 1024): Promise<unknown> {
  let size = 0; const chunks: Buffer[] = []
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk); size += bytes.length
    if (size > maxBytes) throw new RouteError(400, `Request exceeds ${maxBytes} bytes`)
    chunks.push(bytes)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }
  catch { throw new RouteError(400, 'The request body is not JSON') }
}
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(value))
}
/**
 * Maps errors to HTTP status codes and structured payloads: the Bots store's own refusals, a manual creation GitHub does
 * not confirm, and the forum's rejections with the forum's own status, code and message.
 */
function failure(error: unknown): [number, Record<string, unknown>] {
  if (error instanceof z.ZodError) {
    const issues = error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }))
    return [400, { error: `Invalid request: ${issues.map(issue => issue.path).join(', ')}`, issues }]
  }
  if (error instanceof RouteError) return [error.status, { error: error.message }]
  if (error instanceof GithubBotError) return [error.code === 'conflict' ? 409 : error.code === 'not_found' ? 404 : 400, { error: error.message, code: error.code }]
  if (error instanceof GithubAppError)
    return [error.kind === 'rate_limit' ? 429 : error.kind === 'permanent' ? 400 : 502, { error: error.message, code: `verification_${error.kind}` }]
  // The forum's own answer, unchanged: its status, its code and its reason, so the operator reads what the forum refused.
  if (error instanceof ForumRequestError) return [error.status, { error: error.message, code: error.code }]
  return [500, { error: error instanceof Error ? error.message : String(error) }]
}

interface Input<K extends keyof BotsApi> {
  params: BotsRouteParams<K>; query: Record<string, string>; body: (maxBytes?: number) => Promise<unknown>
}
type Routes = { [K in keyof BotsApi]: (input: Input<K>) => BotsApiResponse<K> | Promise<BotsApiResponse<K>> }
const identifier = z.coerce.number().int().positive()
const CredentialBody = z.object({ privateKey: z.string().min(1) })

function routes(host: BotsHttpHost): Routes {
  const { store } = host
  const missing = (what: string): never => { throw new RouteError(404, `${what} not found`) }
  const github = () => host.github
    ?? (() => { throw new RouteError(400, 'The GitHub surface is not configured (github.repository and github.cli)') })()
  const forum = () => host.forum()
    ?? (() => { throw new RouteError(400, 'The forum surface is not configured (forum.url and forum.token)') })()
  return {
    'GET state': () => ({
      health: host.health,
      github: { configured: host.github !== undefined, repository: host.github?.repository ?? '' },
      forum: { configured: host.forum() !== undefined },
      dismissed: store.dismissedLogins(),
    }),
    'POST discovery': async () => ({ report: (await host.discover()) ?? null }),
    'POST apps/:login/dismiss': ({ params }) => { store.dismissApp(params.login); return { dismissed: store.dismissedLogins() } },
    'POST apps/:login/restore': ({ params }) => { store.restoreApp(params.login); return { dismissed: store.dismissedLogins() } },
    'GET github-bots': () => store.listBots(),
    // A manual definition carries the App private key and is verified with an App JWT before anything is created; the key is
    // written to the restricted secret file and never part of the response.
    'POST github-bots': async ({ body }) => {
      const input = await body() as BotCreateInput
      const { repository, app } = github()
      const verified = await verifyManualApp(app, repository, { appId: input.appId ?? '', installationId: input.installationId ?? '',
        privateKey: input.privateKey ?? '', appLogin: input.appLogin })
      return store.createBot({ ...input, appLogin: verified.appLogin, appId: verified.appId, installationId: verified.installationId })
    },
    'GET github-bots/:id': ({ params }) => store.getBot(params.id) ?? missing('Bot'),
    'PATCH github-bots/:id': async ({ params, body }) => store.updateBot(params.id, await body() as BotUpdateInput),
    'PUT github-bots/:id/credential': async ({ params, body }) => {
      const { privateKey } = CredentialBody.parse(await body())
      return store.updateBot(params.id, { privateKey })
    },
    'GET github-issue-bindings': () => store.listBindings(),
    'POST github-issue-bindings': async ({ body }) => store.createBinding(await body() as BindingCreateInput),
    'GET github-issue-bindings/:id': ({ params }) => store.getBinding(params.id) ?? missing('Binding'),
    'POST github-issue-bindings/:id/pause': ({ params }) => store.pause(params.id),
    'POST github-issue-bindings/:id/resume': ({ params }) => store.resume(params.id),
    'POST github-issue-bindings/:id/stop': ({ params }) => store.stop(params.id),
    'GET forum-bots': async () => listForumBots(forum()),
    'POST forum-bots': async ({ body }) => createForumBot(forum(), await body() as BotInput),
    'GET forum-bots/:id': async ({ params }) => getForumBot(forum(), identifier.parse(params.id)),
    'PATCH forum-bots/:id': async ({ params, body }) => updateForumBot(forum(), identifier.parse(params.id), await body() as BotPatch),
    'GET forum-posts/:id/bindings': async ({ params }) => listForumPostBindings(forum(), identifier.parse(params.id)),
    'POST forum-posts/:id/bindings': async ({ params, body }) => createForumBinding(forum(), identifier.parse(params.id), await body() as BindingInput),
    'GET forum-bindings/:id': async ({ params }) => getForumBinding(forum(), identifier.parse(params.id)),
    'POST forum-bindings/:id/pause': async ({ params }) => controlForumBinding(forum(), identifier.parse(params.id), 'pause'),
    'POST forum-bindings/:id/resume': async ({ params }) => controlForumBinding(forum(), identifier.parse(params.id), 'resume'),
    'POST forum-bindings/:id/stop': async ({ params }) => controlForumBinding(forum(), identifier.parse(params.id), 'stop'),
  }
}
function decoded(segment: string): string {
  try { return decodeURIComponent(segment) } catch { throw new RouteError(400, 'A path segment has a malformed escape') }
}
function match(table: Routes, method: string, segments: string[]) {
  for (const [route, run] of Object.entries(table)) {
    const [verb, path] = route.split(' ') as [string, string]
    const pattern = path.split('/')
    const fits = pattern.length === segments.length && pattern.every((part, index) => part.startsWith(':') || part === segments[index])
    if (verb !== method || !fits) continue
    const params: Record<string, string> = {}
    pattern.forEach((part, index) => { if (part.startsWith(':')) params[part.slice(1)] = decoded(segments[index]!) })
    return { run: run as (input: Input<keyof BotsApi>) => unknown, params }
  }
  return undefined
}
/** Registers the Bots management routes on the host's web server and returns their disposer. */
export function registerBotsHttp(ctx: Context, host: BotsHttpHost): () => void {
  if (isWildcardHost(ctx.webServer.host)) throw new Error('Bots management requires a specific bind address, not a wildcard address')
  const table = routes(host)
  return ctx.webServer.register({ kind: 'prefix', path: '/bots', handler: async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (!url.pathname.startsWith('/bots/api/')) { res.writeHead(404); res.end(); return }
    if (!sameOrigin(req, ctx.webServer.host, ctx.webServer.port)) { json(res, 403, { error: 'Same-origin management request required' }); return }
    try {
      const route = match(table, req.method ?? 'GET', url.pathname.slice('/bots/api/'.length).split('/'))
      if (!route) throw new RouteError(404, 'Unknown operation')
      const query = Object.fromEntries(url.searchParams)
      json(res, 200, await route.run({ params: route.params as never, query, body: maxBytes => readBody(req, maxBytes) }))
    } catch (error) { json(res, ...failure(error)) }
  } })
}
