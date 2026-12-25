/** Forum-owned user bots: Bot definitions, thread bindings, idle eligibility, the transactional runner operations, and their HTTP API. */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ForumStore, type ForumBinding } from '../src/forum/store.ts'
import { startForumServer, type ForumServer } from '../src/forum/server.ts'
import { main } from '../src/forum/cli.ts'
import { ActorReplyInputSchema, ActorReplyResponseSchema, BindingResponseSchema, BindingsResponseSchema, BotInputSchema, BotResponseSchema,
  BotsResponseSchema, GateDecisionInputSchema, RunnerBindingsResponseSchema, controlForumBinding, createForumBinding, createForumBot,
  fetchRunnerBindings, getForumBinding, getForumBot, listForumBots, listForumPostBindings, postActorReply, postGateDecision,
  updateForumBot } from '../src/sources/forum-api.ts'

const directories: string[] = []
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }) })

function failed(work: () => unknown): { status: number; code: string; message: string } {
  try { work() }
  catch (error) {
    const failure = error as { status?: number; code?: string; message?: string }
    return { status: failure.status ?? 0, code: failure.code ?? '', message: failure.message ?? '' }
  }
  throw new Error('Expected the call to fail')
}

/** A store on a pinned clock, so idle eligibility is decided by the test rather than by wall time. */
function forum() {
  const state = { at: '2026-01-01T00:00:00.000Z' }
  const store = new ForumStore(':memory:', { clock: () => state.at })
  const advance = (seconds: number) => { state.at = new Date(Date.parse(state.at) + seconds * 1000).toISOString() }
  const alice = store.createUser({ login: 'alice', name: 'Alice', token: 'alice-token-123' })
  const bob = store.createUser({ login: 'bob', token: 'bob-token-1234' })
  store.createBoard({ slug: 'bugs', name: 'Bugs' })
  const post = store.createPost(alice.user.id, 'bugs', { title: 'Crash on start', body: 'It crashes.' })
  const actor = store.createBot(alice.user.id, { login: 'frontend-newbie', persona: 'You are a curious reviewer.' })
  const gate = store.createBot(alice.user.id, { login: 'gatekeeper', persona: 'You judge whether a round is worth continuing.' })
  const bind = (input: Partial<{ idle_seconds: number; max_rounds: number }> = {}): ForumBinding =>
    store.createBinding(alice.user.id, post.id, { actor_bot_id: actor.id, gate_bot_id: gate.id, ...input })
  return { store, advance, alice, bob, post, actor, gate, bind }
}

/** The key the runner would build from the binding's current snapshot, optionally pinned to an explicit round. */
const nextKey = (store: ForumStore, id: number, round?: number): string => {
  const binding = store.getBinding(id)
  return `actor:${id}:epoch:${binding.epoch}:round:${round ?? binding.rounds + 1}`
}

describe('forum bot definitions', () => {
  it('creates an owner bot with defaults, a bot-flagged account, and no token in the definition', () => {
    const { store, alice } = forum()
    const bot = store.createBot(alice.user.id, { login: 'helper', persona: 'You answer questions.' })
    expect(bot).toMatchObject({ persona: 'You answer questions.', idle_seconds: 180, max_rounds: 6 })
    expect(bot.owner).toMatchObject({ id: alice.user.id, bot: false })
    expect(bot.user).toMatchObject({ login: 'helper', name: 'helper', bot: true })
    expect(store.findUserByLogin('helper')?.bot).toBe(true)
    expect(JSON.stringify(bot)).not.toContain('token')
    expect(store.listBots(alice.user.id).map(row => row.user.login)).toEqual(['frontend-newbie', 'gatekeeper', 'helper'])
    expect(store.getBot(bot.id)).toEqual(bot)
  })

  it('rejects a duplicate or human login and a login the Forum Source Policy cannot list', () => {
    const { store, alice } = forum()
    expect(failed(() => store.createBot(alice.user.id, { login: 'ALICE', persona: 'x' }))).toMatchObject({ status: 409, code: 'user_exists' })
    expect(failed(() => store.createBot(alice.user.id, { login: 'frontend-newbie', persona: 'x' }))).toMatchObject({ status: 409, code: 'user_exists' })
    for (const login of ['bad login', '-leading', 'a'.repeat(40), '']) {
      expect(failed(() => store.createBot(alice.user.id, { login, persona: 'x' }))).toMatchObject({ status: 422, code: 'validation_failed' })
    }
    expect(store.listUsers().map(user => user.login)).toEqual(['alice', 'bob', 'frontend-newbie', 'gatekeeper'])
  })

  it('rejects invalid definition fields and non-human owners', () => {
    const { store, alice, actor } = forum()
    expect(failed(() => store.createBot(alice.user.id, { login: 'ok-bot', persona: '   ' }))).toMatchObject({ status: 422 })
    expect(failed(() => store.createBot(alice.user.id, { login: 'ok-bot', persona: 'x', idle_seconds: 0 }))).toMatchObject({ status: 422 })
    expect(failed(() => store.createBot(alice.user.id, { login: 'ok-bot', persona: 'x', idle_seconds: 86_401 }))).toMatchObject({ status: 422 })
    expect(failed(() => store.createBot(alice.user.id, { login: 'ok-bot', persona: 'x', idle_seconds: 1.5 }))).toMatchObject({ status: 422 })
    expect(failed(() => store.createBot(alice.user.id, { login: 'ok-bot', persona: 'x', max_rounds: 0 }))).toMatchObject({ status: 422 })
    expect(failed(() => store.createBot(alice.user.id, { login: 'ok-bot', persona: 'x', max_rounds: 21 }))).toMatchObject({ status: 422 })
    expect(store.findUserByLogin('ok-bot')).toBeUndefined()
    expect(failed(() => store.createBot(actor.user.id, { login: 'bot-owned', persona: 'x' }))).toMatchObject({ status: 403, code: 'forbidden' })
  })

  it('updates a definition only as its owner, within bounds', () => {
    const { store, alice, bob, actor } = forum()
    expect(failed(() => store.updateBot(bob.user.id, actor.id, { persona: 'hijacked' }))).toMatchObject({ status: 403, code: 'forbidden' })
    expect(failed(() => store.updateBot(alice.user.id, actor.id, { idle_seconds: 0 }))).toMatchObject({ status: 422 })
    expect(failed(() => store.updateBot(alice.user.id, actor.id, { max_rounds: 21 }))).toMatchObject({ status: 422 })
    expect(failed(() => store.updateBot(alice.user.id, 999, { persona: 'x' }))).toMatchObject({ status: 404, code: 'bot_not_found' })
    const updated = store.updateBot(alice.user.id, actor.id, { persona: 'You ask short questions.', idle_seconds: 30, max_rounds: 2 })
    expect(updated).toMatchObject({ persona: 'You ask short questions.', idle_seconds: 30, max_rounds: 2, user: { login: 'frontend-newbie' } })
    expect(store.getBot(actor.id).persona).toBe('You ask short questions.')
  })
})

