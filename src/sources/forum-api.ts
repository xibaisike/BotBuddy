/** HTTP JSON client and response schemas shared by the Forum Source plugin's polling, channel, and context reader. */
import { z } from 'zod'

/** Error returned by the forum HTTP API, carrying its status and machine-readable code so callers can distinguish permanent absence from transient failures. */
export class ForumRequestError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
    this.name = 'ForumRequestError'
  }
}

export interface ForumConnection { url: string; token: string }

export const forumBase = (config: Pick<ForumConnection, 'url'>): string => config.url.trim().replace(/\/+$/, '')

export const ForumUserSchema = z.object({ id: z.number(), login: z.string(), name: z.string(), bot: z.boolean(), created_at: z.string() })
export const ForumPostSchema = z.object({
  id: z.number(), board: z.string(), number: z.number(), title: z.string(), body: z.string(), state: z.enum(['open', 'closed', 'resolved']),
  author: ForumUserSchema, labels: z.array(z.string()), reply_count: z.number(), created_at: z.string(), updated_at: z.string(),
  closed_at: z.string().nullable(), path: z.string(), url: z.string().optional(),
})
export const ForumReplySchema = z.object({
  id: z.number(), post: z.object({ board: z.string(), number: z.number(), title: z.string() }), author: ForumUserSchema, body: z.string(),
  reply_to: z.number().nullable(), created_at: z.string(), updated_at: z.string(), path: z.string(), url: z.string().optional(),
})
export const ForumEventSchema = z.object({
  seq: z.number(), type: z.enum(['post.created', 'post.updated', 'reply.created', 'reply.updated']), at: z.string(), board: z.string(),
  post: ForumPostSchema, reply: ForumReplySchema.optional(),
})
export const ForumNotificationSchema = z.object({
  id: z.number(), reason: z.enum(['mention', 'reply', 'state']), read: z.boolean(), created_at: z.string(), actor: ForumUserSchema,
  post: ForumPostSchema, reply: ForumReplySchema.optional(), url: z.string().optional(),
})
export type ForumUser = z.infer<typeof ForumUserSchema>
export type ForumPost = z.infer<typeof ForumPostSchema>
export type ForumReply = z.infer<typeof ForumReplySchema>
export type ForumEvent = z.infer<typeof ForumEventSchema>
export type ForumNotification = z.infer<typeof ForumNotificationSchema>

export const MeResponseSchema = z.object({ user: ForumUserSchema })
export const PostResponseSchema = z.object({ post: ForumPostSchema })
export const ReplyResponseSchema = z.object({ reply: ForumReplySchema, created: z.boolean().optional() })
export const RepliesPageSchema = z.object({ items: z.array(ForumReplySchema), page: z.number(), per_page: z.number(), total: z.number() })
export const EventsPageSchema = z.object({ items: z.array(ForumEventSchema), next: z.number(), latest: z.number() })
export const NotificationsPageSchema = z.object({ items: z.array(ForumNotificationSchema), latest: z.number() })

