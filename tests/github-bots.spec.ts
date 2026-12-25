/**
 * The GitHub App adapter: RS256 JWT signing and installation-token minting with cache reuse, and comment posting with
 * epoch-scoped marker dedup that matches the Bot's own `app_login`, ambiguous-response retry, and failure classification.
 * The GithubBotRunner over a real Bots store, a fake GitHub REST API, scripted Bot Session turns and a controlled clock:
 * advisory-based activation gating, cycle ordering, the actor reserve→post→confirm round, Gate decisions, shutdown
 * cancellation and marker-based restart reconciliation. The REST API, the advisory and the clock are faked so no network,
 * no SuperAgent and no real time is used.
 */
import { createVerify, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { GithubApp, GithubAppError, appJwt, type AppCredentials } from '../src/bots/github/app.ts'
import { GithubBotRunner, type GithubRunnerDeps } from '../src/bots/github/runner.ts'
import { botSessionId } from '../src/bots/sessions.ts'
import { BotsStore, actorMarker, escalationMarker } from '../src/bots/store.ts'
import type { BotResult } from '../src/bots/tools.ts'
import type { GithubIssueReader, GithubIssueSnapshot } from '../src/sources/github-read.ts'
import type { Health } from '../src/sources/host.ts'
import type { IntakeAdvisory } from '../src/sources/intake.ts'

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
const creds: AppCredentials = { appId: '123', installationId: '456', appLogin: 'persona[bot]', privateKey }
let clock = Date.parse('2026-10-01T00:00:00.000Z')
const expiry = () => new Date(clock + 3_600_000).toISOString()

interface Call { url: string; method: string; body?: string; authorization?: string }
function api(handler: (url: string, init: RequestInit) => { status: number; body?: unknown }) {
  const calls: Call[] = []
  const fetch = (async (url: string, init: RequestInit = {}) => {
    const headers = (init.headers ?? {}) as Record<string, string>
    calls.push({ url, method: init.method ?? 'GET', body: typeof init.body === 'string' ? init.body : undefined, authorization: headers.authorization })
    const { status, body } = handler(url, init)
    return new Response(body === undefined ? '' : JSON.stringify(body), { status })
  }) as typeof globalThis.fetch
  return { fetch, calls }
}
const tokenRoute = (url: string) => url.includes('/app/installations/456/access_tokens')
const commentsRoute = (url: string) => url.includes('/repos/o/r/issues/7/comments')

describe('GithubApp token minting', () => {
  it('signs an RS256 JWT the App public key verifies, with the App id as issuer and a ten-minute window', () => {
    const jwt = appJwt(creds, clock)
    const [header = '', payload = '', signature = ''] = jwt.split('.')
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' })
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString())
    expect(claims.iss).toBe('123')
    expect(claims.exp - claims.iat).toBe(600)
    expect(createVerify('RSA-SHA256').update(`${header}.${payload}`).verify(publicKey, Buffer.from(signature, 'base64url'))).toBe(true)
  })

  it('exchanges the JWT for an installation token and reuses the cache until near expiry', async () => {
    let minted = 0
    const { fetch, calls } = api(url => {
      if (tokenRoute(url)) { minted++; return { status: 201, body: { token: `tok${minted}`, expires_at: expiry() } } }
      throw new Error(`unexpected ${url}`)
    })
    const app = new GithubApp({ fetch, now: () => clock })
    expect(await app.installationToken(creds)).toBe('tok1')
    expect(await app.installationToken(creds)).toBe('tok1')
    expect(minted).toBe(1)
    expect(calls[0]!.authorization).toMatch(/^Bearer [^.]+\.[^.]+\.[^.]+$/)
    clock += 3_600_000 - 30_000
    expect(await app.installationToken(creds)).toBe('tok2')
    expect(minted).toBe(2)
  })
})