describe('forum thread bindings', () => {
  it('binds distinct owned actor and Gate bots to an open thread with resolved overrides', () => {
    const { store, alice, post, actor, gate, bind } = forum()
    const binding = bind()
    expect(binding).toMatchObject({ state: 'active', pause_reason: null, stop_reason: null, epoch: 1, rounds: 0, gate_judged_rounds: 0, pending_gate_round: null })
    expect(binding.post.id).toBe(post.id)
    expect(binding.owner.id).toBe(alice.user.id)
    expect(binding.actor.id).toBe(actor.id)
    expect(binding.gate.id).toBe(gate.id)
    expect(binding.idle_seconds).toBe(180)
    expect(binding.max_rounds).toBe(6)
    const other = store.createPost(alice.user.id, 'bugs', { title: 'Second', body: '' })
    expect(store.createBinding(alice.user.id, other.id, { actor_bot_id: actor.id, gate_bot_id: gate.id, idle_seconds: 45, max_rounds: 3 }))
      .toMatchObject({ idle_seconds: 45, max_rounds: 3 })
    expect(store.listBindings({ postId: post.id }).map(row => row.id)).toEqual([binding.id])
    expect(store.listBindings({ ownerId: alice.user.id })).toHaveLength(2)
    expect(store.getBinding(binding.id)).toEqual(binding)
    expect(failed(() => store.getBinding(999))).toMatchObject({ status: 404, code: 'binding_not_found' })
  })

  it('requires a Gate bot distinct from the actor bot', () => {
    const { store, alice, post, actor, gate } = forum()
    const bad = (input: unknown) => failed(() => store.createBinding(alice.user.id, post.id, input as never))
    expect(bad({ actor_bot_id: actor.id })).toMatchObject({ status: 422, code: 'validation_failed' })
    expect(bad({ actor_bot_id: actor.id, gate_bot_id: actor.id })).toMatchObject({ status: 422, code: 'validation_failed' })
    expect(bad({ actor_bot_id: 'one', gate_bot_id: gate.id })).toMatchObject({ status: 422 })
    expect(bad({ actor_bot_id: 999, gate_bot_id: gate.id })).toMatchObject({ status: 404, code: 'bot_not_found' })
    expect(store.listBindings()).toHaveLength(0)
  })

  it('rejects a non-author caller, unowned bots, and a second live binding', () => {
    const { store, alice, bob, post, actor, gate, bind } = forum()
    const bobsBot = store.createBot(bob.user.id, { login: 'bobs-bot', persona: 'x' })
    expect(failed(() => store.createBinding(bob.user.id, post.id, { actor_bot_id: actor.id, gate_bot_id: gate.id })))
      .toMatchObject({ status: 403, code: 'forbidden' })
    expect(failed(() => store.createBinding(alice.user.id, post.id, { actor_bot_id: bobsBot.id, gate_bot_id: gate.id })))
      .toMatchObject({ status: 403, code: 'forbidden' })
    const binding = bind()
    expect(failed(() => bind())).toMatchObject({ status: 409, code: 'binding_exists' })
    store.pauseBinding(alice.user.id, binding.id)
    expect(failed(() => bind())).toMatchObject({ status: 409, code: 'binding_exists' })
    store.stopBinding(alice.user.id, binding.id)
    expect(store.listBindings({ postId: post.id })).toHaveLength(1)
    const next = bind()
    expect(next).toMatchObject({ state: 'active', epoch: 1, rounds: 0 })
    expect(store.listBindings({ postId: post.id })).toHaveLength(2)
  })

  it('refuses to bind a closed thread', () => {
    const { store, alice, post, bind } = forum()
    store.updatePost(alice.user.id, 'bugs', post.number, { state: 'closed' })
    expect(failed(() => bind())).toMatchObject({ status: 409, code: 'post_closed' })
  })

  it('pauses, resumes with a fresh budget epoch, and stops terminally, for the owner only', () => {
    const { store, alice, bob, bind } = forum()
    const binding = bind({ max_rounds: 2 })
    expect(failed(() => store.pauseBinding(bob.user.id, binding.id))).toMatchObject({ status: 403, code: 'forbidden' })
    expect(failed(() => store.resumeBinding(bob.user.id, binding.id))).toMatchObject({ status: 403, code: 'forbidden' })
    expect(failed(() => store.stopBinding(bob.user.id, binding.id))).toMatchObject({ status: 403, code: 'forbidden' })
    expect(failed(() => store.resumeBinding(alice.user.id, binding.id))).toMatchObject({ status: 409, code: 'invalid_transition' })

    const paused = store.pauseBinding(alice.user.id, binding.id)
    expect(paused).toMatchObject({ state: 'paused', pause_reason: 'user', stop_reason: null })
    expect(failed(() => store.pauseBinding(alice.user.id, binding.id))).toMatchObject({ status: 409, code: 'invalid_transition' })

    const resumed = store.resumeBinding(alice.user.id, binding.id)
    expect(resumed).toMatchObject({ state: 'active', pause_reason: null, stop_reason: null, epoch: 2, rounds: 0, gate_judged_rounds: 0, pending_gate_round: null })

    const stopped = store.stopBinding(alice.user.id, binding.id)
    expect(stopped).toMatchObject({ state: 'stopped', stop_reason: 'owner' })
    expect(failed(() => store.stopBinding(alice.user.id, binding.id))).toMatchObject({ status: 409, code: 'invalid_transition' })
    expect(failed(() => store.resumeBinding(alice.user.id, binding.id))).toMatchObject({ status: 409, code: 'invalid_transition' })
    expect(failed(() => store.pauseBinding(alice.user.id, binding.id))).toMatchObject({ status: 409, code: 'invalid_transition' })
  })

  it('stops a live binding when the thread is closed or resolved, and does not revive it on reopen', () => {
    const { store, alice, post, bind } = forum()
    const closed = bind()
    store.updatePost(alice.user.id, 'bugs', post.number, { state: 'closed' })
    expect(store.getBinding(closed.id)).toMatchObject({ state: 'stopped', stop_reason: 'thread_closed' })
    store.updatePost(alice.user.id, 'bugs', post.number, { state: 'open' })
    expect(store.getBinding(closed.id)).toMatchObject({ state: 'stopped', stop_reason: 'thread_closed' })

    const other = store.createPost(alice.user.id, 'bugs', { title: 'Second', body: '' })
    const resolved = store.createBinding(alice.user.id, other.id, { actor_bot_id: closed.actor.id, gate_bot_id: closed.gate.id })
    store.updatePost(alice.user.id, 'bugs', other.number, { state: 'resolved' })
    expect(store.getBinding(resolved.id)).toMatchObject({ state: 'stopped', stop_reason: 'thread_closed' })
  })
})

describe('forum idle eligibility', () => {
  it('reports a binding due only after the idle threshold elapses since the last activity', () => {
    const { store, advance, post, bind } = forum()
    const binding = bind({ idle_seconds: 60 })
    expect(store.lastActivityAt(post.id)).toBe('2026-01-01T00:00:00.000Z')
    advance(59)
    expect(store.runnerBindings().due).toHaveLength(0)
    advance(1)
    const due = store.runnerBindings().due
    expect(due).toHaveLength(1)
    expect(due[0]).toMatchObject({ id: binding.id, epoch: 1, rounds: 0, pending_gate_round: null, owner_login: 'alice', last_activity_at: '2026-01-01T00:00:00.000Z' })
    expect(due[0]!.next_due_at).toBe('2026-01-01T00:01:00.000Z')
    expect(due[0]!.post).toMatchObject({ id: post.id, board: 'bugs', number: post.number, title: 'Crash on start', state: 'open' })
    expect(due[0]!.actor.user).toMatchObject({ login: 'frontend-newbie', bot: true })
    expect(due[0]!.gate.user).toMatchObject({ login: 'gatekeeper', bot: true })
    expect(JSON.stringify(due)).not.toContain('token')
  })

  it('resets the idle window from a new reply, including a bot reply, but not from edits', () => {
    const { store, advance, alice, post, actor, bind } = forum()
    const binding = bind({ idle_seconds: 60 })
    advance(30)
    const reply = store.createReply(alice.user.id, 'bugs', post.number, { body: 'More detail.' })
    advance(30)
    expect(store.runnerBindings().due).toHaveLength(0)
    store.updateReply(alice.user.id, 'bugs', post.number, reply.reply.id, { body: 'More detail, edited.' })
    store.updatePost(alice.user.id, 'bugs', post.number, { title: 'Crash on start (edited)' })
    advance(29)
    expect(store.runnerBindings().due).toHaveLength(0)
    advance(1)
    expect(store.runnerBindings().due).toHaveLength(1)

    const botReply = store.createReply(actor.user.id, 'bugs', post.number, { body: 'A bot speaks.' })
    expect(store.lastActivityAt(post.id)).toBe(botReply.reply.created_at)
    advance(59)
    expect(store.runnerBindings().due).toHaveLength(0)
    advance(1)
    expect(store.runnerBindings().due.map(row => row.id)).toEqual([binding.id])
  })

  it('never reports paused, stopped, closed, pending-Gate, or exhausted bindings as due', () => {
    const { store, advance, alice, bind } = forum()
    const binding = bind({ idle_seconds: 60, max_rounds: 2 })
    advance(61)
    expect(store.runnerBindings().due).toHaveLength(1)

    store.pauseBinding(alice.user.id, binding.id)
    expect(store.runnerBindings().due).toHaveLength(0)
    store.resumeBinding(alice.user.id, binding.id)

    const pending = store.actorReply(binding.id, { body: 'Round one.', idempotency_key: nextKey(store, binding.id) })
    expect(pending.binding.pending_gate_round).toBe(1)
    expect(store.runnerBindings()).toMatchObject({ pendingGate: [{ id: binding.id, pending_gate_round: 1 }], due: [] })

    store.gateDecision(binding.id, { round: 1, decision: 'continue' })
    advance(61)
    const exhausted = store.actorReply(binding.id, { body: 'Round two.', idempotency_key: nextKey(store, binding.id) })
    expect(exhausted.binding).toMatchObject({ state: 'paused', pause_reason: 'max_rounds', rounds: 2 })
    expect(store.runnerBindings()).toMatchObject({ pendingGate: [], due: [] })

    const stopped = store.createPost(alice.user.id, 'bugs', { title: 'Second', body: '' })
    const other = store.createBinding(alice.user.id, stopped.id, { actor_bot_id: binding.actor.id, gate_bot_id: binding.gate.id, idle_seconds: 60 })
    advance(61)
    expect(store.runnerBindings().due.map(row => row.id)).toEqual([other.id])
    store.updatePost(alice.user.id, 'bugs', stopped.number, { state: 'closed' })
    expect(store.runnerBindings().due).toHaveLength(0)
  })
})

