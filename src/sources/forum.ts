/** Forum source kind definition, polling loops for notifications, observed boards, and subscribed Threads, and Cordis plugin entry. */
import type { Context } from '@deepseek-ai/cordis'
import { join } from 'node:path'
import { z } from 'zod'
import { sameName } from '../infra/text.ts'
import { KV } from '../kv.ts'
import { forumLink, sendForum } from './forum-channel.ts'
import { EventsPageSchema, forumBase, forumRequest, MeResponseSchema, NotificationsPageSchema, PostResponseSchema, RepliesPageSchema,
  type ForumConnection, type ForumPost, type ForumUser } from './forum-api.ts'
import { forumThreadContext } from './forum-read.ts'
import { SOURCE, forumChannel, forumFind, forumPostUrl, parseForumThread, postTrigger, replyTrigger } from './forum-trigger.ts'
import { health, sourceContext, type Health, type SourceContext } from './host.ts'
import type { SourceKind } from './kind.ts'
import { cursorAt, pause, pollThreads as pollEach } from './poll.ts'

export { SOURCE, forumChannel, forumFind, forumPostUrl, forumReplyUrl, forumThreadId, mentions, parseForumThread, postTrigger, replyTrigger }
  from './forum-trigger.ts'
export { forumChannel as channel, postTrigger as post, replyTrigger as reply } from './forum-trigger.ts'
export { sendForum, forumLink } from './forum-channel.ts'

const ForumBoardConfigSchema = z.object({ id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/), listen: z.enum(['mentions', 'all']) }).strict()
const ForumConfigSchema = z.object({
  url: z.string().trim().regex(/^(https?:\/\/[^\s]+)?$/i, 'Must be an http(s) URL').default(''),
  token: z.string().trim().regex(/^[A-Za-z0-9._~-]{0,200}$/).default(''),
  boards: z.array(ForumBoardConfigSchema)
    .refine(boards => new Set(boards.map(board => board.id)).size === boards.length, 'Duplicate board IDs').default([]),
  pollSeconds: z.number().int().min(10).max(3600).default(30),
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
}).strict()
export type ForumConfig = z.infer<typeof ForumConfigSchema>

