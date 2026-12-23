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
