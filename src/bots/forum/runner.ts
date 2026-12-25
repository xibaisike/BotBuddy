/**
 * The forum persona-bot runner of the Bots module: one non-overlapping loop that drives forum thread bindings through the forum's
 * runner API. The forum owns every limit — active state, open thread, pending Gate, idle threshold, round budget and idempotency —
 * so this loop only reads the actionable bindings, runs each binding's actor or Gate Bot Session, and posts the validated result
 * through the runner endpoints under the deterministic per-epoch, per-round idempotency key. It handles bindings awaiting a Gate
 * decision before bindings due for an actor action, runs the Gate at once after an accepted actor reply below the budget, never
 * resumes a paused or stopped binding, and posts nothing for a turn that fails, times out or ends without a structured result. A
 * turn runs only when the forum connection is configured and SuperAgent's read-only intake advisory is present and reports that
 * forum conversations can reach SuperAgent; otherwise the loop runs no actor or Gate turn, submits nothing, and reports the reason
 * on its health entry. The snapshot read and turn timeout are injectable.
 */
import type { HealthEntry } from '../../infra/health.ts'
import { sameName } from '../../infra/text.ts'
import { fetchRunnerBindings, forumRequest, ForumRequestError, MeResponseSchema, postActorReply, postGateDecision,
  type ForumBinding, type ForumConnection, type RunnerBinding } from '../../sources/forum-api.ts'
import { forumThreadSnapshot, type ForumThreadSnapshot } from '../../sources/forum-read.ts'
import type { IntakeAdvisory } from '../../sources/intake.ts'
import { pause } from '../../sources/poll.ts'
import type { BotSessions, BotTurnResult } from '../sessions.ts'
import { actorTurnPrompt, gateTurnPrompt, type ForumTurnContext } from './prompts.ts'

/** How long the loop waits between cycles; the Bots module has no Source poll interval of its own. */
const POLL_SECONDS = 60

/** What the runner is composed with; the external boundaries (thread snapshot read, turn timeout) are injectable for tests. */
export interface ForumRunnerDeps {
  sessions: Pick<BotSessions, 'ensureBot' | 'botRound' | 'runBotTurn' | 'cancelBot' | 'workspace'>
  health: HealthEntry
  lifetime: AbortSignal
  closing: () => boolean
  /** The forum server and the account Bots manages and runs bots with, or undefined when the forum surface is not configured. */
  forum: () => ForumConnection | undefined
  /** SuperAgent's read-only intake advisory, or undefined when SuperAgent is not deployed; it never writes SuperAgent state. */
  intake: () => IntakeAdvisory | undefined
  readSnapshot?: (config: ForumConnection, board: string, number: number, signal: AbortSignal) => Promise<ForumThreadSnapshot>
  turnTimeoutMs?: number
}

/** The binding fields a turn needs, from either a runner snapshot or the binding an accepted actor reply returns. */
interface TurnBinding {
  id: number; board: string; number: number; title: string; ownerLogin: string; actorLogin: string; actorPersona: string
  gateLogin: string; gatePersona: string
  epoch: number; rounds: number; maxRounds: number; idleSeconds: number; pendingGateRound: number | null
}
function view(binding: RunnerBinding | ForumBinding): TurnBinding {
  return {
    id: binding.id, board: binding.post.board, number: binding.post.number, title: binding.post.title,
    ownerLogin: 'owner_login' in binding ? binding.owner_login : binding.owner.login,
    actorLogin: binding.actor.user.login, actorPersona: binding.actor.persona,
    gateLogin: binding.gate.user.login, gatePersona: binding.gate.persona,
    epoch: binding.epoch, rounds: binding.rounds, maxRounds: binding.max_rounds, idleSeconds: binding.idle_seconds,
    pendingGateRound: binding.pending_gate_round,
  }
}
const where = (binding: TurnBinding): string => `${binding.board}#${binding.number}`

