/**
 * The GitHub persona-bot runner of the Bots module: one non-overlapping loop that drives issue bindings through the
 * reserve→post→confirm round flow. It reconciles owed owner escalations and unconfirmed posts (even for paused bindings),
 * detects closed issues, runs pending Gate turns before due actor turns, and posts only through the GitHub App adapter
 * under each Bot's own identity. Control-plane state lives in the Bots store and every issue read goes through the Bots
 * `gh` runner. A turn runs only when SuperAgent's read-only intake advisory is present and reports that the bound
 * conversation and both bound Bot logins can reach it; otherwise the loop runs no actor or Gate turn, consumes no round and
 * posts nothing, and reports the reason on its health entry. `tick(now)` is injectable for a controlled clock.
 */
import type { HealthEntry } from '../../infra/health.ts'
import { sameName } from '../../infra/text.ts'
import { githubIssueSnapshot, type GithubIssueReader, type GithubIssueSnapshot } from '../../sources/github-read.ts'
import type { IntakeAdvisory } from '../../sources/intake.ts'
import { pause } from '../../sources/poll.ts'
import type { BotSessions, BotTurnResult } from '../sessions.ts'
import { GithubBotError, type BotsStore, type GithubBinding } from '../store.ts'
import { GithubApp, GithubAppError, type AppCredentials } from './app.ts'
import { actorTurnPrompt, gateTurnPrompt, type BotTurnContext } from './prompts.ts'

/** How long the loop waits between cycles; the Bots module has no Source poll interval of its own. */
const POLL_SECONDS = 60

/** The Bots store operations the runner uses: definitions with their App keys, live bindings and the round state machine. */
export type GithubRunnerStore = Pick<BotsStore, 'getBot' | 'readPrivateKey' | 'liveBindings' | 'getBinding' | 'reserveRound'
  | 'confirmPost' | 'failPost' | 'recordGate' | 'clearEscalation' | 'closeIssue'>

/** What the runner is composed with; the external boundaries (GitHub API, snapshot read, clock) are injectable for tests. */
export interface GithubRunnerDeps {
  sessions: Pick<BotSessions, 'ensureBot' | 'botRound' | 'runBotTurn' | 'cancelBot' | 'workspace'>
  store: GithubRunnerStore
  /** The Bots `gh` runner every issue read goes through. */
  gh: GithubIssueReader
  /** SuperAgent's read-only intake advisory, or undefined when SuperAgent is not deployed; it never writes SuperAgent state. */
  intake: () => IntakeAdvisory | undefined
  health: HealthEntry
  lifetime: AbortSignal
  closing: () => boolean
  app?: GithubApp
  readSnapshot?: (number: number) => Promise<GithubIssueSnapshot>
  now?: () => number
}

/** Why the loop is inactive, or `undefined` when a bot comment can reach SuperAgent: the advisory is present, SuperAgent is set up, and its GitHub Source observes comments and issues. */
function inactiveReason(advisory: IntakeAdvisory | undefined): string | undefined {
  if (!advisory) return 'No SuperAgent intake: the advisory is absent, so a bot comment cannot reach SuperAgent'
  if (!advisory.configured) return 'SuperAgent is waiting for setup, so a bot comment cannot reach it'
  if (!advisory.github.enabled || !advisory.github.configured) return "SuperAgent's GitHub Source is disabled or unconfigured"
  if (!advisory.github.observesComments || !advisory.github.observesIssues)
    return "SuperAgent's GitHub Source must observe comments and issues (observeComments and observeIssues)"
  return undefined
}

/** Drives GitHub issue bindings through bounded actor/Gate rounds; see the module comment for the cycle ordering. */
export class GithubBotRunner {
  private readonly sessions: GithubRunnerDeps['sessions']
  private readonly store: GithubRunnerStore
  private readonly gh: GithubIssueReader
  private readonly intake: () => IntakeAdvisory | undefined
  private readonly health: HealthEntry
  private readonly lifetime: AbortSignal
  private readonly closing: () => boolean
  private readonly app: GithubApp
  private readonly readSnapshot: (number: number) => Promise<GithubIssueSnapshot>
  private readonly now: () => number
  private readonly sessionIds = new Set<string>()
  private problems: string[] = []
  private running = false
  private stoppedFlag = false
  private turnSeq = 0

