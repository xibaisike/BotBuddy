/**
 * The peer Bots module end to end over fakes: it starts with a one-time import from a SuperAgent state directory, GitHub App
 * discovery creates a Bot, the App key is supplied through the Bots management API, an actor and a Gate are bound to an issue,
 * real Bot Sessions run the reserve→post→confirm rounds, a max-round pause owes the owner an escalation, an operator resume
 * posts a new epoch's round instead of matching the pre-pause marker, and an escalation owed at a crash is delivered on
 * restart. Only GitHub is faked: a `gh` executable for reads and discovery, and the App REST API for tokens and comments.
 */
import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { registerBotsHttp, type BotsHttpHost } from '../src/bots/http.ts'
import { BotsRuntime, type ActiveBotsConfig } from '../src/bots/runtime.ts'
import { botSessionId } from '../src/bots/sessions.ts'
import { actorMarker, escalationMarker, type GithubBinding, type GithubBot } from '../src/bots/store.ts'
import { SettingsSchema } from '../src/policy.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const REPOSITORY = 'acme/widgets'
const ISSUE = 7
const STAMP = '2026-09-09T00:00:00.000Z'
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
/** A line of the App private key, which no management response may ever carry. */
const keyLine = privateKey.trim().split('\n')[1] ?? ''

type Handler = (req: unknown, res: unknown) => Promise<void>
interface Answer { status: number; text: string; body: unknown }
interface Comment { id: number; body: string; user: { login: string; type: string }; html_url: string; created_at: string }
interface GithubState {
  account: string
  repository: string
  installations: { id: number; app_id: number; app_slug: string; repository_selection: 'selected' }[]
  apps: Record<string, { name: string; description: string }>
  issues: Record<string, { issue: Record<string, unknown>; comments: Comment[] }>
}

