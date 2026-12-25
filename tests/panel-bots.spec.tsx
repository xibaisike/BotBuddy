// @vitest-environment jsdom
/**
 * The Bots panel against a fake Bots management API: its own health board and locale namespace, discovery and dismissal,
 * write-only App keys, binding controls, and the forum's own rejections surfaced as they are.
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BotsStateView } from '../src/bots/api.ts'
import type { DiscoveryReport } from '../src/bots/github/discovery.ts'
import type { BindingCreateInput, BotCreateInput, GithubBinding, GithubBotView } from '../src/bots/store.ts'
import type { BindingInput, BotInput, BotPatch, ForumBinding, ForumBot } from '../src/sources/forum-api.ts'
import type { Health } from '../src/sources/host.ts'
import { BotsPanel, type T } from '../src/client/bots-panel.tsx'
import { en, zh } from '../src/client/bots-locales.ts'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const KEY = 'SECRET-APP-KEY'
const stamp = () => new Date().toISOString()
const forumUser = (id: number, login: string) => ({ id, login, name: login, bot: true, created_at: stamp() })
const forumBot = (id: number, login: string, persona: string, fields: Partial<ForumBot> = {}): ForumBot =>
  ({ id, owner: forumUser(1, 'owner'), user: forumUser(100 + id, login), persona, idle_seconds: 180, max_rounds: 6,
    created_at: stamp(), updated_at: stamp(), ...fields })
const forumPost = (id: number) => ({ id, board: 'dev', number: id, title: '线程标题', body: '正文', state: 'open' as const,
  author: forumUser(1, 'owner'), labels: [], reply_count: 0, created_at: stamp(), updated_at: stamp(), closed_at: null, path: `/p/${id}` })
const forumBinding = (id: number, actor: ForumBot, gate: ForumBot, fields: Partial<ForumBinding> = {}): ForumBinding =>
  ({ id, post: forumPost(7), owner: forumUser(1, 'owner'), actor, gate, state: 'active', pause_reason: null, stop_reason: null,
    idle_seconds: 180, max_rounds: 6, epoch: 1, rounds: 0, gate_judged_rounds: 0, pending_gate_round: null, created_at: stamp(),
    updated_at: stamp(), ...fields })
const githubBot = (id: string, appLogin: string, credentialReady: boolean, fields: Partial<GithubBotView> = {}): GithubBotView =>
  ({ id, owner: 'operator', appLogin, appId: `app-${id}`, installationId: `inst-${id}`, persona: `${appLogin} persona`,
    idleSeconds: 180, maxRounds: 6, credentialReady, createdAt: stamp(), updatedAt: stamp(), ...fields })
const githubBinding = (id: string, fields: Partial<GithubBinding> = {}): GithubBinding =>
  ({ id, repository: 'acme/widgets', issueNumber: 7, owner: 'operator', ownerLogin: 'octocat', actorBotId: 'bot-1', gateBotId: 'bot-2',
    state: 'active', idleSeconds: 180, maxRounds: 6, epoch: 1, rounds: 0, gateJudgedRounds: 0, pendingGateRound: null,
    postingState: 'idle', postingRound: null, pendingBody: null, pendingMarker: null, lastPostedRound: null, escalationState: 'none',
    escalationBody: null, escalationMarker: null, createdAt: stamp(), updatedAt: stamp(), ...fields })

const HEALTH: Record<string, Health> = {
  bots: { state: 'ready', detail: 'state directory /srv/bots' },
  'bots-github': { state: 'ready', detail: 'watching acme/widgets' },
  'bots-forum': { state: 'paused', detail: 'the advisory reports forum intake unavailable' },
  'bots-discovery': { state: 'error', detail: 'cannot list installations' },
}

interface Server {
  /** Answers every request with the host's empty 404, as while the Bots routes are unmounted. */
  down: boolean
  /** Responses the client has not read yet. */
  pending: number
  requests: { path: string; method: string; body?: unknown }[]
  /** Every response body the fake answered with, so a test can assert that no secret came back. */
  answered: string[]
  /** The App installation the fake GitHub confirms for a manual definition. */
  verified: { appId: string; installationId: string }
  report: DiscoveryReport | null
  /** What the fake forum answers a new thread binding with, as the forum's own status, code and reason. */
  forumRefusal?: { status: number; code: string; error: string }
  state: BotsStateView
  githubBots: GithubBotView[]
  githubBindings: GithubBinding[]
  forumBots: ForumBot[]
  forumBindings: ForumBinding[]
}
let server: Server
const initial = (): Server => ({
  down: false, pending: 0, requests: [], answered: [], verified: { appId: '12345', installationId: '67890' }, report: null,
  state: { health: HEALTH, github: { configured: true, repository: 'acme/widgets' }, forum: { configured: true }, dismissed: [] },
  githubBots: [], githubBindings: [], forumBots: [], forumBindings: [],
})