  constructor(deps: GithubRunnerDeps) {
    this.sessions = deps.sessions; this.store = deps.store; this.gh = deps.gh; this.intake = deps.intake
    this.health = deps.health; this.lifetime = deps.lifetime; this.closing = deps.closing
    this.now = deps.now ?? (() => Date.now())
    this.app = deps.app ?? new GithubApp({ now: this.now })
    this.readSnapshot = deps.readSnapshot ?? (number => githubIssueSnapshot(this.gh, number))
  }

  private creds(botId: string): AppCredentials | undefined {
    const bot = this.store.getBot(botId)
    const privateKey = bot ? this.store.readPrivateKey(botId) : undefined
    return bot && privateKey ? { appId: bot.appId, installationId: bot.installationId, appLogin: bot.appLogin, privateKey } : undefined
  }
  private requestId(binding: GithubBinding, role: 'actor' | 'gate', round: number): string {
    return `ghbot:${binding.id}:${role}:${binding.epoch}:${round}:${this.turnSeq++}`
  }
  private turnContext(binding: GithubBinding, persona: string, snapshot: GithubIssueSnapshot, round: number, agentLogin: string, pendingBody?: string): BotTurnContext {
    return { persona, repository: binding.repository, issue: binding.issueNumber, title: snapshot.messages[0]?.text.split('\n')[0] ?? '',
      snapshot, round, maxRounds: binding.maxRounds, epoch: binding.epoch, ownerLogin: binding.ownerLogin,
      agentLogin, workspace: this.sessions.workspace(binding.id), ...pendingBody !== undefined ? { pendingBody } : {} }
  }
  /** The actor's latest comment in a snapshot, with its idempotency marker stripped, for the Gate to judge. */
  private pendingActorBody(binding: GithubBinding, snapshot: GithubIssueSnapshot): string {
    const login = this.store.getBot(binding.actorBotId)?.appLogin ?? ''
    const last = snapshot.messages.filter(message => sameName(message.from, login)).at(-1)
    return last ? last.text.replace(/<!-- dsh-github-bot:[^>]*-->/g, '').trim() : ''
  }
  /** Why this binding's turns are skipped, or `undefined` when both its conversation and its Bot logins can reach SuperAgent. */
  private skipReason(binding: GithubBinding, advisory: IntakeAdvisory): string | undefined {
    const where = `${binding.repository}#${binding.issueNumber}`
    if (!sameName(binding.repository, advisory.repository)) return `${where}: SuperAgent watches ${advisory.repository}, not ${binding.repository}`
    for (const botId of [binding.actorBotId, binding.gateBotId]) {
      const login = this.store.getBot(botId)?.appLogin
      if (login && !advisory.github.bots.some(id => sameName(id, login)))
        return `${where}: Bot ${login} is not in the GitHub Policy bots list, so SuperAgent will not answer it`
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
    while (!this.lifetime.aborted && !this.closing() && !this.stoppedFlag) {
      try { await this.tick(this.now()) }
      catch (error) { this.health.set({ state: 'error', detail: String(error), at: new Date().toISOString() }) }
      await pause(POLL_SECONDS * 1000, this.lifetime)
    }
    this.running = false
  }
  /** Cancels every Bot Session the runner started so a shutdown leaves no partial post, and ends the loop. */
  async stop(): Promise<void> {
    this.stoppedFlag = true
    for (const id of this.sessionIds) await this.sessions.cancelBot(id).catch(() => {})
  }

  /** One cycle: reconcile escalations and unconfirmed posts, detect closed issues, run pending Gate turns, then due actor turns. */
  async tick(now: number): Promise<void> {
    this.problems = []
    const at = new Date().toISOString()
    const advisory = this.intake()
    const inactive = inactiveReason(advisory)
    if (!advisory || inactive) { this.health.set({ state: 'paused', detail: inactive ?? 'No SuperAgent intake', at }); return }
    // A binding whose conversation or Bot logins cannot reach SuperAgent is skipped whole: no turn, no round, no post.
    const skipped = new Set<string>()
    const eligible = (binding: GithubBinding): boolean => {
      const reason = this.skipReason(binding, advisory)
      if (reason) skipped.add(reason)
      return reason === undefined
    }
    // Reconcile owed escalations and unconfirmed posts for every eligible live binding, including the paused ones the actor pass skips.
    for (const binding of this.store.liveBindings()) {
      if (!eligible(binding)) continue
      try {
        if (binding.escalationState === 'pending') await this.deliverEscalation(binding)
        const current = this.store.getBinding(binding.id) ?? binding
        if (current.postingState === 'posting') await this.reconcilePost(current)
      } catch (error) { this.problems.push(`${binding.repository}#${binding.issueNumber}: ${String(error)}`) }
    }
    const snapshots = new Map<number, GithubIssueSnapshot>()
    const snapshotOf = async (number: number): Promise<GithubIssueSnapshot> => {
      const cached = snapshots.get(number)
      if (cached) return cached
      const fresh = await this.readSnapshot(number)
      snapshots.set(number, fresh)
      return fresh
    }
    // Pending Gate turns first: close detection, then judge each pending round.
    for (const binding of this.store.liveBindings().filter(item => item.state === 'active' && item.pendingGateRound !== null)) {
      if (!eligible(binding)) continue
      try {
        const snapshot = await snapshotOf(binding.issueNumber)
        if (!snapshot.open) { this.store.closeIssue(binding.id); continue }
        await this.gateTurn(binding, snapshot, advisory.agentLogin)
      } catch (error) { this.problems.push(`${binding.repository}#${binding.issueNumber}: ${String(error)}`) }
    }
    // Then due actor turns, re-reading state so a binding paused or gated above is skipped.
    for (const binding of this.store.liveBindings().filter(item => item.state === 'active' && item.pendingGateRound === null)) {
      if (!eligible(binding)) continue
      try {
        const snapshot = await snapshotOf(binding.issueNumber)
        if (!snapshot.open) { this.store.closeIssue(binding.id); continue }
        if (this.due(binding, snapshot, now)) await this.actorTurn(binding, snapshot, now, advisory.agentLogin)
      } catch (error) { this.problems.push(`${binding.repository}#${binding.issueNumber}: ${String(error)}`) }
    }
    this.report(skipped)
  }

  private due(binding: GithubBinding, snapshot: GithubIssueSnapshot, now: number): boolean {
    return binding.postingState === 'idle' && binding.escalationState === 'none' && binding.rounds < binding.maxRounds
      && now - Date.parse(snapshot.lastActivityAt) >= binding.idleSeconds * 1000
  }
  private report(skipped: Set<string>): void {
    const at = new Date().toISOString()
    const notes = [...this.problems, ...skipped]
    if (this.problems.length) this.health.set({ state: 'error', detail: notes.slice(0, 5).join('; '), at })
    else if (skipped.size) this.health.set({ state: 'paused', detail: notes.slice(0, 5).join('; '), at })
    else this.health.set({ state: 'ready', detail: `${this.store.liveBindings().filter(item => item.state === 'active').length} active GitHub bot bindings`, at })
  }

  /** Posts an owed owner escalation under the Gate Bot's identity and clears it; a failed post leaves it pending for retry. */
  private async deliverEscalation(binding: GithubBinding): Promise<void> {
    const creds = this.creds(binding.gateBotId)
    if (!creds || binding.escalationMarker === null || binding.escalationBody === null) {
      this.problems.push(`${binding.repository}#${binding.issueNumber}: cannot post the owed escalation without the Gate Bot's credentials`)
      return
    }
    try {
      await this.app.postComment(creds, binding.repository, binding.issueNumber, binding.escalationBody, binding.escalationMarker)
      this.store.clearEscalation(binding.id)
    } catch (error) {
      if (!(error instanceof GithubAppError)) throw error
      this.problems.push(`${binding.repository}#${binding.issueNumber}: escalation post failed (${error.kind}): ${error.message}`)
    }
  }
  /** Retries or confirms a reserved-but-unconfirmed post by its stored marker; a permanent failure pauses fail-closed. */
  private async reconcilePost(binding: GithubBinding): Promise<void> {
    const creds = this.creds(binding.actorBotId)
    if (!creds || binding.pendingMarker === null || binding.pendingBody === null) {
      this.problems.push(`${binding.repository}#${binding.issueNumber}: cannot reconcile the reserved post without the actor Bot's credentials`)
      return
    }
    try {
      await this.app.postComment(creds, binding.repository, binding.issueNumber, binding.pendingBody, binding.pendingMarker)
      this.store.confirmPost(binding.id)
    } catch (error) {
      if (!(error instanceof GithubAppError)) throw error
      if (error.permanent) this.store.failPost(binding.id, true)
      this.problems.push(`${binding.repository}#${binding.issueNumber}: post reconciliation failed (${error.kind}): ${error.message}`)
    }
  }

  /** Runs an actor turn, then reserves→posts→confirms against a freshly fetched snapshot; a failed or stale turn posts nothing. */
  private async actorTurn(binding: GithubBinding, snapshot: GithubIssueSnapshot, now: number, agentLogin: string): Promise<void> {
    const creds = this.creds(binding.actorBotId)
    if (!creds) { this.problems.push(`${binding.repository}#${binding.issueNumber}: no actor Bot credentials`); return }
    const persona = this.store.getBot(binding.actorBotId)?.persona ?? ''
    const round = binding.rounds + 1
    const agent = await this.sessions.ensureBot(binding.id, 'actor', `Actor ${binding.repository}#${binding.issueNumber}`)
    this.sessionIds.add(agent.id)
    this.sessions.botRound(agent.id, round)
    const prompt = actorTurnPrompt(this.turnContext(binding, persona, snapshot, round, agentLogin))
    let result: BotTurnResult
    try { result = await this.sessions.runBotTurn(agent.id, this.requestId(binding, 'actor', round), prompt, this.lifetime) }
    catch { return }
    if (result.kind !== 'action') return
    const body = result.reply + (result.materialPath ? `\n\nMaterial: ${result.materialPath}` : '')
    // An LLM turn can outlive the idle window, so re-check eligibility against a snapshot fetched immediately before reserve.
    const fresh = await this.readSnapshot(binding.issueNumber)
    let reserved: ReturnType<GithubRunnerStore['reserveRound']>
    try { reserved = this.store.reserveRound(binding.id, { body, issueOpen: fresh.open, lastActivityAt: fresh.lastActivityAt, now }) }
    catch (error) { if (error instanceof GithubBotError) return; throw error }
    await this.postReserved(binding, reserved, creds, agentLogin)
  }
  /** Posts a reserved round and confirms it; below the budget it runs the Gate turn at once, at the budget the pause already owes an escalation. */
  private async postReserved(binding: GithubBinding, reserved: ReturnType<GithubRunnerStore['reserveRound']>, creds: AppCredentials, agentLogin: string): Promise<void> {
    try {
      await this.app.postComment(creds, binding.repository, binding.issueNumber, reserved.body, reserved.marker)
    } catch (error) {
      if (!(error instanceof GithubAppError)) throw error
      if (error.permanent) this.store.failPost(binding.id, true)
      this.problems.push(`${binding.repository}#${binding.issueNumber}: actor post failed (${error.kind}): ${error.message}`)
      return
    }
    const confirmed = this.store.confirmPost(binding.id)
    if (confirmed.pendingGateRound !== null) {
      const fresh = await this.readSnapshot(binding.issueNumber)
      await this.gateTurn(confirmed, fresh, agentLogin)
    }
  }

  /** Runs a Gate turn for the pending round and records its decision; a turn that ends without one fails closed as `error`. */
  private async gateTurn(binding: GithubBinding, snapshot: GithubIssueSnapshot, agentLogin: string): Promise<void> {
    const round = binding.pendingGateRound
    if (round === null) return
    const persona = this.store.getBot(binding.gateBotId)?.persona ?? ''
    const agent = await this.sessions.ensureBot(binding.id, 'gate', `Gate ${binding.repository}#${binding.issueNumber}`)
    this.sessionIds.add(agent.id)
    const prompt = gateTurnPrompt(this.turnContext(binding, persona, snapshot, round, agentLogin, this.pendingActorBody(binding, snapshot)))
    let result: BotTurnResult
    try { result = await this.sessions.runBotTurn(agent.id, this.requestId(binding, 'gate', round), prompt, this.lifetime) }
    catch {
      if (this.closing() || this.lifetime.aborted) return
      this.recordGate(binding, round, 'error', 'The Gate turn failed')
      return
    }
    // A turn cancelled by shutdown leaves the round pending for the next start; one that ended without a decision fails closed.
    if (result.kind === 'cancelled') return
    if (result.kind !== 'gate') { this.recordGate(binding, round, 'error', 'The Gate turn ended without a decision'); return }
    this.recordGate(binding, round, result.decision, result.reason)
  }
  private recordGate(binding: GithubBinding, round: number, decision: 'continue' | 'escalate' | 'error', reason: string): void {
    const who = binding.ownerLogin ? `@${binding.ownerLogin} ` : ''
    const body = decision === 'continue' ? undefined
      : `${who}The Gate ${decision === 'escalate' ? 'escalated' : 'errored'} the GitHub bot binding for ${binding.repository}#${binding.issueNumber}: ${reason}`
    try { this.store.recordGate(binding.id, { round, decision, ...body !== undefined ? { body } : {} }) }
    catch (error) { if (!(error instanceof GithubBotError)) throw error }
  }
}
