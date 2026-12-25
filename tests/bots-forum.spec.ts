/**
 * The Bots module's ForumBotRunner over a real ForumStore answered through a fake forum HTTP API, scripted Bot Session turns,
 * SuperAgent's read-only intake advisory and a pinned clock: advisory-based activation and per-binding skipping, pending-Gate-first
 * ordering, the actor ask/organize round under its idempotency key, Gate continue/escalate/error with fail-closed turns, the
 * max-round skip, owner pause and stop, ambiguous-failure retry, and shutdown and restart behavior. The HTTP API is faked over the
 * real store, so every limit the forum enforces is the real one.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ForumBotRunner, type ForumRunnerDeps } from '../src/bots/forum/runner.ts'
import type { BotResult } from '../src/bots/tools.ts'
import { botSessionId } from '../src/bots/sessions.ts'
import { ForumError } from '../src/forum/errors.ts'
import { ForumStore } from '../src/forum/store.ts'
import type { ForumConnection } from '../src/sources/forum-api.ts'
import type { Health } from '../src/sources/host.ts'
import type { IntakeAdvisory } from '../src/sources/intake.ts'

type TurnResult = BotResult | { kind: 'none' } | { kind: 'cancelled' }
interface Call { method: string; path: string; body?: Record<string, unknown> }
type TurnHook = (signal: AbortSignal) => Promise<TurnResult> | TurnResult

/** SuperAgent's advisory with the forum Source listening to `bugs` and both bound Bot logins in the Forum Policy `bots` list. */
function advisoryOf(forum: Partial<IntakeAdvisory['forum']> = {}): IntakeAdvisory {
  return {
    configured: true, agentLogin: 'superagent', repository: 'acme/widgets',
    github: { enabled: true, configured: true, observesIssues: true, observesComments: true, bots: [] },
    forum: { enabled: true, configured: true, boards: [{ id: 'bugs', listen: 'all' }], bots: ['frontend-newbie', 'gatekeeper'], ...forum },
  }
}