type Answer = [number, unknown]
const ok = (value: unknown): Answer => [200, value]
const refuse = (status: number, error: string, more: Record<string, unknown> = {}): Answer => [status, { error, ...more }]
const githubBotOf = (id: string) => server.githubBots.find(bot => bot.id === id)
const githubBindingOf = (id: string) => server.githubBindings.find(binding => binding.id === id)
const forumBotOf = (id: string) => server.forumBots.find(bot => String(bot.id) === id)
const forumBindingOf = (id: string) => server.forumBindings.find(binding => String(binding.id) === id)

function createGithubBot(input: BotCreateInput): Answer {
  if (!input.privateKey?.trim()) return refuse(400, 'The App private key is required to verify a manual Bot', { code: 'verification_permanent' })
  if (input.appId !== server.verified.appId || input.installationId !== server.verified.installationId)
    return refuse(400, `GitHub does not confirm that installation on ${server.state.github.repository}`, { code: 'verification_permanent' })
  if (!/^[A-Za-z0-9-]+\[bot\]$/.test(input.appLogin))
    return refuse(400, 'appLogin must be a GitHub App bot login such as name[bot]', { code: 'validation' })
  if (server.githubBots.some(bot => bot.appLogin === input.appLogin))
    return refuse(409, `A Bot already uses the login ${input.appLogin}`, { code: 'conflict' })
  const bot = githubBot(`bot-${server.githubBots.length + 1}`, input.appLogin, true, { appId: input.appId,
    installationId: input.installationId, persona: input.persona, idleSeconds: input.idleSeconds ?? 180, maxRounds: input.maxRounds ?? 6 })
  server.githubBots.push(bot)
  return ok(bot)
}
function supplyCredential(id: string, body: { privateKey?: string }): Answer {
  const bot = githubBotOf(id)
  if (!bot) return refuse(404, `No Bot ${id}`)
  if (!body.privateKey?.trim()) return refuse(400, 'Invalid request: privateKey')
  bot.credentialReady = true; bot.updatedAt = stamp()
  return ok(bot)
}
function dismissApp(login: string): Answer {
  const bot = server.githubBots.find(item => item.appLogin === login)
  if (bot && server.githubBindings.some(binding => binding.state !== 'stopped' && (binding.actorBotId === bot.id
    || binding.gateBotId === bot.id))) return refuse(409, 'Stop the bindings that use this Bot before dismissing its App', { code: 'conflict' })
  server.githubBots = server.githubBots.filter(item => item.appLogin !== login)
  server.state = { ...server.state, dismissed: [...new Set([...server.state.dismissed, login])] }
  return ok({ dismissed: server.state.dismissed })
}
function createGithubBinding(input: BindingCreateInput): Answer {
  const actor = githubBotOf(input.actorBotId), gate = githubBotOf(input.gateBotId)
  if (!actor) return refuse(400, `No actor Bot ${input.actorBotId}`, { code: 'validation' })
  if (!gate) return refuse(400, `No Gate Bot ${input.gateBotId}`, { code: 'validation' })
  if (actor.id === gate.id) return refuse(400, 'The actor Bot and Gate Bot must be distinct', { code: 'validation' })
  if (!actor.credentialReady) return refuse(400, 'The actor Bot has no App private key yet', { code: 'validation' })
  if (!gate.credentialReady) return refuse(400, 'The Gate Bot has no App private key yet', { code: 'validation' })
  if (!input.issueOpen) return refuse(400, 'The issue must be open to bind bots', { code: 'validation' })
  if (server.githubBindings.some(binding => binding.repository === input.repository && binding.issueNumber === input.issueNumber
    && binding.state !== 'stopped')) return refuse(409, `${input.repository}#${input.issueNumber} already has a live binding`, { code: 'conflict' })
  const binding = githubBinding(`bind-${server.githubBindings.length + 1}`, { repository: input.repository, issueNumber: input.issueNumber,
    ownerLogin: input.ownerLogin ?? '', actorBotId: actor.id, gateBotId: gate.id, idleSeconds: input.idleSeconds ?? actor.idleSeconds,
    maxRounds: input.maxRounds ?? actor.maxRounds })
  server.githubBindings.push(binding)
  return ok(binding)
}
function controlGithubBinding(id: string, action: string): Answer {
  const binding = githubBindingOf(id)
  if (!binding) return refuse(404, `No binding ${id}`)
  if (action === 'pause') {
    if (binding.state !== 'active') return refuse(400, 'Only an active binding can be paused', { code: 'stale' })
    binding.state = 'paused'; binding.pauseReason = 'user'
  } else if (action === 'resume') {
    if (binding.state !== 'paused') return refuse(400, 'Only a paused binding can be resumed', { code: 'stale' })
    binding.state = 'active'; delete binding.pauseReason; binding.epoch++; binding.rounds = 0
  } else if (action === 'stop') {
    if (binding.state === 'stopped') return refuse(400, 'A stopped binding cannot change again', { code: 'stale' })
    binding.state = 'stopped'; binding.stopReason = 'owner'
  } else return refuse(404, 'Unknown operation')
  binding.updatedAt = stamp()
  return ok(binding)
}
function createForumBot(input: BotInput): Answer {
  if (!input.login?.trim() || !input.persona?.trim()) return refuse(422, 'Invalid request: login, persona', { code: 'validation' })
  const bot = forumBot(server.forumBots.length + 1, input.login, input.persona, { idle_seconds: input.idle_seconds ?? 180,
    max_rounds: input.max_rounds ?? 6 })
  server.forumBots.push(bot)
  return ok(bot)
}
function patchForumBot(id: string, patch: BotPatch): Answer {
  const bot = forumBotOf(id)
  if (!bot) return refuse(404, `No Bot ${id}`)
  Object.assign(bot, { persona: patch.persona ?? bot.persona, idle_seconds: patch.idle_seconds ?? bot.idle_seconds,
    max_rounds: patch.max_rounds ?? bot.max_rounds, updated_at: stamp() })
  return ok(bot)
}
function createForumBinding(postId: string, input: BindingInput): Answer {
  if (server.forumRefusal) return [server.forumRefusal.status, { error: server.forumRefusal.error, code: server.forumRefusal.code }]
  const actor = forumBotOf(String(input.actor_bot_id)), gate = forumBotOf(String(input.gate_bot_id))
  if (!actor || !gate) return refuse(422, 'Invalid request: actor_bot_id, gate_bot_id', { code: 'validation' })
  const binding = forumBinding(server.forumBindings.length + 1, actor, gate, { post: forumPost(Number(postId)) })
  server.forumBindings.push(binding)
  return ok(binding)
}
function controlForumBinding(id: string, action: string): Answer {
  const binding = forumBindingOf(id)
  if (!binding) return refuse(404, `No binding ${id}`)
  if (action === 'pause') {
    if (binding.state !== 'active') return refuse(409, 'Only an active binding can be paused', { code: 'invalid_transition' })
    binding.state = 'paused'; binding.pause_reason = 'user'
  } else if (action === 'resume') {
    if (binding.state !== 'paused') return refuse(409, 'Only a paused binding can be resumed', { code: 'invalid_transition' })
    binding.state = 'active'; binding.pause_reason = null; binding.epoch++; binding.rounds = 0
  } else if (action === 'stop') {
    if (binding.state === 'stopped') return refuse(409, 'A stopped binding cannot change again', { code: 'invalid_transition' })
    binding.state = 'stopped'; binding.stop_reason = 'owner'
  } else return refuse(404, 'Unknown operation')
  binding.updated_at = stamp()
  return ok(binding)
}

