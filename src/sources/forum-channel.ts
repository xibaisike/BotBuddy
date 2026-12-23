/** Forum outbound channel: posts idempotent replies to forum threads and builds thread links. */
import type { OutboundMessage } from '../core/index.ts'
import { ForumRequestError, forumRequest, ReplyResponseSchema, type ForumConnection } from './forum-api.ts'
import type { ChannelHost, ChannelLink, ChannelLinks } from './kind.ts'

/**
 * Posts a reply to the forum post named by the message's channel, using the message ID as the forum's idempotency key
 * so retries return the existing reply.
 * @returns `'gone'` when the post no longer exists or is closed; throws on authentication, server, and network failures.
 */
export async function sendForum(host: ChannelHost<ForumConnection>, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const board = message.channel.address.board
  const number = Number(message.channel.address.number)
  if (!board || !Number.isInteger(number) || number < 1) throw new Error('Missing forum reply target')
  try {
    await forumRequest(host.config, 'POST', `/api/boards/${encodeURIComponent(board)}/posts/${number}/replies`, ReplyResponseSchema,
      { body: { body: message.text }, headers: { 'idempotency-key': message.id } })
    return 'sent'
  } catch (error) {
    if (error instanceof ForumRequestError) {
      if (error.status === 404) return 'gone'
      if (error.status === 403 && error.code === 'post_closed') return 'gone'
    }
    throw error
  }
}

export function forumLink(address: Record<string, string>, _links: ChannelLinks): ChannelLink {
  const board = address.board ?? ''
  const number = address.number ?? ''
  return { url: address.url ?? '',
    label: board ? { zh: `论坛 ${board} #${number}`, en: `Forum ${board} #${number}` } : { zh: '论坛', en: 'Forum' } }
}