describe('GithubApp comment posting', () => {
  const marker = actorMarker('bind1', 1, 1)
  const posting = (get: () => unknown[], post: (attempt: number) => { status: number; body?: unknown }) => {
    let attempts = 0
    return api((url, init) => {
      if (tokenRoute(url)) return { status: 201, body: { token: 'tok', expires_at: expiry() } }
      if (commentsRoute(url) && (init.method ?? 'GET') === 'GET') return { status: 200, body: get() }
      if (commentsRoute(url) && init.method === 'POST') { attempts++; return post(attempts) }
      throw new Error(`unexpected ${url}`)
    })
  }
  const mine = (body: string) => [{ user: { login: 'persona[bot]' }, body }]

  it('confirms an existing marker authored by this Bot without posting again', async () => {
    const { fetch, calls } = posting(() => mine(`hi\n\n${marker}`), () => ({ status: 201, body: { id: 1 } }))
    const app = new GithubApp({ fetch, now: () => clock })
    expect(await app.postComment(creds, 'o/r', 7, 'body', marker)).toBe('already')
    expect(calls.some(call => call.method === 'POST' && commentsRoute(call.url))).toBe(false)
  })

  it('does not match a marker on a comment authored by the agent login', async () => {
    const { fetch, calls } = posting(() => [{ user: { login: 'agent' }, body: `hi\n\n${marker}` }], () => ({ status: 201, body: { id: 1 } }))
    const app = new GithubApp({ fetch, now: () => clock })
    expect(await app.postComment(creds, 'o/r', 7, 'body', marker)).toBe('posted')
    expect(calls.filter(call => call.method === 'POST' && commentsRoute(call.url))).toHaveLength(1)
  })

  it('posts a new epoch round instead of matching the previous budget’s comment', async () => {
    const resumed = actorMarker('bind1', 2, 1)
    const { fetch } = posting(() => mine(`hi\n\n${marker}`), () => ({ status: 201, body: { id: 1 } }))
    const app = new GithubApp({ fetch, now: () => clock })
    expect(await app.postComment(creds, 'o/r', 7, 'body', resumed)).toBe('posted')
  })

  it('appends the marker to the posted body', async () => {
    const { fetch, calls } = posting(() => [], () => ({ status: 201, body: { id: 1 } }))
    const app = new GithubApp({ fetch, now: () => clock })
    await app.postComment(creds, 'o/r', 7, 'the body', marker)
    const post = calls.find(call => call.method === 'POST' && commentsRoute(call.url))
    expect(JSON.parse(post!.body!).body).toBe(`the body\n\n${marker}`)
  })

  it('re-scans and confirms when a lost response may already have posted the comment', async () => {
    let attempts = 0
    const { fetch } = posting(() => (attempts > 0 ? mine(`hi\n\n${marker}`) : []), () => { attempts++; throw new Error('connection lost') })
    const app = new GithubApp({ fetch, now: () => clock })
    expect(await app.postComment(creds, 'o/r', 7, 'body', marker)).toBe('already')
    expect(attempts).toBe(1)
  })

  it('retries a transient failure and posts on the next attempt', async () => {
    const { fetch } = posting(() => [], attempt => { if (attempt === 1) throw new Error('server hiccup'); return { status: 201, body: { id: 1 } } })
    const app = new GithubApp({ fetch, now: () => clock })
    expect(await app.postComment(creds, 'o/r', 7, 'body', marker)).toBe('posted')
  })

  it('fails closed on a permanent 404 without retrying', async () => {
    let attempts = 0
    const { fetch } = posting(() => [], () => { attempts++; return { status: 404, body: { message: 'Not Found' } } })
    const app = new GithubApp({ fetch, now: () => clock })
    await expect(app.postComment(creds, 'o/r', 7, 'body', marker)).rejects.toMatchObject({ name: 'GithubAppError', kind: 'permanent', status: 404 })
    expect(attempts).toBe(1)
  })

  it('classifies a locked 403 and a gone 410 as permanent', async () => {
    for (const [status, message] of [[403, 'Resource locked'], [410, 'Gone']] as const) {
      const { fetch } = posting(() => [], () => ({ status, body: { message } }))
      const app = new GithubApp({ fetch, now: () => clock })
      await expect(app.postComment(creds, 'o/r', 7, 'body', marker)).rejects.toMatchObject({ kind: 'permanent', status })
    }
  })

  it('classifies a rate-limit 403 as rate_limit so the runner backs off', async () => {
    const { fetch } = posting(() => [], () => ({ status: 403, body: { message: 'API rate limit exceeded' } }))
    const app = new GithubApp({ fetch, now: () => clock })
    const error = await app.postComment(creds, 'o/r', 7, 'body', marker).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(GithubAppError)
    expect((error as GithubAppError).kind).toBe('rate_limit')
    expect((error as GithubAppError).permanent).toBe(false)
  })

  it('builds an escalation marker distinct from a round marker', () => {
    expect(escalationMarker('bind1', 1, 'max_rounds')).toBe('<!-- dsh-github-bot:bind1:epoch:1:escalation:max_rounds -->')
    expect(escalationMarker('bind1', 1, 'max_rounds')).not.toBe(marker)
  })
})