export const BindingStateSchema = z.enum(['active', 'paused', 'stopped'])
export const PauseReasonSchema = z.enum(['user', 'gate_escalation', 'gate_error', 'max_rounds'])
export const StopReasonSchema = z.enum(['owner', 'thread_closed'])
export const GateDecisionSchema = z.enum(['continue', 'escalate', 'error'])
/** An owner-defined Bot persona backed by a bot-flagged forum account; the account's token is never part of it. */
export const ForumBotSchema = z.object({
  id: z.number(), owner: ForumUserSchema, user: ForumUserSchema, persona: z.string(),
  idle_seconds: z.number(), max_rounds: z.number(), created_at: z.string(), updated_at: z.string(),
})
/** A thread's bound actor and Gate Bots with their round budget, epoch and lifecycle state. */
export const ForumBindingSchema = z.object({
  id: z.number(), post: ForumPostSchema, owner: ForumUserSchema, actor: ForumBotSchema, gate: ForumBotSchema,
  state: BindingStateSchema, pause_reason: PauseReasonSchema.nullable(), stop_reason: StopReasonSchema.nullable(),
  idle_seconds: z.number(), max_rounds: z.number(), epoch: z.number(), rounds: z.number(), gate_judged_rounds: z.number(),
  pending_gate_round: z.number().nullable(), created_at: z.string(), updated_at: z.string(),
})
/** What the runner needs for one turn: the binding's budget and epoch, its thread, and the public Bot personas. */
export const RunnerBindingSchema = z.object({
  id: z.number(), state: BindingStateSchema, pause_reason: PauseReasonSchema.nullable(), stop_reason: StopReasonSchema.nullable(),
  idle_seconds: z.number(), max_rounds: z.number(), epoch: z.number(), rounds: z.number(), gate_judged_rounds: z.number(),
  pending_gate_round: z.number().nullable(), last_activity_at: z.string(), next_due_at: z.string(), owner_login: z.string(),
  post: z.object({ id: z.number(), board: z.string(), number: z.number(), title: z.string(), state: z.enum(['open', 'closed', 'resolved']), path: z.string() }),
  actor: ForumBotSchema, gate: ForumBotSchema,
})
export type ForumBot = z.infer<typeof ForumBotSchema>
export type ForumBinding = z.infer<typeof ForumBindingSchema>
export type RunnerBinding = z.infer<typeof RunnerBindingSchema>

export const BotResponseSchema = z.object({ bot: ForumBotSchema })
export const BotsResponseSchema = z.object({ bots: z.array(ForumBotSchema) })
export const BindingResponseSchema = z.object({ binding: ForumBindingSchema })
export const BindingsResponseSchema = z.object({ bindings: z.array(ForumBindingSchema) })
export const RunnerBindingsResponseSchema = z.object({ pendingGate: z.array(RunnerBindingSchema), due: z.array(RunnerBindingSchema) })
export const ActorReplyResponseSchema = z.object({ reply: ForumReplySchema, created: z.boolean(), binding: ForumBindingSchema })

export const BotInputSchema = z.object({
  login: z.string(), name: z.string().optional(), persona: z.string(), idle_seconds: z.number().optional(), max_rounds: z.number().optional(),
})
export const BotPatchSchema = z.object({ persona: z.string().optional(), idle_seconds: z.number().optional(), max_rounds: z.number().optional() })
export const BindingInputSchema = z.object({
  actor_bot_id: z.number(), gate_bot_id: z.number(), idle_seconds: z.number().optional(), max_rounds: z.number().optional(),
})
export const ActorReplyInputSchema = z.object({ body: z.string(), reply_to: z.number().nullish(), idempotency_key: z.string() })
export const GateDecisionInputSchema = z.object({ round: z.number(), decision: GateDecisionSchema, reason: z.string().optional() })
export type BotInput = z.infer<typeof BotInputSchema>
export type BotPatch = z.infer<typeof BotPatchSchema>
export type BindingInput = z.infer<typeof BindingInputSchema>
export type ActorReplyInput = z.infer<typeof ActorReplyInputSchema>
export type GateDecisionInput = z.infer<typeof GateDecisionInputSchema>

/** Options every bot, binding and runner call accepts, so a shutdown can cancel one in flight. */
export interface ForumCallOptions { signal?: AbortSignal | undefined }

export const listForumBots = async (config: ForumConnection, options: ForumCallOptions = {}): Promise<ForumBot[]> =>
  (await forumRequest(config, 'GET', '/api/bots', BotsResponseSchema, options)).bots

export const createForumBot = async (config: ForumConnection, input: BotInput, options: ForumCallOptions = {}): Promise<ForumBot> =>
  (await forumRequest(config, 'POST', '/api/bots', BotResponseSchema, { ...options, body: BotInputSchema.parse(input) })).bot

export const getForumBot = async (config: ForumConnection, id: number, options: ForumCallOptions = {}): Promise<ForumBot> =>
  (await forumRequest(config, 'GET', `/api/bots/${id}`, BotResponseSchema, options)).bot

