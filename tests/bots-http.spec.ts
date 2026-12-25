/**
 * The Bots module's management routes under `/bots/api/…` over a real Bots store, a faked GitHub App API and a real forum
 * server: GitHub definitions, bindings, discovery, dismissal and write-only credentials with their transitions and refusals,
 * forum bot and binding management that surfaces the forum's own rejections and creates nothing behind them, the absence of
 * every secret from every response, and the loopback and same-origin guard.
 */
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { registerBotsHttp, type BotsHttpHost } from '../src/bots/http.ts'
import { GithubApp } from '../src/bots/github/app.ts'
import type { DiscoveryReport } from '../src/bots/github/discovery.ts'
import { BotsStore } from '../src/bots/store.ts'
import { ForumStore } from '../src/forum/store.ts'
import { startForumServer } from '../src/forum/server.ts'

type Handler = (req: unknown, res: unknown) => Promise<void>
type Headers = Record<string, string | undefined>
interface Answer { status: number; text: string; body: unknown }

let directory: string
const fixtures: { stop: () => Promise<void> }[] = []
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'bots-http-')) })
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.stop()
  rmSync(directory, { recursive: true, force: true })
})

/** Mounts the Bots routes on a fake web server and returns a request helper that sends the panel's own headers. */
function serve(host: BotsHttpHost, bindHost = '127.0.0.1') {
  let handler: Handler = async () => {}
  const ctx = { webServer: { host: bindHost, port: 3083, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } } }
  registerBotsHttp(ctx as never, host)
  return async (method: string, path: string, body?: unknown, headers: Headers = {}, url = `/bots/api/${path}`): Promise<Answer> => {
    let status = 0, text = ''
    const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    const sent = Object.fromEntries(Object.entries({ host: '127.0.0.1:3083', 'x-orchestrator-request': '1', ...headers }).filter(([, value]) => value !== undefined))
    const req = { method, url, headers: sent, async *[Symbol.asyncIterator]() { yield* chunks } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data?: string) => { text = data ?? '' } })
    return { status, text, body: text ? JSON.parse(text) as unknown : null }
  }
}

/** An App private key the manual verification signs its JWT with; a real key, because the adapter signs with `node:crypto`. */
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' } })
const keyLine = privateKey.trim().split('\n')[1] ?? ''

/** A GitHub App API that reports App `reviewer` (id 900) installed on `acme/widgets` as installation 901, or nothing when `installed` is false. */
function appFixture(installed = true) {
  const calls: string[] = []
  const fetch = (async (input: unknown) => {
    const url = new URL(String(input))
    calls.push(url.pathname)
    const found = installed && (url.pathname === '/repos/acme/widgets/installation' || url.pathname === '/app/installations/901')
    return new Response(JSON.stringify(found ? { id: 901, app_id: 900, app_slug: 'reviewer' } : { message: 'Not Found' }),
      { status: found ? 200 : 404, headers: { 'content-type': 'application/json' } })
  }) as typeof globalThis.fetch
  return { app: new GithubApp({ fetch, now: () => Date.parse('2026-10-01T00:00:00.000Z'), apiBase: 'https://api.test' }), calls }
}

const report: DiscoveryReport = { account: 'operator', created: ['reviewer[bot]'], reconciled: [], missing: [], skipped: [], problems: [] }
/** A Bots store with the GitHub surface configured and no forum, plus the routes over it. */
function githubFixture(overrides: Partial<BotsHttpHost> = {}, installed = true) {
  const store = new BotsStore(join(directory, 'bots.sqlite'))
  fixtures.push({ stop: async () => { store.close() } })
  const { app, calls } = appFixture(installed)
  const host: BotsHttpHost = { store, health: { bots: { state: 'ready', detail: 'Bots module active' } },
    github: { repository: 'acme/widgets', app }, discover: async () => report, forum: () => undefined, ...overrides }
  return { store, calls, host, call: serve(host) }
}
const manual = (overrides: Record<string, unknown> = {}) => ({ appLogin: 'reviewer[bot]', appId: '900', installationId: '901',
  persona: 'You are a careful reviewer.', privateKey, ...overrides })