/** Why the loop is inactive, or `undefined` when a bot reply can reach SuperAgent: the forum connection is configured, the advisory is present, SuperAgent is set up, and its Forum Source is enabled and configured. */
function inactiveReason(connection: ForumConnection | undefined, advisory: IntakeAdvisory | undefined): string | undefined {
  if (!connection?.url || !connection.token) return 'The forum surface is not configured (forum.url and forum.token)'
  if (!advisory) return 'No SuperAgent intake: the advisory is absent, so a bot reply cannot reach SuperAgent'
  if (!advisory.configured) return 'SuperAgent is waiting for setup, so a bot reply cannot reach it'
  if (!advisory.forum.enabled || !advisory.forum.configured) return "SuperAgent's Forum Source is disabled or unconfigured"
  return undefined
}

/** Drives forum thread bindings through bounded actor/Gate rounds; see the module comment for the cycle ordering. */
export class ForumBotRunner {
  private readonly sessions: ForumRunnerDeps['sessions']
  private readonly health: HealthEntry
  private readonly lifetime: AbortSignal
  private readonly closing: () => boolean
  private readonly forum: ForumRunnerDeps['forum']
  private readonly intake: ForumRunnerDeps['intake']
  private readonly readSnapshot: NonNullable<ForumRunnerDeps['readSnapshot']>
  private readonly turnTimeoutMs: number
  private readonly sessionIds = new Set<string>()
  private problems: string[] = []
  private running = false
  private stoppedFlag = false
  private turnSeq = 0

  constructor(deps: ForumRunnerDeps) {
    this.sessions = deps.sessions; this.health = deps.health; this.lifetime = deps.lifetime
    this.closing = deps.closing; this.forum = deps.forum; this.intake = deps.intake
    this.readSnapshot = deps.readSnapshot ?? ((config, board, number, signal) => forumThreadSnapshot(config, board, number, { signal }))
    this.turnTimeoutMs = deps.turnTimeoutMs ?? 300_000
  }

  private halted(): boolean { return this.closing() || this.lifetime.aborted || this.stoppedFlag }
  private requestId(binding: TurnBinding, role: 'actor' | 'gate', round: number): string {
    return `forum-bot:${binding.id}:${role}:${binding.epoch}:${round}:${this.turnSeq++}`
  }
  private turnContext(binding: TurnBinding, persona: string, snapshot: ForumThreadSnapshot, round: number, superagentLogin: string,
    pendingBody?: string): ForumTurnContext {
    return { persona, board: binding.board, number: binding.number, title: binding.title, snapshot, round, maxRounds: binding.maxRounds,
      epoch: binding.epoch, idleSeconds: binding.idleSeconds, ownerLogin: binding.ownerLogin, superagentLogin,
      workspace: this.sessions.workspace(String(binding.id)), ...pendingBody !== undefined ? { pendingBody } : {} }
  }
  /** The actor's latest reply in a snapshot, which the Gate judges. */
  private pendingActorBody(binding: TurnBinding, snapshot: ForumThreadSnapshot): string {
    const last = snapshot.messages.filter(message => sameName(message.from, binding.actorLogin)).at(-1)
    return last?.text.trim() ?? ''
  }
  /** Why this binding's turns are skipped, or `undefined` when its thread and both its Bot logins can reach SuperAgent. */
  private skipReason(binding: TurnBinding, advisory: IntakeAdvisory): string | undefined {
    const place = where(binding)
    if (!advisory.forum.boards.some(board => sameName(board.id, binding.board)))
      return `${place}: SuperAgent does not listen to board ${binding.board}`
    for (const login of [binding.actorLogin, binding.gateLogin]) {
      if (!advisory.forum.bots.some(id => sameName(id, login)))
        return `${place}: Bot ${login} is not in the Forum Policy bots list, so SuperAgent will not answer it`
    }
    return undefined
  }

  /** Starts the non-overlapping background loop; a no-op if already running. */
  start(): void {
    if (this.running) return
    this.running = true
    void this.loop()
  }
  private async loop(): Promise<void> {
    while (!this.halted()) {
      try { await this.tick() }
      catch (error) { this.health.set({ state: 'error', detail: String(error), at: new Date().toISOString() }) }
      await pause(POLL_SECONDS * 1000, this.lifetime)
    }
    this.running = false
  }
  /** Cancels every Bot Session the runner started so a shutdown leaves no partial reply, and ends the loop. */
  async stop(): Promise<void> {
    this.stoppedFlag = true
    for (const id of this.sessionIds) await this.sessions.cancelBot(id).catch(() => {})
  }

