/** The Bots module's own database and GitHub persona-bot control plane: definitions, bindings, the round state machine, markers, owed escalations, secret file modes and credential readiness. */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { BOTS_SCHEMA_VERSION, BotsStore } from '../src/bots/store.ts'

let directory: string
let store: BotsStore
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'bots-store-')); store = new BotsStore(join(directory, 'bots.sqlite')) })
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

const botInput = (appLogin: string, fields: Record<string, unknown> = {}) =>
  ({ appLogin, appId: '123', installationId: '456', persona: 'A frontend newbie', privateKey: '-----BEGIN KEY-----\nsecret\n-----END KEY-----', ...fields })
const bindingInput = (actorBotId: string, gateBotId: string, fields: Record<string, unknown> = {}) =>
  ({ repository: 'acme/widgets', issueNumber: 7, actorBotId, gateBotId, issueOpen: true, ownerLogin: 'alice', ...fields })
const due = { issueOpen: true, lastActivityAt: '2026-10-01T00:00:00.000Z', now: Date.parse('2026-10-01T00:10:00.000Z') }
const mode = (path: string): number => statSync(path).mode & 0o777

it('keeps its own state directory, database and App secrets readable by their owner alone', () => {
  store.close()
  const path = join(directory, 'state', 'bots.sqlite')
  store = new BotsStore(path)
  expect([mode(join(directory, 'state')), mode(path)]).toEqual([0o700, 0o600])
  const bot = store.createBot(botInput('secretive[bot]'))
  const secret = join(directory, 'state', 'secrets', `${bot.id}.pem`)
  expect([mode(join(directory, 'state', 'secrets')), mode(secret)]).toEqual([0o700, 0o600])
  expect(readFileSync(secret, 'utf8')).toContain('secret')
})

it('refuses a database written by a newer version of the module', () => {
  const path = join(directory, 'bots.sqlite')
  store.set('schema', BOTS_SCHEMA_VERSION + 1)
  store.close()
  expect(() => new BotsStore(path)).toThrow(/Unsupported Bots database version/)
  store = new BotsStore(join(directory, 'fresh.sqlite'))
})

it('creates persona Bots with defaults, rejects bad logins and fields, and keeps the private key out of every response', () => {
  const bot = store.createBot(botInput('newbie[bot]'))
  expect(bot).toMatchObject({ appLogin: 'newbie[bot]', idleSeconds: 180, maxRounds: 6, owner: 'operator', credentialReady: true })
  expect(bot).not.toHaveProperty('privateKey')
  expect(store.getBot(bot.id)).not.toHaveProperty('privateKey')
  expect(store.listBots()[0]).not.toHaveProperty('privateKey')
  // The secret lives in a restricted file the API never returns, readable only by the owner.
  expect(store.readPrivateKey(bot.id)).toContain('secret')
  // A login already bound to another Bot is a conflict; a login the Policy bots list could never hold is rejected.
  expect(() => store.createBot(botInput('newbie[bot]'))).toThrow(/already uses the login/)
  for (const login of ['newbie', 'newbie_bot[bot]', 'new.bie[bot]']) expect(() => store.createBot(botInput(login))).toThrow(/bot login/)
  for (const fields of [{ persona: '  ' }, { idleSeconds: 0 }, { idleSeconds: 86401 }, { maxRounds: 0 }, { maxRounds: 21 }, { idleSeconds: 1.5 }])
    expect(() => store.createBot(botInput('other[bot]', fields))).toThrow()
  // The owner updates persona and limits within bounds; a new private key replaces the secret without appearing in the view.
  const updated = store.updateBot(bot.id, { persona: 'Updated', idleSeconds: 60, maxRounds: 3, privateKey: 'replacement' })
  expect(updated).toMatchObject({ persona: 'Updated', idleSeconds: 60, maxRounds: 3 })
  expect(updated).not.toHaveProperty('privateKey')
  expect(store.readPrivateKey(bot.id)).toBe('replacement')
  expect(() => store.updateBot(bot.id, { maxRounds: 99 })).toThrow()
  expect(() => store.updateBot('missing', { persona: 'x' })).toThrow(/No Bot/)
  // A Bot's login may be corrected to the App's real `slug[bot]` identity, never to a malformed or already bound one.
  const other = store.createBot(botInput('other[bot]'))
  expect(store.updateBot(bot.id, { appLogin: 'newbie-bot[bot]' }).appLogin).toBe('newbie-bot[bot]')
  expect(store.getBot(bot.id)?.appLogin).toBe('newbie-bot[bot]')
  expect(() => store.updateBot(bot.id, { appLogin: 'other[bot]' })).toThrow(/already uses the login/)
  expect(() => store.updateBot(bot.id, { appLogin: 'newbie' })).toThrow(/bot login/)
  expect(store.getBot(other.id)?.appLogin).toBe('other[bot]')
})

