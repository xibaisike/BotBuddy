/**
 * End-to-end forum persona-bot flow over a real forum HTTP server and store, CLI-created Bot definitions and thread bindings,
 * and scripted Bot Session turns that submit through the real bot tools: an idle thread's actor question mentioning superagent,
 * an answer organized into material in the binding's own workspace, Gate continue and escalate with their owner notifications,
 * the max-round pause, owner pause, resume and stop, a closed thread, an ambiguous reply retried under its key, a shutdown
 * during a turn, a restart with a pending Gate, and an unauthorized runner account. Every limit is the forum's own.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { z } from 'zod'
import { ForumBotRunner, type ForumRunnerDeps } from '../src/bots/forum/runner.ts'
import { registerBotTools, type BotResult } from '../src/bots/tools.ts'
import { botSessionId } from '../src/bots/sessions.ts'
import type { RegisterTool } from '../src/app/tools/tool.ts'
import { ForumStore } from '../src/forum/store.ts'
import { startForumServer } from '../src/forum/server.ts'
import { main } from '../src/forum/cli.ts'
import type { ForumBinding, ForumBot, ForumConnection } from '../src/sources/forum-api.ts'
import type { Health } from '../src/sources/host.ts'
import type { IntakeAdvisory } from '../src/sources/intake.ts'

type Planned = { reply: string; material?: { filename: string; content: string } }
  | { decision: 'continue' | 'escalate' | 'error'; reason: string } | 'none' | 'hang'
interface Turn { role: 'actor' | 'gate'; sessionId: string; prompt: string; round: number; signal: AbortSignal }
interface Call { method: string; path: string; body?: Record<string, unknown> }

const fixtures: { stop: () => Promise<void> }[] = []
afterEach(async () => { for (const fixture of fixtures.splice(0)) await fixture.stop() })

/** SuperAgent's read-only advisory with the forum Source listening to `bugs` and both bound Bot logins in the Forum Policy `bots` list. */
function advisoryOf(forum: Partial<IntakeAdvisory['forum']> = {}): IntakeAdvisory {
  return {
    configured: true, agentLogin: 'agent', repository: 'acme/widgets',
    github: { enabled: true, configured: true, observesIssues: true, observesComments: true, bots: [] },
    forum: { enabled: true, configured: true, boards: [{ id: 'bugs', listen: 'all' }], bots: ['frontend-newbie', 'gatekeeper'], ...forum },
  }
}