describe('forum runner operations', () => {
  it('records an eligible actor reply as an ordinary bot reply and awaits a Gate decision', () => {
    const { store, advance, alice, post, bind } = forum()
    const binding = bind({ idle_seconds: 60, max_rounds: 3 })
    advance(61)
    const result = store.actorReply(binding.id, { body: 'Why does it crash, @alice?', idempotency_key: nextKey(store, binding.id) })
    expect(result.created).toBe(true)
    expect(result.reply).toMatchObject({ author: { login: 'frontend-newbie', bot: true }, body: 'Why does it crash, @alice?' })
    expect(result.binding).toMatchObject({ rounds: 1, pending_gate_round: 1, gate_judged_rounds: 0, state: 'active' })

    const replies = store.listReplies('bugs', post.number)
    expect(replies.items.map(reply => reply.author.login)).toEqual(['frontend-newbie'])
    expect(store.search({ q: 'Why does it crash' }).replies.map(reply => reply.id)).toEqual([result.reply.id])
    expect(store.listEvents('bugs').items.map(event => event.type)).toEqual(['post.created', 'reply.created'])
    const reasons = store.listNotifications(alice.user.id).items.map(item => item.reason)
    expect(reasons).toContain('mention')
    expect(reasons).toContain('reply')
    expect(store.runnerBindings()).toMatchObject({ pendingGate: [{ id: binding.id, rounds: 1, pending_gate_round: 1 }], due: [] })
  })

  it('rejects a stale or ineligible actor reply without creating a reply or consuming a round', () => {
    const { store, advance, alice, post, bind } = forum()
    const binding = bind({ idle_seconds: 60, max_rounds: 2 })
    advance(61)
    const first = store.actorReply(binding.id, { body: 'Round one.', idempotency_key: nextKey(store, binding.id) })

    const rejected = (body: string, round?: number) =>
      failed(() => store.actorReply(binding.id, { body, idempotency_key: nextKey(store, binding.id, round) }))
    expect(rejected('Too early.')).toMatchObject({ status: 409, code: 'gate_pending' })
    store.gateDecision(binding.id, { round: 1, decision: 'continue' })
    expect(rejected('Not idle yet.')).toMatchObject({ status: 409, code: 'not_due' })
    advance(61)
    expect(rejected('Wrong round.', 7)).toMatchObject({ status: 409, code: 'stale_actor_reply' })

    store.pauseBinding(alice.user.id, binding.id)
    expect(rejected('Paused.')).toMatchObject({ status: 409, code: 'binding_inactive' })
    store.resumeBinding(alice.user.id, binding.id)
    advance(61)
    store.stopBinding(alice.user.id, binding.id)
    expect(rejected('Stopped.')).toMatchObject({ status: 409, code: 'binding_inactive' })

    const other = store.createPost(alice.user.id, 'bugs', { title: 'Second', body: '' })
    const closed = store.createBinding(alice.user.id, other.id, { actor_bot_id: binding.actor.id, gate_bot_id: binding.gate.id, idle_seconds: 60 })
    advance(61)
    store.updatePost(alice.user.id, 'bugs', other.number, { state: 'closed' })
    expect(failed(() => store.actorReply(closed.id, { body: 'Closed.', idempotency_key: nextKey(store, closed.id) })))
      .toMatchObject({ status: 409, code: 'binding_inactive' })

    expect(store.listReplies('bugs', post.number).items).toHaveLength(1)
    expect(store.getBinding(binding.id)).toMatchObject({ state: 'stopped', rounds: 0, epoch: 2 })
    expect(first.reply.author.login).toBe('frontend-newbie')
  })

  it('rejects an actor reply once the budget paused the binding or the thread closed', () => {
    const { store, advance, alice, post, bind } = forum()
    const binding = bind({ idle_seconds: 60, max_rounds: 1 })
    advance(61)
    const result = store.actorReply(binding.id, { body: 'Only round.', idempotency_key: nextKey(store, binding.id) })
    expect(result.binding).toMatchObject({ state: 'paused', pause_reason: 'max_rounds', rounds: 1, pending_gate_round: null })
    expect(failed(() => store.actorReply(binding.id, { body: 'Over budget.', idempotency_key: nextKey(store, binding.id) })))
      .toMatchObject({ status: 409, code: 'binding_inactive' })

    store.resumeBinding(alice.user.id, binding.id)
    advance(61)
    store.updatePost(alice.user.id, 'bugs', post.number, { state: 'closed' })
    expect(failed(() => store.actorReply(binding.id, { body: 'Too late.', idempotency_key: nextKey(store, binding.id) })))
      .toMatchObject({ status: 409, code: 'binding_inactive' })
    expect(store.listReplies('bugs', post.number).items).toHaveLength(2)
  })

  it('pauses with max_rounds and escalates to the owner in the same transaction as the final round', () => {
    const { store, advance, alice, post, bind } = forum()
    const binding = bind({ idle_seconds: 60, max_rounds: 2 })
    advance(61)
    store.actorReply(binding.id, { body: 'Round one.', idempotency_key: nextKey(store, binding.id) })
    store.gateDecision(binding.id, { round: 1, decision: 'continue' })
    advance(61)
    const final = store.actorReply(binding.id, { body: 'Round two.', idempotency_key: nextKey(store, binding.id) })
    expect(final.binding).toMatchObject({ state: 'paused', pause_reason: 'max_rounds', rounds: 2, pending_gate_round: null })

    const replies = store.listReplies('bugs', post.number).items
    expect(replies.map(reply => reply.author.login)).toEqual(['frontend-newbie', 'frontend-newbie', 'gatekeeper'])
    expect(replies[2]!.body).toContain('@alice')
    expect(replies[2]!.body).toContain('2 of 2')
    expect(store.listNotifications(alice.user.id).items.some(item => item.reason === 'mention' && item.reply?.body.includes('@alice'))).toBe(true)
    expect(failed(() => store.gateDecision(binding.id, { round: 2, decision: 'continue' }))).toMatchObject({ status: 409, code: 'stale_gate_decision' })
  })

  it('replays a retried actor reply without a second reply or round, and never matches across epochs', () => {
    const { store, advance, alice, post, bind } = forum()
    const binding = bind({ idle_seconds: 60, max_rounds: 3 })
    advance(61)
    const roundOne = nextKey(store, binding.id, 1)
    const first = store.actorReply(binding.id, { body: 'Round one.', idempotency_key: roundOne })
    const retry = store.actorReply(binding.id, { body: 'Round one.', idempotency_key: roundOne })
    expect(retry).toMatchObject({ created: false, reply: { id: first.reply.id }, binding: { rounds: 1 } })
    expect(store.listReplies('bugs', post.number).items).toHaveLength(1)

    store.gateDecision(binding.id, { round: 1, decision: 'continue' })
    store.pauseBinding(alice.user.id, binding.id)
    const resumed = store.resumeBinding(alice.user.id, binding.id)
    expect(resumed.epoch).toBe(2)
    advance(61)
    expect(failed(() => store.actorReply(binding.id, { body: 'Round one.', idempotency_key: roundOne })))
      .toMatchObject({ status: 409, code: 'key_conflict' })

    const next = store.actorReply(binding.id, { body: 'Fresh budget.', idempotency_key: nextKey(store, binding.id) })
    expect(next).toMatchObject({ created: true, binding: { rounds: 1, epoch: 2 } })
    expect(store.listReplies('bugs', post.number).items.map(reply => reply.body)).toEqual(['Round one.', 'Fresh budget.'])
  })

  it('refuses an actor reply whose key already belongs to another author', () => {
    const { store, advance, alice, post, bind } = forum()
    const binding = bind({ idle_seconds: 60, max_rounds: 3 })
    advance(61)
    const roundOne = nextKey(store, binding.id, 1)
    store.createReply(alice.user.id, 'bugs', post.number, { body: 'A human took the key.', idempotency_key: roundOne })
    expect(failed(() => store.actorReply(binding.id, { body: 'Round one.', idempotency_key: roundOne })))
      .toMatchObject({ status: 409, code: 'key_conflict' })
    expect(store.getBinding(binding.id)).toMatchObject({ rounds: 0, state: 'active' })
    expect(store.listReplies('bugs', post.number).items).toHaveLength(1)
  })

  it('records Gate continue, escalate, and error decisions, and rejects a stale one', () => {
    const { store, advance, alice, post, bind } = forum()
    const binding = bind({ idle_seconds: 60, max_rounds: 5 })
    advance(61)
    store.actorReply(binding.id, { body: 'Round one.', idempotency_key: nextKey(store, binding.id) })

    expect(failed(() => store.gateDecision(binding.id, { round: 2, decision: 'continue' })))
      .toMatchObject({ status: 409, code: 'stale_gate_decision' })
    expect(failed(() => store.gateDecision(binding.id, { round: 1, decision: 'maybe' as never })))
      .toMatchObject({ status: 422, code: 'validation_failed' })
    expect(store.getBinding(binding.id)).toMatchObject({ state: 'active', pending_gate_round: 1, gate_judged_rounds: 0 })

    const continued = store.gateDecision(binding.id, { round: 1, decision: 'continue' })
    expect(continued).toMatchObject({ state: 'active', pending_gate_round: null, gate_judged_rounds: 1, rounds: 1 })
    expect(store.listReplies('bugs', post.number).items).toHaveLength(1)

    advance(61)
    store.actorReply(binding.id, { body: 'Round two.', idempotency_key: nextKey(store, binding.id) })
    const escalated = store.gateDecision(binding.id, { round: 2, decision: 'escalate', reason: 'Needs a human.' })
    expect(escalated).toMatchObject({ state: 'paused', pause_reason: 'gate_escalation', pending_gate_round: null, gate_judged_rounds: 1 })
    const escalation = store.listReplies('bugs', post.number).items.at(-1)!
    expect(escalation).toMatchObject({ author: { login: 'gatekeeper', bot: true } })
    expect(escalation.body).toContain('@alice')
    expect(escalation.body).toContain('Needs a human.')
    expect(failed(() => store.gateDecision(binding.id, { round: 2, decision: 'continue' }))).toMatchObject({ status: 409, code: 'stale_gate_decision' })

    const resumed = store.resumeBinding(alice.user.id, binding.id)
    expect(resumed).toMatchObject({ state: 'active', epoch: 2, rounds: 0, gate_judged_rounds: 0 })
    advance(61)
    store.actorReply(binding.id, { body: 'Fresh round one.', idempotency_key: nextKey(store, binding.id) })
    const failedClosed = store.gateDecision(binding.id, { round: 1, decision: 'error' })
    expect(failedClosed).toMatchObject({ state: 'paused', pause_reason: 'gate_error', pending_gate_round: null })
    expect(store.listReplies('bugs', post.number).items.at(-1)!.body).toContain('@alice')
    expect(store.listReplies('bugs', post.number).items).toHaveLength(5)
  })

  it('rejects a Gate decision on a binding with no pending round and keeps the binding unchanged', () => {
    const { store, advance, bind } = forum()
    const binding = bind({ idle_seconds: 60 })
    advance(61)
    expect(failed(() => store.gateDecision(binding.id, { round: 1, decision: 'continue' })))
      .toMatchObject({ status: 409, code: 'stale_gate_decision' })
    expect(store.getBinding(binding.id)).toMatchObject({ state: 'active', rounds: 0, gate_judged_rounds: 0 })
    expect(failed(() => store.gateDecision(binding.id, { round: 0, decision: 'continue' }))).toMatchObject({ status: 422 })
  })
})