const importedActor: GithubBot = { id: 'imported-actor', owner: 'operator', appLogin: 'actor[bot]', appId: '800', installationId: '801',
  persona: 'You are the actor bot.', idleSeconds: 180, maxRounds: 6, credentialReady: true, createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z' }
const importedGate: GithubBot = { ...importedActor, id: 'imported-gate', appLogin: 'gate[bot]', appId: '810', installationId: '811',
  persona: 'You are an old Gate bot.', credentialReady: false }
const importedBinding: GithubBinding = { id: 'imported-binding', repository: REPOSITORY, issueNumber: 3, owner: 'operator', ownerLogin: 'alice',
  actorBotId: 'imported-actor', gateBotId: 'imported-gate', state: 'stopped', stopReason: 'owner', idleSeconds: 180, maxRounds: 6, epoch: 1, rounds: 4,
  gateJudgedRounds: 4, pendingGateRound: null, postingState: 'idle', postingRound: null, pendingBody: null, pendingMarker: null, lastPostedRound: 4,
  escalationState: 'none', escalationBody: null, escalationMarker: null, createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z' }

/** The fake `gh`, reading the shared GitHub state file: the signed-in account, its App installations, an App's metadata and the issue. */
const GH_SCRIPT = String.raw`const fs = require('node:fs')
const state = JSON.parse(fs.readFileSync(process.env.BOTS_E2E_STATE, 'utf8'))
const target = process.argv[3] ?? ''
const send = value => process.stdout.write(JSON.stringify(value))
const refuse = message => { process.stderr.write(message); process.exit(1) }
const issue = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)$/.exec(target)
const comments = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments\?per_page=100$/.exec(target)
if (target === '/user') send({ login: state.account })
else if (target === '/user/installations?per_page=100') send([state.installations])
else if (/^\/user\/installations\/\d+\/repositories\?per_page=100$/.test(target)) send([[{ full_name: state.repository }]])
else if (/^\/apps\/[A-Za-z0-9-]+$/.test(target)) { const app = state.apps[target.slice(6)]; if (app) send(app); else refuse('Not Found') }
else if (issue && state.issues[issue[1]]) send(state.issues[issue[1]].issue)
else if (comments && state.issues[comments[1]]) send([state.issues[comments[1]].comments])
else refuse('unexpected path ' + target)
`

let h: Host
let root: string
let source: string
let stateDir: string
let statePath: string
let state: GithubState
let runtime: BotsRuntime | undefined
let handler: Handler | undefined
let restoreRegister: (() => void) | undefined
let nextCommentId = 1
let responses: string[] = []

function persist(): void { writeFileSync(statePath, JSON.stringify(state)) }
function initialState(): GithubState {
  return {
    account: 'operator',
    repository: REPOSITORY,
    installations: [{ id: 902, app_id: 900, app_slug: 'gatekeeper', repository_selection: 'selected' }],
    apps: { gatekeeper: { name: 'Gatekeeper', description: 'Judges every round.' } },
    issues: { [String(ISSUE)]: { issue: { id: 7000, number: ISSUE, title: 'Crash on start', state: 'open', body: 'It crashes.',
      user: { login: 'alice', type: 'User' }, html_url: `https://github.com/${REPOSITORY}/issues/${ISSUE}`, created_at: STAMP }, comments: [] } },
  }
}
/** A SuperAgent state directory holding the orchestrator's bot tables and App key file, written the way the orchestrator writes them. */
function writeSource(): void {
  const db = new DatabaseSync(join(source, 'orchestrator.sqlite'))
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE github_bots (id TEXT PRIMARY KEY, value TEXT NOT NULL, app_login TEXT NOT NULL UNIQUE);
    CREATE TABLE github_issue_bindings (id TEXT PRIMARY KEY, value TEXT NOT NULL, repository TEXT NOT NULL, issue_number INTEGER NOT NULL, state TEXT NOT NULL);
    CREATE UNIQUE INDEX github_issue_bindings_live ON github_issue_bindings(repository, issue_number) WHERE state IN ('active', 'paused');`)
  for (const bot of [importedActor, importedGate])
    db.prepare('INSERT INTO github_bots (id, value, app_login) VALUES (?, ?, ?)').run(bot.id, JSON.stringify(bot), bot.appLogin)
  db.prepare('INSERT INTO github_issue_bindings (id, value, repository, issue_number, state) VALUES (?, ?, ?, ?, ?)')
    .run(importedBinding.id, JSON.stringify(importedBinding), importedBinding.repository, importedBinding.issueNumber, importedBinding.state)
  db.close()
  mkdirSync(join(source, 'github-bot-secrets'), { recursive: true })
  writeFileSync(join(source, 'github-bot-secrets', 'imported-actor.pem'), privateKey)
}
/** The source's bot rows, binding rows and App key, read back to prove the import wrote nothing to them. */
function sourceState(): string {
  const db = new DatabaseSync(join(source, 'orchestrator.sqlite'), { readOnly: true })
  try {
    return JSON.stringify([
      db.prepare('SELECT id, value, app_login FROM github_bots ORDER BY id').all(),
      db.prepare('SELECT id, value, repository, issue_number, state FROM github_issue_bindings ORDER BY id').all(),
      readFileSync(join(source, 'github-bot-secrets', 'imported-actor.pem'), 'utf8'),
    ])
  } finally { db.close() }
}

const respond = (status: number, value: unknown): Response => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
const loginOf = (authorization: string): string => {
  const installation = /ghs-(\d+)/.exec(authorization)?.[1]
  return installation === '801' ? 'actor[bot]' : installation === '902' ? 'gatekeeper[bot]' : 'unknown[bot]'
}
/** The fake App REST API: installation tokens, and the issue comments a Bot posts under its own login. */
async function fakeFetch(input: unknown, init?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<Response> {
  const url = new URL(String(input)), method = init?.method ?? 'GET'
  const minting = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname)
  if (method === 'POST' && minting) return respond(200, { token: `ghs-${minting[1]}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() })
  const comments = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/.exec(url.pathname)
  if (comments) {
    const record = state.issues[comments[1]!]
    if (!record) return respond(404, { message: 'Not Found' })
    if (method === 'GET') return respond(200, record.comments)
    const id = nextCommentId++
    record.comments.push({ id, body: (JSON.parse(String(init?.body ?? '{}')) as { body: string }).body,
      user: { login: loginOf(init?.headers?.authorization ?? ''), type: 'Bot' },
      html_url: `https://github.com/${REPOSITORY}/issues/${ISSUE}#issuecomment-${id}`, created_at: STAMP })
    persist()
    return respond(201, { id })
  }
  return respond(404, { message: 'Not Found' })
}

