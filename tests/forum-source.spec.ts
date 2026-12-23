import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine, key, type Assessor, type Executor, type Trigger } from '../src/core/index.ts'
import { Store } from '../src/app/store.ts'
import { sourceContextOf, type SourceContextDeps } from '../src/app/source-context.ts'
import { Commands } from '../src/infra/commands.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { KV } from '../src/kv.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { apply as applyForum, forumKind, pollFailure, pollRound, type ForumConfig } from '../src/sources/forum.ts'
import { ForumRequestError } from '../src/sources/forum-api.ts'
import { sendForum } from '../src/sources/forum-channel.ts'
import { forumChannel, forumFind, forumPostUrl, forumReplyUrl, forumThreadId, mentions, parseForumThread, postTrigger, replyTrigger, SOURCE }
  from '../src/sources/forum-trigger.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { startForumServer, type ForumServer } from '../src/forum/server.ts'
import { ForumStore, type ForumPost, type ForumReply, type ForumUser } from '../src/forum/store.ts'
import { testDeployment } from './fixtures/deployment.ts'

const directories: string[] = []
const servers: ForumServer[] = []
const stores: Store[] = []
const forumStores: ForumStore[] = []
const directory = () => {
  const path = mkdtempSync(join(tmpdir(), 'forum-source-'))
  directories.push(path)
  return path
}
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close()
  for (const store of forumStores.splice(0)) store.close()
  for (const store of stores.splice(0)) store.close()
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true })
})

async function forumWorld(): Promise<{ store: ForumStore; server: ForumServer; agent: { user: ForumUser; token: string };
  alice: { user: ForumUser; token: string }; carol: { user: ForumUser; token: string }; bot: { user: ForumUser; token: string } }> {
  const store = new ForumStore(':memory:')
  forumStores.push(store)
  const agent = store.createUser({ login: 'agent', token: 'agent-token-123' })
  const alice = store.createUser({ login: 'alice', token: 'alice-token-123' })
  const carol = store.createUser({ login: 'carol', token: 'carol-token-123' })
  const bot = store.createUser({ login: 'bot', token: 'bot-token-123', bot: true })
  store.createBoard({ slug: 'bugs', name: 'Bugs' })
  store.addLabel('bugs', { name: 'bug' })
  store.addLabel('bugs', { name: 'urgent' })
  store.createBoard({ slug: 'general', name: 'General' })
  store.createBoard({ slug: 'secret', name: 'Secret' })
  const server = await startForumServer({ store })
  servers.push(server)
  return { store, server, agent, alice, carol, bot }
}

interface HostOptions {
  register?: boolean
  enabled?: boolean
  configured?: () => boolean
  ready?: Promise<void>
}
function makeHost(configInput: Record<string, unknown>, options: HostOptions = {}) {
  const store = new Store(join(directory(), 'orchestrator.sqlite'))
  stores.push(store)
  const config = forumKind.schema.parse(configInput)
  const settings = SettingsSchema.parse({
    policy: { sources: { forum: { allowed: [{ id: 'alice' }, { id: 'carol' }], bots: [{ id: 'bot' }] } } },
    eval: { mode: 'auto' },
    sources: { forum: { enabled: options.enabled ?? true, config } },
  })
  store.saveSettings(settings)
  const healthBoard = new HealthBoard()
  const sources = new SourceRegistry(() => store.settings(), healthBoard)
  const deployment = testDeployment()
  if (options.register !== false) sources.register(forumKind)
  const assessor: Assessor = { request: vi.fn(async () => {}) }
  const executor: Executor = { start: vi.fn(async () => {}), deliver: vi.fn(async () => {}), stop: vi.fn(async () => {}) }
  const outbox = { send: () => {}, status: () => undefined, withdraw: () => {} }
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources), assessor, executor, outbox })
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const results: { trigger: Trigger; result: unknown }[] = []
  const receive = vi.fn(async (trigger: Trigger) => {
    const result = engine.receive(trigger)
    engine.evaluateDue()
    results.push({ trigger, result })
    return result
  })
  const parts: SourceContextDeps = { store, engine, outbox: { send: message => { store.receipts.add(message) } }, commands, sources, deployment,
    ready: options.ready ?? Promise.resolve(), configured: options.configured ?? (() => true), receive }
  const value = { ...parts, context: (kind: { kind: string; health: readonly string[] }) => sourceContextOf(parts, kind) }
  const ctx = sourceContextOf(parts, forumKind)
  return { value, ctx, store, engine, sources, commands, healthBoard, health: healthBoard.all, receive, results, config }
}