/** Answers one `/bots/api/…` request the way the Bots routes do: the module's own refusals, and the forum's unchanged. */
function handle(method: string, segments: string[], body: unknown): Answer {
  const [first = '', second = '', third = ''] = segments
  const path = segments.join('/')
  if (method === 'GET' && path === 'state') return ok(server.state)
  if (method === 'POST' && path === 'discovery') return ok({ report: server.report })
  if (method === 'POST' && first === 'apps' && third === 'dismiss') return dismissApp(decodeURIComponent(second))
  if (method === 'POST' && first === 'apps' && third === 'restore') {
    server.state = { ...server.state, dismissed: server.state.dismissed.filter(login => login !== decodeURIComponent(second)) }
    return ok({ dismissed: server.state.dismissed })
  }
  if (method === 'GET' && path === 'github-bots') return ok(server.githubBots)
  if (method === 'POST' && path === 'github-bots') return createGithubBot(body as BotCreateInput)
  if (method === 'PUT' && first === 'github-bots' && third === 'credential') return supplyCredential(second, body as { privateKey?: string })
  if (method === 'GET' && path === 'github-issue-bindings') return ok(server.githubBindings)
  if (method === 'POST' && path === 'github-issue-bindings') return createGithubBinding(body as BindingCreateInput)
  if (method === 'POST' && first === 'github-issue-bindings' && third) return controlGithubBinding(second, third)
  if (method === 'GET' && path === 'forum-bots') return ok(server.forumBots)
  if (method === 'POST' && path === 'forum-bots') return createForumBot(body as BotInput)
  if (method === 'PATCH' && first === 'forum-bots') return patchForumBot(second, body as BotPatch)
  if (method === 'GET' && first === 'forum-posts' && third === 'bindings')
    return ok(server.forumBindings.filter(binding => String(binding.post.id) === second))
  if (method === 'POST' && first === 'forum-posts' && third === 'bindings') return createForumBinding(second, body as BindingInput)
  if (method === 'POST' && first === 'forum-bindings' && third) return controlForumBinding(second, third)
  return refuse(404, 'Unknown operation')
}

