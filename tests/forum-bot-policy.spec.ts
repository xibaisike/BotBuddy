/**
 * Integration coverage that forum persona-bot messages pass through the existing Policy admission unchanged: the real forum
 * Triggers, the Forum Source's scope and `settingsPolicy`'s gate decide them, over the real Engine. A bot on the Forum Policy
 * `bots` list becomes an inferred candidate at most, and only while Eval may accept candidates; any other bot is not admitted
 * at all, so no explicit request and no Ticket comes from it. Nothing here is specific to forum bots in `src/policy.ts` or
 * `src/admission.ts`.
 */
import { describe, expect, it, vi } from 'vitest'
import { Engine, MemoryRepositories, threadKey, type Candidate, type OutboundMessage, type Trigger } from '../src/core/index.ts'
import { SettingsSchema, assessmentOutcome, settingsPolicy, type Assessment, type Settings } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { forumKind } from '../src/sources/forum.ts'
import { postTrigger, replyTrigger } from '../src/sources/forum-trigger.ts'
import type { ForumPost, ForumReply, ForumUser } from '../src/sources/forum-api.ts'

const URL = 'http://forum.test'
const AT = '2026-01-01T00:00:00.000Z'
const person = (id: number, login: string): ForumUser => ({ id, login, name: login, bot: false, created_at: AT })
const botUser = (id: number, login: string): ForumUser => ({ id, login, name: login, bot: true, created_at: AT })
const me = person(9, 'agent')
const alice = person(2, 'alice')
const post = (overrides: Partial<ForumPost> = {}): ForumPost => ({
  id: 1, board: 'bugs', number: 1, title: 'Crash on start', body: 'It crashes', state: 'open', author: alice, labels: [], reply_count: 0,
  created_at: AT, updated_at: AT, closed_at: null, path: '/boards/bugs/posts/1', ...overrides,
})
const reply = (author: ForumUser, body: string, id = 1): ForumReply => ({
  id, post: { board: 'bugs', number: 1, title: 'Crash on start' }, author, body, reply_to: null, created_at: AT, updated_at: AT,
  path: `/boards/bugs/posts/1#reply-${id}`,
})

/** Settings with the Forum Source listening to `bugs`, Alice allowed and `frontend-newbie` on the Forum Policy `bots` list. */
function settingsOf(part: Record<string, unknown> = {}, mode: 'auto' | 'observe' | 'off' = 'auto', listen: 'all' | 'mentions' = 'all'): Settings {
  return SettingsSchema.parse({
    policy: { sources: { forum: { allowed: [{ id: 'alice', name: 'Alice' }], bots: [{ id: 'frontend-newbie', name: 'Newbie' }], ...part } } },
    eval: { mode },
    sources: { forum: { enabled: true, config: { url: URL, token: 'agent-token', boards: [{ id: 'bugs', listen }] } } },
  })
}

function harness(settings: Settings) {
  const sources = new SourceRegistry(() => settings)
  sources.register(forumKind)
  const repo = new MemoryRepositories()
  const requests: Candidate[] = []
  const outbox: OutboundMessage[] = []
  const engine = new Engine({
    repo, scope: sources, policy: () => settingsPolicy(settings, sources),
    assessor: { request: candidate => { requests.push(candidate) }, release: vi.fn() },
    executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
    outbox: {
      send: message => { if (!outbox.some(item => item.id === message.id)) outbox.push(message) },
      status: id => outbox.some(item => item.id === id) ? 'pending' : undefined,
      withdraw: () => {},
    },
    now: () => '2026-01-02T00:00:00.000Z',
  })
  /** An assessment that matches every enabled rule and asks for the work, as the assessor would return it. */
  const accepting = (matched: (id: string) => boolean = () => true): Assessment => ({
    decision: 'accept', rule_assessments: settings.policy.rules.filter(rule => rule.enabled).map(rule => ({ rule_id: rule.id, reason: 'judged', matched: matched(rule.id) })),
    direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: 'the thread asks for a fix' },
    title: 'Fix the crash', scope: 'the crash on start', reason: 'asked', intent_evidence: 'the thread asks for a fix', worktree_name: 'fix-crash',
  })
  return { engine, repo, requests, outbox, accepting }
}

/** Receives `trigger`, runs the Eval that holds it, and returns what the gate decided. */
function evaluate(h: ReturnType<typeof harness>, trigger: Trigger) {
  expect(h.engine.receive(trigger)).toBe('stored')
  h.engine.evaluateDue()
  return { candidate: h.requests.at(-1), decisions: h.repo.decisions.byThread(threadKey(trigger.threads[0]!)) }
}