export const forumKind: SourceKind<ForumConfig> = {
  kind: SOURCE,
  title: { zh: '论坛', en: 'Forum' },
  description: { zh: '监听论坛版块的帖子与回复：接收 @ 智能体的通知、版块的新变化，以及已订阅 Thread 的回复。',
    en: 'Watches forum boards for posts and replies: receives notifications that mention the agent, changes on observed boards, and replies in subscribed Threads.' },
  schema: ForumConfigSchema,
  fields: [
    { key: 'url', type: 'text', label: { zh: '论坛地址', en: 'Forum URL' },
      hint: { zh: '论坛服务的地址，例如 http://127.0.0.1:3210；轮询和回复都通过它访问论坛 API。', en: 'The forum service base URL, such as http://127.0.0.1:3210; polling and replies use it for the forum API.' } },
    { key: 'token', type: 'text', label: { zh: '访问令牌', en: 'Access token' },
      hint: { zh: '智能体在论坛的账号令牌，用论坛命令行 user add 创建。令牌只保存在这里，不会进入执行环境。', en: 'The token of the agent\'s forum account, created with the forum CLI user add. The token stays here and never enters the execution environment.' } },
    { key: 'boards', type: 'rows', label: { zh: '接收的版块', en: 'Boards' },
      hint: { zh: '“仅 @”接收 @ 智能体的帖子和回复，以及已订阅 Thread 的更新；“全部帖子”还接收版块里的新帖子与回复，由策略决定是否成为候选。',
        en: '"@ only" receives posts and replies that mention the agent, plus updates in subscribed Threads; "All posts" also receives new posts and replies on the board, and the Policy decides which become candidates.' },
      columns: [
        { key: 'id', type: 'text', label: { zh: '版块', en: 'Board' }, pattern: '[a-z0-9][a-z0-9-]{0,31}' },
        { key: 'listen', type: 'select', label: { zh: '接收', en: 'Receive' },
          options: [{ value: 'mentions', label: { zh: '仅 @', en: '@ only' } }, { value: 'all', label: { zh: '全部帖子', en: 'All posts' } }] },
      ] },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 10, max: 3600, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' },
      hint: { zh: '每隔多久读取一次论坛通知、监听的版块和已订阅 Thread 的回复。', en: 'How often to read forum notifications, observed boards, and replies in subscribed Threads.' } },
    { key: 'failuresBeforeError', type: 'number', advanced: true, min: 1, max: 20, label: { zh: '连续失败几次后报告异常', en: 'Failed polls before reporting an error' },
      hint: { zh: '单次网络中断会在下一次轮询时自动重试，不必报告。', en: 'A single network interruption is retried on the next poll and need not be reported.' } },
  ],
  health: ['forum'],
  scope({ meta }, config) {
    const board = typeof meta.board === 'string' ? meta.board : ''
    const boardConfig = config.boards.find(item => item.id === board)
    return boardConfig ? { listened: true, observed: boardConfig.listen === 'all', row: board } : { listened: false, reason: 'board_not_allowed' }
  },
  channel: {
    allowed: (address, config) => config.boards.some(board => board.id === address.board),
    send: sendForum, link: forumLink,
  },
  workspace: {
    root: ({ stateDir }) => join(stateDir, 'forum'),
    prepare: () => '',
  },
  threadContext: forumThreadContext,
  find: query => ({ threads: forumFind(query), terms: [] }),
  policy: {
    unnamed: { person: { zh: '论坛用户', en: 'Forum user' }, bot: { zh: '论坛机器人', en: 'Forum bot' } },
    schema: z.object({
      allowed: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,38}$/), name: z.string().trim().max(100).optional() }).strict())
        .refine(users => new Set(users.map(user => user.id.toLowerCase())).size === users.length, 'Duplicate logins').default([]),
      bots: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,38}$/), name: z.string().trim().max(100).optional() }).strict())
        .refine(bots => new Set(bots.map(bot => bot.id.toLowerCase())).size === bots.length, 'Duplicate bot logins').optional(),
    }).strict(),
    fields: [
      { key: 'allowed', type: 'rows', label: { zh: '能发起工作的论坛用户', en: 'Forum users who may originate work' },
        columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Login' }, pattern: '[A-Za-z0-9][A-Za-z0-9_.-]{0,38}' },
          { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] },
      { key: 'bots', type: 'rows', label: { zh: '帖子可以成为候选的机器人', en: 'Bots whose posts may become candidates' },
        hint: { zh: '名单里的机器人账号发的帖子和回复在来源收到时成为推断的候选，交给评估；它们不能发起明确的请求，也不能停止工单。其他机器人的消息不接收。',
          en: 'Posts and replies of a bot on this list, when the Source receives them, become inferred candidates for an assessment; they never make an explicit request or stop a ticket. Other bots\' messages are not admitted.' },
        columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Login' }, pattern: '[A-Za-z0-9][A-Za-z0-9_.-]{0,38}' },
          { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] },
    ],
    explicit: { zh: '名单里的人发帖或回复时 @ 智能体的账号。', en: 'Someone on the list mentions the agent\'s account in a post or a reply.' },
    rows(stored) {
      const config = ForumConfigSchema.partial().parse(stored)
      return (config.boards ?? []).map(board => ({ id: board.id, label: board.id,
        note: board.listen === 'all' ? { zh: '全部帖子', en: 'All posts' } : { zh: '仅 @', en: '@ only' },
        cells: { listedUnaddressed: board.listen === 'all', unlistedAddressed: true, unlistedUnaddressed: board.listen === 'all' } }))
    },
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_FORUM_URL', description: { zh: '论坛服务的地址；工单来自论坛时用它访问论坛', en: 'Base URL of the forum service; used to reach the forum when a ticket comes from it' } },
      { key: 'DSH_SUPERAGENT_FORUM_BOARD', description: { zh: '接下工单的论坛版块；工单不是从论坛来的时为空', en: 'Board of the forum post that started the ticket; empty when the ticket did not start on the forum' } },
      { key: 'DSH_SUPERAGENT_FORUM_POST', description: { zh: '接下工单的论坛帖子编号；工单不是从论坛来的时为空', en: 'Number of the forum post that started the ticket; empty when the ticket did not start on the forum' } },
    ],
    values: ({ config, trigger }) => ({
      DSH_SUPERAGENT_FORUM_URL: config.url,
      DSH_SUPERAGENT_FORUM_BOARD: trigger?.source === SOURCE ? String(trigger.meta.board ?? '') : '',
      DSH_SUPERAGENT_FORUM_POST: trigger?.source === SOURCE && typeof trigger.meta.number === 'number' ? String(trigger.meta.number) : '',
    }),
  },
}