/** A response that counts as pending until the panel reads it, so `settle` can wait for every answer. */
class Reply extends Response {
  constructor(json: string, status: number) {
    super(json, { status, headers: { 'content-type': 'application/json' } })
    server.pending++
  }
  override async text() { server.pending--; return super.text() }
}

let root: Root | undefined
let container: HTMLElement | undefined
function unmount() {
  act(() => { root?.unmount() })
  root = undefined
  container?.remove()
}
const translator = (dictionary: Record<string, string>): T => ((key: string, params?: Record<string, unknown>) => {
  const template = dictionary[key] ?? key
  return params ? template.replace(/\{(\w+)\}/g, (match, name: string) => name in params ? String(params[name]) : match) : template
}) as T
/** Flush pending fake-server responses and React state updates. */
async function settle() {
  await vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(server.pending).toBe(0)
  })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}
async function mount(dictionary: Record<string, string> = zh) {
  container = document.createElement('div'); document.body.append(container)
  root = createRoot(container)
  await act(async () => { root!.render(<BotsPanel t={translator(dictionary)} />) })
  await settle()
}

const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)]
const CONTROLS = 'button, [role="button"], [role="tab"], [role="switch"], a'
function find(name: string, selector = CONTROLS): HTMLElement {
  const match = all(selector).find(element => element.textContent?.trim() === name || element.getAttribute('aria-label') === name)
  if (!match) throw new Error(`No ${selector} named ${name}`)
  return match
}
async function click(target: string | HTMLElement) {
  const element = typeof target === 'string' ? find(target) : target
  await act(async () => { element.click() })
  await settle()
}
async function type(element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : element instanceof HTMLSelectElement
    ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value)
    element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
  })
  await settle()
}
/** The panel's text without its stylesheet. */
const text = () => [...document.body.querySelectorAll('style')].reduce((every, style) => every.replace(style.textContent ?? '', ''),
  document.body.textContent ?? '')