describe('forum bot admission', () => {
  it('admits a listed bot\'s reply as an inferred candidate only, even when it mentions the agent', () => {
    const settings = settingsOf()
    const h = harness(settings)
    const trigger = replyTrigger(reply(botUser(3, 'frontend-newbie'), 'Hi @agent, what makes it crash?'), post(), me, URL)
    expect(trigger).toMatchObject({ human: false, addressed: 'mention', actor: { source: 'forum', id: 'frontend-newbie' } })
    const { candidate } = evaluate(h, trigger)
    expect(candidate).toMatchObject({ strength: 'inferred', triggers: [{ id: trigger.id }] })
    const outcome = assessmentOutcome(h.accepting(), settings, candidate!.strength)
    expect(outcome).toMatchObject({ kind: 'accept', rules: ['copy', 'visual'] })
    const decision = h.engine.decide(trigger.id, { ...outcome, evalId: candidate!.evalId })
    expect(decision).toMatchObject({ kind: 'accept', mandate: { strength: 'inferred', actor: { source: 'forum', id: 'frontend-newbie' },
      basis: { via: 'bot', source: 'forum', row: 'bugs', sender: 'Newbie', addressed: 'mention', observation: { mode: 'auto' } } } })
    expect(h.repo.tickets.list()).toHaveLength(1)
  })

  it('leaves a person\'s mention on the same thread an explicit request, so the bot list adds no authority of its own', () => {
    const h = harness(settingsOf())
    const { candidate } = evaluate(h, replyTrigger(reply(alice, '@agent please fix the crash'), post(), me, URL))
    expect(candidate).toMatchObject({ strength: 'explicit' })
  })

  it('refuses a bot that is not on the Forum Policy list, whatever it says and whether or not it mentions the agent', () => {
    for (const body of ['Bumping this thread', 'Hi @agent, please fix the crash']) {
      const h = harness(settingsOf())
      const trigger = replyTrigger(reply(botUser(4, 'gatekeeper'), body), post(), me, URL)
      const { candidate, decisions } = evaluate(h, trigger)
      expect(candidate).toBeUndefined()
      expect(h.requests).toEqual([])
      expect(decisions).toEqual([expect.objectContaining({ kind: 'ignore', reason: [{ code: 'not_human', triggerId: trigger.id }] })])
      expect(h.repo.tickets.list()).toEqual([])
      expect(h.outbox).toEqual([])
    }
  })

  it('admits nothing from a listed bot while Eval is off, or on a board that receives mentions only', () => {
    const off = harness(settingsOf({}, 'off'))
    const quiet = replyTrigger(reply(botUser(3, 'frontend-newbie'), 'Bumping this thread'), post(), me, URL)
    expect(evaluate(off, quiet)).toMatchObject({ candidate: undefined,
      decisions: [expect.objectContaining({ kind: 'ignore', reason: [expect.objectContaining({ code: 'admission_ignored' })] })] })
    expect(off.repo.tickets.list()).toEqual([])

    const mentions = harness(settingsOf({}, 'auto', 'mentions'))
    expect(evaluate(mentions, quiet)).toMatchObject({ candidate: undefined,
      decisions: [expect.objectContaining({ kind: 'ignore', reason: [expect.objectContaining({ code: 'not_human' })] })] })
    expect(mentions.repo.tickets.list()).toEqual([])
  })

  it('records a listed bot\'s candidate without work while assessments may only observe, or no enabled rule matches', () => {
    const observing = settingsOf({}, 'observe')
    const h = harness(observing)
    const trigger = replyTrigger(reply(botUser(3, 'frontend-newbie'), 'Hi @agent, what makes it crash?'), post(), me, URL)
    const { candidate } = evaluate(h, trigger)
    expect(candidate).toMatchObject({ strength: 'inferred' })
    expect(assessmentOutcome(h.accepting(), observing, candidate!.strength))
      .toMatchObject({ kind: 'ignore', reason: { code: 'observed' }, audit: { would_accept: true } })
    expect(() => h.engine.decide(trigger.id, { kind: 'accept', title: 'Fix', scope: 'small', reason: 'asked', rules: ['copy'], evalId: candidate!.evalId }))
      .toThrow(/notExplicit|explicit/i)
    expect(h.repo.tickets.list()).toEqual([])

    const auto = settingsOf()
    const unmatched = harness(auto)
    const again = replyTrigger(reply(botUser(3, 'frontend-newbie'), 'Hi @agent, what makes it crash?', 2), post(), me, URL)
    const { candidate: second } = evaluate(unmatched, again)
    const outcome = assessmentOutcome(unmatched.accepting(() => false), auto, second!.strength)
    expect(outcome).toMatchObject({ kind: 'ignore', reason: { code: 'noRuleMatched' } })
    expect(unmatched.engine.decide(again.id, { ...outcome, evalId: second!.evalId })).toMatchObject({ kind: 'ignore' })
    expect(unmatched.repo.tickets.list()).toEqual([])
  })

  it('reads a listed bot\'s post on an observed board as an inferred candidate too, and a bot\'s own account as non-human', () => {
    const h = harness(settingsOf())
    const authored = postTrigger(post({ author: botUser(3, 'frontend-newbie'), body: 'It crashes on start, @agent' }), me, URL)
    expect(authored.human).toBe(false)
    expect(evaluate(h, authored).candidate).toMatchObject({ strength: 'inferred' })
    // The agent's own account is never a candidate, whatever it posts.
    const own = harness(settingsOf())
    expect(evaluate(own, postTrigger(post({ author: me }), me, URL)).candidate).toBeUndefined()
  })
})