it('reports a Bot created without an App key as not credential-ready, and supplying one later makes it ready without exposing it', () => {
  const keyless = store.createBot({ ...botInput('keyless[bot]'), privateKey: undefined })
  expect(keyless.credentialReady).toBe(false)
  expect(store.getBot(keyless.id)?.credentialReady).toBe(false)
  expect(store.readPrivateKey(keyless.id)).toBeUndefined()
  const supplied = store.updateBot(keyless.id, { privateKey: '-----BEGIN KEY-----\nlater\n-----END KEY-----' })
  expect(supplied.credentialReady).toBe(true)
  expect(supplied).not.toHaveProperty('privateKey')
  expect(store.readPrivateKey(keyless.id)).toContain('later')
  // A definition that keeps its limits keeps its readiness, and a keyless Bot stays keyless until a key arrives.
  expect(store.updateBot(keyless.id, { persona: 'Still ready' }).credentialReady).toBe(true)
  const pending = store.createBot({ ...botInput('pending[bot]'), privateKey: undefined })
  expect(store.updateBot(pending.id, { persona: 'Still keyless' }).credentialReady).toBe(false)
})

it('binds an actor and a distinct Gate Bot to an open issue, enforcing ownership, one live binding, and terminal stop', () => {
  const actor = store.createBot(botInput('actor[bot]'))
  const gate = store.createBot(botInput('gate[bot]'))
  const binding = store.createBinding(bindingInput(actor.id, gate.id))
  expect(binding).toMatchObject({ state: 'active', rounds: 0, epoch: 1, postingState: 'idle', escalationState: 'none', idleSeconds: 180, maxRounds: 6, ownerLogin: 'alice' })
  // Overrides resolve from the actor Bot unless given.
  const overridden = store.createBinding(bindingInput(actor.id, gate.id, { issueNumber: 8, idleSeconds: 30, maxRounds: 2 }))
  expect(overridden).toMatchObject({ idleSeconds: 30, maxRounds: 2 })
  expect(() => store.createBinding(bindingInput(actor.id, actor.id))).toThrow(/distinct/)
  expect(() => store.createBinding(bindingInput(actor.id, 'missing'))).toThrow(/No Gate Bot/)
  expect(() => store.createBinding(bindingInput('missing', gate.id))).toThrow(/No actor Bot/)
  expect(() => store.createBinding(bindingInput(actor.id, gate.id, { issueOpen: false }))).toThrow(/open/)
  expect(() => store.createBinding(bindingInput(actor.id, gate.id))).toThrow(/already has a live binding/)
  // Pause is owner-only and active-only; resume resets the budget and increments the epoch; stop is terminal.
  expect(store.pause(binding.id)).toMatchObject({ state: 'paused', pauseReason: 'user' })
  expect(() => store.pause(binding.id)).toThrow(/active/)
  const resumed = store.resume(binding.id)
  expect(resumed).toMatchObject({ state: 'active', rounds: 0, epoch: 2, pendingGateRound: null, postingState: 'idle', escalationState: 'none' })
  expect(resumed.pauseReason).toBeUndefined()
  expect(() => store.resume(binding.id)).toThrow(/paused/)
  expect(store.stop(binding.id)).toMatchObject({ state: 'stopped', stopReason: 'owner' })
  expect(() => store.resume(binding.id)).toThrow(/paused/)
  expect(() => store.stop(binding.id)).toThrow(/stopped/)
  // A closed issue stops its live binding idempotently; a stopped issue frees the live-binding slot.
  expect(store.closeIssue(overridden.id)).toMatchObject({ state: 'stopped', stopReason: 'issue_closed' })
  expect(store.closeIssue(overridden.id)).toMatchObject({ state: 'stopped' })
  expect(store.createBinding(bindingInput(actor.id, gate.id, { issueNumber: 8 })).state).toBe('active')
  expect(store.liveBindings().map(item => item.issueNumber)).toEqual([8])
})