const postFixture = (overrides: Partial<ForumPost> = {}): ForumPost => ({
  id: 10, board: 'bugs', number: 3, title: 'Fix @agent', body: 'details', state: 'open',
  author: { id: 2, login: 'alice', name: 'Alice', bot: false, created_at: '2026-01-01T00:00:00.000Z' },
  labels: ['bug'], reply_count: 0, created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:01.000Z',
  closed_at: null, path: '/boards/bugs/posts/3', ...overrides,
})
const replyFixture = (overrides: Partial<ForumReply> = {}): ForumReply => ({
  id: 5, post: { board: 'bugs', number: 3, title: 'Fix @agent' },
  author: { id: 3, login: 'carol', name: 'Carol', bot: false, created_at: '2026-01-01T00:00:00.000Z' },
  body: 'looks good', reply_to: null, created_at: '2026-01-01T00:00:02.000Z', updated_at: '2026-01-01T00:00:03.000Z',
  path: '/boards/bugs/posts/3#reply-5', ...overrides,
})
const meFixture: ForumUser = { id: 1, login: 'agent', name: 'Agent', bot: false, created_at: '2026-01-01T00:00:00.000Z' }

describe('forum source kind', () => {
  it('normalizes posts and replies into triggers with mentions, channel addresses, links and search', () => {
    const me = meFixture
    const base = 'http://forum.test'
    const trigger = postTrigger(postFixture(), me, base)
    expect(trigger).toMatchObject({
      id: key('forum-post', 'bugs', '3', '2026-01-01T00:00:01.000Z'), source: SOURCE,
      threads: [{ source: SOURCE, id: forumThreadId('bugs', 3) }], actor: { source: SOURCE, id: 'alice' }, human: true,
      at: '2026-01-01T00:00:01.000Z', text: 'Fix @agent\n\ndetails', addressed: 'mention',
      channel: { source: SOURCE, thread: 'forum:bugs:3', address: { board: 'bugs', number: '3', url: forumPostUrl(base, 'bugs', 3) } },
      url: forumPostUrl(base, 'bugs', 3),
      meta: { board: 'bugs', number: 3, postId: 10, kind: 'post', title: 'Fix @agent', state: 'open', labels: ['bug'] },
    })
    expect(trigger.url).toBe('http://forum.test/boards/bugs/posts/3')
    expect(postTrigger(postFixture({ updated_at: '2026-01-01T00:00:05.000Z' }), me, base).id)
      .not.toBe(trigger.id)
    expect(postTrigger(postFixture({ title: 'No mention', body: 'plain' }), me, base)).not.toHaveProperty('addressed')
    expect(postTrigger(postFixture({ author: { ...postFixture().author, bot: true } }), me, base).human).toBe(false)
    expect(postTrigger(postFixture({ author: me }), me, base).human).toBe(false)

    const reply = replyFixture({ reply_to: 4 })
    const replyResult = replyTrigger(reply, postFixture(), me, base)
    expect(replyResult).toMatchObject({
      id: key('forum-reply', 'bugs', '3', '5', '2026-01-01T00:00:03.000Z'), source: SOURCE,
      threads: [{ source: SOURCE, id: 'bugs:3' }], actor: { source: SOURCE, id: 'carol' }, human: true,
      at: '2026-01-01T00:00:03.000Z', text: 'looks good',
      channel: { source: SOURCE, thread: 'forum:bugs:3', address: { board: 'bugs', number: '3', url: forumReplyUrl(base, 'bugs', 3, 5) } },
      url: 'http://forum.test/boards/bugs/posts/3#reply-5',
      meta: { board: 'bugs', number: 3, postId: 10, kind: 'reply', title: 'Fix @agent', state: 'open', labels: ['bug'], replyId: 5, replyTo: 4 },
    })
    expect(replyTrigger(replyFixture({ body: 'hey @AGENT, look' }), postFixture(), me, base).addressed).toBe('mention')
    expect(replyTrigger(replyFixture({ body: 'hey @agentx' }), postFixture(), me, base)).not.toHaveProperty('addressed')
    expect(replyTrigger(replyFixture({ author: me }), postFixture(), me, base).human).toBe(false)
    expect(replyTrigger(replyFixture({ author: { ...replyFixture().author, bot: true } }), postFixture(), me, base).human).toBe(false)

    expect(mentions('hi @agent!', 'agent')).toBe(true)
    expect(mentions('( @Agent )', 'agent')).toBe(true)
    expect(mentions('@agent-bot', 'agent')).toBe(false)
    expect(mentions('mail@agent', 'agent')).toBe(false)
    expect(mentions('@agent_name', 'agent')).toBe(false)
    expect(mentions('@tester', 'test')).toBe(false)
    expect(forumChannel('bugs', 3, 'http://x/boards/bugs/posts/3')).toEqual(
      { source: SOURCE, thread: 'forum:bugs:3', address: { board: 'bugs', number: '3', url: 'http://x/boards/bugs/posts/3' } })

    expect(forumFind('http://forum.test/boards/bugs/posts/12#reply-4')).toEqual(['forum:bugs:12'])
    expect(forumFind('/boards/help-1/posts/7?x=1')).toEqual(['forum:help-1:7'])
    expect(forumFind('BUGS #9')).toEqual(['forum:bugs:9'])
    expect(forumFind('not a forum reference')).toEqual([])
    expect(forumFind('bugs#0')).toEqual([])
    expect(parseForumThread('bugs:12')).toEqual({ board: 'bugs', number: 12 })
    expect(parseForumThread('bad')).toBeUndefined()
    expect(parseForumThread('bugs:0')).toBeUndefined()
  })

  it('validates configuration, fields, policy rows and execution environment', () => {
    expect(forumKind.schema.parse({})).toEqual({ url: '', token: '', boards: [], pollSeconds: 30, failuresBeforeError: 3 })
    expect(() => forumKind.schema.parse({ url: 'ftp://forum' })).toThrow()
    expect(() => forumKind.schema.parse({ token: 'not a token' })).toThrow()
    expect(() => forumKind.schema.parse({ boards: [{ id: 'bugs', listen: 'all' }, { id: 'bugs', listen: 'mentions' }] })).toThrow(/Duplicate/)
    expect(() => forumKind.schema.parse({ boards: [{ id: 'Bad Board', listen: 'all' }] })).toThrow()
    expect(() => forumKind.schema.parse({ unknown: true })).toThrow()
    expect(() => forumKind.schema.parse({ pollSeconds: 5 })).toThrow()
    expect(() => forumKind.schema.parse({ failuresBeforeError: 21 })).toThrow()

    const config: ForumConfig = forumKind.schema.parse({
      url: 'http://127.0.0.1:3210/', token: 'agent-token-123',
      boards: [{ id: 'bugs', listen: 'all' }, { id: 'ideas', listen: 'mentions' }], pollSeconds: 15, failuresBeforeError: 2,
    })
    expect(forumKind.kind).toBe('forum')
    expect(forumKind.title).toEqual({ zh: '论坛', en: 'Forum' })
    expect(forumKind.health).toEqual(['forum'])
    expect(forumKind.fields.map(field => field.key)).toEqual(['url', 'token', 'boards', 'pollSeconds', 'failuresBeforeError'])
    expect(forumKind.fields.find(field => field.key === 'boards')).toMatchObject({
      type: 'rows', columns: [{ key: 'id', type: 'text' }, { key: 'listen', type: 'select' }],
    })
    expect((forumKind.fields.find(field => field.key === 'boards') as { columns: { options?: unknown }[] }).columns[1]!.options).toEqual([
      { value: 'mentions', label: { zh: '仅 @', en: '@ only' } }, { value: 'all', label: { zh: '全部帖子', en: 'All posts' } },
    ])

    expect(forumKind.scope!({ meta: { board: 'bugs' } }, config)).toEqual({ listened: true, observed: true, row: 'bugs' })
    expect(forumKind.scope!({ meta: { board: 'ideas' } }, config)).toEqual({ listened: true, observed: false, row: 'ideas' })
    expect(forumKind.scope!({ meta: { board: 'secret' } }, config)).toEqual({ listened: false, reason: 'board_not_allowed' })
    expect(forumKind.scope!({ meta: {} }, config)).toEqual({ listened: false, reason: 'board_not_allowed' })
    expect(forumKind.channel!.allowed!({ board: 'bugs' }, config)).toBe(true)
    expect(forumKind.channel!.allowed!({ board: 'secret' }, config)).toBe(false)
    expect(forumKind.channel!.link({ board: 'bugs', number: '4', url: 'https://forum/4' }, {})).toEqual(
      { url: 'https://forum/4', label: { zh: '论坛 bugs #4', en: 'Forum bugs #4' } })
    expect(forumKind.channel!.link({}, {})).toEqual({ url: '', label: { zh: '论坛', en: 'Forum' } })

    expect(forumKind.policy!.schema.parse({ allowed: [{ id: 'alice', name: 'Alice' }] })).toEqual({ allowed: [{ id: 'alice', name: 'Alice' }] })
    expect(() => forumKind.policy!.schema.parse({ allowed: [{ id: 'bad id' }] })).toThrow()
    expect(() => forumKind.policy!.schema.parse({ allowed: [{ id: 'alice' }, { id: 'ALICE' }] })).toThrow(/Duplicate/)
    expect(() => forumKind.policy!.schema.parse({ bots: [{ id: 'bot' }, { id: 'BOT' }] })).toThrow(/Duplicate/)
    expect(forumKind.policy!.explicit).toEqual({ zh: '名单里的人发帖或回复时 @ 智能体的账号。', en: "Someone on the list mentions the agent's account in a post or a reply." })
    expect(forumKind.policy!.unnamed).toEqual({ person: { zh: '论坛用户', en: 'Forum user' }, bot: { zh: '论坛机器人', en: 'Forum bot' } })
    expect(forumKind.policy!.rows!(config)).toEqual([
      { id: 'bugs', label: 'bugs', note: { zh: '全部帖子', en: 'All posts' },
        cells: { listedUnaddressed: true, unlistedAddressed: true, unlistedUnaddressed: true } },
      { id: 'ideas', label: 'ideas', note: { zh: '仅 @', en: '@ only' },
        cells: { listedUnaddressed: false, unlistedAddressed: true, unlistedUnaddressed: false } },
    ])
    expect(forumKind.policy!.rows!({})).toEqual([])

    const environment = forumKind.environment!
    expect(environment.variables.map(variable => variable.key)).toEqual([
      'DSH_SUPERAGENT_FORUM_URL', 'DSH_SUPERAGENT_FORUM_BOARD', 'DSH_SUPERAGENT_FORUM_POST',
    ])
    expect(environment.variables.some(variable => /token/i.test(variable.key))).toBe(false)
    const forumTrigger = postTrigger(postFixture(), meFixture, 'http://forum.test')
    expect(environment.values({ deployment: testDeployment(), config, trigger: forumTrigger })).toEqual({
      DSH_SUPERAGENT_FORUM_URL: config.url, DSH_SUPERAGENT_FORUM_BOARD: 'bugs', DSH_SUPERAGENT_FORUM_POST: '3',
    })
    const otherTrigger: Trigger = { ...forumTrigger, source: 'github', meta: { number: 3 } }
    expect(environment.values({ deployment: testDeployment(), config, trigger: otherTrigger })).toEqual({
      DSH_SUPERAGENT_FORUM_URL: config.url, DSH_SUPERAGENT_FORUM_BOARD: '', DSH_SUPERAGENT_FORUM_POST: '',
    })
    expect(environment.values({ deployment: testDeployment(), config })).toEqual({
      DSH_SUPERAGENT_FORUM_URL: config.url, DSH_SUPERAGENT_FORUM_BOARD: '', DSH_SUPERAGENT_FORUM_POST: '',
    })
    expect(forumKind.find!('http://forum.test/boards/bugs/posts/9')).toEqual({ threads: ['forum:bugs:9'], terms: [] })
    expect(forumKind.find!('nothing')).toEqual({ threads: [], terms: [] })

    expect(forumKind.workspace!.root({ config, stateDir: '/srv/state' })).toBe('/srv/state/forum')
    expect(forumKind.workspace!.prepare({ config, stateDir: '/srv/state' })).toBe('')
  })

  it('reports paused and failed polling health and registers its kind through the plugin entry', async () => {
    const run = async (config: Record<string, unknown>, options: HostOptions) => {
      const h = makeHost(config, { ...options, register: false })
      const disposers: (() => unknown)[] = []
      applyForum({ orchestrator: h.value, effect: (effect: () => () => unknown) => { disposers.push(effect()) } } as never)
      await vi.waitFor(() => expect(h.health.forum).toBeDefined())
      // Wait for the asynchronous watch loop to report its state, not just the registry's initial entry.
      await vi.waitFor(() => expect(h.health.forum?.state).not.toBe('starting'))
      const registered = h.sources.kind('forum')
      const health = { ...h.health }
      for (const dispose of disposers) await dispose()
      return { ...h, registered, health }
    }

    const pending = await run({}, { configured: () => false })
    expect(pending.registered).toBe(forumKind)
    expect(pending.health.forum).toMatchObject({ state: 'paused', code: 'setupPending' })
    expect(pending.sources.kind('forum')).toBeUndefined()
    expect(pending.healthBoard.all.forum).toBeUndefined()

    const unset = await run({}, { configured: () => true })
    expect(unset.health.forum).toMatchObject({ state: 'paused', code: 'forumUnset' })

    const off = await run({ url: 'http://127.0.0.1:1', token: 'agent-token-123', boards: [], pollSeconds: 10 }, { enabled: false })
    expect(off.health.forum).toMatchObject({ state: 'paused', code: 'sourceOff' })

    const failing = await run({ url: 'http://127.0.0.1:1', token: 'agent-token-123', boards: [], pollSeconds: 10, failuresBeforeError: 1 },
      { configured: () => true })
    expect(failing.health.forum).toMatchObject({ state: 'error', code: 'pollFailures', values: { count: '1' } })
    expect(failing.health.forum!.detail).toContain('fetch failed')

    const error = new Error('down')
    expect(pollFailure(1, 2, error)).toBeUndefined()
    expect(pollFailure(2, 2, error)).toEqual({
      state: 'error', code: 'pollFailures', detail: '2 consecutive failed polls; last: Error: down',
      values: { count: '2', error: 'Error: down' },
    })
  })
})