  /**
   * One cycle: read the actionable bindings from the forum, judge every binding awaiting a Gate decision, then run the actor
   * turns the forum reports due. A binding whose thread or Bot logins cannot reach SuperAgent is skipped whole: no turn and no
   * submission. An unreachable forum or an unauthorized runner account records the problem and writes nothing.
   */
  async tick(): Promise<void> {
    this.problems = []
    const at = new Date().toISOString()
    const config = this.forum()
    const advisory = this.intake()
    const inactive = inactiveReason(config, advisory)
    if (!config || !advisory || inactive) { this.health.set({ state: 'paused', detail: inactive ?? 'No SuperAgent intake', at }); return }
    let pendingGate: RunnerBinding[], due: RunnerBinding[], superagentLogin: string
    try {
      const snapshots = await fetchRunnerBindings(config, { signal: this.lifetime })
      pendingGate = snapshots.pendingGate; due = snapshots.due
      superagentLogin = (await forumRequest(config, 'GET', '/api/me', MeResponseSchema, { signal: this.lifetime })).user.login
    } catch (error) { this.unavailable(error); return }
    const skipped = new Set<string>()
    const eligible = (binding: RunnerBinding): boolean => {
      const reason = this.skipReason(view(binding), advisory)
      if (reason) skipped.add(reason)
      return reason === undefined
    }
    // Pending Gate turns first: the forum blocks the next actor reply until the Gate decides.
    for (const binding of pendingGate) {
      if (this.halted()) return
      if (!eligible(binding)) continue
      const current = view(binding)
      try {
        const snapshot = await this.readSnapshot(config, current.board, current.number, this.lifetime)
        if (snapshot.open) await this.gateTurn(config, current, snapshot, superagentLogin)
      } catch (error) { this.problems.push(`${where(current)}: ${String(error)}`) }
    }
    // Then the due actor turns; the forum re-checks state, idle and budget when the reply is written.
    for (const binding of due) {
      if (this.halted()) return
      if (!eligible(binding)) continue
      const current = view(binding)
      try { await this.actorTurn(config, current, superagentLogin) }
      catch (error) { this.problems.push(`${where(current)}: ${String(error)}`) }
    }
    this.report(pendingGate, due, skipped)
  }

  /** Records an unreachable forum or an unauthorized runner account; no reply or binding change is made. */
  private unavailable(error: unknown): void {
    const detail = error instanceof ForumRequestError
      ? error.status === 403 ? `The forum runner account is not authorized (${error.code}): ${error.message}`
        : `The forum runner API failed (${error.code}): ${error.message}`
      : `The forum is unreachable: ${String(error)}`
    this.health.set({ state: 'error', detail, at: new Date().toISOString() })
  }
  private report(pendingGate: RunnerBinding[], due: RunnerBinding[], skipped: Set<string>): void {
    const at = new Date().toISOString()
    const notes = [...this.problems, ...skipped]
    if (this.problems.length) this.health.set({ state: 'error', detail: notes.slice(0, 5).join('; '), at })
    else if (skipped.size) this.health.set({ state: 'paused', detail: notes.slice(0, 5).join('; '), at })
    else this.health.set({ state: 'ready', detail: `${pendingGate.length} bindings awaiting a Gate decision, ${due.length} due for an actor action`, at })
  }