type TurnResult = BotResult | { kind: 'none' } | { kind: 'cancelled' }
/** A runner over a real Bots store, a fake GitHub REST API, scripted Bot Session turns, a faked intake advisory and a controlled clock. */
function runnerFixture(opts: { maxRounds?: number; idleSeconds?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ghbot-runner-'))
  const bots = new BotsStore(join(dir, 'bots.sqlite'))
  const limits = { idleSeconds: opts.idleSeconds ?? 1, maxRounds: opts.maxRounds ?? 6 }
  const actor = bots.createBot({ appLogin: 'actor[bot]', appId: 'app', installationId: 'inst-actor', persona: 'Actor persona', privateKey, ...limits })
  const gate = bots.createBot({ appLogin: 'gate[bot]', appId: 'app', installationId: 'inst-gate', persona: 'Gate persona', privateKey, ...limits })
  const binding = bots.createBinding({ repository: 'o/r', issueNumber: 7, actorBotId: actor.id, gateBotId: gate.id, issueOpen: true, ownerLogin: 'owner', ...limits })
  let clock = Date.parse('2026-10-01T00:00:00.000Z')
  const expiry = new Date(clock + 3_600_000).toISOString()
  const commentsByIssue = new Map<number, { user: { login: string }; body: string }[]>()
  const commentsOf = (number: number) => commentsByIssue.get(number) ?? []
  let postHook: ((login: string, body: string) => { status: number; message: string } | undefined) | undefined
  const apiCalls: { method: string; url: string; body?: string }[] = []
  const fetch = (async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET'
    apiCalls.push({ method, url, body: typeof init.body === 'string' ? init.body : undefined })
    const token = /\/app\/installations\/([^/]+)\/access_tokens/.exec(url)
    if (token) return new Response(JSON.stringify({ token: `tok-${token[1]}`, expires_at: expiry }), { status: 201 })
    const issue = /\/repos\/o\/r\/issues\/(\d+)\/comments/.exec(url)
    if (issue) {
      const number = Number(issue[1])
      const list = commentsByIssue.get(number) ?? []
      if (method === 'GET') return new Response(JSON.stringify(list), { status: 200 })
      const auth = ((init.headers ?? {}) as Record<string, string>).authorization ?? ''
      const login = bots.listBots().find(bot => auth.includes(bot.installationId))?.appLogin ?? 'unknown[bot]'
      const body = JSON.parse(String(init.body)).body as string
      const fail = postHook?.(login, body)
      if (fail) return new Response(JSON.stringify({ message: fail.message }), { status: fail.status })
      list.push({ user: { login }, body })
      commentsByIssue.set(number, list)
      return new Response(JSON.stringify({ id: list.length }), { status: 201 })
    }
    throw new Error(`unexpected ${url}`)
  }) as typeof globalThis.fetch
  const app = new GithubApp({ fetch, now: () => clock })
  const baseSnapshot: GithubIssueSnapshot = { open: true, lastActivityAt: '2026-09-30T00:00:00.000Z',
    messages: [{ id: '1', from: 'owner', at: '2026-09-30T00:00:00.000Z', text: 'Crash on start\n\nIt crashes.' },
      { id: '2', from: 'actor[bot]', at: '2026-09-30T01:00:00.000Z', text: 'Earlier actor reply', bot: true }] }
  let snapshotSteps: GithubIssueSnapshot[] = [baseSnapshot]
  let readIndex = 0
  const readSnapshot = async () => snapshotSteps[Math.min(readIndex++, snapshotSteps.length - 1)]!
  let actorResult: TurnResult = { kind: 'action', reply: 'A question for @agent-bot' }
  let gateResult: TurnResult = { kind: 'gate', decision: 'continue', reason: 'progressing' }
  const prompts: { sessionId: string; text: string }[] = []
  const cancelled: string[] = []
  const rounds = new Map<string, number>()
  const sessions = {
    ensureBot: async (bindingId: string, role: 'actor' | 'gate') => ({ id: botSessionId(bindingId, role) }) as never,
    botRound: (sessionId: string, round: number) => { rounds.set(sessionId, round) },
    runBotTurn: async (sessionId: string, _requestId: string, text: string) => { prompts.push({ sessionId, text }); return sessionId.endsWith('-actor') ? actorResult : gateResult },
    cancelBot: async (sessionId: string) => { cancelled.push(sessionId) },
    workspace: (bindingId: string) => join(dir, 'workspaces', bindingId),
  } as unknown as GithubRunnerDeps['sessions']
  // Every issue read is injected, so the `gh` runner itself is never called.
  const gh: GithubIssueReader = { api: async () => { throw new Error('unexpected gh read') }, pages: async () => { throw new Error('unexpected gh read') } }
  let lastHealth: Health | undefined
  const health = { get: () => lastHealth, set: (value: Health) => { lastHealth = value }, release: () => {} }
  const activeAdvisory: IntakeAdvisory = { configured: true, agentLogin: 'agent-bot', repository: 'o/r',
    github: { enabled: true, configured: true, observesIssues: true, observesComments: true, bots: ['actor[bot]', 'gate[bot]'] },
    forum: { enabled: false, configured: false, boards: [], bots: [] } }
  let advisory: IntakeAdvisory | undefined = activeAdvisory
  const lifetime = new AbortController()
  const compose = () => new GithubBotRunner({ sessions, store: bots, gh, intake: () => advisory, health, lifetime: lifetime.signal,
    closing: () => false, app, readSnapshot, now: () => clock })
  const runner = compose()
  return { runner, bots, binding, actor, gate, dir, prompts, cancelled, rounds, apiCalls, baseSnapshot, activeAdvisory, lifetime,
    health: () => lastHealth, commentsOf, tick: () => runner.tick(clock), getClock: () => clock, rebuild: compose,
    stop: () => { bots.close(); rmSync(dir, { recursive: true, force: true }) },
    setClock: (value: number) => { clock = value }, setPostHook: (value: typeof postHook) => { postHook = value },
    setActorResult: (value: TurnResult) => { actorResult = value }, setGateResult: (value: TurnResult) => { gateResult = value },
    setSnapshots: (value: GithubIssueSnapshot[]) => { snapshotSteps = value; readIndex = 0 },
    setAdvisory: (value: IntakeAdvisory | undefined) => { advisory = value } }
}