describe('Bots management routes: GitHub definitions, bindings and credentials', () => {
  it('serves the module state, an on-demand discovery run and the dismissed App logins', async () => {
    const { call, store } = githubFixture()
    expect(await call('GET', 'state')).toMatchObject({ status: 200, body: { health: { bots: { state: 'ready' } },
      github: { configured: true, repository: 'acme/widgets' }, forum: { configured: false }, dismissed: [] } })
    expect(await call('POST', 'discovery')).toEqual({ status: 200, text: JSON.stringify({ report }), body: { report } })
    // A run that reports nothing — an account that cannot list installations — answers with no report; its health entry carries the reason.
    const quiet = githubFixture({ discover: async () => undefined })
    expect(await quiet.call('POST', 'discovery')).toMatchObject({ status: 200, body: { report: null } })

    store.createBot({ appLogin: 'reviewer[bot]', appId: '900', installationId: '901', persona: 'A persona', privateKey })
    const dismissed = await call('POST', 'apps/reviewer%5Bbot%5D/dismiss')
    expect(dismissed).toMatchObject({ status: 200, body: { dismissed: ['reviewer[bot]'] } })
    expect(store.listBots()).toEqual([])
    expect((await call('GET', 'state')).body).toMatchObject({ dismissed: ['reviewer[bot]'] })
    expect(await call('POST', 'apps/reviewer%5Bbot%5D/restore')).toMatchObject({ status: 200, body: { dismissed: [] } })
  })

  it('creates a manual Bot only when GitHub confirms its App, and never answers with the key', async () => {
    const { call, store, calls } = githubFixture()
    // Without the App private key nothing is verified and nothing is created.
    const keyless = await call('POST', 'github-bots', manual({ privateKey: undefined }))
    expect(keyless).toMatchObject({ status: 400, body: { error: 'A manual Bot needs the App private key to be verified' } })
    expect(calls).toEqual([]); expect(store.listBots()).toEqual([])
    const mismatched = await call('POST', 'github-bots', manual({ installationId: '999' }))
    expect(mismatched.status).toBe(400); expect(store.listBots()).toEqual([])
    const wrongLogin = await call('POST', 'github-bots', manual({ appLogin: 'other[bot]' }))
    expect(wrongLogin).toMatchObject({ status: 400, body: { error: "The App's bot login is reviewer[bot]" } })
    expect(store.listBots()).toEqual([])

    const verifiedFrom = calls.length
    const created = await call('POST', 'github-bots', manual())
    expect(created.status).toBe(200)
    expect(created.body).toMatchObject({ appLogin: 'reviewer[bot]', appId: '900', installationId: '901', credentialReady: true })
    expect(calls.slice(verifiedFrom)).toEqual(['/repos/acme/widgets/installation', '/app/installations/901'])
    // The definition is secret-free: neither the key nor a line of it is in the response.
    expect(created.text).not.toContain('PRIVATE KEY'); expect(created.text).not.toContain(keyLine)
    const bot = store.listBots()[0]!
    expect(store.readPrivateKey(bot.id)).toBe(privateKey)

    expect(await call('POST', 'github-bots', manual())).toMatchObject({ status: 409, body: { code: 'conflict' } })
    const patched = await call('PATCH', `github-bots/${bot.id}`, { persona: 'A sharper reviewer.', maxRounds: 4 })
    expect(patched).toMatchObject({ status: 200, body: { persona: 'A sharper reviewer.', maxRounds: 4, credentialReady: true } })
    expect(patched.text).not.toContain(keyLine)
    expect(await call('GET', `github-bots/${bot.id}`)).toMatchObject({ status: 200, body: { id: bot.id } })
    expect(await call('GET', 'github-bots')).toMatchObject({ status: 200, body: [{ id: bot.id }] })
    expect(await call('GET', 'github-bots/nope')).toMatchObject({ status: 404 })
  })

  it('refuses an App that is not installed on the watched repository, and a manual Bot without its key', async () => {
    const { call, store } = githubFixture({}, false)
    const refused = await call('POST', 'github-bots', manual())
    expect(refused).toMatchObject({ status: 400, body: { error: 'The App is not installed on acme/widgets' } })
    expect(store.listBots()).toEqual([])
  })

  it('supplies a Bot credential write-only and refuses to bind a Bot that has none', async () => {
    const { call, store } = githubFixture()
    const actor = store.createBot({ appLogin: 'actor[bot]', appId: '1', installationId: '2', persona: 'An actor', owner: 'discovery' })
    const gate = store.createBot({ appLogin: 'gate[bot]', appId: '3', installationId: '4', persona: 'A Gate', privateKey })
    const binding = { repository: 'acme/widgets', issueNumber: 7, actorBotId: actor.id, gateBotId: gate.id, issueOpen: true }
    expect(await call('POST', 'github-issue-bindings', binding)).toMatchObject({ status: 400, body: { error: 'The actor Bot has no App private key yet' } })
    expect(store.listBindings()).toEqual([])

    const supplied = await call('PUT', `github-bots/${actor.id}/credential`, { privateKey })
    expect(supplied).toMatchObject({ status: 200, body: { credentialReady: true } })
    expect(supplied.text).not.toContain(keyLine)
    expect(store.readPrivateKey(actor.id)).toBe(privateKey)
    expect(await call('PUT', `github-bots/${actor.id}/credential`, { privateKey: '' })).toMatchObject({ status: 400 })

    const created = await call('POST', 'github-issue-bindings', binding)
    expect(created).toMatchObject({ status: 200, body: { state: 'active', rounds: 0, epoch: 1 } })
    const id = (created.body as { id: string }).id
    expect(await call('POST', 'github-issue-bindings', { ...binding, issueNumber: 7 })).toMatchObject({ status: 409, body: { code: 'conflict' } })
    expect(await call('GET', 'github-issue-bindings')).toMatchObject({ status: 200, body: [{ id }] })
    expect(await call('GET', `github-issue-bindings/${id}`)).toMatchObject({ status: 200, body: { id } })
    expect(await call('POST', `github-issue-bindings/${id}/pause`)).toMatchObject({ status: 200, body: { state: 'paused', pauseReason: 'user' } })
    expect(await call('POST', `github-issue-bindings/${id}/resume`)).toMatchObject({ status: 200, body: { state: 'active', epoch: 2 } })
    expect(await call('POST', `github-issue-bindings/${id}/stop`)).toMatchObject({ status: 200, body: { state: 'stopped', stopReason: 'owner' } })
    // A terminal binding refuses every later transition, and an unknown one is not found.
    expect(await call('POST', `github-issue-bindings/${id}/pause`)).toMatchObject({ status: 400, body: { code: 'stale' } })
    expect(await call('POST', `github-issue-bindings/${id}/stop`)).toMatchObject({ status: 400, body: { code: 'stale' } })
    expect(await call('GET', 'github-issue-bindings/nope')).toMatchObject({ status: 404 })
  })

  it('answers a surface that is not configured with its reason instead of an empty result', async () => {
    const store = new BotsStore(join(directory, 'bots.sqlite'))
    fixtures.push({ stop: async () => { store.close() } })
    const call = serve({ store, health: {}, discover: async () => undefined, forum: () => undefined })
    expect(await call('GET', 'state')).toMatchObject({ status: 200, body: { github: { configured: false, repository: '' }, forum: { configured: false } } })
    expect(await call('POST', 'github-bots', manual())).toMatchObject({ status: 400, body: { error: 'The GitHub surface is not configured (github.repository and github.cli)' } })
    expect(await call('GET', 'forum-bots')).toMatchObject({ status: 400, body: { error: 'The forum surface is not configured (forum.url and forum.token)' } })
  })

  it('rejects a request that is not a same-origin management request, and a wildcard bind', async () => {
    const { call, store } = githubFixture()
    expect(await call('GET', 'state', undefined, { host: 'evil.example:3083' })).toMatchObject({ status: 403 })
    expect(await call('GET', 'state', undefined, { origin: 'http://evil.example' })).toMatchObject({ status: 403 })
    expect(await call('GET', 'state', undefined, { 'x-orchestrator-request': undefined })).toMatchObject({ status: 403 })
    // A rejected write reads and changes nothing.
    expect(await call('POST', 'github-bots', manual(), { host: 'evil.example:3083' })).toMatchObject({ status: 403 })
    expect(store.listBots()).toEqual([])
    // A loopback bind admits `localhost` as well, and the bound host with the panel header is admitted.
    expect(await call('GET', 'state', undefined, { host: 'localhost:3083' })).toMatchObject({ status: 200 })
    expect(await call('GET', 'nothing/here')).toMatchObject({ status: 404, body: { error: 'Unknown operation' } })
    expect(await call('GET', 'state', undefined, {}, '/bots/other')).toMatchObject({ status: 404, body: null })
    expect(await call('POST', 'github-bots', 'not json')).toMatchObject({ status: 400, body: { error: 'The request body is not JSON' } })
    const { host } = githubFixture()
    expect(() => serve(host, '0.0.0.0')).toThrow(/wildcard/)
  })
})