/** A runner over a real forum store, a fake forum HTTP API, scripted Bot Session turns and a pinned clock. */
function runnerFixture(options: { maxRounds?: number; idleSeconds?: number; turnTimeoutMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'forumbot-runner-'))
  let clock = Date.parse('2026-10-01T00:00:00.000Z')
  const store = new ForumStore(join(dir, 'forum.db'), { clock: () => new Date(clock).toISOString() })
  const alice = store.createUser({ login: 'alice', token: 'alice-token-1234' }).user
  store.createUser({ login: 'superagent', token: 'runner-token-12' })
  store.createBoard({ slug: 'bugs', name: 'Bugs' })
  const post = store.createPost(alice.id, 'bugs', { title: 'Crash on start', body: 'It crashes.' })
  const limits = { idle_seconds: options.idleSeconds ?? 1, max_rounds: options.maxRounds ?? 6 }
  const actor = store.createBot(alice.id, { login: 'frontend-newbie', persona: 'You are a curious reviewer.', ...limits })
  const gate = store.createBot(alice.id, { login: 'gatekeeper', persona: 'You judge each round.', ...limits })
  const binding = store.createBinding(alice.id, post.id, { actor_bot_id: actor.id, gate_bot_id: gate.id })
  const addThread = (title: string) => {
    const thread = store.createPost(alice.id, 'bugs', { title, body: '' })
    return store.createBinding(alice.id, thread.id, { actor_bot_id: actor.id, gate_bot_id: gate.id })
  }
  const repliesOf = (number: number) => store.listReplies('bugs', number, { sort: 'created', direction: 'asc', per_page: 100 }).items

  const calls: Call[] = []
  let before: ((call: Call) => void) | undefined
  let lose: ((call: Call) => boolean) | undefined
  let unreachable = false
  const fetch = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(String(input), 'http://forum.test')
    const method = init.method ?? 'GET'
    const body = init.body === undefined ? undefined : JSON.parse(String(init.body)) as Record<string, unknown>
    const call = { method, path: url.pathname, ...body ? { body } : {} }
    calls.push(call)
    if (unreachable) throw new TypeError('fetch failed')
    before?.(call)
    const answer = (status: number, payload: unknown) => new Response(JSON.stringify(payload), { status })
    try {
      const token = ((init.headers ?? {}) as Record<string, string>).authorization?.replace(/^Bearer /, '') ?? ''
      const me = store.findUserByToken(token)
      if (!me) return answer(401, { error: { code: 'unauthorized', message: 'Unknown token' } })
      if (url.pathname === '/api/me') return answer(200, { user: me })
      if (url.pathname.startsWith('/api/runner/')) {
        if (me.login.toLowerCase() !== 'superagent') {
          return answer(403, { error: { code: 'forbidden', message: 'Only the configured runner account may use runner endpoints' } })
        }
        if (url.pathname === '/api/runner/bindings' && method === 'GET') return answer(200, store.runnerBindings())
        const write = /^\/api\/runner\/bindings\/(\d+)\/(actor-replies|gate-decisions)$/.exec(url.pathname)
        if (write && method === 'POST') {
          const id = Number(write[1])
          if (write[2] === 'actor-replies') {
            const result = store.actorReply(id, body as { body: string; idempotency_key: string })
            return answer(result.created ? 201 : 200, result)
          }
          return answer(200, { binding: store.gateDecision(id, body as { round: number; decision: 'continue' }) })
        }
      }
      const thread = /^\/api\/boards\/([^/]+)\/posts\/(\d+)$/.exec(url.pathname)
      if (thread && method === 'GET') return answer(200, { post: store.getPost(decodeURIComponent(thread[1]!), Number(thread[2])) })
      const listed = /^\/api\/boards\/([^/]+)\/posts\/(\d+)\/replies$/.exec(url.pathname)
      if (listed && method === 'GET') {
        const query = url.searchParams
        return answer(200, store.listReplies(decodeURIComponent(listed[1]!), Number(listed[2]), {
          sort: query.get('sort') === 'updated' ? 'updated' : 'created', direction: query.get('direction') === 'desc' ? 'desc' : 'asc',
          page: Number(query.get('page') ?? 1), per_page: Number(query.get('per_page') ?? 20) }))
      }
      return answer(404, { error: { code: 'not_found', message: 'Route not found' } })
    } catch (error) {
      if (error instanceof ForumError) return answer(error.status, { error: { code: error.code, message: error.message } })
      throw error
    } finally {
      // A lost response after the forum already stored the write: the retry must be answered by the idempotency key.
      if (lose?.(call)) throw new TypeError('fetch failed')
    }
  }) as typeof globalThis.fetch
  vi.stubGlobal('fetch', fetch)

  const prompts: { sessionId: string; text: string }[] = []
  const cancelled: string[] = []
  const rounds = new Map<string, number>()
  let actorResult: TurnResult = { kind: 'action', reply: 'A question for @superagent' }
  let gateResult: TurnResult = { kind: 'gate', decision: 'continue', reason: 'progressing' }
  let actorHook: TurnHook | undefined, gateHook: TurnHook | undefined
  const sessions = {
    ensureBot: async (bindingId: string, role: 'actor' | 'gate') => ({ id: botSessionId(bindingId, role) }) as never,
    botRound: (sessionId: string, round: number) => { rounds.set(sessionId, round) },
    runBotTurn: async (sessionId: string, _requestId: string, text: string, signal: AbortSignal) => {
      prompts.push({ sessionId, text })
      const hook = sessionId.endsWith('-actor') ? actorHook : gateHook
      if (hook) return await hook(signal)
      return sessionId.endsWith('-actor') ? actorResult : gateResult
    },
    cancelBot: async (sessionId: string) => { cancelled.push(sessionId) },
    workspace: (bindingId: string) => join(dir, 'workspaces', bindingId),
  } as unknown as ForumRunnerDeps['sessions']

  let lastHealth: Health | undefined
  const health = { get: () => lastHealth, set: (value: Health) => { lastHealth = value }, release: () => {} }
  let connection: ForumConnection | undefined = { url: 'http://forum.test', token: 'runner-token-12' }
  let advisory: IntakeAdvisory | undefined = advisoryOf()
  let closingFlag = false
  let lifetime = new AbortController()
  const build = () => new ForumBotRunner({ sessions, health, lifetime: lifetime.signal, closing: () => closingFlag,
    forum: () => connection, intake: () => advisory,
    ...options.turnTimeoutMs === undefined ? {} : { turnTimeoutMs: options.turnTimeoutMs } })
  const runner = build()

  return {
    runner, store, dir, post, binding, actor, gate, alice, calls, prompts, cancelled, rounds, addThread, repliesOf,
    actorSession: botSessionId(String(binding.id), 'actor'), gateSession: botSessionId(String(binding.id), 'gate'),
    get lifetime() { return lifetime },
    health: () => lastHealth,
    bindingOf: (id = binding.id) => store.getBinding(id),
    tick: () => runner.tick(),
    rebuild: () => { lifetime = new AbortController(); return build() },
    advance: (ms: number) => { clock += ms },
    stop: () => { store.close(); rmSync(dir, { recursive: true, force: true }); vi.unstubAllGlobals() },
    setActorResult: (value: TurnResult) => { actorResult = value },
    setGateResult: (value: TurnResult) => { gateResult = value },
    setActorHook: (value: TurnHook | undefined) => { actorHook = value },
    setGateHook: (value: TurnHook | undefined) => { gateHook = value },
    setForum: (value: ForumConnection | undefined) => { connection = value },
    setAdvisory: (value: IntakeAdvisory | undefined) => { advisory = value },
    setClosing: (value: boolean) => { closingFlag = value },
    setBefore: (value: ((call: Call) => void) | undefined) => { before = value },
    setLose: (value: ((call: Call) => boolean) | undefined) => { lose = value },
    setUnreachable: (value: boolean) => { unreachable = value },
  }
}
/** A turn that ends only when its signal aborts, as a hung Bot Session does. */
const hang: TurnHook = signal => new Promise<TurnResult>(resolve => {
  if (signal.aborted) { resolve({ kind: 'cancelled' }); return }
  signal.addEventListener('abort', () => resolve({ kind: 'cancelled' }), { once: true })
})