describe('GithubBotRunner activation and health', () => {
  it('does nothing without SuperAgent intake, while setup is pending, with the Source off, or with an observe flag off, and reports the reason', async () => {
    const f = runnerFixture()
    f.setAdvisory(undefined); await f.tick()
    expect(f.prompts).toEqual([]); expect(f.health()?.state).toBe('paused')
    expect(f.health()?.detail).toMatch(/advisory is absent/)
    f.setAdvisory({ ...f.activeAdvisory, configured: false }); await f.tick()
    expect(f.health()?.detail).toMatch(/waiting for setup/)
    f.setAdvisory({ ...f.activeAdvisory, github: { ...f.activeAdvisory.github, enabled: false } }); await f.tick()
    expect(f.health()?.detail).toMatch(/disabled or unconfigured/)
    f.setAdvisory({ ...f.activeAdvisory, github: { ...f.activeAdvisory.github, observesComments: false } }); await f.tick()
    expect(f.health()?.detail).toMatch(/observeComments/)
    expect(f.prompts).toEqual([]); expect(f.commentsOf(7)).toEqual([])
    expect(f.bots.getBinding(f.binding.id)?.rounds).toBe(0)
    f.stop()
  })
  it('runs no turn for a bound Bot login missing from the Policy bots list, and reports the reason', async () => {
    const f = runnerFixture()
    f.setAdvisory({ ...f.activeAdvisory, github: { ...f.activeAdvisory.github, bots: ['gate[bot]'] } })
    await f.tick()
    expect(f.prompts).toEqual([]); expect(f.commentsOf(7)).toEqual([])
    expect(f.bots.getBinding(f.binding.id)?.rounds).toBe(0)
    expect(f.health()?.state).toBe('paused')
    expect(f.health()?.detail).toContain('actor[bot]')
    f.stop()
  })
  it('runs no turn for a binding on a repository SuperAgent does not watch, and reports the reason', async () => {
    const f = runnerFixture()
    f.setAdvisory({ ...f.activeAdvisory, repository: 'other/repo' })
    await f.tick()
    expect(f.prompts).toEqual([]); expect(f.commentsOf(7)).toEqual([])
    expect(f.bots.getBinding(f.binding.id)?.rounds).toBe(0)
    expect(f.health()?.detail).toContain('other/repo')
    f.stop()
  })
})