describe('Bots management routes: forum bots and bindings', () => {
  /** A real forum server whose runner account is the person Bots manages and runs bots with, plus the Bots routes over it. */
  async function forumFixture() {
    const store = new ForumStore(join(directory, 'forum.db'))
    const operator = store.createUser({ login: 'operator', token: 'operator-token-1' }).user
    const other = store.createUser({ login: 'alice', token: 'alice-token-1234' }).user
    store.createBoard({ slug: 'bugs', name: 'Bugs' })
    const own = store.createPost(operator.id, 'bugs', { title: 'Crash on start', body: 'It crashes.' })
    const foreign = store.createPost(other.id, 'bugs', { title: 'Another thread', body: '' })
    const server = await startForumServer({ store, runner: 'operator' })
    const bots = new BotsStore(join(directory, 'bots.sqlite'))
    fixtures.push({ stop: async () => { await server.close(); store.close(); bots.close() } })
    const answers: Answer[] = []
    const base = serve({ store: bots, health: {}, discover: async () => undefined, forum: () => ({ url: server.url, token: 'operator-token-1' }) })
    const call = async (...args: Parameters<typeof base>): Promise<Answer> => { const answer = await base(...args); answers.push(answer); return answer }
    const tokens = () => (store.db.prepare('SELECT token FROM users').all() as { token: string }[]).map(row => row.token)
    return { store, own, foreign, call, answers, tokens, serverUrl: server.url }
  }
  const idOf = (answer: Answer): number => (answer.body as { id: number }).id

  it('manages forum bot definitions and thread bindings through the forum, and answers with no token', async () => {
    const f = await forumFixture()
    expect(await f.call('GET', 'forum-bots')).toMatchObject({ status: 200, body: [] })
    const actor = await f.call('POST', 'forum-bots', { login: 'frontend-newbie', persona: 'You are a curious reviewer.', idle_seconds: 60, max_rounds: 3 })
    expect(actor).toMatchObject({ status: 200, body: { user: { login: 'frontend-newbie', bot: true }, persona: 'You are a curious reviewer.', max_rounds: 3 } })
    const gate = await f.call('POST', 'forum-bots', { login: 'gatekeeper', persona: 'You judge each round.' })
    expect(await f.call('GET', 'forum-bots')).toMatchObject({ status: 200, body: [{ id: idOf(actor) }, { id: idOf(gate) }] })
    expect(await f.call('GET', `forum-bots/${idOf(actor)}`)).toMatchObject({ status: 200, body: { id: idOf(actor) } })
    expect(await f.call('PATCH', `forum-bots/${idOf(actor)}`, { persona: 'A sharper reviewer.', max_rounds: 4 }))
      .toMatchObject({ status: 200, body: { persona: 'A sharper reviewer.', max_rounds: 4 } })

    const binding = await f.call('POST', `forum-posts/${f.own.id}/bindings`, { actor_bot_id: idOf(actor), gate_bot_id: idOf(gate) })
    expect(binding).toMatchObject({ status: 200, body: { state: 'active', rounds: 0, epoch: 1, actor: { id: idOf(actor) }, gate: { id: idOf(gate) } } })
    const id = idOf(binding)
    expect(await f.call('GET', `forum-posts/${f.own.id}/bindings`)).toMatchObject({ status: 200, body: [{ id }] })
    expect(await f.call('GET', `forum-bindings/${id}`)).toMatchObject({ status: 200, body: { id } })
    expect(await f.call('POST', `forum-bindings/${id}/pause`)).toMatchObject({ status: 200, body: { state: 'paused', pause_reason: 'user' } })
    expect(await f.call('POST', `forum-bindings/${id}/resume`)).toMatchObject({ status: 200, body: { state: 'active', epoch: 2, rounds: 0 } })
    expect(await f.call('POST', `forum-bindings/${id}/stop`)).toMatchObject({ status: 200, body: { state: 'stopped', stop_reason: 'owner' } })
    // The forum's own transition rules are the Bots module's: a stopped binding cannot change again.
    expect(await f.call('POST', `forum-bindings/${id}/resume`)).toMatchObject({ status: 409, body: { code: 'invalid_transition' } })

    // Every answer of this session, including the bot account the forum minted, carries no user or bot token.
    for (const answer of f.answers) {
      for (const token of f.tokens()) expect(answer.text).not.toContain(token)
      expect(answer.text).not.toMatch(/"token"/)
    }
    expect(f.tokens().length).toBeGreaterThanOrEqual(4)
  })

  it('surfaces a forbidden binding and a duplicate live binding with the forum\'s reason, and creates nothing', async () => {
    const f = await forumFixture()
    const actor = idOf(await f.call('POST', 'forum-bots', { login: 'frontend-newbie', persona: 'You are a curious reviewer.' }))
    const gate = idOf(await f.call('POST', 'forum-bots', { login: 'gatekeeper', persona: 'You judge each round.' }))
    const input = { actor_bot_id: actor, gate_bot_id: gate }

    // A post the configured account did not author: the forum refuses, and its reason reaches the operator unchanged.
    const forbidden = await f.call('POST', `forum-posts/${f.foreign.id}/bindings`, input)
    expect(forbidden).toMatchObject({ status: 403, body: { code: 'forbidden', error: 'Only the thread author can bind Bots to this post' } })
    expect(f.store.listBindings({ postId: f.foreign.id })).toEqual([])

    // The actor Bot as its own Gate Bot is refused as well.
    const same = await f.call('POST', `forum-posts/${f.own.id}/bindings`, { actor_bot_id: actor, gate_bot_id: actor })
    expect(same.status).toBe(422); expect(f.store.listBindings({ postId: f.own.id })).toEqual([])

    const first = await f.call('POST', `forum-posts/${f.own.id}/bindings`, input)
    expect(first.status).toBe(200)
    const duplicate = await f.call('POST', `forum-posts/${f.own.id}/bindings`, input)
    expect(duplicate).toMatchObject({ status: 409, body: { code: 'binding_exists', error: 'This post already has a live binding' } })
    const live = f.store.listBindings({ postId: f.own.id })
    expect(live).toHaveLength(1); expect(live[0]!.id).toBe(idOf(first))
  })

  it('surfaces an unknown forum token and a malformed request without working around either', async () => {
    const f = await forumFixture()
    const store = new BotsStore(join(directory, 'bots-other.sqlite'))
    fixtures.push({ stop: async () => { store.close() } })
    const alien = serve({ store, health: {}, discover: async () => undefined, forum: () => ({ url: f.serverUrl, token: 'unknown-token-1' }) })
    expect(await alien('GET', 'forum-bots')).toMatchObject({ status: 401, body: { code: 'unauthorized' } })
    // The forum's own validation status and reason reach the operator; a malformed path parameter is refused before any call.
    expect(await f.call('POST', 'forum-bots', { login: 'x', persona: '' })).toMatchObject({ status: 422 })
    expect(await f.call('GET', 'forum-bots/not-a-number')).toMatchObject({ status: 400 })
  })
})