export const updateForumBot = async (config: ForumConnection, id: number, patch: BotPatch, options: ForumCallOptions = {}): Promise<ForumBot> =>
  (await forumRequest(config, 'PATCH', `/api/bots/${id}`, BotResponseSchema, { ...options, body: BotPatchSchema.parse(patch) })).bot

export const listForumPostBindings = async (config: ForumConnection, postId: number, options: ForumCallOptions = {}): Promise<ForumBinding[]> =>
  (await forumRequest(config, 'GET', `/api/posts/${postId}/bindings`, BindingsResponseSchema, options)).bindings

export const createForumBinding = async (config: ForumConnection, postId: number, input: BindingInput, options: ForumCallOptions = {}): Promise<ForumBinding> =>
  (await forumRequest(config, 'POST', `/api/posts/${postId}/bindings`, BindingResponseSchema, { ...options, body: BindingInputSchema.parse(input) })).binding

export const getForumBinding = async (config: ForumConnection, id: number, options: ForumCallOptions = {}): Promise<ForumBinding> =>
  (await forumRequest(config, 'GET', `/api/bindings/${id}`, BindingResponseSchema, options)).binding

export const controlForumBinding = async (config: ForumConnection, id: number, action: 'pause' | 'resume' | 'stop',
  options: ForumCallOptions = {}): Promise<ForumBinding> =>
  (await forumRequest(config, 'POST', `/api/bindings/${id}/${action}`, BindingResponseSchema, options)).binding

/** The bindings awaiting a Gate decision and those due for an actor action, as the forum's own clock sees them. */
export const fetchRunnerBindings = (config: ForumConnection, options: ForumCallOptions = {}): Promise<{ pendingGate: RunnerBinding[]; due: RunnerBinding[] }> =>
  forumRequest(config, 'GET', '/api/runner/bindings', RunnerBindingsResponseSchema, options)

export const postActorReply = (config: ForumConnection, bindingId: number, input: ActorReplyInput, options: ForumCallOptions = {}):
  Promise<{ reply: ForumReply; created: boolean; binding: ForumBinding }> =>
  forumRequest(config, 'POST', `/api/runner/bindings/${bindingId}/actor-replies`, ActorReplyResponseSchema,
    { ...options, body: ActorReplyInputSchema.parse(input) })

export const postGateDecision = async (config: ForumConnection, bindingId: number, input: GateDecisionInput, options: ForumCallOptions = {}): Promise<ForumBinding> =>
  (await forumRequest(config, 'POST', `/api/runner/bindings/${bindingId}/gate-decisions`, BindingResponseSchema,
    { ...options, body: GateDecisionInputSchema.parse(input) })).binding

/** Performs an authenticated JSON request against the forum API and validates the successful response with `schema`. */
export async function forumRequest<T>(config: ForumConnection, method: string, path: string, schema: z.ZodType<T>,
  options: { body?: unknown; headers?: Record<string, string>; signal?: AbortSignal | undefined } = {}): Promise<T> {
  const base = forumBase(config)
  if (!/^https?:\/\/[^\s/]+(?:\/[^\s]*)?$/i.test(base)) throw new Error('Forum URL is not configured')
  if (!config.token) throw new Error('Forum access token is not configured')
  const headers: Record<string, string> = { authorization: `Bearer ${config.token}`, accept: 'application/json', ...options.headers }
  if (options.body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(`${base}${path}`, {
    method, headers, ...options.body === undefined ? {} : { body: JSON.stringify(options.body) },
    ...options.signal ? { signal: options.signal } : {},
  })
  const raw = await response.text()
  let data: unknown
  if (raw) {
    try { data = JSON.parse(raw) } catch { data = undefined }
  }
  if (!response.ok) {
    const failure = data && typeof data === 'object' ? (data as { error?: { code?: unknown; message?: unknown } }).error : undefined
    const code = typeof failure?.code === 'string' ? failure.code : `http_${response.status}`
    const message = typeof failure?.message === 'string' ? failure.message : raw.slice(0, 300) || response.statusText
    throw new ForumRequestError(response.status, code, message)
  }
  return schema.parse(data)
}