describe('GithubBotRunner cycle ordering', () => {
  it('processes a pending Gate before a due actor binding', async () => {
    const f = runnerFixture()
    const actor8 = f.bots.createBot({ appLogin: 'actor8[bot]', appId: 'app', installationId: 'inst-actor8', persona: 'Actor8', privateKey })
    const binding8 = f.bots.createBinding({ repository: 'o/r', issueNumber: 8, actorBotId: actor8.id, gateBotId: f.gate.id, issueOpen: true, ownerLogin: 'owner' })
    f.setAdvisory({ ...f.activeAdvisory, github: { ...f.activeAdvisory.github, bots: [...f.activeAdvisory.github.bots, 'actor8[bot]'] } })
    // Give binding 7 a pending Gate round without posting; binding 8 is a due actor.
    f.bots.reserveRound(f.binding.id, { body: 'round1', issueOpen: true, lastActivityAt: '2026-09-30T00:00:00.000Z', now: f.getClock() })
    f.bots.confirmPost(f.binding.id)
    f.setGateResult({ kind: 'gate', decision: 'escalate', reason: 'stuck' })
    await f.tick()
    expect(f.prompts[0]?.sessionId).toBe(botSessionId(f.binding.id, 'gate'))
    expect(f.prompts.some(p => p.sessionId === botSessionId(binding8.id, 'actor'))).toBe(true)
    expect(f.bots.getBinding(f.binding.id)?.pauseReason).toBe('gate_escalation')
    f.stop()
  })
  it('stops a binding whose issue closed, without a turn', async () => {
    const f = runnerFixture()
    f.setSnapshots([{ ...f.baseSnapshot, open: false }])
    await f.tick()
    const binding = f.bots.getBinding(f.binding.id)!
    expect(binding.state).toBe('stopped'); expect(binding.stopReason).toBe('issue_closed')
    expect(f.prompts).toEqual([])
    f.stop()
  })
  it('delivers an owed escalation for a paused binding the actor pass skips', async () => {
    const f = runnerFixture({ maxRounds: 1 })
    f.bots.reserveRound(f.binding.id, { body: 'r1', issueOpen: true, lastActivityAt: '2026-09-30T00:00:00.000Z', now: f.getClock() })
    f.bots.confirmPost(f.binding.id)
    expect(f.bots.getBinding(f.binding.id)?.state).toBe('paused')
    expect(f.bots.getBinding(f.binding.id)?.escalationState).toBe('pending')
    await f.tick()
    const escalation = f.commentsOf(7).find(comment => comment.body.includes(escalationMarker(f.binding.id, 1, 'max_rounds')))
    expect(escalation?.user.login).toBe('gate[bot]')
    expect(f.bots.getBinding(f.binding.id)?.escalationState).toBe('none')
    expect(f.prompts).toEqual([])
    f.stop()
  })
  it('never auto-resumes an operator-paused binding', async () => {
    const f = runnerFixture()
    f.bots.pause(f.binding.id)
    await f.tick()
    expect(f.bots.getBinding(f.binding.id)?.state).toBe('paused')
    expect(f.prompts).toEqual([])
    f.stop()
  })
  it('holds an owed escalation and an unconfirmed post for a binding whose login left the Policy list', async () => {
    const f = runnerFixture({ maxRounds: 1 })
    f.bots.reserveRound(f.binding.id, { body: 'r1', issueOpen: true, lastActivityAt: '2026-09-30T00:00:00.000Z', now: f.getClock() })
    f.bots.confirmPost(f.binding.id)
    f.setAdvisory({ ...f.activeAdvisory, github: { ...f.activeAdvisory.github, bots: [] } })
    await f.tick()
    expect(f.commentsOf(7)).toEqual([]); expect(f.prompts).toEqual([])
    expect(f.bots.getBinding(f.binding.id)?.escalationState).toBe('pending')
    f.stop()
  })
})