/** The same domain over HTTP: bearer auth, runner authorization, and the bot, binding and runner routes. */
async function served(runner?: string) {
  const state = { at: '2026-01-01T00:00:00.000Z' }
  const store = new ForumStore(':memory:', { clock: () => state.at })
  const alice = store.createUser({ login: 'alice', name: 'Alice', token: 'alice-token-123' })
  const bob = store.createUser({ login: 'bob', token: 'bob-token-1234' })
  const runnerUser = store.createUser({ login: 'runner', token: 'runner-token-12' })
  store.createBoard({ slug: 'bugs', name: 'Bugs' })
  const post = store.createPost(alice.user.id, 'bugs', { title: 'Crash on start', body: 'It crashes.' })
  const server = await startForumServer({ store, ...runner === undefined ? {} : { runner } })
  const advance = (seconds: number) => { state.at = new Date(Date.parse(state.at) + seconds * 1000).toISOString() }
  const tokens = { alice: 'alice-token-123', bob: 'bob-token-1234', runner: 'runner-token-12' }
  const call = async (who: keyof typeof tokens, method: string, path: string, body?: unknown) => {
    const response = await fetch(`${server.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${tokens[who]}`, ...body === undefined ? {} : { 'content-type': 'application/json' } },
      ...body === undefined ? {} : { body: JSON.stringify(body) },
    })
    return { status: response.status, body: await response.json() as any }
  }
  const bots = async () => {
    const actor = await call('alice', 'POST', '/api/bots', { login: 'frontend-newbie', persona: 'You are a curious reviewer.' })
    const gate = await call('alice', 'POST', '/api/bots', { login: 'gatekeeper', persona: 'You judge each round.' })
    return { actor: actor.body.bot, gate: gate.body.bot }
  }
  return { store, server, alice, bob, runner: runnerUser, post, advance, call, bots }
}