describe('ForumBotRunner activation and availability', () => {
  it('stays inactive while the forum surface or SuperAgent intake cannot take a bot reply, and reports the reason', async () => {
    const f = runnerFixture()
    f.setAdvisory(undefined); await f.tick()
    expect(f.health()?.state).toBe('paused'); expect(f.health()?.detail).toMatch(/advisory is absent/)
    expect(f.calls).toEqual([]); expect(f.prompts).toEqual([])
    f.setAdvisory({ ...advisoryOf(), configured: false }); await f.tick()
    expect(f.health()?.detail).toMatch(/waiting for setup/)
    f.setAdvisory(advisoryOf({ enabled: false })); await f.tick()
    expect(f.health()?.detail).toMatch(/disabled or unconfigured/)
    f.setAdvisory(advisoryOf({ configured: false })); await f.tick()
    expect(f.health()?.detail).toMatch(/disabled or unconfigured/)
    f.setAdvisory(advisoryOf()); f.setForum(undefined); await f.tick()
    expect(f.health()?.detail).toMatch(/forum surface is not configured/)
    expect(f.calls).toEqual([]); expect(f.prompts).toEqual([])
    expect(f.repliesOf(f.post.number)).toEqual([]); expect(f.bindingOf().rounds).toBe(0)
    f.stop()
  })

  it('records an unreachable forum and an unauthorized runner account without writing anything', async () => {
    const f = runnerFixture()
    f.advance(60_000)
    f.setUnreachable(true); await f.tick()
    expect(f.health()?.state).toBe('error'); expect(f.health()?.detail).toMatch(/unreachable/)
    expect(f.repliesOf(f.post.number)).toEqual([]); expect(f.bindingOf().rounds).toBe(0)
    f.setUnreachable(false)
    f.setForum({ url: 'http://forum.test', token: 'alice-token-1234' }); await f.tick()
    expect(f.health()?.state).toBe('error'); expect(f.health()?.detail).toMatch(/not authorized/)
    expect(f.repliesOf(f.post.number)).toEqual([]); expect(f.bindingOf().rounds).toBe(0)
    expect(f.prompts).toEqual([])
    f.stop()
  })

  it('skips a binding whose board or Bot logins cannot reach SuperAgent, with no turn and no submission', async () => {
    const f = runnerFixture()
    f.advance(60_000)
    f.setAdvisory(advisoryOf({ bots: ['gatekeeper'] })); await f.tick()
    expect(f.health()?.state).toBe('paused')
    expect(f.health()?.detail).toContain('frontend-newbie')
    expect(f.prompts).toEqual([]); expect(f.repliesOf(f.post.number)).toEqual([])
    expect(f.bindingOf()).toMatchObject({ rounds: 0, state: 'active' })
    f.setAdvisory(advisoryOf({ boards: [] })); await f.tick()
    expect(f.health()?.state).toBe('paused'); expect(f.health()?.detail).toMatch(/does not listen to board bugs/)
    expect(f.prompts).toEqual([]); expect(f.repliesOf(f.post.number)).toEqual([])
    expect(f.bindingOf().rounds).toBe(0)
    f.stop()
  })

  it('skips a thread the forum closed, without a turn', async () => {
    const f = runnerFixture()
    f.advance(60_000)
    f.store.updatePost(f.alice.id, 'bugs', f.post.number, { state: 'closed' })
    await f.tick()
    expect(f.bindingOf().state).toBe('stopped'); expect(f.bindingOf().stop_reason).toBe('thread_closed')
    expect(f.prompts).toEqual([])
    f.stop()
  })
})