describe('GithubBotRunner actor turn', () => {
  it('posts a reply naming its material under the actor identity, then a Gate continue', async () => {
    const f = runnerFixture()
    f.setActorResult({ kind: 'action', reply: 'Summary of answers', materialPath: 'materials/round-1.md' })
    await f.tick()
    const posted = f.commentsOf(7).find(comment => comment.user.login === 'actor[bot]')
    expect(posted?.body).toContain('Summary of answers')
    expect(posted?.body).toContain('Material: materials/round-1.md')
    expect(posted?.body).toContain(actorMarker(f.binding.id, 1, 1))
    const binding = f.bots.getBinding(f.binding.id)!
    expect(binding.rounds).toBe(1); expect(binding.lastPostedRound).toBe(1)
    expect(binding.postingState).toBe('idle'); expect(binding.gateJudgedRounds).toBe(1)
    const prompt = f.prompts.find(p => p.sessionId === botSessionId(f.binding.id, 'actor'))!.text
    expect(prompt).toContain('Actor persona'); expect(prompt).toContain('round 1 of at most 6')
    expect(prompt).toContain('Owner login: owner'); expect(prompt).toContain('Agent account login: agent-bot'); expect(prompt).toContain('Crash on start')
    expect(f.rounds.get(botSessionId(f.binding.id, 'actor'))).toBe(1)
    f.stop()
  })
  it('a failed or cancelled actor turn posts nothing and consumes no round', async () => {
    const f = runnerFixture()
    f.setActorResult({ kind: 'none' }); await f.tick()
    expect(f.commentsOf(7)).toEqual([]); expect(f.bots.getBinding(f.binding.id)?.rounds).toBe(0)
    f.setActorResult({ kind: 'cancelled' }); await f.tick()
    expect(f.commentsOf(7)).toEqual([]); expect(f.bots.getBinding(f.binding.id)?.rounds).toBe(0)
    f.stop()
  })
  it('re-checks eligibility before reserve so a turn outliving the idle window posts nothing', async () => {
    const f = runnerFixture()
    f.setSnapshots([f.baseSnapshot, { ...f.baseSnapshot, lastActivityAt: new Date(f.getClock()).toISOString() }])
    await f.tick()
    expect(f.commentsOf(7)).toEqual([]); expect(f.bots.getBinding(f.binding.id)?.rounds).toBe(0)
    f.stop()
  })
  it('skips the Gate at the round budget and pauses with an owed escalation', async () => {
    const f = runnerFixture({ maxRounds: 1 })
    await f.tick()
    const binding = f.bots.getBinding(f.binding.id)!
    expect(binding.state).toBe('paused'); expect(binding.pauseReason).toBe('max_rounds'); expect(binding.escalationState).toBe('pending')
    expect(f.prompts.some(p => p.sessionId.endsWith('-gate'))).toBe(false)
    f.stop()
  })
  it('a resumed binding posts round 1 of the new epoch instead of matching the pre-pause comment', async () => {
    const f = runnerFixture({ maxRounds: 1 })
    await f.tick(); await f.tick()
    f.bots.resume(f.binding.id)
    await f.tick()
    expect(f.commentsOf(7).some(comment => comment.user.login === 'actor[bot]' && comment.body.includes(actorMarker(f.binding.id, 2, 1)))).toBe(true)
    expect(f.bots.getBinding(f.binding.id)?.rounds).toBe(1)
    f.stop()
  })
  it('pauses fail-closed on a permanent post failure and owes an escalation', async () => {
    const f = runnerFixture()
    f.setPostHook(() => ({ status: 404, message: 'Not Found' }))
    await f.tick()
    const binding = f.bots.getBinding(f.binding.id)!
    expect(binding.state).toBe('paused'); expect(binding.pauseReason).toBe('post_error'); expect(binding.escalationState).toBe('pending')
    expect(f.commentsOf(7)).toEqual([])
    f.stop()
  })
})

