/**
 * Structured tools for persona Bot Sessions: an actor's `bot_action` (reply body plus an optional material document) and a
 * Gate's `bot_gate_decision` (continue/escalate/error), each capturing a validated result for the BotRunner rather than posting
 * anywhere itself, plus workspace-scoped read/list of prior materials. The preset loads no filesystem or shell tools, so these
 * are a bot's only tools; material writes are confined to the binding workspace at a deterministic per-round path.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
import { z } from 'zod'
import type { RegisterTool } from '../app/tools/tool.ts'

/** An actor Bot's structured turn result: the reply to post and an optional material document written to the workspace. */
export const BotActionSchema = z.object({
  reply: z.string().trim().min(1).describe('The reply body to post on the thread, in plain language.'),
  material: z.object({ filename: z.string().min(1), content: z.string() }).strict().optional()
    .describe('An optional supporting document saved to your workspace, not posted.'),
}).strict()
/** A Gate Bot's structured judgement of the pending actor round. */
export const BotGateDecisionSchema = z.object({
  decision: z.enum(['continue', 'escalate', 'error']).describe('continue lets the conversation go on; escalate or error pause it and notify the owner.'),
  reason: z.string().trim().min(1).describe('Why, in one short sentence the owner can read.'),
}).strict()
export type BotAction = z.infer<typeof BotActionSchema>
export type BotGateDecision = z.infer<typeof BotGateDecisionSchema>

/** The validated structured output a bot tool captures for the runner; `none` is a turn that produced no structured tool call. */
export type BotResult =
  | { kind: 'action'; reply: string; materialPath?: string }
  | { kind: 'gate'; decision: BotGateDecision['decision']; reason: string }

/** Per-binding tool context the runner updates each turn: the role, workspace, current round, and where a tool submits its result. */
export interface BotToolContext { role: 'actor' | 'gate'; workspace: string; round: number; submit(result: BotResult): void }

/** Resolves a workspace-relative path, refusing any escape outside the workspace root. */
function withinWorkspace(workspace: string, relative: string): string {
  const root = resolve(workspace)
  const target = resolve(root, relative)
  if (target !== root && !target.startsWith(root + sep)) throw new Error('The path escapes the bot workspace')
  return target
}
/** Writes a material at the deterministic per-round path (a collision-safe variant if it exists), returning its workspace-relative path. */
function writeMaterial(workspace: string, round: number, filename: string, content: string): string {
  const base = basename(filename).replace(/\.md$/i, '')
  if (!base || base === '.' || base === '..') throw new Error('The material filename is not a safe base name')
  const dir = join(workspace, 'materials')
  mkdirSync(dir, { recursive: true })
  let name = `round-${round}.md`, n = 1
  while (existsSync(join(dir, name))) { n++; name = `round-${round}-${n}.md` }
  writeFileSync(join(dir, name), content)
  return `materials/${name}`
}

/** Registers a bot's structured tools and workspace reads through the session's tool registrar; the allowlist is applied by the caller. */
export function registerBotTools(register: RegisterTool, ctx: BotToolContext): void {
  if (ctx.role === 'actor') {
    register('bot_action', 'Submit this round’s reply, with an optional supporting material document saved to your workspace.', BotActionSchema,
      async args => {
        const materialPath = args.material ? writeMaterial(ctx.workspace, ctx.round, args.material.filename, args.material.content) : undefined
        ctx.submit({ kind: 'action', reply: args.reply, ...materialPath ? { materialPath } : {} })
        return { reply: args.reply, ...materialPath ? { material_path: materialPath } : {} }
      })
  } else {
    register('bot_gate_decision', 'Judge the pending actor round: continue, escalate to the owner, or error.', BotGateDecisionSchema,
      async args => { ctx.submit({ kind: 'gate', decision: args.decision, reason: args.reason }); return args })
  }
  register('bot_read', 'Read a prior material document from your workspace by its relative path.', z.object({ path: z.string().min(1) }).strict(),
    async args => ({ path: args.path, content: readFileSync(withinWorkspace(ctx.workspace, args.path), 'utf8') }))
  register('bot_list', 'List the material documents saved in your workspace.', z.object({}).strict(),
    async () => {
      const dir = join(ctx.workspace, 'materials')
      return { materials: existsSync(dir) ? readdirSync(dir).sort().map(name => `materials/${name}`) : [] }
    })
}

/** The tool names each bot role registers; the session masks every inherited tool, leaving a bot only these. */
export const BOT_TOOLS: Record<BotToolContext['role'], string[]> = {
  actor: ['bot_action', 'bot_read', 'bot_list'],
  gate: ['bot_gate_decision', 'bot_read', 'bot_list'],
}