/** A real forum server on a pinned clock, CLI-created Bots and bindings, and a runner whose Bot Sessions submit through the real bot tools. */
async function fixture(options: { maxRounds?: number; idleSeconds?: number; turnTimeoutMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'forumbot-e2e-'))
  const db = join(dir, 'forum.db')
  let clock = Date.now()
  const store = new ForumStore(db, { clock: () => new Date(clock).toISOString() })
  const cli = async (...argv: string[]): Promise<unknown> => {
    const out: string[] = [], err: string[] = []
    const code = await main([...argv, '--db', db], { stdout: text => out.push(text), stderr: text => err.push(text) })
    if (code !== 0) throw new Error(`The forum CLI refused ${argv.join(' ')}: ${err[0] ?? ''}`)
    return JSON.parse(out.join('\n'))
  }
  await cli('user', 'add', 'alice', '--name', 'Alice', '--token', 'alice-token-1234')
  await cli('user', 'add', 'agent', '--name', 'Agent', '--token', 'runner-token-12')
  await cli('board', 'add', 'bugs', 'Bugs')
  const server = await startForumServer({ store, runner: 'agent' })
  const alice = store.findUserByLogin('alice')!
  const agent = store.findUserByLogin('agent')!
  const post = store.createPost(alice.id, 'bugs', { title: 'Crash on start', body: 'It crashes.' })
  const limits = ['--idle-seconds', String(options.idleSeconds ?? 60), '--max-rounds', String(options.maxRounds ?? 3)]
  const actor = (await cli('bot', 'add', 'frontend-newbie', '--persona', 'You are a curious reviewer.', '--token', 'alice-token-1234', ...limits) as { bot: ForumBot }).bot
  const gate = (await cli('bot', 'add', 'gatekeeper', '--persona', 'You judge each round.', '--token', 'alice-token-1234', ...limits) as { bot: ForumBot }).bot
  const bind = async (postId: number): Promise<ForumBinding> =>
    (await cli('bind', 'add', String(postId), '--actor', String(actor.id), '--gate', String(gate.id), '--token', 'alice-token-1234') as { binding: ForumBinding }).binding
  const binding = await bind(post.id)
  const addThread = async (title: string, overrides: string[] = []) => {
    const thread = store.createPost(alice.id, 'bugs', { title, body: '' })
    const bound = (await cli('bind', 'add', String(thread.id), '--actor', String(actor.id), '--gate', String(gate.id),
      '--token', 'alice-token-1234', ...overrides) as { binding: ForumBinding }).binding
    return { post: thread, binding: bound }
  }

  const calls: Call[] = []
  let lose: ((call: Call) => boolean) | undefined
  const real = globalThis.fetch
  vi.stubGlobal('fetch', (async (input: unknown, init: RequestInit = {}) => {
    const call: Call = { method: init.method ?? 'GET', path: new URL(String(input)).pathname,
      ...init.body === undefined ? {} : { body: JSON.parse(String(init.body)) as Record<string, unknown> } }
    calls.push(call)
    const response = await real(input as string, init)
    // A lost response after the forum already stored the write: only the idempotency key can keep the retry from doubling it.
    if (lose?.(call)) throw new TypeError('fetch failed')
    return response
  }) as typeof globalThis.fetch)

  const turns: Turn[] = []
  const cancelled: string[] = []
  const rounds = new Map<string, number>()
  const workspaces = new Map<string, string>()
  let script: (turn: Turn) => Planned = () => 'none'
  const workspace = (bindingId: string) => join(dir, 'workspaces', bindingId)
  const sessions = {
    ensureBot: async (bindingId: string, role: 'actor' | 'gate') => {
      const id = botSessionId(bindingId, role)
      workspaces.set(id, workspace(bindingId))
      return { id } as never
    },
    botRound: (sessionId: string, round: number) => { rounds.set(sessionId, round) },
    runBotTurn: async (sessionId: string, _requestId: string, text: string, signal: AbortSignal) => {
      const role = sessionId.endsWith('-actor') ? 'actor' as const : 'gate' as const
      const turn: Turn = { role, sessionId, prompt: text, round: rounds.get(sessionId) ?? 0, signal }
      turns.push(turn)
      const planned = script(turn)
      if (planned === 'hang') {
        return await new Promise<{ kind: 'cancelled' }>(resolve => {
          if (signal.aborted) { resolve({ kind: 'cancelled' }); return }
          signal.addEventListener('abort', () => resolve({ kind: 'cancelled' }), { once: true })
        })
      }
      if (planned === 'none') return { kind: 'none' as const }
      // A Bot Session ends its turn by calling its structured tool once; here the script stands in for the model.
      const tools = new Map<string, { schema: z.ZodType; execute: (args: unknown, signal: AbortSignal) => Promise<unknown> }>()
      const register = ((name: string, _description: string, schema: z.ZodType, execute: (args: unknown, signal: AbortSignal) => Promise<unknown>) => {
        tools.set(name, { schema, execute })
      }) as unknown as RegisterTool
      let submitted: BotResult | undefined
      registerBotTools(register, { role, workspace: workspaces.get(sessionId) ?? dir, round: turn.round, submit: result => { submitted = result } })
      const tool = tools.get(role === 'actor' ? 'bot_action' : 'bot_gate_decision')!
      await tool.execute(tool.schema.parse(planned), signal)
      return submitted ?? { kind: 'none' as const }
    },
    cancelBot: async (sessionId: string) => { cancelled.push(sessionId) },
    workspace,
  } as unknown as ForumRunnerDeps['sessions']

  let lastHealth: Health | undefined
  const health = { get: () => lastHealth, set: (value: Health) => { lastHealth = value }, release: () => {} }
  let connection: ForumConnection | undefined = { url: server.url, token: 'runner-token-12' }
  let advisory: IntakeAdvisory | undefined = advisoryOf()
  let closingFlag = false
  let lifetime = new AbortController()
  const build = () => new ForumBotRunner({ sessions, health, lifetime: lifetime.signal, closing: () => closingFlag,
    forum: () => connection, intake: () => advisory, ...options.turnTimeoutMs === undefined ? {} : { turnTimeoutMs: options.turnTimeoutMs } })
  let runner = build()

  const fixture = {
    dir, store, server, post, actor, gate, alice, agent, binding, calls, turns, cancelled,
    get runner() { return runner },
    health: () => lastHealth,
    tick: () => runner.tick(),
    rebuild: () => { closingFlag = false; lifetime = new AbortController(); runner = build(); return runner },
    shutdown: async () => { closingFlag = true; lifetime.abort(); await runner.stop() },
    advance: (ms: number) => { clock += ms },
    replies: (number = post.number) => store.listReplies('bugs', number, { sort: 'created', direction: 'asc', per_page: 100 }).items,
    events: () => store.listEvents('bugs', {}).items,
    notifications: (userId: number) => store.listNotifications(userId, {}).items,
    bindingOf: (id = binding.id) => store.getBinding(id),
    snapshots: () => store.runnerBindings(),
    materials: (id = binding.id) => {
      const path = join(dir, 'workspaces', String(id), 'materials')
      return existsSync(path) ? readdirSync(path).sort() : []
    },
    material: (name: string, id = binding.id) => readFileSync(join(dir, 'workspaces', String(id), 'materials', name), 'utf8'),
    setScript: (value: (turn: Turn) => Planned) => { script = value },
    setForum: (value: ForumConnection | undefined) => { connection = value },
    setAdvisory: (value: IntakeAdvisory | undefined) => { advisory = value },
    setLose: (value: ((call: Call) => boolean) | undefined) => { lose = value },
    cli,
    addThread,
    async stop() {
      closingFlag = true
      lifetime.abort()
      await runner.stop().catch(() => {})
      await server.close()
      store.close()
      rmSync(dir, { recursive: true, force: true })
      vi.unstubAllGlobals()
    },
  }
  fixtures.push(fixture)
  return fixture
}