describe('GithubBotRunner Gate turn', () => {
  it('records continue, escalate and error, and fails closed on a turn without a decision', async () => {
    const c = runnerFixture(); await c.tick()
    expect(c.bots.getBinding(c.binding.id)?.gateJudgedRounds).toBe(1)
    expect(c.bots.getBinding(c.binding.id)?.state).toBe('active'); c.stop()
    const e = runnerFixture(); e.setGateResult({ kind: 'gate', decision: 'escalate', reason: 'needs owner' }); await e.tick()
    expect(e.bots.getBinding(e.binding.id)?.pauseReason).toBe('gate_escalation')
    expect(e.bots.getBinding(e.binding.id)?.escalationBody).toContain('needs owner'); e.stop()
    const r = runnerFixture(); r.setGateResult({ kind: 'gate', decision: 'error', reason: 'broken' }); await r.tick()
    expect(r.bots.getBinding(r.binding.id)?.pauseReason).toBe('gate_error'); r.stop()
    const n = runnerFixture(); n.setGateResult({ kind: 'none' }); await n.tick()
    expect(n.bots.getBinding(n.binding.id)?.state).toBe('paused')
    expect(n.bots.getBinding(n.binding.id)?.pauseReason).toBe('gate_error'); n.stop()
  })
  it('the Gate prompt carries the persona, budget and the pending actor round', async () => {
    const f = runnerFixture(); await f.tick()
    const prompt = f.prompts.find(p => p.sessionId === botSessionId(f.binding.id, 'gate'))!.text
    expect(prompt).toContain('Gate persona'); expect(prompt).toContain('Pending actor round 1')
    expect(prompt).toContain('Earlier actor reply'); expect(prompt).toContain('bot_gate_decision')
    f.stop()
  })
})

