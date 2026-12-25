/** Trigger-scoped forum context reader returning a post and its replies as model-facing messages with pagination, and the bounded thread snapshot a persona-bot turn reads. */
import type { Trigger } from '../core/index.ts'
import type { Commands } from '../infra/commands.ts'
import { ForumRequestError, forumBase, forumRequest, PostResponseSchema, RepliesPageSchema, ReplyResponseSchema,
  type ForumCallOptions, type ForumConnection, type ForumPost, type ForumReply } from './forum-api.ts'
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

/** A thread's open state and bounded conversation, read on the runner account for a persona-bot turn. */
export interface ForumThreadSnapshot { open: boolean; lastActivityAt: string; messages: ContextMessage[]; truncated?: number }

const SNAPSHOT_PAGE = 100, SNAPSHOT_PAGES = 5

/**
 * Reads a thread's state and its newest replies, root post first, for a persona-bot turn. Long threads are bounded to the
 * newest `SNAPSHOT_PAGES` pages and `truncated` counts the older replies left out; the post record carries the state, which
 * the reply pages do not.
 */
export async function forumThreadSnapshot(config: ForumConnection, board: string, number: number,
  options: ForumCallOptions = {}): Promise<ForumThreadSnapshot> {
  const path = `/api/boards/${encodeURIComponent(board)}/posts/${number}`
  const baseUrl = forumBase(config)
  const post = (await forumRequest(config, 'GET', path, PostResponseSchema, options)).post
  const newest: ForumReply[] = []
  let total = 0
  for (let page = 1; page <= SNAPSHOT_PAGES; page++) {
    const listed = await forumRequest(config, 'GET', `${path}/replies?sort=created&direction=desc&per_page=${SNAPSHOT_PAGE}&page=${page}`,
      RepliesPageSchema, options)
    newest.push(...listed.items)
    total = listed.total
    if (newest.length >= listed.total || listed.items.length < SNAPSHOT_PAGE) break
  }
  const replies = newest.reverse()
  const times = [post.created_at, ...replies.map(reply => reply.created_at)].sort()
  const truncated = Math.max(0, total - replies.length)
  return { open: post.state === 'open', lastActivityAt: times[times.length - 1] ?? post.created_at,
    messages: [postMessage(post, baseUrl), ...replies.map(reply => replyMessage(reply, post, baseUrl))],
    ...truncated ? { truncated } : {} }
}