const ask = (reply: string): Planned => ({ reply })
const judge = (decision: 'continue' | 'escalate' | 'error', reason: string): Planned => ({ decision, reason })
const gateCalls = (calls: Call[], id: number): Call[] => calls.filter(call => call.path === `/api/runner/bindings/${id}/gate-decisions`)
const actorCalls = (calls: Call[], id: number): Call[] => calls.filter(call => call.path === `/api/runner/bindings/${id}/actor-replies`)

describe('forum persona-bot end to end', () => {
  it('asks superagent on an idle thread, consumes one round and lets the Gate continue it', async () => {
    const f = await fixture()
    f.setScript(turn => turn.role === 'actor' ? ask('Hi @agent, which browser shows the crash?') : judge('continue', 'The question is still open.'))
    await f.tick()
    expect(f.replies()).toEqual([])
    expect(f.bindingOf()).toMatchObject({ state: 'active', rounds: 0, pending_gate_round: null })

    f.advance(61_000)
    await f.tick()
    const replies = f.replies()
    expect(replies).toHaveLength(1)
    expect(replies[0]).toMatchObject({ author: { login: 'frontend-newbie', bot: true }, body: 'Hi @agent, which browser shows the crash?' })
    expect(f.bindingOf()).toMatchObject({ state: 'active', rounds: 1, gate_judged_rounds: 1, pending_gate_round: null })
    expect(f.snapshots()).toMatchObject({ pendingGate: [], due: [] })
    // The reply is an ordinary forum reply: an event, and a mention notification for the agent's account.
    expect(f.events().filter(event => event.type === 'reply.created')).toHaveLength(1)
    expect(f.notifications(f.agent.id).map(item => item.reason)).toEqual(['mention'])
    // The turn carried the persona, the thread and the budget the forum set.
    expect(f.turns.map(turn => turn.role)).toEqual(['actor', 'gate'])
    expect(f.turns[0]!.prompt).toContain('Persona: You are a curious reviewer.')
    expect(f.turns[0]!.prompt).toContain('round 1 of at most 3')
    expect(f.turns[1]!.prompt).toContain('Pending actor round 1 to judge')
    expect(f.health()).toMatchObject({ state: 'ready' })

    // Nothing more until the thread is idle again.
    await f.tick()
    expect(f.replies()).toHaveLength(1)
    expect(f.bindingOf().rounds).toBe(1)
  })

  it('organizes an answer into material and names its path, each binding in its own workspace', async () => {
    const f = await fixture()
    f.setScript(turn => turn.role === 'actor'
      ? { reply: `Summary for round ${turn.round}.`, material: { filename: `notes-${turn.sessionId}.md`, content: `# Findings\n\nFrom ${turn.sessionId}.` } }
      : judge('continue', 'Progressing.'))
    f.advance(61_000)
    await f.tick()
    expect(f.replies()).toHaveLength(1)

    // Superagent answers the first thread and a second thread is bound; both are idle again and each actor organizes what it has.
    const other = await f.addThread('Crash on save')
    f.store.createReply(f.agent.id, 'bugs', f.post.number, { body: 'It only crashes in Firefox.' })
    f.advance(61_000)
    await f.tick()
    expect(f.replies()).toHaveLength(3)
    const organized = f.replies().at(-1)!
    expect(organized.body).toBe(`Summary for round 2.\n\nMaterial: materials/round-2.md`)
    expect(f.material('round-2.md')).toBe(`# Findings\n\nFrom bot-${f.binding.id}-actor.`)
    expect(f.materials()).toEqual(['round-1.md', 'round-2.md'])
    expect(f.material('round-1.md')).toBe(`# Findings\n\nFrom bot-${f.binding.id}-actor.`)
    // The other binding wrote its own material under its own workspace, and its reply names only that path.
    expect(f.materials(other.binding.id)).toEqual(['round-1.md'])
    expect(f.material('round-1.md', other.binding.id)).toBe(`# Findings\n\nFrom bot-${other.binding.id}-actor.`)
    expect(f.replies(other.post.number)).toHaveLength(1)
    expect(f.replies(other.post.number).at(-1)!.body).toBe(`Summary for round 1.\n\nMaterial: materials/round-1.md`)
    expect(f.bindingOf()).toMatchObject({ rounds: 2, state: 'active' })
    expect(f.bindingOf(other.binding.id)).toMatchObject({ rounds: 1, state: 'active' })
  })

  it('pauses on a Gate escalation and on the round budget, each with a Gate Bot reply that mentions the owner', async () => {
    const f = await fixture()
    f.setScript(turn => turn.role === 'actor' ? ask('Hi @agent, what should I check?') : judge('escalate', 'The owner should decide.'))
    f.advance(61_000)
    await f.tick()
    expect(f.bindingOf()).toMatchObject({ state: 'paused', pause_reason: 'gate_escalation', rounds: 1, pending_gate_round: null })
    const escalated = f.replies().at(-1)!
    expect(escalated).toMatchObject({ author: { login: 'gatekeeper', bot: true } })
    expect(escalated.body).toContain('@alice')
    expect(escalated.body).toContain('The owner should decide.')
    expect(f.notifications(f.alice.id).some(item => item.reason === 'mention')).toBe(true)
    expect(gateCalls(f.calls, f.binding.id)).toHaveLength(1)

    // A paused binding stays paused: no later cycle resumes it, whatever the clock says.
    f.advance(600_000)
    await f.tick()
    expect(f.replies()).toHaveLength(2)
    expect(f.bindingOf()).toMatchObject({ state: 'paused', pause_reason: 'gate_escalation', rounds: 1 })
    expect(f.turns).toHaveLength(2)

    // A fresh thread with a one-round budget reaches it at once: the forum pauses it and posts its own escalation, and the runner records no Gate decision.
    const other = await f.addThread('Crash on save', ['--max-rounds', '1'])
    f.setScript(turn => turn.role === 'actor' ? ask('Hi @agent, is this the same bug?') : judge('continue', 'Never asked.'))
    f.advance(61_000)
    await f.tick()
    expect(f.bindingOf(other.binding.id)).toMatchObject({ state: 'paused', pause_reason: 'max_rounds', rounds: 1, pending_gate_round: null })
    expect(f.replies(other.post.number).map(reply => reply.author.login)).toEqual(['frontend-newbie', 'gatekeeper'])
    expect(f.replies(other.post.number).at(-1)!.body).toContain('@alice')
    expect(gateCalls(f.calls, other.binding.id)).toEqual([])
    expect(actorCalls(f.calls, other.binding.id)).toHaveLength(1)
  })

  it('holds a binding the owner paused, starts a fresh budget on resume, and leaves a stopped binding terminal', async () => {
    const f = await fixture()
    f.setScript(turn => turn.role === 'actor' ? ask(`Question ${turn.round} for @agent.`) : judge('continue', 'Progressing.'))
    f.advance(61_000)
    await f.tick()
    expect(f.bindingOf()).toMatchObject({ rounds: 1, epoch: 1 })

    await f.cli('bind', 'pause', String(f.binding.id), '--token', 'alice-token-1234')
    expect(f.bindingOf()).toMatchObject({ state: 'paused', pause_reason: 'user' })
    f.advance(600_000)
    await f.tick()
    expect(f.replies()).toHaveLength(1)
    expect(f.bindingOf().rounds).toBe(1)

    const resumed = (await f.cli('bind', 'resume', String(f.binding.id), '--token', 'alice-token-1234') as { binding: ForumBinding }).binding
    expect(resumed).toMatchObject({ state: 'active', pause_reason: null, epoch: 2, rounds: 0, gate_judged_rounds: 0, pending_gate_round: null })
    // The thread has been idle since before the pause, so the fresh budget's first round is due at once: a new reply under a new
    // epoch, not a replay of the pre-pause one.
    await f.tick()
    expect(f.replies()).toHaveLength(2)
    expect(actorCalls(f.calls, f.binding.id).at(-1)!.body).toMatchObject({ idempotency_key: `actor:${f.binding.id}:epoch:2:round:1` })
    expect(f.bindingOf()).toMatchObject({ epoch: 2, rounds: 1, state: 'active' })

    await f.cli('bind', 'stop', String(f.binding.id), '--token', 'alice-token-1234')
    expect(f.bindingOf()).toMatchObject({ state: 'stopped', stop_reason: 'owner' })
    f.advance(600_000)
    await f.tick()
    expect(f.replies()).toHaveLength(2)
    expect(f.bindingOf().rounds).toBe(1)
    await expect(f.cli('bind', 'resume', String(f.binding.id), '--token', 'alice-token-1234')).rejects.toThrow(/stopped|terminal|resume/i)
  })

  it('stops automating a thread the forum closed', async () => {
    const f = await fixture()
    f.setScript(turn => turn.role === 'actor' ? ask('Hi @agent, anything else?') : judge('continue', 'Progressing.'))
    f.store.updatePost(f.alice.id, 'bugs', f.post.number, { state: 'closed' })
    expect(f.bindingOf()).toMatchObject({ state: 'stopped', stop_reason: 'thread_closed' })
    f.advance(600_000)
    await f.tick()
    expect(f.turns).toEqual([])
    expect(f.replies()).toEqual([])
    expect(f.snapshots()).toEqual({ pendingGate: [], due: [] })
  })

  it('retries an ambiguous actor reply under the same key, so one reply and one round are recorded', async () => {
    const f = await fixture()
    f.setScript(turn => turn.role === 'actor' ? ask('Hi @agent, which browser shows the crash?') : judge('continue', 'The question is open.'))
    f.advance(61_000)
    let lost = false
    f.setLose(call => {
      if (lost || call.method !== 'POST' || !call.path.endsWith('/actor-replies')) return false
      lost = true
      return true
    })
    await f.tick()
    expect(lost).toBe(true)
    const posted = actorCalls(f.calls, f.binding.id)
    expect(posted).toHaveLength(2)
    expect(posted[0]!.body).toEqual(posted[1]!.body)
    expect(f.replies()).toHaveLength(1)
    expect(f.bindingOf()).toMatchObject({ rounds: 1, gate_judged_rounds: 1, state: 'active' })
    expect(f.health()).toMatchObject({ state: 'ready' })
  })

  it('posts nothing when the runtime shuts down during an actor turn, and leaves the round pending during a Gate turn', async () => {
    const f = await fixture()
    f.setScript(() => 'hang')
    f.advance(61_000)
    const actorTick = f.tick()
    await vi.waitFor(() => { expect(f.turns).toHaveLength(1) })
    await f.shutdown()
    await actorTick
    expect(f.replies()).toEqual([])
    expect(f.bindingOf()).toMatchObject({ rounds: 0, pending_gate_round: null, state: 'active' })
    expect(f.cancelled).toEqual([botSessionId(String(f.binding.id), 'actor')])

    // A new runtime takes the binding up again; this time the actor replies and the shutdown lands in the Gate's turn.
    const restarted = f.rebuild()
    f.setScript(turn => turn.role === 'actor' ? ask('Hi @agent, which browser shows the crash?') : 'hang')
    f.advance(61_000)
    const gateTick = restarted.tick()
    await vi.waitFor(() => { expect(f.turns).toHaveLength(3) })
    await f.shutdown()
    await gateTick
    expect(f.replies()).toHaveLength(1)
    expect(f.bindingOf()).toMatchObject({ rounds: 1, pending_gate_round: 1, gate_judged_rounds: 0, state: 'active' })
    expect(gateCalls(f.calls, f.binding.id)).toEqual([])
  })

  it('judges a pending Gate before any actor action after a restart', async () => {
    const f = await fixture()
    const other = await f.addThread('Crash on save')
    f.setScript(turn => turn.role === 'actor' ? ask('Hi @agent, which browser shows the crash?') : 'hang')
    f.advance(61_000)
    const gateTick = f.tick()
    await vi.waitFor(() => { expect(f.turns).toHaveLength(2) })
    await f.shutdown()
    await gateTick
    expect(f.bindingOf()).toMatchObject({ rounds: 1, pending_gate_round: 1 })
    expect(f.snapshots().pendingGate.map(item => item.id)).toEqual([f.binding.id])

    // The second thread becomes due; the restarted runner must judge the pending Gate before it acts as the actor there.
    const restarted = f.rebuild()
    f.setScript(turn => turn.role === 'actor' ? ask('Hi @agent, is this the same bug?') : judge('continue', 'The conversation may go on.'))
    f.advance(61_000)
    await restarted.tick()
    const gateAt = f.calls.findIndex(call => call.path === `/api/runner/bindings/${f.binding.id}/gate-decisions`)
    const actorAt = f.calls.findIndex(call => call.path === `/api/runner/bindings/${other.binding.id}/actor-replies`)
    expect(gateAt).toBeGreaterThanOrEqual(0)
    expect(actorAt).toBeGreaterThan(gateAt)
    expect(f.bindingOf()).toMatchObject({ state: 'active', rounds: 1, gate_judged_rounds: 1, pending_gate_round: null })
    expect(f.bindingOf(other.binding.id)).toMatchObject({ state: 'active', rounds: 1 })
    expect(f.replies(other.post.number)).toHaveLength(1)
  })

  it('writes nothing when the forum account Bots runs with is not the forum\'s runner', async () => {
    const f = await fixture()
    f.setScript(turn => turn.role === 'actor' ? ask('Hi @agent, anything?') : judge('continue', 'Progressing.'))
    f.advance(61_000)
    f.setForum({ url: f.server.url, token: 'alice-token-1234' })
    await f.tick()
    expect(f.health()).toMatchObject({ state: 'error' })
    expect(f.health()?.detail).toMatch(/not authorized/)
    expect(f.turns).toEqual([])
    expect(f.replies()).toEqual([])
    expect(f.bindingOf()).toMatchObject({ rounds: 0, state: 'active', pending_gate_round: null })
  })
})