describe('ForumBotRunner actor turn', () => {
  it('asks superagent on an idle thread, consumes one round and lets the Gate continue it', async () => {
    const f = runnerFixture()
    f.advance(60_000)
    await f.tick()
    const replies = f.repliesOf(f.post.number)
    expect(replies).toHaveLength(1)
    expect(replies[0]!.author.login).toBe('frontend-newbie'); expect(replies[0]!.author.bot).toBe(true)
    expect(replies[0]!.body).toBe('A question for @superagent')
    expect(f.bindingOf()).toMatchObject({ state: 'active', rounds: 1, gate_judged_rounds: 1, pending_gate_round: null })
    expect(f.rounds.get(f.actorSession)).toBe(1)
    const prompt = f.prompts.find(item => item.sessionId === f.actorSession)!.text
    for (const part of ['You are a curious reviewer.', 'bugs #1 — Crash on start', 'round 1 of at most 6', 'epoch 1',
      'Owner login: alice', 'Superagent login: superagent', join(f.dir, 'workspaces', String(f.binding.id)), 'It crashes.']) {
      expect(prompt).toContain(part)
    }
    expect(f.health()?.state).toBe('ready')
    f.stop()
  })

  it('names the material path of an organizing round in the posted reply', async () => {
    const f = runnerFixture()
    f.advance(60_000)
    f.setActorResult({ kind: 'action', reply: 'Summary of the answers', materialPath: 'materials/round-1.md' })
    await f.tick()
    expect(f.repliesOf(f.post.number)[0]!.body).toBe('Summary of the answers\n\nMaterial: materials/round-1.md')
    f.stop()
  })

  it('posts nothing and consumes no round for a turn that ends without an action, fails, times out or is cancelled', async () => {
    const f = runnerFixture({ turnTimeoutMs: 5 })
    f.advance(60_000)
    f.setActorResult({ kind: 'none' }); await f.tick()
    expect(f.repliesOf(f.post.number)).toEqual([]); expect(f.bindingOf().rounds).toBe(0)
    f.setActorHook(() => { throw new Error('the model call failed') }); await f.tick()
    expect(f.repliesOf(f.post.number)).toEqual([]); expect(f.bindingOf().rounds).toBe(0)
    expect(f.health()?.detail).toContain('actor turn failed')
    f.setActorHook(hang); await f.tick()
    expect(f.repliesOf(f.post.number)).toEqual([]); expect(f.bindingOf().rounds).toBe(0)
    expect(f.health()?.detail).toContain('timed out')
    f.setActorHook(undefined)
    f.setActorResult({ kind: 'cancelled' }); await f.tick()
    expect(f.repliesOf(f.post.number)).toEqual([]); expect(f.bindingOf().rounds).toBe(0)
    f.stop()
  })

  it('changes nothing when the forum rejects the reply as stale', async () => {
    const f = runnerFixture()
    f.advance(60_000)
    // The owner pauses the binding while the actor turn runs, so the write-time check refuses the reply.
    f.setBefore(call => { if (call.path.endsWith('/actor-replies')) f.store.pauseBinding(f.alice.id, f.binding.id) })
    await f.tick()
    expect(f.repliesOf(f.post.number)).toEqual([])
    expect(f.bindingOf()).toMatchObject({ state: 'paused', pause_reason: 'user', rounds: 0 })
    expect(f.health()?.state).toBe('error'); expect(f.health()?.detail).toMatch(/actor reply not recorded/)
    f.stop()
  })

  it('retries an ambiguous actor reply failure under the same key and records one reply and one round', async () => {
    const f = runnerFixture()
    f.advance(60_000)
    let lost = false
    f.setLose(call => { if (call.path.endsWith('/actor-replies') && !lost) { lost = true; return true } return false })
    await f.tick()
    const posts = f.calls.filter(call => call.path.endsWith('/actor-replies'))
    expect(posts).toHaveLength(2)
    expect(posts[0]!.body!.idempotency_key).toBe(`actor:${f.binding.id}:epoch:1:round:1`)
    expect(posts[1]!.body!.idempotency_key).toBe(posts[0]!.body!.idempotency_key)
    expect(f.repliesOf(f.post.number).filter(reply => reply.author.login === 'frontend-newbie')).toHaveLength(1)
    expect(f.bindingOf()).toMatchObject({ rounds: 1, gate_judged_rounds: 1 })
    f.stop()
  })

  it('posts the new epoch round of a resumed binding instead of replaying the pre-pause reply', async () => {
    const f = runnerFixture({ maxRounds: 1 })
    f.advance(60_000)
    await f.tick()
    expect(f.bindingOf()).toMatchObject({ state: 'paused', pause_reason: 'max_rounds', epoch: 1, rounds: 1 })
    f.store.resumeBinding(f.alice.id, f.binding.id)
    f.advance(60_000)
    f.setActorResult({ kind: 'action', reply: 'A second question for @superagent' })
    await f.tick()
    const actorReplies = f.repliesOf(f.post.number).filter(reply => reply.author.login === 'frontend-newbie')
    expect(actorReplies.map(reply => reply.body)).toEqual(['A question for @superagent', 'A second question for @superagent'])
    expect(f.bindingOf()).toMatchObject({ epoch: 2, rounds: 1, state: 'paused', pause_reason: 'max_rounds' })
    const keys = f.calls.filter(call => call.path.endsWith('/actor-replies')).map(call => call.body!.idempotency_key)
    expect(keys).toEqual([`actor:${f.binding.id}:epoch:1:round:1`, `actor:${f.binding.id}:epoch:2:round:1`])
    f.stop()
  })
})