  /**
   * Runs an actor turn and posts its reply through the runner endpoint under the next round's idempotency key; a turn that fails,
   * times out, ends without an action or is cancelled posts nothing and consumes no round. Below the budget the Gate judges at once.
   */
  private async actorTurn(config: ForumConnection, binding: TurnBinding, superagentLogin: string): Promise<void> {
    const round = binding.rounds + 1
    const snapshot = await this.readSnapshot(config, binding.board, binding.number, this.lifetime)
    if (!snapshot.open) return
    const agent = await this.sessions.ensureBot(String(binding.id), 'actor', `Actor ${where(binding)}`)
    this.sessionIds.add(agent.id)
    this.sessions.botRound(agent.id, round)
    const prompt = actorTurnPrompt(this.turnContext(binding, binding.actorPersona, snapshot, round, superagentLogin))
    let result: BotTurnResult
    try { result = await this.turn(agent.id, this.requestId(binding, 'actor', round), prompt) }
    catch { this.problems.push(`${where(binding)}: the actor turn failed`); return }
    if (result.kind === 'cancelled') {
      // A shutdown leaves the round for the next start; a timeout only reports the problem.
      if (!this.halted()) this.problems.push(`${where(binding)}: the actor turn timed out`)
      return
    }
    if (result.kind !== 'action') return
    const body = result.reply + (result.materialPath ? `\n\nMaterial: ${result.materialPath}` : '')
    const posted = await this.postActor(config, binding, body, round)
    // The forum pauses at the budget and posts its own owner escalation, so only a pending Gate round is judged here.
    if (!posted || posted.pending_gate_round === null) return
    const fresh = await this.readSnapshot(config, binding.board, binding.number, this.lifetime)
    if (fresh.open) await this.gateTurn(config, view(posted), fresh, superagentLogin)
  }
  /**
   * Posts an actor reply under the deterministic key of its epoch and round. A clear rejection changes nothing and is not retried;
   * an ambiguous failure is retried under the same key, which the forum replays instead of recording a second reply or round.
   */
  private async postActor(config: ForumConnection, binding: TurnBinding, body: string, round: number): Promise<ForumBinding | undefined> {
    const idempotency_key = `actor:${binding.id}:epoch:${binding.epoch}:round:${round}`
    for (let attempt = 1; ; attempt++) {
      try { return (await postActorReply(config, binding.id, { body, idempotency_key }, { signal: this.lifetime })).binding }
      catch (error) {
        if (error instanceof ForumRequestError || attempt >= 2 || this.halted()) {
          this.problems.push(`${where(binding)}: actor reply not recorded: ${String(error)}`)
          return undefined
        }
      }
    }
  }

  /**
   * Runs a Gate turn for the pending round and records its decision. A turn that fails, times out or ends without a decision fails
   * closed as `error`; one cancelled by shutdown leaves the round pending for the next start.
   */
  private async gateTurn(config: ForumConnection, binding: TurnBinding, snapshot: ForumThreadSnapshot, superagentLogin: string): Promise<void> {
    const round = binding.pendingGateRound
    if (round === null) return
    const agent = await this.sessions.ensureBot(String(binding.id), 'gate', `Gate ${where(binding)}`)
    this.sessionIds.add(agent.id)
    const prompt = gateTurnPrompt(this.turnContext(binding, binding.gatePersona, snapshot, round, superagentLogin,
      this.pendingActorBody(binding, snapshot)))
    let result: BotTurnResult
    try { result = await this.turn(agent.id, this.requestId(binding, 'gate', round), prompt) }
    catch {
      if (this.halted()) return
      await this.recordGate(config, binding, round, 'error', 'The Gate turn failed')
      return
    }
    if (result.kind === 'cancelled') {
      if (this.halted()) return
      await this.sessions.cancelBot(agent.id).catch(() => {})
      await this.recordGate(config, binding, round, 'error', 'The Gate turn timed out')
      return
    }
    if (result.kind !== 'gate') { await this.recordGate(config, binding, round, 'error', 'The Gate turn ended without a decision'); return }
    await this.recordGate(config, binding, round, result.decision, result.reason)
  }
  /** Records a Gate decision; a binding that changed under the runner (paused, stopped or closed) is re-read on the next cycle. */
  private async recordGate(config: ForumConnection, binding: TurnBinding, round: number, decision: 'continue' | 'escalate' | 'error',
    reason: string): Promise<void> {
    try { await postGateDecision(config, binding.id, { round, decision, reason }, { signal: this.lifetime }) }
    catch (error) {
      if (!(error instanceof ForumRequestError)) throw error
      this.problems.push(`${where(binding)}: Gate decision not recorded (${error.code}): ${error.message}`)
    }
  }

  /** Runs one Bot Session turn under the runtime lifetime and the per-turn timeout. */
  private async turn(sessionId: string, requestId: string, prompt: string): Promise<BotTurnResult> {
    return await this.sessions.runBotTurn(sessionId, requestId, prompt, AbortSignal.any([this.lifetime, AbortSignal.timeout(this.turnTimeoutMs)]))
  }
}