it('runs the reserve→post→confirm round flow with epoch markers, Gate gating, max-round escalation, and fail-closed post errors', () => {
  const actor = store.createBot(botInput('actor[bot]'))
  const gate = store.createBot(botInput('gate[bot]'))
  const binding = store.createBinding(bindingInput(actor.id, gate.id, { maxRounds: 2 }))
  const id = binding.id
  // A reserved round posts once; confirm returns posting to idle and sets the pending Gate, blocking the next reserve.
  const first = store.reserveRound(id, { ...due, body: 'Question 1' })
  expect(first).toMatchObject({ round: 1, epoch: 1, body: 'Question 1' })
  expect(first.marker).toBe(`<!-- dsh-github-bot:${id}:epoch:1:round:1 -->`)
  expect(store.getBinding(id)).toMatchObject({ rounds: 1, postingState: 'posting', postingRound: 1, pendingMarker: first.marker })
  expect(() => store.reserveRound(id, { ...due, body: 'again' })).toThrow(/not eligible/)
  const confirmed = store.confirmPost(id)
  expect(confirmed).toMatchObject({ postingState: 'idle', lastPostedRound: 1, pendingGateRound: 1, pendingBody: null, pendingMarker: null })
  // Confirm is idempotent, and a second round is reservable once the Gate continues.
  expect(store.confirmPost(id).pendingGateRound).toBe(1)
  expect(() => store.reserveRound(id, { ...due, body: 'Question 2' })).toThrow(/not eligible/)
  expect(() => store.recordGate(id, { round: 99, decision: 'continue' })).toThrow(/pending round/)
  expect(store.recordGate(id, { round: 1, decision: 'continue' })).toMatchObject({ pendingGateRound: null, gateJudgedRounds: 1, state: 'active' })
  const second = store.reserveRound(id, { ...due, body: 'Question 2' })
  expect(second.marker).toBe(`<!-- dsh-github-bot:${id}:epoch:1:round:2 -->`)
  // The final allowed round pauses at the limit and owes an owner escalation in the same transaction.
  const maxed = store.confirmPost(id)
  expect(maxed).toMatchObject({ state: 'paused', pauseReason: 'max_rounds', rounds: 2, escalationState: 'pending', pendingGateRound: null })
  expect(maxed.escalationMarker).toBe(`<!-- dsh-github-bot:${id}:epoch:1:escalation:max_rounds -->`)
  expect(maxed.escalationBody).toContain('@alice')
  expect(() => store.reserveRound(id, { ...due, body: 'x' })).toThrow(/not eligible/)
  expect(store.clearEscalation(id).escalationState).toBe('none')
  // Resume starts a fresh epoch so round 1 cannot match the previous budget's comment.
  const resumed = store.resume(id)
  expect(resumed).toMatchObject({ epoch: 2, rounds: 0, escalationState: 'none' })
  expect(store.reserveRound(id, { ...due, body: 'New budget' }).marker).toBe(`<!-- dsh-github-bot:${id}:epoch:2:round:1 -->`)
})