describe('forum polling', () => {
  it('delivers notifications, observed board events and own-skip rules once the baseline is set', async () => {
    const world = await forumWorld()
    const h = makeHost({ url: world.server.url, token: world.agent.token,
      boards: [{ id: 'bugs', listen: 'all' }, { id: 'general', listen: 'mentions' }], pollSeconds: 10, failuresBeforeError: 2 })

    const oldBugs = world.store.createPost(world.alice.user.id, 'bugs', { title: 'Old bugs', body: 'before start' })
    world.store.createPost(world.alice.user.id, 'general', { title: 'Old general', body: 'before start' })
    await new Promise(resolve => setTimeout(resolve, 10))
    await pollRound(h.ctx)
    expect(h.receive).not.toHaveBeenCalled()
    expect(h.ctx.state.get(KV.forum.stream('bugs'))).toBe(world.store.listEvents('bugs', { tail: true }).latest)
    expect(h.ctx.state.get(KV.forum.since)).toEqual(expect.any(String))
    expect(h.health.forum).toMatchObject({ state: 'ready' })
    expect(h.health.forum!.detail).toContain('1 observed boards')

    const mention = world.store.createPost(world.alice.user.id, 'bugs', { title: 'Need @agent', body: 'please', labels: ['bug'] })
    const plain = world.store.createPost(world.alice.user.id, 'bugs', { title: 'Plain', body: 'no mention' })
    const ping = world.store.createPost(world.alice.user.id, 'general', { title: 'Ping', body: '@agent hello' })
    const chatter = world.store.createPost(world.alice.user.id, 'general', { title: 'Chatter', body: 'nothing' })
    world.store.createPost(world.alice.user.id, 'secret', { title: 'Secret', body: '@agent hidden' })
    const threadPost = world.store.createPost(world.alice.user.id, 'bugs', { title: 'Thread post', body: 'discuss' })
    world.store.createPost(world.agent.user.id, 'bugs', { title: 'Agent own', body: 'self post' })
    expect(oldBugs.number).toBe(1)
    expect(mention.number).toBe(2)

    await pollRound(h.ctx)
    const first = new Map(h.receive.mock.calls.map(([trigger]) => [trigger.meta.title, trigger]))
    expect([...first.keys()].sort()).toEqual(['Need @agent', 'Ping', 'Plain', 'Thread post'])
    expect(first.get('Need @agent')).toMatchObject({ addressed: 'mention', human: true,
      threads: [{ source: SOURCE, id: 'bugs:2' }], meta: { board: 'bugs', number: 2, kind: 'post' } })
    expect(first.get('Ping')).toMatchObject({ addressed: 'mention', meta: { board: 'general', number: 2, kind: 'post' } })
    expect(first.get('Plain')).not.toHaveProperty('addressed')
    expect(first.get('Thread post')).not.toHaveProperty('addressed')
    expect(first.get('Need @agent')!.url).toBe(`${world.server.url}/boards/bugs/posts/2`)
    const mentionThread = h.store.threads.get('forum:bugs:2')!
    expect(mentionThread.meta).toMatchObject({ board: 'bugs', number: 2, postId: mention.id, title: 'Need @agent', state: 'open', labels: ['bug'],
      url: `${world.server.url}/boards/bugs/posts/2`, label: '#2 Need @agent',
      facts: { board: { value: 'bugs' }, state: { value: 'open' }, labels: { value: 'bug' } } })
    expect(h.store.threads.get('forum:bugs:3')?.meta).toMatchObject({ title: 'Plain' })
    expect(h.ctx.state.get(KV.forum.stream('bugs'))).toBe(world.store.listEvents('bugs', { tail: true }).latest)
    expect(h.receive.mock.calls.some(([trigger]) => trigger.meta.title === 'Chatter' || trigger.meta.title === 'Secret' || trigger.meta.title === 'Agent own')).toBe(false)
    expect(chatter.number).toBe(3)

    // Replies on the observed board: own replies are skipped and bot replies arrive as non-human.
    h.receive.mockClear()
    h.results.splice(0)
    const reply = world.store.createReply(world.alice.user.id, 'bugs', 2, { body: 'reply to mention' })
    const ownReply = world.store.createReply(world.agent.user.id, 'bugs', 2, { body: 'agent reply' })
    const botReply = world.store.createReply(world.bot.user.id, 'bugs', 2, { body: 'bot check' })
    const second = world.store.createReply(world.alice.user.id, 'bugs', 2, { body: 'second' })
    await pollRound(h.ctx)

    // Overlapping notification reads re-send the earlier post Triggers; Engine deduplicates them, so inspect replies only.
    const replyTriggers = h.receive.mock.calls.map(([trigger]) => trigger).filter(trigger => trigger.meta.kind === 'reply')
    expect(replyTriggers.map(trigger => trigger.text).sort()).toEqual(['bot check', 'reply to mention', 'second'])
    const original = replyTriggers.find(trigger => trigger.text === 'reply to mention')!
    expect(original).toMatchObject({ human: true, meta: { kind: 'reply', replyId: reply.reply.id, replyTo: null },
      threads: [{ source: SOURCE, id: 'bugs:2' }] })
    expect(original.url).toBe(`${world.server.url}/boards/bugs/posts/2#reply-${reply.reply.id}`)
    expect(replyTriggers.find(trigger => trigger.text === 'bot check')).toMatchObject({ human: false, meta: { replyId: botReply.reply.id } })
    expect(replyTriggers.some(trigger => trigger.text === 'agent reply')).toBe(false)
    expect(replyTriggers.some(trigger => trigger.meta.replyId === ownReply.reply.id)).toBe(false)
    expect(replyTriggers.find(trigger => trigger.text === 'second')!.meta.replyId).toBe(second.reply.id)
    expect(h.store.threads.get('forum:bugs:2')?.meta).toMatchObject({ title: 'Need @agent', state: 'open' })

    // Edits produce new reply Trigger IDs; post.updated only refreshes the Thread description.
    h.receive.mockClear()
    h.results.splice(0)
    const editedReply = world.store.updateReply(world.alice.user.id, 'bugs', 2, reply.reply.id, { body: 'reply edited' })
    world.store.updatePost(world.alice.user.id, 'bugs', 2, { title: 'Need @agent now' })
    await pollRound(h.ctx)

    const editedTriggers = h.receive.mock.calls.map(([trigger]) => trigger).filter(trigger => trigger.meta.kind === 'reply')
    expect(editedTriggers.map(trigger => trigger.text)).toEqual(['reply edited'])
    const edited = editedTriggers[0]!
    expect(edited).toMatchObject({ id: key('forum-reply', 'bugs', '2', String(reply.reply.id), editedReply.updated_at),
      human: true, meta: { kind: 'reply', replyId: reply.reply.id, replyTo: null }, threads: [{ source: SOURCE, id: 'bugs:2' }] })
    expect(edited.id).not.toBe(original.id)
    expect(h.store.threads.get('forum:bugs:2')?.meta).toMatchObject({ title: 'Need @agent now', state: 'open',
      facts: { state: { value: 'open' } } })
  })

  it('polls replies of subscribed Threads since their last cursor and ignores boards no longer configured', async () => {
    const world = await forumWorld()
    const h = makeHost({ url: world.server.url, token: world.agent.token,
      boards: [{ id: 'general', listen: 'mentions' }], pollSeconds: 10, failuresBeforeError: 2 })
    const post = world.store.createPost(world.alice.user.id, 'general', { title: 'Watching', body: 'first' })
    const old = '2020-01-01T00:00:00.000Z'
    h.store.threads.save({ key: 'forum:general:1', ref: { source: SOURCE, id: 'general:1' }, createdAt: old, lastAt: new Date().toISOString(),
      subscriptions: ['ticket'], correlated: [], pending: [], meta: {} })
    world.store.createBoard({ slug: 'hidden', name: 'Hidden' })
    const hiddenPost = world.store.createPost(world.alice.user.id, 'hidden', { title: 'Hidden', body: 'none' })
    world.store.createReply(world.alice.user.id, 'hidden', hiddenPost.number, { body: 'hidden reply' })
    h.store.threads.save({ key: 'forum:hidden:1', ref: { source: SOURCE, id: 'hidden:1' }, createdAt: old, lastAt: new Date().toISOString(),
      subscriptions: ['ticket'], correlated: [], pending: [], meta: {} })

    const parent = world.store.createReply(world.alice.user.id, 'general', 1, { body: 'one' })
    const mine = world.store.createReply(world.agent.user.id, 'general', 1, { body: 'agent reply' })
    const child = world.store.createReply(world.alice.user.id, 'general', 1, { body: 'two', reply_to: parent.reply.id })
    await pollRound(h.ctx)

    expect(h.receive.mock.calls.map(([trigger]) => trigger.text)).toEqual(['one', 'two'])
    const triggers = h.receive.mock.calls.map(([trigger]) => trigger)
    expect(triggers[0]).toMatchObject({ human: true, meta: { board: 'general', number: 1, kind: 'reply', replyTo: null },
      threads: [{ source: SOURCE, id: 'general:1' }] })
    expect(triggers[1]).toMatchObject({ meta: { replyId: child.reply.id, replyTo: parent.reply.id } })
    expect(triggers.every(trigger => trigger.meta.replyId !== mine.reply.id)).toBe(true)
    expect(triggers.some(trigger => trigger.meta.board === 'hidden')).toBe(false)
    expect(h.results.map(item => item.result)).toEqual(['stored', 'stored'])
    expect(h.ctx.state.get(KV.forum.cursor('forum:general:1'))).toEqual(expect.any(String))
    expect(h.store.threads.get('forum:general:1')?.meta).toMatchObject({
      board: 'general', number: 1, title: 'Watching', state: 'open', url: `${world.server.url}/boards/general/posts/1`,
      label: '#1 Watching', facts: { board: { value: 'general' }, state: { value: 'open' } },
    })

    // A later reply is picked up on the next round; the overlap re-reads old replies as Engine duplicates.
    h.receive.mockClear()
    h.results.splice(0)
    const later = world.store.createReply(world.alice.user.id, 'general', 1, { body: 'three' })
    await pollRound(h.ctx)
    const byText = new Map(h.results.map(item => [item.trigger.text, item.result]))
    expect(byText.get('three')).toBe('stored')
    expect(byText.get('one')).toBe('duplicate')
    expect(byText.get('two')).toBe('duplicate')
    expect(h.receive.mock.calls.every(([trigger]) => trigger.meta.board === 'general' && trigger.meta.replyId !== later.reply.id || trigger.text === 'three')).toBe(true)
    expect(later.reply.body).toBe('three')
    expect(post.number).toBe(1)

    // A malformed subscribed Thread ref records a poll error on the Thread and fails the round.
    h.store.threads.save({ key: 'forum:broken', ref: { source: SOURCE, id: 'broken' }, createdAt: old, lastAt: new Date().toISOString(),
      subscriptions: ['ticket'], correlated: [], pending: [], meta: {} })
    await expect(pollRound(h.ctx)).rejects.toThrow(/forum reads failed/)
    expect(h.store.threads.get('forum:broken')?.meta.pollError).toContain('invalid board and post number')
  })

  it('reads post and reply context pages, parents, and cursor errors through the registered thread context', async () => {
    const world = await forumWorld()
    const h = makeHost({ url: world.server.url, token: world.bot.token, boards: [{ id: 'bugs', listen: 'all' }] })
    const post = world.store.createPost(world.alice.user.id, 'bugs', { title: 'Context post', body: 'Post body' })
    const parent = world.store.createReply(world.alice.user.id, 'bugs', 1, { body: 'parent reply' })
    const child = world.store.createReply(world.bot.user.id, 'bugs', 1, { body: 'child reply', reply_to: parent.reply.id })
    for (let index = 0; index < 19; index++) world.store.createReply(world.alice.user.id, 'bugs', 1, { body: `filler ${index}` })

    const trigger = replyTrigger(child.reply, post, world.agent.user, world.server.url)
    const context = h.sources.threadContext(trigger)!
    expect(context.messageId).toBe(trigger.url)
    const root = await context.read(h.commands, 'root')
    expect(root).toMatchObject({ status: 'post', body: { status: 'post' } })
    expect(root.messages).toEqual([{ id: forumPostUrl(world.server.url, 'bugs', 1), from: 'alice', at: post.created_at,
      text: 'Context post\n\nPost body', url: forumPostUrl(world.server.url, 'bugs', 1) }])

    const parentPart = await context.read(h.commands, 'parent')
    expect(parentPart).toMatchObject({ status: 'parent', body: { status: 'parent' } })
    expect(parentPart.messages).toEqual([{ id: forumReplyUrl(world.server.url, 'bugs', 1, parent.reply.id), from: 'alice',
      at: parent.reply.created_at, text: 'parent reply', url: forumReplyUrl(world.server.url, 'bugs', 1, parent.reply.id) }])

    const page1 = await context.read(h.commands, 'thread')
    expect(page1.status).toBeUndefined()
    expect(page1.next).toBe('2')
    expect(page1.body).toMatchObject({ status: 'thread', page: 1, per_page: 20, total: 21 })
    expect(page1.messages).toHaveLength(21)
    expect(page1.messages[0]).toMatchObject({ id: forumPostUrl(world.server.url, 'bugs', 1), from: 'alice', text: 'Context post\n\nPost body' })
    expect(page1.messages[1]).toMatchObject({ from: 'alice', text: 'parent reply' })
    expect(page1.messages[2]).toMatchObject({ from: 'bot', text: 'child reply', bot: true,
      reply_to: forumReplyUrl(world.server.url, 'bugs', 1, parent.reply.id), url: forumReplyUrl(world.server.url, 'bugs', 1, child.reply.id) })
    const page2 = await context.read(h.commands, 'thread', '2')
    expect(page2.next).toBeUndefined()
    expect(page2.messages).toHaveLength(1)
    expect(page2.messages[0]).toMatchObject({ text: 'filler 18' })
    await expect(context.read(h.commands, 'thread', '0')).rejects.toThrow(/positive integer/)

    const top = replyTrigger(parent.reply, post, world.agent.user, world.server.url)
    const topContext = h.sources.threadContext(top)!
    expect(await topContext.read(h.commands, 'parent')).toMatchObject({ status: 'no_parent', messages: [], body: { status: 'no_parent' } })
    const missing = replyTrigger({ ...child.reply, reply_to: 9999 }, post, world.agent.user, world.server.url)
    expect(await h.sources.threadContext(missing)!.read(h.commands, 'parent')).toMatchObject({ status: 'no_parent', messages: [] })

    const postPart = await h.sources.threadContext(postTrigger(post, world.agent.user, world.server.url))!.read(h.commands, 'root')
    expect(postPart.messages[0]!.id).toBe(forumPostUrl(world.server.url, 'bugs', 1))
    const broken = { ...trigger, meta: {}, threads: [] }
    await expect(h.sources.threadContext(broken)!.read(h.commands, 'root')).rejects.toThrow(/no board and post number/)
  })

  it('sends idempotent replies through the channel, marks closed or missing targets gone, and throws on refusal', async () => {
    const world = await forumWorld()
    const h = makeHost({ url: world.server.url, token: world.agent.token,
      boards: [{ id: 'bugs', listen: 'all' }] })
    const post = world.store.createPost(world.alice.user.id, 'bugs', { title: 'Channel post', body: 'body' })
    const address = { board: 'bugs', number: String(post.number), url: forumPostUrl(world.server.url, 'bugs', post.number) }
    const channel = { source: SOURCE, thread: 'forum:bugs:1', address }
    const message = { id: 'out-1', channel, text: 'agent reply', kind: 'reply' as const }
    expect(await h.sources.send(message, h.commands)).toBe('sent')
    expect(await h.sources.send(message, h.commands)).toBe('sent')
    expect(world.store.listReplies('bugs', 1).items).toMatchObject([{ body: 'agent reply', author: { login: 'agent' } }])
    expect(world.store.listReplies('bugs', 1).total).toBe(1)
    expect(h.sources.channelAllowed(channel)).toBe(true)
    expect(h.sources.channelAllowed({ source: SOURCE, address: { board: 'secret', number: '1' } })).toBe(false)
    expect(h.sources.link(channel, {})).toEqual({ url: address.url, label: { zh: '论坛 bugs #1', en: 'Forum bugs #1' } })

    world.store.updatePost(world.alice.user.id, 'bugs', 1, { state: 'closed' })
    expect(await h.sources.send({ ...message, id: 'out-2', text: 'too late' }, h.commands)).toBe('gone')
    expect(await h.sources.send({ ...message, id: 'out-3', channel: { ...channel, address: { board: 'bugs', number: '99' } } }, h.commands)).toBe('gone')
    await expect(h.sources.send({ ...message, id: 'out-4', channel: { ...channel, address: { board: 'bugs' } } }, h.commands))
      .rejects.toThrow('Missing forum reply target')
    expect(await sendForum({ commands: h.commands, config: { url: world.server.url, token: world.agent.token } },
      { ...message, id: 'out-5', text: 'direct' })).toBe('gone')

    const refused = makeHost({ url: world.server.url, token: 'wrong-token-123', boards: [{ id: 'bugs', listen: 'all' }] })
    await expect(refused.sources.send(message, refused.commands)).rejects.toBeInstanceOf(ForumRequestError)
    await expect(refused.sources.send(message, refused.commands)).rejects.toMatchObject({ status: 401, code: 'unauthorized' })
  })
})
