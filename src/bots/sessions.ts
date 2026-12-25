/**
 * Bot Sessions of the Bots module: the `bot-<bindingId>-actor|gate` Sessions a runner takes its turns in, their decoration (the
 * bot instruction, the structured tools of the role and nothing else), the per-binding workspace under the Bots state
 * directory, at-most-once turn delivery and re-selecting the bot preset when DSH picks another one for a Bot Session. It uses
 * DSH's own services only, so a Bot Session is never decorated, limited or cancelled by SuperAgent.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { AgentDelivery } from '../app/delivery.ts'
import type { RegisterTool } from '../app/tools/tool.ts'
import { key } from '../core/ids.ts'
import { registerBotTools, type BotResult } from './tools.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** DSH's agent preset registry selected `agentPreset` for a Session. */
    'agent-preset/selected'(sessionId: string, agentPreset: string): void
  }
}

/** The agent preset every Bot Session is created with, which the bundle's patch declares. */
export const BOT_PRESET = 'dsh-superagent-bot'
/** The id of a binding's actor or Gate Bot Session, distinct from any Ticket's worker id and from SuperAgent's main Session. */
export function botSessionId(bindingId: string, role: 'actor' | 'gate'): string { return `bot-${bindingId}-${role}` }
/** What one Bot Session turn resolves with: the structured result its tool submitted, `none` when the turn ended without one, `cancelled` when its signal aborted. */
export type BotTurnResult = BotResult | { kind: 'none' } | { kind: 'cancelled' }
/** What BotSessions keeps for a Bot Session: its binding, role, workspace, current round, and the holder a structured tool submits a turn's result into. */
interface BotSessionMeta { bindingId: string; role: 'actor' | 'gate'; workspace: string; round: number; turn?: { resolve(result: BotResult): void } }
/** The standing instruction every Bot Session runs under; each turn's message carries the persona, thread snapshot, budget and workspace. */
const BOT_SYSTEM_PROMPT = 'You are a persona bot taking one round in a conversation thread. Read the turn message for your persona, the thread and its replies, your remaining budget, and your workspace. End the turn by calling your structured tool exactly once: an actor calls bot_action with the reply to post and an optional material document saved to your workspace; a Gate calls bot_gate_decision with continue, escalate or error. You have no shell, filesystem, web or other work tools; bot_read and bot_list read prior materials from your workspace. Do not post anywhere yourself — the runner posts the validated result.'
/** A binding id becomes a directory name under the Bots state directory, so an id that is not a plain name is never used as one. */
const SAFE_ID = /^[A-Za-z0-9._-]+$/

/** Host dependencies used by `BotSessions`. */
export interface BotSessionsHost {
  /** DSH Cordis context: agents, sessions, workspaces, permissions and persistence. */
  readonly context: Context
  /** The Bots state directory, under which each binding's workspace lives. */
  readonly stateDir: string
  /** Aborted when the Bots module stops, which ends a turn's delivery. */
  readonly lifetime: AbortSignal
}

/**
 * Creates and decorates the actor and Gate Bot Sessions of every binding, runs one turn at a time in each and captures the
 * structured result its tool submits, and cancels a running turn so a shutdown leaves no partial post.
 */
