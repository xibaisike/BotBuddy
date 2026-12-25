/** Persona Bot Sessions of the Bots module: separate actor/Gate sessions, restricted structured tools, isolated binding workspaces, turn capture, and per-turn prompts. */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest'
import { BOT_TOOLS } from '../src/bots/tools.ts'
import { BOT_PRESET, BotSessions, botSessionId } from '../src/bots/sessions.ts'
import { actorTurnPrompt, gateTurnPrompt, type BotTurnContext } from '../src/bots/github/prompts.ts'
import { ticketOfSession } from '../src/executor/dsh.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

let h: Host
let sessions: BotSessions | undefined
let installed = false
beforeEach(async () => { h = await startRuntime(); sessions = undefined; installed = false })
afterEach(async () => { sessions?.dispose(); await h.stop() })
/** The Bot Sessions of the Bots module, which the peer module's runner drives; they install on first use, so a Session no bot asked for is seen by dsh-superagent alone. */
function bots(): BotSessions {
  sessions ??= new BotSessions({ context: h.ctx, stateDir: h.directory, lifetime: new AbortController().signal })
  if (!installed) { sessions.install(); installed = true }
  return sessions
}
/** The allow lists the bot decoration passed to tools.restrict, read off the fake agent's tool service mock. */
const restrictAllow = (id: string): string[][] => {
  const agent = h.agents.get(id) as unknown as { ctx: { tools: { restrict: Mock } } }
  return agent.ctx.tools.restrict.mock.calls.map(call => (call[0] as { allow: string[] }).allow)
}
/** The system prompt sections a Session's decoration registered, read off the fake agent's prompt service mock. */
const sections = (id: string): { name: string; text: () => string }[] => {
  const agent = h.agents.get(id) as unknown as { ctx: { systemPrompt: { section: Mock } } }
  return agent.ctx.systemPrompt.section.mock.calls.map(call => call[0] as { name: string; text: () => string })
}
/** The skills a Session's decoration registered, read off the fake agent's skill service mock. */
const registeredSkills = (id: string): unknown[] => {
  const agent = h.agents.get(id) as unknown as { ctx: { skills: { register: Mock } } }
  return agent.ctx.skills.register.mock.calls.map(call => call[0])
}

it('creates separate actor and Gate Bot Sessions under the bot preset with only their structured tools and no Ticket', async () => {
  const actor = await bots().ensureBot('bind-1', 'actor', 'Actor')
  const gate = await bots().ensureBot('bind-1', 'gate', 'Gate')
  expect(actor.id).toBe(botSessionId('bind-1', 'actor'))
  expect(gate.id).toBe(botSessionId('bind-1', 'gate'))
  expect(actor.id).not.toBe(gate.id)
  expect(bots().workspace('bind-1')).toBe(join(h.directory, 'workspaces', 'bind-1'))
  expect([...h.tools.get(actor.id)!.keys()].sort()).toEqual([...BOT_TOOLS.actor].sort())
  expect([...h.tools.get(gate.id)!.keys()].sort()).toEqual([...BOT_TOOLS.gate].sort())
  expect(restrictAllow(actor.id)).toEqual([[]])
  expect(restrictAllow(gate.id)).toEqual([[]])
  const created = h.controller.create.mock.calls.map(call => call[0] as { sessionId: string; agentPreset: string })
  expect(created.find(row => row.sessionId === actor.id)?.agentPreset).toBe(BOT_PRESET)
  expect(created.find(row => row.sessionId === gate.id)?.agentPreset).toBe(BOT_PRESET)
  // A bot's only prompt section is the generic bot instruction: no team prompt, no skills, and nothing platform-specific.
  for (const id of [actor.id, gate.id]) {
    expect(sections(id).map(section => section.name)).toEqual(['dsh-superagent-bot'])
    expect(registeredSkills(id)).toEqual([])
  }
  const prompt = sections(actor.id)[0]!.text()
  for (const part of ['persona bot', 'conversation thread', 'bot_action', 'bot_gate_decision', 'bot_read', 'bot_list', 'no shell']) {
    expect(prompt).toContain(part)
  }
  expect(prompt).not.toContain('GitHub')
  // A Bot Session is neither the main Session nor a worker Session, so worker ticket helpers ignore it and it creates no work.
  expect(ticketOfSession(actor.id)).toBeUndefined()
  expect(ticketOfSession(gate.id)).toBeUndefined()
  expect(h.runtime.store.tickets.list()).toEqual([])
  expect(h.runtime.store.read.recentDecisions()).toEqual([])
})