describe('forum bot HTTP API', () => {
  it('authorizes runner endpoints only for the configured runner account', async () => {
    const { server, call } = await served('runner')
    try {
      expect(await call('runner', 'GET', '/api/runner/bindings')).toMatchObject({ status: 200, body: { pendingGate: [], due: [] } })
      expect(await call('alice', 'GET', '/api/runner/bindings')).toMatchObject({ status: 403, body: { error: { code: 'forbidden' } } })
      expect(await call('bob', 'POST', '/api/runner/bindings/1/actor-replies', { body: 'x', idempotency_key: 'k' }))
        .toMatchObject({ status: 403, body: { error: { code: 'forbidden' } } })
    } finally { await server.close() }

    const unconfigured = await served()
    try {
      expect(await unconfigured.call('runner', 'GET', '/api/runner/bindings'))
        .toMatchObject({ status: 403, body: { error: { code: 'forbidden' } } })
    } finally { await unconfigured.server.close() }
  })

  it('creates, lists, reads and updates Bot definitions without ever returning a token', async () => {
    const { server, call } = await served('runner')
    try {
      const created = await call('alice', 'POST', '/api/bots', { login: 'frontend-newbie', persona: 'You are a curious reviewer.' })
      expect(created.status).toBe(201)
      expect(created.body.bot).toMatchObject({ persona: 'You are a curious reviewer.', idle_seconds: 180, max_rounds: 6, owner: { login: 'alice' }, user: { login: 'frontend-newbie', bot: true } })
      expect(JSON.stringify(created.body)).not.toContain('token')

      const listed = await call('alice', 'GET', '/api/bots')
      expect(listed.body.bots.map((bot: { user: { login: string } }) => bot.user.login)).toEqual(['frontend-newbie'])
      expect(await call('bob', 'GET', '/api/bots')).toMatchObject({ status: 200, body: { bots: [] } })
      expect(JSON.stringify(listed.body)).not.toContain('token')

      const id = created.body.bot.id as number
      expect(await call('alice', 'GET', `/api/bots/${id}`)).toMatchObject({ status: 200, body: { bot: { id } } })
      expect(await call('bob', 'GET', `/api/bots/${id}`)).toMatchObject({ status: 403, body: { error: { code: 'forbidden' } } })
      expect(await call('bob', 'PATCH', `/api/bots/${id}`, { persona: 'hijacked' })).toMatchObject({ status: 403, body: { error: { code: 'forbidden' } } })
      expect(await call('alice', 'PATCH', `/api/bots/${id}`, { persona: 'You ask short questions.', idle_seconds: 30, max_rounds: 2 }))
        .toMatchObject({ status: 200, body: { bot: { persona: 'You ask short questions.', idle_seconds: 30, max_rounds: 2 } } })
      expect(await call('alice', 'PATCH', `/api/bots/${id}`, { max_rounds: 21 })).toMatchObject({ status: 422, body: { error: { code: 'validation_failed' } } })
      expect(await call('alice', 'GET', '/api/bots/999')).toMatchObject({ status: 404, body: { error: { code: 'bot_not_found' } } })
      expect(await call('alice', 'GET', '/api/bots/abc')).toMatchObject({ status: 404, body: { error: { code: 'bot_not_found' } } })

      expect(await call('alice', 'POST', '/api/bots', { login: 'frontend-newbie', persona: 'x' }))
        .toMatchObject({ status: 409, body: { error: { code: 'user_exists' } } })
      expect(await call('alice', 'POST', '/api/bots', { login: 'bad login', persona: 'x' }))
        .toMatchObject({ status: 422, body: { error: { code: 'validation_failed' } } })
      expect(await call('alice', 'POST', '/api/bots', { login: 'quiet-bot', persona: '' }))
        .toMatchObject({ status: 422, body: { error: { code: 'validation_failed' } } })
      expect(await call('runner', 'POST', '/api/bots', { login: 'runner-bot', persona: 'x' })).toMatchObject({ status: 201 })
    } finally { await server.close() }
  })

  it('binds actor and Gate bots through the API and enforces ownership, conflicts and thread state', async () => {
    const { server, call, post, bots } = await served('runner')
    try {
      const { actor, gate } = await bots()
      const created = await call('alice', 'POST', `/api/posts/${post.id}/bindings`, { actor_bot_id: actor.id, gate_bot_id: gate.id })
      expect(created.status).toBe(201)
      expect(created.body.binding).toMatchObject({
        state: 'active', epoch: 1, rounds: 0, pending_gate_round: null, idle_seconds: 180, max_rounds: 6,
        actor: { id: actor.id }, gate: { id: gate.id }, post: { id: post.id, url: expect.stringContaining('/boards/bugs/posts/1') },
      })
      const id = created.body.binding.id as number

      expect(await call('alice', 'POST', `/api/posts/${post.id}/bindings`, { actor_bot_id: actor.id }))
        .toMatchObject({ status: 422, body: { error: { code: 'validation_failed' } } })
      expect(await call('alice', 'POST', `/api/posts/${post.id}/bindings`, { actor_bot_id: actor.id, gate_bot_id: actor.id }))
        .toMatchObject({ status: 422, body: { error: { code: 'validation_failed' } } })
      expect(await call('alice', 'POST', `/api/posts/${post.id}/bindings`, { actor_bot_id: actor.id, gate_bot_id: gate.id }))
        .toMatchObject({ status: 409, body: { error: { code: 'binding_exists' } } })
      expect(await call('bob', 'POST', `/api/posts/${post.id}/bindings`, { actor_bot_id: actor.id, gate_bot_id: gate.id }))
        .toMatchObject({ status: 403, body: { error: { code: 'forbidden' } } })
      expect(await call('alice', 'POST', '/api/posts/999/bindings', { actor_bot_id: actor.id, gate_bot_id: gate.id }))
        .toMatchObject({ status: 404, body: { error: { code: 'post_not_found' } } })

      expect(await call('alice', 'GET', `/api/posts/${post.id}/bindings`)).toMatchObject({ status: 200, body: { bindings: [{ id }] } })
      expect(await call('bob', 'GET', `/api/bindings/${id}`)).toMatchObject({ status: 200, body: { binding: { id } } })
      expect(await call('alice', 'GET', '/api/bindings/999')).toMatchObject({ status: 404, body: { error: { code: 'binding_not_found' } } })

      expect(await call('bob', 'POST', `/api/bindings/${id}/pause`)).toMatchObject({ status: 403, body: { error: { code: 'forbidden' } } })
      expect(await call('alice', 'POST', `/api/bindings/${id}/pause`)).toMatchObject({ status: 200, body: { binding: { state: 'paused', pause_reason: 'user' } } })
      expect(await call('alice', 'POST', `/api/bindings/${id}/pause`)).toMatchObject({ status: 409, body: { error: { code: 'invalid_transition' } } })
      expect(await call('alice', 'POST', `/api/bindings/${id}/resume`))
        .toMatchObject({ status: 200, body: { binding: { state: 'active', epoch: 2, rounds: 0, pause_reason: null } } })
      expect(await call('alice', 'POST', `/api/bindings/${id}/stop`)).toMatchObject({ status: 200, body: { binding: { state: 'stopped', stop_reason: 'owner' } } })
      expect(await call('alice', 'POST', `/api/bindings/${id}/resume`)).toMatchObject({ status: 409, body: { error: { code: 'invalid_transition' } } })
      expect(await call('alice', 'POST', `/api/bindings/${id}/jump`)).toMatchObject({ status: 404, body: { error: { code: 'not_found' } } })

      const second = await call('alice', 'POST', `/api/posts/${post.id}/bindings`, { actor_bot_id: actor.id, gate_bot_id: gate.id })
      expect(second.status).toBe(201)
      await call('alice', 'PATCH', `/api/boards/bugs/posts/${post.number}`, { state: 'closed' })
      expect(await call('alice', 'GET', `/api/bindings/${second.body.binding.id}`))
        .toMatchObject({ status: 200, body: { binding: { state: 'stopped', stop_reason: 'thread_closed' } } })
      expect(await call('alice', 'POST', `/api/posts/${post.id}/bindings`, { actor_bot_id: actor.id, gate_bot_id: gate.id }))
        .toMatchObject({ status: 409, body: { error: { code: 'post_closed' } } })
    } finally { await server.close() }
  })

  it('serves runner snapshots and records actor replies and Gate decisions for the runner only', async () => {
    const { server, call, post, advance, bots } = await served('runner')
    try {
      const { actor, gate } = await bots()
      const created = await call('alice', 'POST', `/api/posts/${post.id}/bindings`, { actor_bot_id: actor.id, gate_bot_id: gate.id, idle_seconds: 60, max_rounds: 2 })
      const id = created.body.binding.id as number
      const key = (round: number, epoch = 1) => `actor:${id}:epoch:${epoch}:round:${round}`

      expect(await call('runner', 'GET', '/api/runner/bindings')).toMatchObject({ status: 200, body: { pendingGate: [], due: [] } })
      advance(61)
      const snapshots = await call('runner', 'GET', '/api/runner/bindings')
      expect(snapshots.body.due).toHaveLength(1)
      expect(snapshots.body.due[0]).toMatchObject({
        id, epoch: 1, rounds: 0, pending_gate_round: null, owner_login: 'alice', last_activity_at: '2026-01-01T00:00:00.000Z',
        next_due_at: '2026-01-01T00:01:00.000Z', post: { id: post.id, board: 'bugs', number: post.number, title: 'Crash on start', state: 'open' },
        actor: { id: actor.id, user: { login: 'frontend-newbie', bot: true } }, gate: { id: gate.id, user: { login: 'gatekeeper', bot: true } },
      })
      expect(JSON.stringify(snapshots.body)).not.toContain('token')

      expect(await call('alice', 'POST', `/api/runner/bindings/${id}/actor-replies`, { body: 'Round one.', idempotency_key: key(1) }))
        .toMatchObject({ status: 403, body: { error: { code: 'forbidden' } } })

      const replied = await call('runner', 'POST', `/api/runner/bindings/${id}/actor-replies`, { body: 'Round one.', idempotency_key: key(1) })
      expect(replied.status).toBe(201)
      expect(replied.body).toMatchObject({
        created: true, reply: { author: { login: 'frontend-newbie', bot: true }, body: 'Round one.' },
        binding: { rounds: 1, pending_gate_round: 1, state: 'active' },
      })
      const retry = await call('runner', 'POST', `/api/runner/bindings/${id}/actor-replies`, { body: 'Round one.', idempotency_key: key(1) })
      expect(retry).toMatchObject({ status: 200, body: { created: false, reply: { id: replied.body.reply.id }, binding: { rounds: 1 } } })

      const pending = await call('runner', 'GET', '/api/runner/bindings')
      expect(pending.body.pendingGate.map((row: { id: number }) => row.id)).toEqual([id])
      expect(pending.body.due).toEqual([])
      expect(await call('runner', 'POST', `/api/runner/bindings/${id}/actor-replies`, { body: 'Too early.', idempotency_key: key(2) }))
        .toMatchObject({ status: 409, body: { error: { code: 'gate_pending' } } })
      expect(await call('runner', 'POST', `/api/runner/bindings/${id}/gate-decisions`, { round: 2, decision: 'continue' }))
        .toMatchObject({ status: 409, body: { error: { code: 'stale_gate_decision' } } })
      expect(await call('runner', 'POST', `/api/runner/bindings/${id}/gate-decisions`, { round: 1, decision: 'continue' }))
        .toMatchObject({ status: 200, body: { binding: { state: 'active', pending_gate_round: null, gate_judged_rounds: 1 } } })
      expect(await call('runner', 'POST', `/api/runner/bindings/${id}/actor-replies`, { body: 'Not idle yet.', idempotency_key: key(2) }))
        .toMatchObject({ status: 409, body: { error: { code: 'not_due' } } })

      advance(61)
      expect(await call('runner', 'POST', `/api/runner/bindings/${id}/actor-replies`, { body: 'Round two.', idempotency_key: key(2) }))
        .toMatchObject({ status: 201, body: { binding: { state: 'paused', pause_reason: 'max_rounds', rounds: 2, pending_gate_round: null } } })

      expect(await call('alice', 'POST', `/api/bindings/${id}/resume`)).toMatchObject({ status: 200, body: { binding: { epoch: 2 } } })
      advance(61)
      expect(await call('runner', 'POST', `/api/runner/bindings/${id}/actor-replies`, { body: 'Round one.', idempotency_key: key(1) }))
        .toMatchObject({ status: 409, body: { error: { code: 'key_conflict' } } })
      expect(await call('runner', 'POST', `/api/runner/bindings/${id}/actor-replies`, { body: 'Fresh round.', idempotency_key: key(1, 2) }))
        .toMatchObject({ status: 201, body: { binding: { epoch: 2, rounds: 1, pending_gate_round: 1 } } })
      expect(await call('runner', 'POST', `/api/runner/bindings/${id}/gate-decisions`, { round: 1, decision: 'escalate', reason: 'Needs a human.' }))
        .toMatchObject({ status: 200, body: { binding: { state: 'paused', pause_reason: 'gate_escalation', pending_gate_round: null } } })
      expect(await call('runner', 'POST', `/api/runner/bindings/${id}/actor-replies`, { body: 'After escalation.', idempotency_key: key(2, 2) }))
        .toMatchObject({ status: 409, body: { error: { code: 'binding_inactive' } } })

      expect(await call('alice', 'POST', `/api/bindings/${id}/resume`)).toMatchObject({ status: 200 })
      advance(61)
      await call('runner', 'POST', `/api/runner/bindings/${id}/actor-replies`, { body: 'Third budget.', idempotency_key: key(1, 3) })
      expect(await call('runner', 'POST', `/api/runner/bindings/${id}/gate-decisions`, { round: 1, decision: 'error' }))
        .toMatchObject({ status: 200, body: { binding: { state: 'paused', pause_reason: 'gate_error' } } })
      expect(await call('runner', 'POST', '/api/runner/bindings/999/gate-decisions', { round: 1, decision: 'continue' }))
        .toMatchObject({ status: 404, body: { error: { code: 'binding_not_found' } } })
    } finally { await server.close() }
  })
})