export class BotSessions {
  private readonly ctx: Context
  private readonly stateDir: string
  private readonly lifetime: AbortSignal
  private readonly delivery: AgentDelivery
  /** Bot Sessions by session id, holding each binding's workspace and the holder a turn's structured tool submits its result into. */
  private readonly sessions = new Map<string, BotSessionMeta>()
  /** What each decorated agent registered, until it is disposed or `dispose()` runs. */
  private readonly bindings = new Map<Agent, (() => void)[]>()
  constructor(host: BotSessionsHost) {
    this.ctx = host.context
    this.stateDir = host.stateDir
    this.lifetime = host.lifetime
    this.delivery = new AgentDelivery(host.context)
  }
  /** Subscribes to agent creation, disposal and DSH's preset selection, so a Bot Session is decorated, released and kept on the bot preset. Call once at startup. */
  install(): void {
    const ctx = this.ctx
    ctx.on('agent/created', async ({ agent }) => { this.decorate(agent); return undefined })
    ctx.on('agent/disposed', ({ agent }) => { this.release(agent) })
    // Opening a Bot Session in DSH's Web UI before its first turn may select the default preset for it: select ours again. After
    // its first turn DSH refuses any selection, which leaves it as it is.
    ctx.inject(['agentPresets'], child => {
      child.on('agent-preset/selected', (sessionId, preset) => {
        const agent = ctx.agents.get(sessionId as SessionId)
        if (!agent || !this.sessions.has(sessionId) || preset === BOT_PRESET) return
        const presets = child.get('agentPresets') as { select(agent: Agent, preset: string): Promise<string> }
        presets.select(agent, BOT_PRESET).catch(() => {})
      })
    })
  }
  /** The workspace of a binding's Bot Sessions, under the Bots state directory; its material documents live in `materials` inside it. */
  workspace(bindingId: string): string {
    if (!SAFE_ID.test(bindingId) || bindingId === '.' || bindingId === '..') throw new Error(`A binding id is not a plain name: ${bindingId}`)
    return join(this.stateDir, 'workspaces', bindingId)
  }
  /** Resolves or creates a binding's actor or Gate Bot Session under `BOT_PRESET` in its workspace, decorates it with the bot instruction and structured tools, and sets full access. */
  async ensureBot(bindingId: string, role: 'actor' | 'gate', title: string): Promise<Agent> {
    const ctx = this.ctx, id = botSessionId(bindingId, role), workspace = this.workspace(bindingId)
    const meta = this.sessions.get(id) ?? { bindingId, role, workspace, round: 0 }
    meta.workspace = workspace
    this.sessions.set(id, meta)
    let result = await ctx.sessionController.resolveAgent(id as SessionId)
    if ('error' in result && result.error.code === 'session/not-found') {
      mkdirSync(workspace, { recursive: true })
      const ws = await ctx.workspaceRegistry.create(workspace)
      await ctx.sessionController.create({ sessionId: id as SessionId, workspaceId: ws.id, agentPreset: BOT_PRESET })
      result = await ctx.sessionController.resolveAgent(id as SessionId)
    }
    if ('error' in result) throw result.error
    this.decorate(result.agent)
    ctx.permissionPresets.set(result.agent.session, 'danger-full-access')
    await ctx.sessionController.rename({ sessionId: id as SessionId, title })
    return result.agent
  }
  /** Sets the round an actor Bot Session's next material document is written under. */
  botRound(sessionId: string, round: number): void { const meta = this.sessions.get(sessionId); if (meta) meta.round = round }
  /**
   * Runs one Bot Session turn: delivers `text` as a steer, then resolves with the structured result the bot's tool submits,
   * `{ kind: 'none' }` if the turn ends without one, or `{ kind: 'cancelled' }` if `signal` aborts. The tool only captures the
   * result; the runner validates state and posts.
   */
  async runBotTurn(sessionId: string, requestId: string, text: string, signal: AbortSignal): Promise<BotTurnResult> {
    const meta = this.sessions.get(sessionId)
    if (!meta) throw new Error(`No Bot Session ${sessionId}`)
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in result) throw result.error
    const agent = result.agent
    const turn = Promise.withResolvers<BotResult>()
    meta.turn = turn
    let onAbort: (() => void) | undefined
    try {
      await this.delivery.send(agent, key(requestId), text, 'steer', this.lifetime)
      const ended = agent.whenIdle().then(() => ({ kind: 'none' as const }))
      const cancelled = new Promise<{ kind: 'cancelled' }>(resolve => {
        if (signal.aborted) resolve({ kind: 'cancelled' })
        else { onAbort = () => resolve({ kind: 'cancelled' }); signal.addEventListener('abort', onAbort, { once: true }) }
      })
      return await Promise.race([turn.promise, ended, cancelled])
    } finally {
      meta.turn = undefined
      if (onAbort) signal.removeEventListener('abort', onAbort)
    }
  }
  /** Cancels a Bot Session's running turn without keeping its inbox, so a shutdown leaves no partial post. */
  async cancelBot(sessionId: string): Promise<void> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    if (!('error' in result)) await result.agent.cancel({ kind: 'user' }, { keepInbox: false })
  }
  /** Registers the bot instruction, the structured tools of the Session's role and nothing else on `agent`, once. */
  private decorate(agent: Agent): void {
    if (this.bindings.has(agent)) return
    const bot = this.sessions.get(agent.id)
    if (!bot) return
    const disposers: (() => void)[] = []
    this.bindings.set(agent, disposers)
    disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-bot', order: 9999, interpolate: false, text: () => BOT_SYSTEM_PROMPT }))
    registerBotTools(this.registerTool(agent, disposers), { role: bot.role, workspace: bot.workspace, get round() { return bot.round }, submit: result => bot.turn?.resolve(result) })
    // `restrict` masks only inherited tools and rejects the scope's own names, so an empty allow list leaves just the bot's tools.
    disposers.push(agent.ctx.tools.restrict({ allow: [] }))
  }
  /** Returns a tool registrar for `agent` that renders tool output as JSON text and attaches `output.image` as an image when present. */
  private registerTool(agent: Agent, disposers: (() => void)[]): RegisterTool {
    return (name, description, schema, execute) => {
      disposers.push(agent.ctx.tools.register({ name, description, parameters: z.toJSONSchema(schema),
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => {
          const text = { type: 'text' as const, text: JSON.stringify(value) }
          const image = value && typeof value === 'object' && 'image' in value ? (value as { image: never }).image : undefined
          return image ? [text, { type: 'image' as const, attachment: image }] : [text]
        } },
        execute: (args, execution) => execute(schema.parse(args), execution.signal) }))
    }
  }
  /** Releases what BotSessions registered for `agent` in reverse order (LIFO). */
  private release(agent: Agent): void {
    const disposers = this.bindings.get(agent)
    if (!disposers) return
    this.bindings.delete(agent)
    for (const dispose of disposers.splice(0).reverse()) {
      try { dispose() } catch (error) { this.ctx.logger.warn('dsh-bots could not release what it registered for a Bot Session: %s', String(error)) }
    }
  }
  /** Releases the prompt section and tools BotSessions registered across all Bot Sessions. */
  dispose(): void { for (const agent of [...this.bindings.keys()]) this.release(agent) }
}