it('fails closed on a permanent post error and records Gate escalation/error pauses with owed escalations', () => {
  const actor = store.createBot(botInput('actor[bot]'))
  const gate = store.createBot(botInput('gate[bot]'))
  const binding = store.createBinding(bindingInput(actor.id, gate.id))
  const id = binding.id
  // A transient failure leaves the round reserved for retry; a permanent one pauses and owes an escalation.
  store.reserveRound(id, { ...due, body: 'Q' })
  expect(store.failPost(id, false).postingState).toBe('posting')
  const failed = store.failPost(id, true)
  expect(failed).toMatchObject({ state: 'paused', pauseReason: 'post_error', postingState: 'idle', escalationState: 'pending' })
  expect(failed.escalationMarker).toContain('escalation:post_error')
  store.resume(id)
  // Gate escalate and error both pause fail-closed with an owed escalation mentioning the owner.
  store.reserveRound(id, { ...due, body: 'Q' })
  store.confirmPost(id)
  const escalated = store.recordGate(id, { round: 1, decision: 'escalate', body: '@alice please decide' })
  expect(escalated).toMatchObject({ state: 'paused', pauseReason: 'gate_escalation', escalationState: 'pending', escalationBody: '@alice please decide' })
  store.resume(id)
  store.reserveRound(id, { ...due, body: 'Q' })
  store.confirmPost(id)
  expect(store.recordGate(id, { round: 1, decision: 'error' })).toMatchObject({ state: 'paused', pauseReason: 'gate_error', escalationState: 'pending' })
  // An ineligible reserve (not due, closed issue, exhausted budget) consumes no round.
  store.resume(id)
  expect(() => store.reserveRound(id, { ...due, now: Date.parse('2026-10-01T00:01:00.000Z'), body: 'x' })).toThrow(/idle threshold/)
  expect(() => store.reserveRound(id, { ...due, issueOpen: false, body: 'x' })).toThrow(/not eligible/)
  expect(store.getBinding(id)!.rounds).toBe(0)
})

it('leaves the store as it was when a transition fails part-way', () => {
  expect(() => store.atomic(() => { store.createBot(botInput('undone[bot]')); throw new Error('boom') })).toThrow('boom')
  expect(store.listBots()).toEqual([])
  expect(store.get<number>('schema')).toBe(BOTS_SCHEMA_VERSION)
})

it('refuses to bind a Bot without an App key, and keeps a dismissed App login dismissed across restarts', () => {
  const keyless = store.createBot({ ...botInput('keyless[bot]'), privateKey: undefined })
  const gate = store.createBot(botInput('gate[bot]'))
  expect(() => store.createBinding(bindingInput(keyless.id, gate.id))).toThrow(/actor Bot has no App private key/)
  expect(() => store.createBinding(bindingInput(gate.id, keyless.id))).toThrow(/Gate Bot has no App private key/)
  expect(store.listBindings()).toEqual([])
  store.updateBot(keyless.id, { privateKey: '-----BEGIN KEY-----\nlater\n-----END KEY-----' })
  expect(store.createBinding(bindingInput(keyless.id, gate.id)).state).toBe('active')

  // A Bot a binding still uses cannot be dismissed, so a dismissal never strands a binding; an unbound one loses its definition and key.
  const spare = store.createBot(botInput('spare[bot]'))
  expect(() => store.dismissApp('keyless[bot]')).toThrow(/Stop the bindings/)
  expect(() => store.dismissApp('not a login')).toThrow(/bot login/)
  store.dismissApp('spare[bot]')
  expect(store.getBot(spare.id)).toBeUndefined()
  expect(existsSync(join(directory, 'secrets', `${spare.id}.pem`))).toBe(false)
  expect(store.dismissedLogins()).toEqual(['spare[bot]'])
  const path = join(directory, 'bots.sqlite')
  store.close()
  store = new BotsStore(path)
  expect(store.dismissedLogins()).toEqual(['spare[bot]'])
  store.restoreApp('spare[bot]')
  expect(store.dismissedLogins()).toEqual([])
})