/** Activates the Bots module over the fixture's context, as the `dsh-bots` entry composes it, and captures its management handler. */
function enable(): BotsRuntime {
  const config: ActiveBotsConfig = { stateDir, importFrom: source, github: { repository: REPOSITORY, cli: join(root, 'gh') } }
  const current = new BotsRuntime(h.ctx, config)
  const host: BotsHttpHost = {
    store: current.store,
    get health() { return current.health.all },
    github: current.githubApi,
    discover: () => current.discover(),
    forum: () => current.forumApi,
  }
  registerBotsHttp(h.ctx, host)
  runtime = current
  return current
}
async function disable(): Promise<void> {
  const current = runtime
  runtime = undefined
  await current?.stop()
}
/** One Bots management request over the loopback, same-origin path the panel uses. */
async function call(method: string, path: string, body?: unknown): Promise<Answer> {
  let status = 0, text = ''
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  const req = { method, url: `/bots/api/${path}`, headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' }, async *[Symbol.asyncIterator]() { yield* chunks } }
  await handler!(req, { writeHead: (code: number) => { status = code }, end: (data?: string) => { text = data ?? '' } })
  responses.push(text)
  return { status, text, body: text ? JSON.parse(text) as unknown : undefined }
}
const delivered = (sessionId: string): number => h.deliveries.mock.calls.filter(call => call[0].sessionId === sessionId).length
/** Answers the next turn of a Bot Session the way its model would: waits for the turn's delivery, then calls its structured tool. */
async function answer(sessionId: string, tool: string, args: unknown): Promise<void> {
  const before = delivered(sessionId)
  await vi.waitFor(() => expect(delivered(sessionId)).toBeGreaterThan(before), { timeout: 15_000 })
  await h.runTool(sessionId, tool, args)
}
const tick = (): Promise<void> => runtime!.github!.tick(Date.now())
const bodiesOf = (login: string): string[] => state.issues[String(ISSUE)]!.comments.filter(comment => comment.user.login === login).map(comment => comment.body)
/** What the Bots module may never write: SuperAgent's Sources and Policy. */
const superAgentSettings = (): string => JSON.stringify({ sources: h.runtime.store.settings().sources, policy: h.runtime.store.settings().policy })

beforeEach(async () => {
  h = await startRuntime()
  root = mkdtempSync(join(tmpdir(), 'bots-e2e-'))
  source = join(root, 'superagent')
  stateDir = join(root, 'bots')
  statePath = join(root, 'github.json')
  state = initialState()
  persist()
  mkdirSync(source, { recursive: true })
  writeFileSync(join(root, 'gh.cjs'), GH_SCRIPT)
  writeFileSync(join(root, 'gh'), `#!/bin/sh\nexec node "${join(root, 'gh.cjs')}" "$@"\n`, { mode: 0o755 })
  process.env.BOTS_E2E_STATE = statePath
  writeSource()
  nextCommentId = 1
  responses = []
  // SuperAgent must observe the conversations and list both bot logins, or the runner stays inactive by design.
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings(SettingsSchema.parse({
    ...settings,
    sources: { ...settings.sources, github: { enabled: true, config: { ...settings.sources.github?.config, observeIssues: true, observeComments: true } } },
    policy: { ...settings.policy, sources: { ...settings.policy.sources, github: { ...settings.policy.sources?.github, bots: [{ id: 'actor[bot]' }, { id: 'gatekeeper[bot]' }] } } },
  }))
  vi.stubGlobal('fetch', fakeFetch)
  const server = h.ctx.webServer as unknown as { register(route: { handler: Handler }): () => void }
  const original = server.register
  server.register = route => { handler = route.handler; return () => {} }
  restoreRegister = () => { server.register = original }
})
afterEach(async () => {
  await disable()
  restoreRegister?.()
  restoreRegister = undefined
  vi.unstubAllGlobals()
  delete process.env.BOTS_E2E_STATE
  await h.stop()
  rmSync(root, { recursive: true, force: true })
})

it('imports, discovers, binds, runs rounds to a max-round pause, resumes into a new epoch and delivers an escalation owed at a crash', async () => {
  expect(h.runtime.intake()).toMatchObject({ configured: true, repository: REPOSITORY,
    github: { enabled: true, configured: true, observesIssues: true, observesComments: true, bots: ['actor[bot]', 'gatekeeper[bot]'] } })
  const settingsBefore = superAgentSettings()
  const sourceBefore = sourceState()

  // The one-time import copies the orchestrator's definitions, bindings and App key, and writes nothing to the source.
  const first = enable()
  expect(first.imported).toMatchObject({ status: 'imported', bots: 2, bindings: 1, secrets: 1 })
  expect(sourceState()).toBe(sourceBefore)
  expect(first.store.listBots().map(bot => [bot.id, bot.appLogin, bot.credentialReady]))
    .toEqual([['imported-actor', 'actor[bot]', true], ['imported-gate', 'gate[bot]', false]])
  expect(first.store.listBindings().map(binding => [binding.id, binding.state])).toEqual([['imported-binding', 'stopped']])
  // The runner's own loop is stopped here, so every cycle below is driven by hand; the first one has already run.
  await vi.waitFor(() => expect(first.health.all['bots-github']?.state).not.toBe('starting'))
  await first.github!.stop()

  // Discovery creates a Bot for the App it can list, and keeps the imported ones it cannot find.
  const discovery = await call('POST', 'discovery')
  expect(discovery.status).toBe(200)
  expect(discovery.body).toMatchObject({ report: { account: 'operator', created: ['gatekeeper[bot]'], reconciled: [], missing: ['actor[bot]', 'gate[bot]'], skipped: [], problems: [] } })
  const bots = (await call('GET', 'github-bots')).body as GithubBot[]
  const gate = bots.find(bot => bot.appLogin === 'gatekeeper[bot]')!
  expect(gate).toMatchObject({ appId: '900', installationId: '902', credentialReady: false, owner: 'discovery' })
  expect(gate.persona).toContain('Gatekeeper')
  // Discovery creates no binding, posts nothing and consumes no round.
  expect(first.store.listBindings()).toHaveLength(1)
  expect(state.issues[String(ISSUE)]!.comments).toEqual([])

  // A Bot without an App private key can neither be bound nor post.
  const keyless = await call('POST', 'github-issue-bindings', { repository: REPOSITORY, issueNumber: ISSUE, actorBotId: 'imported-actor', gateBotId: gate.id, issueOpen: true })
  expect(keyless.status).toBe(400)
  expect(keyless.body).toMatchObject({ error: 'The Gate Bot has no App private key yet' })
  expect(first.store.listBindings()).toHaveLength(1)

  // Supplying the key is write-only, and the Bot becomes ready.
  const supplied = await call('PUT', `github-bots/${gate.id}/credential`, { privateKey })
  expect(supplied.status).toBe(200)
  expect(supplied.body).toMatchObject({ id: gate.id, credentialReady: true })
  expect(supplied.text).not.toContain('PRIVATE KEY')

  const created = await call('POST', 'github-issue-bindings', { repository: REPOSITORY, issueNumber: ISSUE, actorBotId: 'imported-actor',
    gateBotId: gate.id, issueOpen: true, ownerLogin: 'alice', idleSeconds: 60, maxRounds: 2 })
  expect(created.status).toBe(200)
  const binding = created.body as GithubBinding
  expect(binding).toMatchObject({ state: 'active', epoch: 1, rounds: 0, idleSeconds: 60, maxRounds: 2 })
  const actorSession = botSessionId(binding.id, 'actor'), gateSession = botSessionId(binding.id, 'gate')

  // Idle has elapsed, so the actor takes round 1 and the Gate lets the conversation go on.
  let cycle = tick()
  await answer(actorSession, 'bot_action', { reply: 'First question from the actor bot.' })
  await answer(gateSession, 'bot_gate_decision', { decision: 'continue', reason: 'The thread is still open.' })
  await cycle
  expect(first.health.all['bots-github']).toMatchObject({ state: 'ready' })
  expect(first.store.getBinding(binding.id)).toMatchObject({ rounds: 1, gateJudgedRounds: 1, pendingGateRound: null, state: 'active', postingState: 'idle' })
  expect(bodiesOf('actor[bot]')).toEqual([`First question from the actor bot.\n\n${actorMarker(binding.id, 1, 1)}`])

  // Round 2 reaches the budget: the binding pauses with an owed escalation and no Gate turn.
  cycle = tick()
  await answer(actorSession, 'bot_action', { reply: 'Second question.' })
  await cycle
  expect(first.store.getBinding(binding.id)).toMatchObject({ rounds: 2, state: 'paused', pauseReason: 'max_rounds', escalationState: 'pending', pendingGateRound: null })
  expect(delivered(gateSession)).toBe(1)
  expect(bodiesOf('gatekeeper[bot]')).toEqual([])

  // The next cycle delivers the owed escalation under the Gate Bot's own identity.
  await tick()
  expect(first.store.getBinding(binding.id)).toMatchObject({ escalationState: 'none' })
  expect(bodiesOf('gatekeeper[bot]')).toHaveLength(1)
  expect(bodiesOf('gatekeeper[bot]')[0]).toContain(escalationMarker(binding.id, 1, 'max_rounds'))
  expect(bodiesOf('gatekeeper[bot]')[0]).toContain('@alice')

  // The operator resumes: a fresh budget epoch, so its round 1 cannot match the pre-pause marker and posts a new comment.
  const resumed = await call('POST', `github-issue-bindings/${binding.id}/resume`)
  expect(resumed.status).toBe(200)
  expect(resumed.body).toMatchObject({ state: 'active', epoch: 2, rounds: 0, escalationState: 'none' })
  cycle = tick()
  await answer(actorSession, 'bot_action', { reply: 'A fresh round after the resume.' })
  await answer(gateSession, 'bot_gate_decision', { decision: 'continue', reason: 'Still worth continuing.' })
  await cycle
  expect(first.store.getBinding(binding.id)).toMatchObject({ epoch: 2, rounds: 1, gateJudgedRounds: 1, state: 'active' })
  expect(bodiesOf('actor[bot]')).toHaveLength(3)
  expect(bodiesOf('actor[bot]')[2]).toBe(`A fresh round after the resume.\n\n${actorMarker(binding.id, 2, 1)}`)
  expect(bodiesOf('actor[bot]')[1]).toContain(actorMarker(binding.id, 1, 2))

  // Round 2 of the new epoch pauses again and owes an escalation; the module stops before it is posted.
  cycle = tick()
  await answer(actorSession, 'bot_action', { reply: 'Another round.' })
  await cycle
  expect(first.store.getBinding(binding.id)).toMatchObject({ epoch: 2, rounds: 2, state: 'paused', pauseReason: 'max_rounds', escalationState: 'pending' })
  expect(bodiesOf('gatekeeper[bot]')).toHaveLength(1)
  await disable()

  // A restart copies nothing again, and its own loop delivers the escalation the crash left owed, without a new round.
  const second = enable()
  expect(second.imported).toMatchObject({ status: 'skipped' })
  expect(second.store.listBots()).toHaveLength(3)
  await vi.waitFor(() => expect(second.store.getBinding(binding.id)?.escalationState).toBe('none'), { timeout: 15_000 })
  expect(bodiesOf('gatekeeper[bot]')).toHaveLength(2)
  expect(bodiesOf('gatekeeper[bot]')[1]).toContain(escalationMarker(binding.id, 2, 'max_rounds'))
  expect(bodiesOf('actor[bot]')).toHaveLength(4)
  expect(second.store.getBinding(binding.id)).toMatchObject({ epoch: 2, rounds: 2, state: 'paused', pauseReason: 'max_rounds' })

  // No management response ever carried a key, and the module never wrote SuperAgent's settings or Policy.
  for (const text of responses) {
    expect(text).not.toContain('PRIVATE KEY')
    expect(text).not.toContain(keyLine)
  }
  expect(superAgentSettings()).toBe(settingsBefore)
  expect(sourceState()).toBe(sourceBefore)
})