describe('ForumBotRunner cycle ordering and Gate turn', () => {
  it('judges a pending Gate binding before any due actor binding', async () => {
    const f = runnerFixture()
    const other = f.addThread('Second thread')
    f.advance(60_000)
    f.store.actorReply(f.binding.id, { body: 'An earlier actor reply', idempotency_key: `actor:${f.binding.id}:epoch:1:round:1` })
    expect(f.bindingOf().pending_gate_round).toBe(1)
    await f.tick()
    expect(f.prompts[0]!.sessionId).toBe(f.gateSession)
    expect(f.prompts.some(item => item.sessionId === botSessionId(String(other.id), 'actor'))).toBe(true)
    expect(f.bindingOf().pending_gate_round).toBeNull()
    f.stop()
  })

  it('records continue, escalate and error decisions, and fails closed on a turn without one', async () => {
    const cont = runnerFixture(); cont.advance(60_000); await cont.tick()
    expect(cont.bindingOf()).toMatchObject({ state: 'active', gate_judged_rounds: 1 }); cont.stop()

    const esc = runnerFixture(); esc.advance(60_000)
    esc.setGateResult({ kind: 'gate', decision: 'escalate', reason: 'The owner must decide' }); await esc.tick()
    expect(esc.bindingOf()).toMatchObject({ state: 'paused', pause_reason: 'gate_escalation' })
    const escalated = esc.repliesOf(esc.post.number).find(reply => reply.author.login === 'gatekeeper')!
    expect(escalated.body).toContain('@alice'); expect(escalated.body).toContain('The owner must decide')
    esc.stop()

    const err = runnerFixture(); err.advance(60_000)
    err.setGateResult({ kind: 'gate', decision: 'error', reason: 'cannot judge' }); await err.tick()
    expect(err.bindingOf()).toMatchObject({ state: 'paused', pause_reason: 'gate_error' }); err.stop()

    const none = runnerFixture(); none.advance(60_000)
    none.setGateResult({ kind: 'none' }); await none.tick()
    expect(none.bindingOf()).toMatchObject({ state: 'paused', pause_reason: 'gate_error' })
    expect(none.repliesOf(none.post.number).some(reply => reply.author.login === 'gatekeeper')).toBe(true)
    none.stop()
  })

  it('fails closed when the Gate turn fails or times out', async () => {
    const failed = runnerFixture(); failed.advance(60_000)
    failed.setGateHook(() => { throw new Error('the Gate model call failed') }); await failed.tick()
    expect(failed.bindingOf()).toMatchObject({ state: 'paused', pause_reason: 'gate_error' }); failed.stop()

    const timedOut = runnerFixture({ turnTimeoutMs: 5 }); timedOut.advance(60_000)
    timedOut.setGateHook(hang); await timedOut.tick()
    expect(timedOut.bindingOf()).toMatchObject({ state: 'paused', pause_reason: 'gate_error' })
    expect(timedOut.cancelled).toContain(timedOut.gateSession)
    timedOut.stop()
  })

  it('does not judge a binding the forum paused at its round limit', async () => {
    const f = runnerFixture({ maxRounds: 1 })
    f.advance(60_000)
    await f.tick()
    expect(f.bindingOf()).toMatchObject({ state: 'paused', pause_reason: 'max_rounds', pending_gate_round: null })
    expect(f.prompts.some(item => item.sessionId === f.gateSession)).toBe(false)
    expect(f.calls.some(call => call.path.endsWith('/gate-decisions'))).toBe(false)
    // The forum posted the owner escalation itself, under the Gate Bot's account.
    const escalation = f.repliesOf(f.post.number).find(reply => reply.author.login === 'gatekeeper')!
    expect(escalation.body).toContain('@alice'); expect(escalation.body).toContain('round limit')
    f.stop()
  })

  it('carries the persona, budget and pending actor round in the Gate prompt', async () => {
    const f = runnerFixture()
    f.advance(60_000)
    await f.tick()
    const prompt = f.prompts.find(item => item.sessionId === f.gateSession)!.text
    for (const part of ['You judge each round.', 'round 1 of at most 6', 'Pending actor round 1', 'A question for @superagent',
      'bot_gate_decision', 'continue', 'escalate', 'error']) {
      expect(prompt).toContain(part)
    }
    f.stop()
  })

  it('never resumes a paused or stopped binding', async () => {
    const f = runnerFixture()
    f.advance(60_000)
    f.store.pauseBinding(f.alice.id, f.binding.id)
    await f.tick()
    expect(f.bindingOf().state).toBe('paused'); expect(f.prompts).toEqual([])
    f.store.stopBinding(f.alice.id, f.binding.id)
    await f.tick()
    expect(f.bindingOf()).toMatchObject({ state: 'stopped', stop_reason: 'owner' }); expect(f.prompts).toEqual([])
    expect(f.repliesOf(f.post.number)).toEqual([])
    f.stop()
  })
})

