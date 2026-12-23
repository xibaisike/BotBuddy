/** Normalizes forum posts and replies into domain Triggers with stable content-derived IDs, mention detection, channel addresses, and links. */
import { key, type ChannelRef, type Trigger } from '../core/index.ts'
import { escapeRegExp, sameName } from '../infra/text.ts'
import type { ForumPost, ForumReply, ForumUser } from './forum-api.ts'

export const SOURCE = 'forum'

export const forumThreadId = (board: string, number: number): string => `${board}:${number}`
export const forumPostPath = (board: string, number: number): string => `/boards/${encodeURIComponent(board)}/posts/${number}`
export const forumPostUrl = (baseUrl: string, board: string, number: number): string => `${baseUrl}${forumPostPath(board, number)}`
export const forumReplyUrl = (baseUrl: string, board: string, number: number, replyId: number): string =>
  `${forumPostUrl(baseUrl, board, number)}#reply-${replyId}`

/** Forum reply address: the board and post number of the Thread, plus the post URL for links. */
export const forumChannel = (board: string, number: number, url?: string): ChannelRef =>
  ({ source: SOURCE, thread: `${SOURCE}:${forumThreadId(board, number)}`, address: { board, number: String(number), ...(url ? { url } : {}) } })

export const mentions = (text: string, login: string): boolean =>
  new RegExp(`(?:^|[^a-zA-Z0-9_@])@${escapeRegExp(login)}(?![a-zA-Z0-9_-])`, 'i').test(text)

const authorOf = (author: ForumUser, me: ForumUser) =>
  ({ actor: { source: SOURCE, id: author.login }, human: !author.bot && !sameName(author.login, me.login) })

/** Builds the Trigger for a post's current version; edits that change `updated_at` produce a new ID. */
export function postTrigger(post: ForumPost, me: ForumUser, baseUrl: string): Trigger {
  const text = `${post.title}\n\n${post.body}`
  const url = forumPostUrl(baseUrl, post.board, post.number)
  return {
    id: key('forum-post', post.board, String(post.number), post.updated_at), source: SOURCE,
    threads: [{ source: SOURCE, id: forumThreadId(post.board, post.number) }], ...authorOf(post.author, me), at: post.updated_at, text,
    ...mentions(text, me.login) ? { addressed: 'mention' as const } : {},
    channel: forumChannel(post.board, post.number, url), url,
    meta: { board: post.board, number: post.number, postId: post.id, kind: 'post', title: post.title, state: post.state, labels: post.labels },
  }
}

/** Builds the Trigger for a reply's current version; edits that change `updated_at` produce a new ID. */
export function replyTrigger(reply: ForumReply, post: ForumPost, me: ForumUser, baseUrl: string): Trigger {
  const url = forumReplyUrl(baseUrl, post.board, post.number, reply.id)
  return {
    id: key('forum-reply', post.board, String(post.number), String(reply.id), reply.updated_at), source: SOURCE,
    threads: [{ source: SOURCE, id: forumThreadId(post.board, post.number) }], ...authorOf(reply.author, me), at: reply.updated_at, text: reply.body,
    ...mentions(reply.body, me.login) ? { addressed: 'mention' as const } : {},
    channel: forumChannel(post.board, post.number, url), url,
    meta: { board: post.board, number: post.number, postId: post.id, kind: 'reply', title: post.title, state: post.state, labels: post.labels,
      replyId: reply.id, replyTo: reply.reply_to },
  }
}

/** Extracts the Thread key from a forum URL path (`/boards/<board>/posts/<number>`) or a compact `board#number` query. */
export function forumFind(query: string): string[] {
  const trimmed = query.trim()
  const path = /(?:^|\/)boards\/([a-z0-9][a-z0-9-]*)\/posts\/(\d+)(?:#reply-\d+)?(?:[?#].*)?$/i.exec(trimmed)
  const compact = /^([a-z0-9][a-z0-9-]*)\s*#\s*(\d+)$/i.exec(trimmed)
  const match = path ?? compact
  if (!match) return []
  const board = match[1]!.toLowerCase(), number = Number(match[2])
  return Number.isInteger(number) && number > 0 ? [`${SOURCE}:${forumThreadId(board, number)}`] : []
}

/** Parses a forum Thread ref ID (`<board>:<number>`) into its board slug and post number. */
export function parseForumThread(id: string): { board: string; number: number } | undefined {
  const match = /^([a-z0-9][a-z0-9-]{0,31}):(\d+)$/.exec(id)
  if (!match) return undefined
  const number = Number(match[2])
  return Number.isInteger(number) && number > 0 ? { board: match[1]!, number } : undefined
}