function field<E extends HTMLElement>(label: string): E {
  const match = all('input, textarea, select').find(element => element.getAttribute('aria-label') === label)
  if (!match) throw new Error(`No field ${label}`)
  return match as unknown as E
}
const toast = () => document.querySelector('.dt-toast')?.textContent
/** The panel section with this title, to read what it alone shows. */
const section = (title: string) => all('.dt-section').find(item => item.querySelector('.dt-section-name')?.textContent === title)!
const requested = (method: string, path: string) => server.requests.filter(request => request.method === method && request.path === path)

beforeEach(() => {
  server = initial()
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
    if (server.down) return new Response(null, { status: 404 })
    const address = new URL(url, 'http://127.0.0.1:3083')
    const path = address.pathname.replace('/bots/api/', '')
    const method = init?.method ?? 'GET'
    const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined
    server.requests.push({ path: decodeURIComponent(path), method, ...body === undefined ? {} : { body } })
    const [status, value] = handle(method, path.split('/'), body)
    const json = JSON.stringify(value)
    server.answered.push(json)
    return new Reply(json, status)
  }))
})
afterEach(() => { unmount(); vi.unstubAllGlobals() })

it('shows its own health board, says which surfaces are not configured, and reads nothing for them', async () => {
  server.state = { health: HEALTH, github: { configured: false, repository: '' }, forum: { configured: false }, dismissed: [] }
  await mount()
  for (const name of ['health.bots', 'health.bots-github', 'health.bots-forum', 'health.bots-discovery'] as const)
    expect(text()).toContain(zh[name])
  expect(text()).toContain('cannot list installations')
  expect(text()).toContain(zh.githubNotConfigured)
  expect(text()).toContain(zh.forumNotConfigured)
  expect(server.requests.every(request => request.path === 'state')).toBe(true)
})

it('words every section in the interface language', async () => {
  await mount(en)
  expect(all('.dt-section-name').map(name => name.textContent)).toEqual([en.health, en.discovery, en.dismissed, en.github, en.bindings,
    en.forum, en.forumBindings])
})

it('runs discovery on request, reports what it did, and un-dismisses an App', async () => {
  server.report = { account: 'octocat', created: ['acme-bot[bot]'], reconciled: ['gate-bot[bot]'], missing: ['gone-bot[bot]'],
    skipped: ['skipped-bot[bot]'], problems: ['gate-bot[bot]: cannot read the App'] }
  server.state = { ...server.state, dismissed: ['old-bot[bot]'] }
  await mount()
  await click(zh.discoveryRun)
  expect(requested('POST', 'discovery')).toHaveLength(1)
  expect(text()).toContain('octocat')
  expect(text()).toContain('acme-bot[bot]')
  expect(text()).toContain('gate-bot[bot]: cannot read the App')
  await click(zh.restore)
  expect(requested('POST', 'apps/old-bot[bot]/restore')).toHaveLength(1)
  expect(text()).toContain(zh.dismissedEmpty)
})