describe('ForumBotRunner lifecycle', () => {
  it('stops scheduling and cancels every Bot Session it started', async () => {
    const f = runnerFixture()
    f.advance(60_000)
    await f.tick()
    await f.runner.stop()
    expect(f.cancelled).toContain(f.actorSession); expect(f.cancelled).toContain(f.gateSession)
    f.stop()
  })

  it('leaves no partial reply when a shutdown cancels a running turn', async () => {
    const f = runnerFixture()
    f.advance(60_000)
    f.setActorHook(hang)
    const tick = f.tick()
    await vi.waitFor(() => expect(f.prompts).toHaveLength(1))
    f.lifetime.abort()
    await tick
    expect(f.repliesOf(f.post.number)).toEqual([]); expect(f.bindingOf().rounds).toBe(0)
    f.stop()
  })

  it('judges a pending Gate first after a restart', async () => {
    const f = runnerFixture()
    f.advance(60_000)
    f.setGateHook(hang)
    const tick = f.tick()
    await vi.waitFor(() => expect(f.prompts.some(item => item.sessionId === f.gateSession)).toBe(true))
    f.lifetime.abort()
    await tick
    expect(f.bindingOf()).toMatchObject({ state: 'active', rounds: 1, pending_gate_round: 1 })
    f.prompts.length = 0
    f.setGateHook(undefined)
    await f.rebuild().tick()
    expect(f.prompts[0]!.sessionId).toBe(f.gateSession)
    expect(f.bindingOf().pending_gate_round).toBeNull()
    expect(f.repliesOf(f.post.number).filter(reply => reply.author.login === 'frontend-newbie')).toHaveLength(1)
    f.stop()
  })
})