export const name = 'dsh-superagent-forum'
export const inject = ['orchestrator']

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(forumKind), 'forum: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, forumKind)
    const controller = new AbortController()
    const running = watch(source, controller.signal)
      .catch((error: unknown) => { source.report('forum', { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}

/** Returns an error health once `failures` consecutive polls fail, or undefined so a single network interruption stays quiet. */
export function pollFailure(failures: number, threshold: number, error: unknown): Health | undefined {
  return failures >= threshold ? health('error', 'pollFailures', { count: String(failures), error: String(error) }) : undefined
}

async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  let failures = 0
  await ctx.ready
  if (!ctx.configured()) { ctx.report('forum', health('paused', 'setupPending')); return }
  while (!signal.aborted) {
    const config = ctx.config<ForumConfig>(SOURCE)
    try {
      if (!config) ctx.report('forum', health('paused', 'sourceOff'))
      else if (!config.url || !config.token) ctx.report('forum', health('paused', 'forumUnset'))
      else { await pollRound(ctx, signal); failures = 0 }
    } catch (error) {
      failures += 1
      const failed = pollFailure(failures, config?.failuresBeforeError ?? 1, error)
      if (!signal.aborted && failed) ctx.report('forum', failed)
    }
    await pause((config?.pollSeconds ?? 30) * 1000, signal)
  }
}

interface Round { started: string; signal?: AbortSignal | undefined; failures: string[]; count: number }
const newRound = (signal?: AbortSignal): Round => ({ started: new Date().toISOString(), signal, failures: [], count: 0 })
const stopped = (ctx: SourceContext, round: Round): boolean => !!round.signal?.aborted || !ctx.config(SOURCE)

function describePost(ctx: SourceContext, post: ForumPost, baseUrl: string): void {
  const key = `${SOURCE}:${post.board}:${post.number}`
  const url = forumPostUrl(baseUrl, post.board, post.number)
  ctx.threads.patch(key, { board: post.board, number: post.number, postId: post.id, title: post.title, state: post.state,
    labels: post.labels, url })
  ctx.threads.describe(key, { label: `#${post.number} ${post.title}`, url,
    facts: {
      board: { label: { zh: '版块', en: 'Board' }, value: post.board },
      state: { label: { zh: '状态', en: 'State' }, value: post.state },
      labels: post.labels.length ? { label: { zh: '标签', en: 'Labels' }, value: post.labels.join(', ') } : null,
    } })
}

async function receivePost(ctx: SourceContext, trigger: ReturnType<typeof postTrigger | typeof replyTrigger>, post: ForumPost, baseUrl: string): Promise<void> {
  await ctx.receive(trigger)
  describePost(ctx, post, baseUrl)
}

/**
 * One polling round: the agent's notifications, then the event streams of boards listened in full, then subscribed Threads.
 * Each step and each board or Thread fails independently so every step runs before the round fails.
 */
export async function pollRound(ctx: SourceContext, signal?: AbortSignal): Promise<void> {
  const config = ctx.config<ForumConfig>(SOURCE)
  if (!config) throw new Error('The Forum Source is not configured')
  const me = (await forumRequest(config, 'GET', '/api/me', MeResponseSchema, { signal })).user
  const round = newRound(signal)
  const notified = await pollNotifications(ctx, config, me, round).then(value => ({ value }), (error: unknown) => ({ error }))
  await pollBoards(ctx, config, me, round)
  await pollEach(ctx, SOURCE, () => stopped(ctx, round), async thread => {
    try { await pollThread(ctx, config, me, thread, round) }
    catch (error) {
      if (stopped(ctx, round)) throw error
      round.failures.push(`${thread.key}: ${String(error)}`)
      throw error
    }
  })
  if ('error' in notified) throw notified.error
  if (signal?.aborted) return
  if (round.failures.length) throw new Error(`${round.failures.length} forum reads failed: ${round.failures.slice(0, 3).join('; ')}`)
  const observed = config.boards.filter(board => board.listen === 'all').length
  ctx.report('forum', { state: 'ready', detail: `${round.count} notifications; ${observed} observed boards; next poll ≥ ${config.pollSeconds}s`, at: round.started })
}

async function pollNotifications(ctx: SourceContext, config: ForumConfig, me: ForumUser, round: Round): Promise<void> {
  const since = ctx.state.get(KV.forum.since) ?? round.started
  if (ctx.state.get(KV.forum.since) === undefined) ctx.state.set(KV.forum.since, since)
  const baseUrl = forumBase(config)
  let after: number | undefined
  for (;;) {
    if (stopped(ctx, round)) return
    const query = new URLSearchParams({ since, order: 'asc', limit: '100' })
    if (after !== undefined) query.set('after', String(after))
    const page = await forumRequest(config, 'GET', `/api/notifications?${query.toString()}`, NotificationsPageSchema, { signal: round.signal })
    const before = after
    for (const item of page.items) {
      if (stopped(ctx, round)) return
      after = item.id
      if (!config.boards.some(board => board.id === item.post.board)) continue
      round.count += 1
      if (sameName(item.actor.login, me.login)) continue
      const trigger = item.reply ? replyTrigger(item.reply, item.post, me, baseUrl) : postTrigger(item.post, me, baseUrl)
      if (sameName(trigger.actor.id, me.login)) continue
      await receivePost(ctx, trigger, item.post, baseUrl)
    }
    if (page.items.length < 100 || (after !== undefined && after === before)) break
  }
  if (!stopped(ctx, round)) ctx.atomic(() => ctx.state.set(KV.forum.since, cursorAt(round.started)))
}

async function pollBoards(ctx: SourceContext, config: ForumConfig, me: ForumUser, round: Round): Promise<void> {
  const observed = new Set(config.boards.filter(board => board.listen === 'all').map(board => board.id))
  for (const key of ctx.state.keys(KV.forum.stream)) {
    const board = String(key).slice(KV.forum.stream.prefix.length)
    if (!observed.has(board)) ctx.state.set(key, undefined)
  }
  for (const board of observed) {
    if (stopped(ctx, round)) return
    try { await pollBoard(ctx, config, me, board, round) }
    catch (error) { if (!stopped(ctx, round)) round.failures.push(`${board}: ${String(error)}`) }
  }
}

async function pollBoard(ctx: SourceContext, config: ForumConfig, me: ForumUser, board: string, round: Round): Promise<void> {
  const key = KV.forum.stream(board)
  const baseUrl = forumBase(config)
  let cursor = ctx.state.get(key)
  if (cursor === undefined) {
    const tail = await forumRequest(config, 'GET', `/api/boards/${encodeURIComponent(board)}/events?tail=1`, EventsPageSchema, { signal: round.signal })
    ctx.state.set(key, tail.next)
    return
  }
  for (;;) {
    if (stopped(ctx, round)) return
    const before = cursor
    const page = await forumRequest(config, 'GET', `/api/boards/${encodeURIComponent(board)}/events?after=${cursor}&limit=100`,
      EventsPageSchema, { signal: round.signal })
    for (const event of page.items) {
      if (stopped(ctx, round)) return
      cursor = Math.max(cursor, event.seq)
      const actor = event.reply?.author ?? event.post.author
      if (sameName(actor.login, me.login)) continue
      if (event.type === 'post.created') {
        const trigger = postTrigger(event.post, me, baseUrl)
        if (!sameName(trigger.actor.id, me.login)) await receivePost(ctx, trigger, event.post, baseUrl)
      } else if (event.type === 'post.updated') {
        describePost(ctx, event.post, baseUrl)
      } else if (event.reply) {
        const trigger = replyTrigger(event.reply, event.post, me, baseUrl)
        if (!sameName(trigger.actor.id, me.login)) await receivePost(ctx, trigger, event.post, baseUrl)
      }
    }
    cursor = Math.max(cursor, page.next)
    if (page.items.length < 100 || cursor <= before) break
  }
  if (!stopped(ctx, round)) ctx.state.set(key, cursor)
}

async function pollThread(ctx: SourceContext, config: ForumConfig, me: ForumUser, thread: ReturnType<SourceContext['threads']['subscribed']>[number], round: Round): Promise<void> {
  const ref = parseForumThread(thread.ref.id)
  if (!ref) throw new Error('Subscribed forum Thread has an invalid board and post number')
  if (!config.boards.some(board => board.id === ref.board)) return
  const baseUrl = forumBase(config)
  const post = (await forumRequest(config, 'GET', `/api/boards/${encodeURIComponent(ref.board)}/posts/${ref.number}`, PostResponseSchema,
    { signal: round.signal })).post
  describePost(ctx, post, baseUrl)
  const since = ctx.state.get(KV.forum.cursor(thread.key)) ?? thread.createdAt
  for (let page = 1; ; page++) {
    if (stopped(ctx, round)) throw new Error('The Forum Source stopped during the poll')
    const replies = await forumRequest(config, 'GET',
      `/api/boards/${encodeURIComponent(ref.board)}/posts/${ref.number}/replies?since=${encodeURIComponent(since)}&sort=updated&direction=asc&per_page=100&page=${page}`,
      RepliesPageSchema, { signal: round.signal })
    for (const reply of replies.items) {
      if (stopped(ctx, round)) throw new Error('The Forum Source stopped during the poll')
      if (sameName(reply.author.login, me.login)) continue
      const trigger = replyTrigger(reply, post, me, baseUrl)
      if (!sameName(trigger.actor.id, me.login)) await receivePost(ctx, trigger, post, baseUrl)
    }
    if (replies.items.length < replies.per_page || page * replies.per_page >= replies.total) break
  }
  if (!stopped(ctx, round)) ctx.state.set(KV.forum.cursor(thread.key), cursorAt(round.started))
}

export type { ForumPost, ForumReply } from './forum-api.ts'
export type { ForumConnection }