describe('forum bot API client', () => {
  const owner = { id: 1, login: 'alice', name: 'Alice', bot: false, created_at: '2026-01-01T00:00:00.000Z' }
  const botUser = { id: 2, login: 'frontend-newbie', name: 'frontend-newbie', bot: true, created_at: '2026-01-01T00:00:00.000Z' }
  const bot = { id: 1, owner, user: botUser, persona: 'You are a curious reviewer.', idle_seconds: 180, max_rounds: 6,
    created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z' }
  const post = { id: 5, board: 'bugs', number: 1, title: 'Crash on start', body: 'It crashes.', state: 'open' as const, author: owner,
    labels: [], reply_count: 0, created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', closed_at: null, path: '/boards/bugs/posts/1' }
  const binding = { id: 3, post, owner, actor: bot, gate: { ...bot, id: 2, user: { ...botUser, id: 3, login: 'gatekeeper' } },
    state: 'active' as const, pause_reason: null, stop_reason: null, idle_seconds: 180, max_rounds: 6, epoch: 1, rounds: 0,
    gate_judged_rounds: 0, pending_gate_round: null, created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z' }
  const snapshot = { id: 3, state: 'active' as const, pause_reason: null, stop_reason: null, idle_seconds: 180, max_rounds: 6, epoch: 1, rounds: 0,
    gate_judged_rounds: 0, pending_gate_round: null, last_activity_at: '2026-01-01T00:00:00.000Z', next_due_at: '2026-01-01T00:03:00.000Z',
    owner_login: 'alice', post: { id: 5, board: 'bugs', number: 1, title: 'Crash on start', state: 'open' as const, path: '/boards/bugs/posts/1' },
    actor: bot, gate: { ...bot, id: 2, user: { ...botUser, id: 3, login: 'gatekeeper' } } }

  it('parses representative bot, binding and runner payloads and rejects malformed ones', () => {
    expect(BotResponseSchema.parse({ bot })).toEqual({ bot })
    expect(BotsResponseSchema.parse({ bots: [bot] })).toEqual({ bots: [bot] })
    expect(BindingResponseSchema.parse({ binding })).toEqual({ binding })
    expect(BindingsResponseSchema.parse({ bindings: [binding] })).toEqual({ bindings: [binding] })
    expect(RunnerBindingsResponseSchema.parse({ pendingGate: [snapshot], due: [] })).toEqual({ pendingGate: [snapshot], due: [] })
    expect(ActorReplyResponseSchema.parse({
      reply: { id: 9, post: { board: 'bugs', number: 1, title: 'Crash on start' }, author: botUser, body: 'Round one.', reply_to: null,
        created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', path: '/boards/bugs/posts/1/replies/9' },
      created: true, binding,
    }).created).toBe(true)

    // A definition is parsed down to its public fields, so a stray credential never reaches a caller.
    expect(JSON.stringify(BotResponseSchema.parse({ bot: { ...bot, user: { ...botUser, token: 'frm_secret' } } }))).not.toContain('token')

    expect(() => BotResponseSchema.parse({ bot: { ...bot, persona: 42 } })).toThrow()
    expect(() => BotResponseSchema.parse({ bot: { ...bot, idle_seconds: '180' } })).toThrow()
    expect(() => BotResponseSchema.parse({ bot: { ...bot, user: { ...botUser, bot: 'yes' } } })).toThrow()
    expect(() => BindingResponseSchema.parse({ binding: { ...binding, state: 'running' } })).toThrow()
    expect(() => BindingResponseSchema.parse({ binding: { ...binding, pause_reason: 'because' } })).toThrow()
    expect(() => BindingResponseSchema.parse({ binding: { ...binding, pending_gate_round: '1' } })).toThrow()
    expect(() => RunnerBindingsResponseSchema.parse({ pendingGate: [], due: [{ ...snapshot, next_due_at: undefined }] })).toThrow()
    expect(() => RunnerBindingsResponseSchema.parse({ pendingGate: [], due: [{ ...snapshot, post: { ...snapshot.post, state: 'archived' } }] })).toThrow()
    expect(() => RunnerBindingsResponseSchema.parse({ pendingGate: [] })).toThrow()

    expect(BotInputSchema.parse({ login: 'frontend-newbie', persona: 'x' })).toEqual({ login: 'frontend-newbie', persona: 'x' })
    expect(() => BotInputSchema.parse({ login: 'frontend-newbie' })).toThrow()
    expect(ActorReplyInputSchema.parse({ body: 'Round one.', idempotency_key: 'actor:3:epoch:1:round:1' }))
      .toEqual({ body: 'Round one.', idempotency_key: 'actor:3:epoch:1:round:1' })
    expect(() => ActorReplyInputSchema.parse({ body: 'Round one.' })).toThrow()
    expect(GateDecisionInputSchema.parse({ round: 1, decision: 'escalate' })).toEqual({ round: 1, decision: 'escalate' })
    expect(() => GateDecisionInputSchema.parse({ round: 1, decision: 'maybe' })).toThrow()
  })

  it('drives bots, bindings and runner operations against a served forum', async () => {
    const { server, post: thread, advance } = await served('runner')
    try {
      const ownerConfig = { url: server.url, token: 'alice-token-123' }
      const runnerConfig = { url: server.url, token: 'runner-token-12' }
      const actor = await createForumBot(ownerConfig, { login: 'frontend-newbie', persona: 'You are a curious reviewer.' })
      const gate = await createForumBot(ownerConfig, { login: 'gatekeeper', persona: 'You judge each round.' })
      expect((await listForumBots(ownerConfig)).map(row => row.user.login)).toEqual(['frontend-newbie', 'gatekeeper'])
      expect((await getForumBot(ownerConfig, actor.id)).user).toMatchObject({ login: 'frontend-newbie', bot: true })
      expect(await updateForumBot(ownerConfig, actor.id, { max_rounds: 2 })).toMatchObject({ max_rounds: 2 })

      const bound = await createForumBinding(ownerConfig, thread.id, { actor_bot_id: actor.id, gate_bot_id: gate.id, idle_seconds: 60 })
      expect(bound).toMatchObject({ state: 'active', epoch: 1, rounds: 0, idle_seconds: 60, max_rounds: 2 })
      expect((await listForumPostBindings(ownerConfig, thread.id)).map(row => row.id)).toEqual([bound.id])
      expect((await getForumBinding(ownerConfig, bound.id)).gate.id).toBe(gate.id)
      expect(await controlForumBinding(ownerConfig, bound.id, 'pause')).toMatchObject({ state: 'paused', pause_reason: 'user' })
      expect(await controlForumBinding(ownerConfig, bound.id, 'resume')).toMatchObject({ state: 'active', epoch: 2 })

      expect(await fetchRunnerBindings(runnerConfig)).toEqual({ pendingGate: [], due: [] })
      advance(61)
      const due = await fetchRunnerBindings(runnerConfig)
      expect(due.due.map(row => row.id)).toEqual([bound.id])
      expect(due.due[0]).toMatchObject({ epoch: 2, owner_login: 'alice', actor: { id: actor.id }, gate: { id: gate.id } })
      expect(JSON.stringify(due)).not.toContain('token')

      const replied = await postActorReply(runnerConfig, bound.id, { body: 'Round one.', idempotency_key: `actor:${bound.id}:epoch:2:round:1` })
      expect(replied).toMatchObject({ created: true, reply: { author: { login: 'frontend-newbie', bot: true } }, binding: { rounds: 1, pending_gate_round: 1 } })
      expect(await postActorReply(runnerConfig, bound.id, { body: 'Round one.', idempotency_key: `actor:${bound.id}:epoch:2:round:1` }))
        .toMatchObject({ created: false, reply: { id: replied.reply.id } })
      await expect(postActorReply(runnerConfig, bound.id, { body: 'Too early.', idempotency_key: `actor:${bound.id}:epoch:2:round:2` }))
        .rejects.toMatchObject({ status: 409, code: 'gate_pending' })
      expect(await postGateDecision(runnerConfig, bound.id, { round: 1, decision: 'continue' }))
        .toMatchObject({ state: 'active', gate_judged_rounds: 1, pending_gate_round: null })
      await expect(postGateDecision(runnerConfig, bound.id, { round: 2, decision: 'continue' }))
        .rejects.toMatchObject({ status: 409, code: 'stale_gate_decision' })
      await expect(fetchRunnerBindings(ownerConfig)).rejects.toMatchObject({ status: 403, code: 'forbidden' })
      await expect(createForumBot(ownerConfig, { login: 'frontend-newbie', persona: 'again' }))
        .rejects.toMatchObject({ status: 409, code: 'user_exists' })
    } finally { await server.close() }
  })
})

/** A forum database on disk, driven through the CLI exactly as an operator drives it. */
async function cliForum() {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-forum-cli-'))
  directories.push(directory)
  const db = join(directory, 'forum.db')
  const run = async (...argv: string[]) => {
    const out: string[] = []
    const err: string[] = []
    const code = await main([...argv, '--db', db], { stdout: text => out.push(text), stderr: text => err.push(text) })
    return { code, out, err, json: (): any => JSON.parse(out[0] ?? 'null') }
  }
  await run('user', 'add', 'alice', '--name', 'Alice', '--token', 'alice-token-123')
  await run('user', 'add', 'bob', '--token', 'bob-token-1234')
  await run('user', 'add', 'runner', '--token', 'runner-token-12')
  await run('board', 'add', 'bugs', 'Bugs')
  const { post, second, bobsPost } = (() => {
    const store = new ForumStore(db)
    try {
      const alice = store.findUserByToken('alice-token-123')!
      const bob = store.findUserByToken('bob-token-1234')!
      return {
        post: store.createPost(alice.id, 'bugs', { title: 'Crash on start', body: 'It crashes.' }),
        second: store.createPost(alice.id, 'bugs', { title: 'Second', body: '' }),
        bobsPost: store.createPost(bob.id, 'bugs', { title: 'Bob thread', body: '' }),
      }
    } finally { store.close() }
  })()
  const actor = (await run('bot', 'add', 'frontend-newbie', '--persona', 'You are a curious reviewer.', '--token', 'alice-token-123')).json().bot
  const gate = (await run('bot', 'add', 'gatekeeper', '--persona', 'You judge each round.', '--token', 'alice-token-123')).json().bot
  return { db, run, post, second, bobsPost, actor, gate }
}

/** Runs `serve`, lets `whileServing` talk to it, then stops it the way a signal would without signalling the test process. */
async function serveUntilStopped(argv: string[], whileServing: (url: string) => Promise<void>) {
  const out: string[] = []
  const err: string[] = []
  const stops: Array<() => void> = []
  const original = process.once.bind(process)
  let armed: () => void = () => {}
  const ready = new Promise<void>(resolve => { armed = resolve })
  process.once = ((event: string, listener: () => void) => {
    if (event === 'SIGINT' || event === 'SIGTERM') { stops.push(listener); armed(); return process }
    return (original as unknown as (event: string, listener: () => void) => NodeJS.Process)(event, listener)
  }) as unknown as typeof process.once
  try {
    const running = main(argv, { stdout: text => out.push(text), stderr: text => err.push(text) })
    await Promise.race([ready, running])
    if (stops.length) {
      const url = out[0]?.match(/listening at (\S+)/)?.[1] ?? ''
      try { await whileServing(url) } finally { for (const stop of stops.splice(0)) stop() }
    }
    return { code: await running, out, err }
  } finally { process.once = original as unknown as typeof process.once }
}

describe('forum bot CLI', () => {
  const runnerStatus = async (url: string, token: string): Promise<number> =>
    (await fetch(`${url}/api/runner/bindings`, { headers: { authorization: `Bearer ${token}` } })).status

  it('serves with a runner account and authorizes runner endpoints for that account alone', async () => {
    const { db, run } = await cliForum()
    const missing = await run('serve', '--runner', 'ghost', '--port', '0')
    expect(missing.code).toBe(1)
    expect(missing.err[0]).toContain('Runner account ghost does not exist')

    const plain = await serveUntilStopped(['serve', '--db', db, '--port', '0'], async url => {
      expect(await runnerStatus(url, 'runner-token-12')).toBe(403)
    })
    expect(plain.code).toBe(0)
    expect(plain.out[0]).not.toContain('(runner')

    const served = await serveUntilStopped(['serve', '--db', db, '--port', '0', '--runner', 'runner'], async url => {
      expect(await runnerStatus(url, 'runner-token-12')).toBe(200)
      expect(await runnerStatus(url, 'alice-token-123')).toBe(403)
      expect(await runnerStatus(url, 'bob-token-1234')).toBe(403)
    })
    expect(served.out[0]).toContain('(runner runner)')
    expect(served.code).toBe(0)
  })

  it('creates, lists and updates Bot definitions as the token owner without printing a token', async () => {
    const { run, actor } = await cliForum()
    const created = await run('bot', 'add', 'helper', '--persona', 'You answer questions.', '--token', 'alice-token-123')
    expect(created.code).toBe(0)
    expect(created.json().bot).toMatchObject({
      persona: 'You answer questions.', idle_seconds: 180, max_rounds: 6,
      owner: { login: 'alice', bot: false }, user: { login: 'helper', bot: true },
    })
    expect(created.out[0]).not.toContain('token')
    expect(created.out[0]).not.toContain('frm_')

    const named = await run('bot', 'add', 'named', '--name', 'Named Bot', '--persona', 'You summarize.', '--idle-seconds', '30', '--max-rounds', '2',
      '--token', 'alice-token-123')
    expect(named.json().bot).toMatchObject({ user: { login: 'named', name: 'Named Bot' }, idle_seconds: 30, max_rounds: 2 })

    const listed = await run('bot', 'list', '--token', 'alice-token-123')
    expect(listed.json().bots.map((bot: { user: { login: string } }) => bot.user.login)).toEqual(['frontend-newbie', 'gatekeeper', 'helper', 'named'])
    expect(listed.out[0]).not.toContain('token')
    expect(listed.out[0]).not.toContain('frm_')
    expect((await run('bot', 'list', '--token', 'bob-token-1234')).json().bots).toEqual([])

    const updated = await run('bot', 'update', String(actor.id), '--persona', 'You ask short questions.', '--idle-seconds', '45', '--max-rounds', '3',
      '--token', 'alice-token-123')
    expect(updated.json().bot).toMatchObject({ persona: 'You ask short questions.', idle_seconds: 45, max_rounds: 3, user: { login: 'frontend-newbie' } })
    expect((await run('bot', 'list', '--token', 'alice-token-123')).json().bots[0]).toMatchObject({ persona: 'You ask short questions.' })

    const rejected = async (...argv: string[]) => {
      const result = await run(...argv)
      expect(result.code).toBe(1)
      return result.err[0] ?? ''
    }
    expect(await rejected('bot', 'add', 'no-persona', '--token', 'alice-token-123')).toContain('bot add needs --persona')
    expect(await rejected('bot', 'add', 'no-owner', '--persona', 'x')).toContain('--token is required')
    expect(await rejected('bot', 'add', 'ghost-owner', '--persona', 'x', '--token', 'ghost-token')).toContain('Unknown --token')
    expect(await rejected('bot', 'add', 'bad-idle', '--persona', 'x', '--idle-seconds', 'soon', '--token', 'alice-token-123'))
      .toContain('--idle-seconds must be a non-negative integer')
    expect(await rejected('bot', 'add', 'out-of-range', '--persona', 'x', '--idle-seconds', '0', '--token', 'alice-token-123'))
      .toContain('idle_seconds must be an integer between 1 and 86400')
    expect(await rejected('bot', 'add', 'frontend-newbie', '--persona', 'x', '--token', 'alice-token-123')).toContain('Login already exists')
    expect(await rejected('bot', 'update', String(actor.id), '--persona', 'hijacked', '--token', 'bob-token-1234'))
      .toContain('Only the owner can update this Bot')
    expect(await rejected('bot', 'update', String(actor.id), '--token', 'alice-token-123'))
      .toContain('bot update needs --persona, --idle-seconds, or --max-rounds')
    expect(await rejected('bot', 'update', 'abc', '--persona', 'x', '--token', 'alice-token-123')).toContain('bot update takes one bot id')
    expect(await rejected('bot', 'update', '999', '--persona', 'x', '--token', 'alice-token-123')).toContain('Bot not found')
    expect(await rejected('bot', 'jump', '--token', 'alice-token-123')).toContain('Unknown bot action; use add, list, or update')
  })

  it('binds, lists and controls thread bindings with the same rules as the HTTP API', async () => {
    const { db, run, post, second, bobsPost, actor, gate } = await cliForum()
    const bound = await run('bind', 'add', String(post.id), '--actor', String(actor.id), '--gate', String(gate.id), '--token', 'alice-token-123')
    expect(bound.code).toBe(0)
    const binding = bound.json().binding
    expect(binding).toMatchObject({
      state: 'active', pause_reason: null, stop_reason: null, epoch: 1, rounds: 0, gate_judged_rounds: 0, pending_gate_round: null,
      idle_seconds: 180, max_rounds: 6, actor: { id: actor.id }, gate: { id: gate.id }, post: { id: post.id }, owner: { login: 'alice' },
    })
    expect(bound.out[0]).not.toContain('token')

    const overridden = await run('bind', 'add', String(second.id), '--actor', String(actor.id), '--gate', String(gate.id),
      '--idle-seconds', '45', '--max-rounds', '3', '--token', 'alice-token-123')
    expect(overridden.json().binding).toMatchObject({ idle_seconds: 45, max_rounds: 3 })

    const listed = await run('bind', 'list', '--token', 'alice-token-123')
    expect(listed.json().bindings.map((row: { id: number }) => row.id)).toEqual([binding.id, overridden.json().binding.id])
    const filtered = await run('bind', 'list', '--post', String(second.id), '--token', 'alice-token-123')
    expect(filtered.json().bindings.map((row: { id: number }) => row.id)).toEqual([overridden.json().binding.id])
    expect((await run('bind', 'list', '--token', 'bob-token-1234')).json().bindings).toEqual([])

    // A consumed round is visible to the CLI, and resuming starts a fresh budget epoch.
    const consumed = (() => {
      const store = new ForumStore(db, { clock: () => '2030-01-01T00:00:00.000Z' })
      try {
        return store.actorReply(binding.id, { body: 'Round one.', idempotency_key: `actor:${binding.id}:epoch:1:round:1` }).binding
      } finally { store.close() }
    })()
    expect(consumed).toMatchObject({ rounds: 1, pending_gate_round: 1 })

    const paused = await run('bind', 'pause', String(binding.id), '--token', 'alice-token-123')
    expect(paused.json().binding).toMatchObject({ state: 'paused', pause_reason: 'user', stop_reason: null })
    const resumed = await run('bind', 'resume', String(binding.id), '--token', 'alice-token-123')
    expect(resumed.json().binding).toMatchObject({
      state: 'active', pause_reason: null, stop_reason: null, epoch: 2, rounds: 0, gate_judged_rounds: 0, pending_gate_round: null,
    })
    const stopped = await run('bind', 'stop', String(binding.id), '--token', 'alice-token-123')
    expect(stopped.json().binding).toMatchObject({ state: 'stopped', stop_reason: 'owner' })

    const rejected = async (...argv: string[]) => {
      const result = await run(...argv)
      expect(result.code).toBe(1)
      return result.err[0] ?? ''
    }
    expect(await rejected('bind', 'add', String(post.id), '--actor', String(actor.id), '--token', 'alice-token-123'))
      .toContain('bind add needs --actor and --gate bot ids')
    expect(await rejected('bind', 'add', String(post.id), '--actor', String(actor.id), '--gate', String(actor.id), '--token', 'alice-token-123'))
      .toContain('gate_bot_id must be a different Bot than the actor')
    expect(await rejected('bind', 'add', String(post.id), '--actor', '999', '--gate', String(gate.id), '--token', 'alice-token-123')).toContain('Bot not found')
    expect(await rejected('bind', 'add', 'abc', '--actor', String(actor.id), '--gate', String(gate.id), '--token', 'alice-token-123'))
      .toContain('bind add takes one post id')
    expect(await rejected('bind', 'add', String(bobsPost.id), '--actor', String(actor.id), '--gate', String(gate.id), '--token', 'bob-token-1234'))
      .toContain('Both Bots must belong to the binding owner')
    expect(await rejected('bind', 'add', String(post.id), '--actor', String(actor.id), '--gate', String(gate.id), '--token', 'bob-token-1234'))
      .toContain('Only the thread author can bind Bots to this post')
    expect(await rejected('bind', 'add', String(second.id), '--actor', String(actor.id), '--gate', String(gate.id), '--token', 'alice-token-123'))
      .toContain('This post already has a live binding')
    expect(await rejected('bind', 'pause', String(binding.id), '--token', 'bob-token-1234')).toContain('Only the binding owner can pause it')
    expect(await rejected('bind', 'pause', '999', '--token', 'alice-token-123')).toContain('Binding not found')
    expect(await rejected('bind', 'resume', String(binding.id), '--token', 'alice-token-123')).toContain('Only a paused binding can be resumed')
    expect(await rejected('bind', 'stop', String(binding.id), '--token', 'alice-token-123')).toContain('A stopped binding cannot change again')
    expect(await rejected('bind', 'list', '--post', 'abc', '--token', 'alice-token-123')).toContain('--post must be a post id')
    expect(await rejected('bind', 'jump', String(binding.id), '--token', 'alice-token-123'))
      .toContain('Unknown bind action; use add, list, pause, resume, or stop')
  })
})