it('confines material to the binding workspace, isolates bindings, and rejects out-of-workspace reads', async () => {
  const ws1 = bots().workspace('bind-1'), ws2 = bots().workspace('bind-2')
  const actor1 = await bots().ensureBot('bind-1', 'actor', 'Actor1')
  const actor2 = await bots().ensureBot('bind-2', 'actor', 'Actor2')
  bots().botRound(actor1.id, 1)
  bots().botRound(actor2.id, 1)
  const first = await h.runTool(actor1.id, 'bot_action', { reply: 'summary one', material: { filename: 'notes.md', content: '# One' } })
  expect(first.material_path).toBe('materials/round-1.md')
  expect(readFileSync(join(ws1, 'materials', 'round-1.md'), 'utf8')).toBe('# One')
  await h.runTool(actor2.id, 'bot_action', { reply: 'summary two', material: { filename: 'notes.md', content: '# Two' } })
  expect(readFileSync(join(ws2, 'materials', 'round-1.md'), 'utf8')).toBe('# Two')
  expect(readFileSync(join(ws1, 'materials', 'round-1.md'), 'utf8')).toBe('# One')
  expect(await h.runTool(actor1.id, 'bot_list', {})).toEqual({ materials: ['materials/round-1.md'] })
  expect(await h.runTool(actor1.id, 'bot_read', { path: 'materials/round-1.md' })).toEqual({ path: 'materials/round-1.md', content: '# One' })
  await expect(h.runTool(actor1.id, 'bot_read', { path: '../bind-2/materials/round-1.md' })).rejects.toThrow(/escapes/)
  bots().botRound(actor1.id, 2)
  const second = await h.runTool(actor1.id, 'bot_action', { reply: 'round two', material: { filename: 'notes.md', content: '# Two round' } })
  expect(second.material_path).toBe('materials/round-2.md')
  expect(existsSync(join(ws1, 'materials', 'round-2.md'))).toBe(true)
  // A binding id becomes a directory name, so one that is not a plain name never becomes one.
  for (const id of ['../escape', 'a/b', '.', '..', '']) expect(() => bots().workspace(id)).toThrow(/plain name/)
})

it('validates structured actions and decisions, keeps the roles apart, and never writes outside the binding workspace', async () => {
  const ws = bots().workspace('bind-validate')
  const actor = await bots().ensureBot('bind-validate', 'actor', 'Actor')
  const gate = await bots().ensureBot('bind-validate', 'gate', 'Gate')
  bots().botRound(actor.id, 1)
  expect([...h.tools.get(actor.id)!.keys()]).not.toContain('bot_gate_decision')
  expect([...h.tools.get(gate.id)!.keys()]).not.toContain('bot_action')

  await expect(h.runTool(actor.id, 'bot_action', { reply: '   ' })).rejects.toThrow()
  await expect(h.runTool(actor.id, 'bot_action', { reply: 'ok', extra: true })).rejects.toThrow()
  await expect(h.runTool(actor.id, 'bot_action', { reply: 'ok', material: { filename: 'notes.md' } })).rejects.toThrow()
  await expect(h.runTool(actor.id, 'bot_action', { reply: 'ok', material: { filename: '..', content: 'x' } })).rejects.toThrow(/safe base name/)
  expect(await h.runTool(actor.id, 'bot_list', {})).toEqual({ materials: [] })

  // A filename that tries to climb out is reduced to the deterministic per-round path inside the workspace.
  const written = await h.runTool(actor.id, 'bot_action', { reply: 'ok', material: { filename: '../../escape.md', content: '# Inside' } })
  expect(written.material_path).toBe('materials/round-1.md')
  expect(readFileSync(join(ws, 'materials', 'round-1.md'), 'utf8')).toBe('# Inside')
  expect(existsSync(join(h.directory, 'escape.md'))).toBe(false)
  expect(existsSync(join(h.directory, 'workspaces', 'escape.md'))).toBe(false)

  await expect(h.runTool(gate.id, 'bot_gate_decision', { decision: 'maybe', reason: 'x' })).rejects.toThrow()
  await expect(h.runTool(gate.id, 'bot_gate_decision', { decision: 'continue' })).rejects.toThrow()
  expect(await h.runTool(gate.id, 'bot_gate_decision', { decision: 'escalate', reason: 'Needs a human.' }))
    .toEqual({ decision: 'escalate', reason: 'Needs a human.' })
})