it('supplies an App private key write-only and dismisses an App only after confirmation', async () => {
  server.githubBots = [githubBot('bot-1', 'actor[bot]', false), githubBot('bot-2', 'gate[bot]', true)]
  await mount()
  expect(text()).toContain(zh.credentialMissing)
  await click(zh.supplyKey)
  await type(field<HTMLTextAreaElement>(zh.privateKey), KEY)
  await click(zh.save)
  expect(requested('PUT', 'github-bots/bot-1/credential')).toEqual([{ path: 'github-bots/bot-1/credential', method: 'PUT',
    body: { privateKey: KEY } }])
  expect(text()).not.toContain(zh.credentialMissing)
  expect(all('button').some(button => button.textContent === zh.supplyKey)).toBe(false)
  // The key went in and came back in no answer and in no part of the panel.
  expect(server.answered.some(answer => answer.includes(KEY))).toBe(false)
  expect(text()).not.toContain(KEY)
  // Dismissal deletes the definition and its key, so it asks first.
  await click(zh.dismiss)
  expect(server.requests.some(request => request.path.includes('dismiss'))).toBe(false)
  await click(zh.confirm)
  expect(requested('POST', 'apps/actor[bot]/dismiss')).toHaveLength(1)
  expect(server.githubBots.map(bot => bot.appLogin)).toEqual(['gate[bot]'])
  expect(section(zh.github).textContent).not.toContain('actor[bot]')
  expect(section(zh.dismissed).textContent).toContain('actor[bot]')
})

it('refuses to dismiss an App a live binding still uses', async () => {
  server.githubBots = [githubBot('bot-1', 'actor[bot]', true), githubBot('bot-2', 'gate[bot]', true)]
  server.githubBindings = [githubBinding('bind-1')]
  await mount()
  await click(zh.dismiss)
  await click(zh.confirm)
  expect(toast()).toBe('Stop the bindings that use this Bot before dismissing its App')
  expect(server.githubBots.map(bot => bot.appLogin)).toEqual(['actor[bot]', 'gate[bot]'])
})

it('creates a verified Bot by hand, binds it to an issue, and pauses, resumes and stops the binding', async () => {
  server.githubBots = [githubBot('bot-1', 'actor[bot]', true), githubBot('bot-2', 'gate[bot]', true)]
  await mount()
  await click(zh.newBot)
  await type(field<HTMLInputElement>(zh.appLogin), 'manual[bot]')
  await type(field<HTMLInputElement>(zh.appId), server.verified.appId)
  await type(field<HTMLInputElement>(zh.installationId), server.verified.installationId)
  await type(field<HTMLTextAreaElement>(zh.persona), 'A careful reviewer.')
  await type(field<HTMLTextAreaElement>(zh.privateKey), KEY)
  await click(zh.create)
  expect(requested('POST', 'github-bots')).toHaveLength(1)
  expect(text()).toContain('manual[bot]')
  await click(zh.newBinding)
  await type(field<HTMLInputElement>(zh.issueNumber), '7')
  await type(field<HTMLSelectElement>(zh.actor), 'bot-1')
  await type(field<HTMLSelectElement>(zh.gate), 'bot-2')
  await type(field<HTMLInputElement>(zh.ownerLogin), 'octocat')
  await click(zh.create)
  expect(requested('POST', 'github-issue-bindings')).toHaveLength(1)
  expect(text()).toContain('acme/widgets#7')
  expect(text()).toContain(zh['state.active'])
  await click(zh.pause)
  expect(text()).toContain(zh['state.paused'])
  expect(text()).toContain(zh['pauseReason.user'])
  await click(zh.resume)
  expect(text()).toContain(zh['state.active'])
  await click(zh.stop)
  await click(zh.confirm)
  expect(text()).toContain(zh['state.stopped'])
  expect(text()).toContain(zh['stopReason.owner'])
  expect(all('button').some(button => button.textContent === zh.pause)).toBe(false)
  expect(text()).not.toContain(KEY)
})