describe('GithubBotRunner lifecycle and restart', () => {
  it('reports ready health with the active binding count after a clean cycle', async () => {
    const f = runnerFixture(); await f.tick()
    expect(f.health()?.state).toBe('ready')
    expect(f.health()?.detail).toContain('1 active GitHub bot bindings')
    f.stop()
  })
  it('stop cancels every Bot Session the runner started', async () => {
    const f = runnerFixture(); await f.tick()
    await f.runner.stop()
    expect(f.cancelled).toContain(botSessionId(f.binding.id, 'actor'))
    expect(f.cancelled).toContain(botSessionId(f.binding.id, 'gate'))
    f.stop()
  })
  it('a restart reconciles a reserved-but-unconfirmed post by its marker without a second round', async () => {
    const f = runnerFixture()
    const reserved = f.bots.reserveRound(f.binding.id, { body: 'crashed round', issueOpen: true, lastActivityAt: '2026-09-30T00:00:00.000Z', now: f.getClock() })
    expect(f.commentsOf(7)).toEqual([])
    f.setGateResult({ kind: 'gate', decision: 'escalate', reason: 'stop' })
    await f.rebuild().tick(f.getClock())
    expect(f.commentsOf(7).some(comment => comment.user.login === 'actor[bot]' && comment.body.includes(reserved.marker))).toBe(true)
    const binding = f.bots.getBinding(f.binding.id)!
    expect(binding.rounds).toBe(1); expect(binding.postingState).toBe('idle')
    expect(f.prompts.some(p => p.sessionId === botSessionId(f.binding.id, 'gate'))).toBe(true)
    f.stop()
  })
  it('a restart delivers an owed owner escalation recorded before a crash', async () => {
    const f = runnerFixture({ maxRounds: 1 })
    f.bots.reserveRound(f.binding.id, { body: 'r1', issueOpen: true, lastActivityAt: '2026-09-30T00:00:00.000Z', now: f.getClock() })
    f.bots.confirmPost(f.binding.id)
    expect(f.commentsOf(7).filter(comment => comment.user.login === 'gate[bot]')).toEqual([])
    await f.rebuild().tick(f.getClock())
    expect(f.commentsOf(7).some(comment => comment.user.login === 'gate[bot]' && comment.body.includes(escalationMarker(f.binding.id, 1, 'max_rounds')))).toBe(true)
    expect(f.bots.getBinding(f.binding.id)?.escalationState).toBe('none')
    f.stop()
  })
})

describe('GithubBotRunner end-to-end', () => {
  it('runs a budget to escalation, resumes into a new epoch, and delivers an owed escalation after a crash', async () => {
    const f = runnerFixture({ maxRounds: 2 })
    const id = f.binding.id
    // The snapshot's last activity predates the clock by a day, so the binding is due immediately.
    await f.tick()
    expect(f.commentsOf(7).some(c => c.user.login === 'actor[bot]' && c.body.includes(actorMarker(id, 1, 1)))).toBe(true)
    expect(f.bots.getBinding(id)).toMatchObject({ state: 'active', rounds: 1, gateJudgedRounds: 1 })
    // The next round reaches the budget and pauses with an owed escalation instead of a Gate turn.
    const gatePrompts = f.prompts.filter(p => p.sessionId === botSessionId(id, 'gate')).length
    await f.tick()
    expect(f.commentsOf(7).some(c => c.user.login === 'actor[bot]' && c.body.includes(actorMarker(id, 1, 2)))).toBe(true)
    expect(f.bots.getBinding(id)).toMatchObject({ state: 'paused', pauseReason: 'max_rounds', escalationState: 'pending' })
    expect(f.prompts.filter(p => p.sessionId === botSessionId(id, 'gate')).length).toBe(gatePrompts)
    // The following cycle delivers the owner escalation under the Gate identity.
    await f.tick()
    expect(f.commentsOf(7).some(c => c.user.login === 'gate[bot]' && c.body.includes(escalationMarker(id, 1, 'max_rounds')))).toBe(true)
    expect(f.bots.getBinding(id)?.escalationState).toBe('none')
    // An operator resume starts a new epoch whose round 1 posts rather than matching the pre-pause comment.
    f.bots.resume(id)
    await f.tick()
    expect(f.commentsOf(7).some(c => c.user.login === 'actor[bot]' && c.body.includes(actorMarker(id, 2, 1)))).toBe(true)
    expect(f.bots.getBinding(id)).toMatchObject({ state: 'active', epoch: 2, rounds: 1 })
    // The new budget pauses again, owing an escalation that a crash between pause and post leaves undelivered.
    await f.tick()
    expect(f.bots.getBinding(id)).toMatchObject({ state: 'paused', pauseReason: 'max_rounds', escalationState: 'pending' })
    expect(f.commentsOf(7).some(c => c.body.includes(escalationMarker(id, 2, 'max_rounds')))).toBe(false)
    // A fresh process reconciles the owed escalation from the store on its first cycle.
    await f.rebuild().tick(f.getClock())
    expect(f.commentsOf(7).some(c => c.user.login === 'gate[bot]' && c.body.includes(escalationMarker(id, 2, 'max_rounds')))).toBe(true)
    expect(f.bots.getBinding(id)?.escalationState).toBe('none')
    f.stop()
  })
})
