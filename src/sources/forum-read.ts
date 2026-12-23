/** Trigger-scoped forum context reader returning a post and its replies as model-facing messages with pagination. */
import type { Trigger } from '../core/index.ts'
import type { Commands } from '../infra/commands.ts'
import { ForumRequestError, forumBase, forumRequest, PostResponseSchema, RepliesPageSchema, ReplyResponseSchema,
  type ForumConnection, type ForumPost, type ForumReply } from './forum-api.ts'
import { forumPostUrl, forumReplyUrl, parseForumThread } from './forum-trigger.ts'
import type { ContextMessage, ContextPart, ThreadContext } from './kind.ts'

const PAGE_SIZE = 20

function postRef(trigger: Trigger): { board: string; number: number } {
  if (typeof trigger.meta.board === 'string' && Number.isInteger(trigger.meta.number)) {
    return { board: trigger.meta.board, number: Number(trigger.meta.number) }
  }
  const parsed = parseForumThread(trigger.threads[0]?.id ?? '')
  if (!parsed) throw new Error('Forum trigger has no board and post number')
  return parsed
}

function postMessage(post: ForumPost, baseUrl: string): ContextMessage {
  const url = forumPostUrl(baseUrl, post.board, post.number)
  return { id: url, from: post.author.login, at: post.created_at, text: `${post.title}\n\n${post.body}`,
    ...post.author.bot ? { bot: true as const } : {}, url }
}

function replyMessage(reply: ForumReply, post: ForumPost, baseUrl: string): ContextMessage {
  const url = forumReplyUrl(baseUrl, post.board, post.number, reply.id)
  return { id: url, from: reply.author.login, at: reply.created_at, text: reply.body,
    ...reply.author.bot ? { bot: true as const } : {},
    ...reply.reply_to !== null ? { reply_to: forumReplyUrl(baseUrl, post.board, post.number, reply.reply_to) } : {}, url }
}

/** Reads the post's description (`root`), the replied-to reply (`parent`), or a page of the post and its replies (`thread`). */
export const forumThreadContext: ThreadContext<ForumConnection> = {
  messageId: trigger => trigger.url ?? '',
  read: async (_commands: Commands, trigger, part, cursor, config): Promise<ContextPart> => {
    const { board, number } = postRef(trigger)
    const baseUrl = forumBase(config)
    const path = `/api/boards/${encodeURIComponent(board)}/posts/${number}`
    const post = (await forumRequest(config, 'GET', path, PostResponseSchema)).post
    if (part === 'root') {
      const messages = [postMessage(post, baseUrl)]
      return { messages, body: { status: 'post', messages }, status: 'post' }
    }
    if (part === 'parent') {
      const replyTo = typeof trigger.meta.replyTo === 'number' ? trigger.meta.replyTo : undefined
      if (replyTo === undefined) {
        return { messages: [], body: { status: 'no_parent', messages: [] }, status: 'no_parent' }
      }
      const parent = await forumRequest(config, 'GET', `${path}/replies/${replyTo}`, ReplyResponseSchema)
        .then(response => response.reply)
        .catch((error: unknown) => {
          if (error instanceof ForumRequestError && error.status === 404) return undefined
          throw error
        })
      if (!parent) return { messages: [], body: { status: 'no_parent', messages: [] }, status: 'no_parent' }
      const messages = [replyMessage(parent, post, baseUrl)]
      return { messages, body: { status: 'parent', messages }, status: 'parent' }
    }
    const page = cursor === undefined ? 1 : Number(cursor)
    if (!Number.isInteger(page) || page < 1) throw new Error('Forum thread page cursor must be a positive integer')
    const listed = await forumRequest(config, 'GET', `${path}/replies?sort=created&direction=asc&per_page=${PAGE_SIZE}&page=${page}`,
      RepliesPageSchema) as unknown as { items: ForumReply[]; page: number; per_page: number; total: number }
    const messages: ContextMessage[] = [
      ...page === 1 ? [postMessage(post, baseUrl)] : [],
      ...listed.items.map(reply => replyMessage(reply, post, baseUrl)),
    ]
    const next = page * PAGE_SIZE < listed.total ? String(page + 1) : undefined
    const body = { status: 'thread', page, per_page: PAGE_SIZE, total: listed.total, messages }
    return { messages, ...next ? { next } : {}, body }
  },
}