it('refuses to bind a Bot that has no App private key and shows why', async () => {
  server.githubBots = [githubBot('bot-1', 'actor[bot]', false), githubBot('bot-2', 'gate[bot]', true)]
  await mount()
  await click(zh.newBinding)
  await type(field<HTMLInputElement>(zh.issueNumber), '7')
  await type(field<HTMLSelectElement>(zh.actor), 'bot-1')
  await type(field<HTMLSelectElement>(zh.gate), 'bot-2')
  await click(zh.create)
  expect(toast()).toBe('The actor Bot has no App private key yet')
  expect(server.githubBindings).toEqual([])
  expect(text()).toContain(zh.githubEmptyBindings)
})

it('manages forum bots and a thread\'s bindings with the configured forum account', async () => {
  const actor = forumBot(1, 'actor-bot', 'Actor persona'), gate = forumBot(2, 'gate-bot', 'Gate persona')
  server.forumBots = [actor, gate]
  server.forumBindings = [forumBinding(1, actor, gate)]
  await mount()
  expect(text()).toContain('actor-bot')
  expect(text()).toContain('gate-bot')
  await type(field<HTMLInputElement>(zh.forumPostId), '7')
  expect(requested('GET', 'forum-posts/7/bindings').length).toBeGreaterThan(0)
  expect(text()).toContain('线程标题')
  await click(zh.pause)
  expect(text()).toContain(zh['state.paused'])
  await click(zh.resume)
  expect(text()).toContain(zh['state.active'])
  await click(zh.stop)
  await click(zh.confirm)
  expect(text()).toContain(zh['state.stopped'])
  await click(zh.forumNewBot)
  await type(field<HTMLInputElement>(zh.forumLogin), 'new-bot')
  await type(field<HTMLInputElement>(zh.forumName), 'New Bot')
  await type(field<HTMLTextAreaElement>(zh.persona), 'A new persona.')
  await click(zh.create)
  expect(server.forumBots.map(bot => bot.user.login)).toEqual(['actor-bot', 'gate-bot', 'new-bot'])
  await click(zh.forumEdit)
  await type(field<HTMLTextAreaElement>(zh.persona), 'A sharper persona.')
  await click(zh.save)
  expect(requested('PATCH', 'forum-bots/1')).toHaveLength(1)
  expect(server.forumBots[0]!.persona).toBe('A sharper persona.')
})

it('surfaces the forum\'s own reason for a forbidden binding and a duplicate live binding, creating nothing', async () => {
  server.forumBots = [forumBot(1, 'actor-bot', 'Actor persona'), forumBot(2, 'gate-bot', 'Gate persona')]
  await mount()
  await type(field<HTMLInputElement>(zh.forumPostId), '7')
  server.forumRefusal = { status: 403, code: 'forbidden', error: 'Only the thread author can bind Bots to this post' }
  await click(zh.forumNewBinding)
  await type(field<HTMLSelectElement>(zh.actor), '1')
  await type(field<HTMLSelectElement>(zh.gate), '2')
  await click(zh.create)
  expect(toast()).toBe('Only the thread author can bind Bots to this post')
  expect(server.forumBindings).toEqual([])
  server.forumRefusal = { status: 409, code: 'binding_exists', error: 'This post already has a live binding' }
  await click(zh.create)
  expect(toast()).toBe('This post already has a live binding')
  expect(server.forumBindings).toEqual([])
  // The forum's refusal is answered as it is: one request per operator action, never retried around it.
  expect(requested('POST', 'forum-posts/7/bindings')).toHaveLength(2)
})

it('says Bots is not answering when its routes are gone, as while it restarts', async () => {
  server.down = true
  await mount()
  expect(text()).toContain(zh.notRunning)
  expect(text()).not.toContain('404')
})