it('runs a Bot turn that captures the structured result, ends without one as none, and aborts as cancelled', async () => {
  const actor = await bots().ensureBot('bind-turn', 'actor', 'Actor')
  const gate = await bots().ensureBot('bind-turn', 'gate', 'Gate')
  const delivered = (id: string) => h.deliveries.mock.calls.filter(call => call[0].sessionId === id).length

  const action = bots().runBotTurn(actor.id, 'turn-1', 'actor persona', new AbortController().signal)
  await vi.waitFor(() => expect(delivered(actor.id)).toBeGreaterThanOrEqual(1))
  await h.runTool(actor.id, 'bot_action', { reply: 'a question for @agent-bot' })
  expect(await action).toEqual({ kind: 'action', reply: 'a question for @agent-bot' })

  const none = bots().runBotTurn(gate.id, 'turn-2', 'gate persona', new AbortController().signal)
  await vi.waitFor(() => expect(delivered(gate.id)).toBeGreaterThanOrEqual(1))
  h.agents.get(gate.id)!.status = 'idle'
  expect(await none).toEqual({ kind: 'none' })

  const controller = new AbortController()
  const cancelled = bots().runBotTurn(actor.id, 'turn-3', 'actor persona', controller.signal)
  await vi.waitFor(() => expect(delivered(actor.id)).toBeGreaterThanOrEqual(2))
  controller.abort()
  expect(await cancelled).toEqual({ kind: 'cancelled' })
})

it('leaves a bot-prefixed Session dsh-superagent does not own without a prompt section, a tool or a limit', async () => {
  const id = botSessionId('bind-unowned', 'actor')
  expect(h.runtime.sessions.owns(id)).toBe(false)
  expect(h.runtime.sessions.owns(h.runtime.masterId)).toBe(true)
  await h.controller.create({ sessionId: id })
  const agent = h.agents.get(id)! as unknown as { session: { header: Record<string, unknown> } }
  agent.session.header = {}
  // dsh-superagent sees the new agent and decides not to touch it: it owns neither the Session nor any Ticket it descends from.
  const decorate = vi.spyOn(h.runtime.sessions as unknown as { decorate(agent: unknown): Promise<void> }, 'decorate')
  await h.ctx.parallel('agent/created', { agent } as never)
  expect(decorate).toHaveBeenCalled()
  expect(sections(id)).toEqual([])
  expect(registeredSkills(id)).toEqual([])
  expect(restrictAllow(id)).toEqual([])
  expect([...h.tools.get(id)!.keys()]).toEqual([])
})

it('builds actor and Gate turn prompts carrying persona, snapshot, budget, logins and workspace', () => {
  const ctx: BotTurnContext = {
    persona: 'You are a curious reviewer.', repository: 'acme/widgets', issue: 7, title: 'Crash on start',
    snapshot: { open: true, lastActivityAt: '2026-09-09T00:01:00Z', messages: [
      { id: '1', from: 'alice', at: '2026-09-09T00:00:00Z', text: 'It crashes.' },
      { id: '2', from: 'agent-bot', at: '2026-09-09T00:01:00Z', text: 'Looking into it.', bot: true },
    ] },
    round: 2, maxRounds: 6, epoch: 1, ownerLogin: 'owner', agentLogin: 'agent-bot', workspace: '/state/bots/workspaces/bind-7',
    pendingBody: 'Why does it crash?',
  }
  const actor = actorTurnPrompt(ctx)
  for (const part of ['You are a curious reviewer.', 'acme/widgets issue #7', 'Crash on start', 'round 2 of at most 6', 'epoch 1',
    'Owner login: owner', 'Agent account login: agent-bot', '/state/bots/workspaces/bind-7/materials', 'alice', 'It crashes.', 'agent-bot [bot]', 'bot_action']) {
    expect(actor).toContain(part)
  }
  const gate = gateTurnPrompt(ctx)
  for (const part of ['You are a curious reviewer.', 'round 2 of at most 6', 'Pending actor round 2', 'Why does it crash?', 'bot_gate_decision', 'continue', 'escalate', 'error']) {
    expect(gate).toContain(part)
  }
})
