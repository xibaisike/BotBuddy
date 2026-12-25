/** HTTP JSON API server for the forum platform: token auth, boards, numbered posts, idempotent replies, notifications, search, and the ordered event feed. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { ForumError } from './errors.ts'
import { ForumStore, type EventQuery, type ForumBinding, type ForumBoard, type ForumEvent, type ForumNotification, type ForumPost, type ForumReply,
  type GateDecision, type NotificationQuery, type PostQuery, type PostState, type ReplyQuery, type SearchQuery } from './store.ts'

export interface ForumServerOptions {
  store?: ForumStore
  db?: string
  host?: string
  port?: number
  baseUrl?: string
  /** The login of the only account allowed to call runner endpoints; without it every runner call is forbidden. */
  runner?: string
  onError?: (error: unknown) => void
}
export interface ForumServer { store: ForumStore; server: Server; url: string; host: string; port: number; close(): Promise<void> }

const MAX_BODY = 1024 * 1024
const STATES: readonly PostState[] = ['open', 'closed', 'resolved']
const bad = (message: string): never => { throw new ForumError(400, 'invalid_request', message) }

const withPost = (post: ForumPost, origin: string): ForumPost & { url: string } => ({ ...post, url: `${origin}${post.path}` })
const withReply = (reply: ForumReply, origin: string): ForumReply & { url: string } => ({ ...reply, url: `${origin}${reply.path}` })
const withEvent = (event: ForumEvent, origin: string): Record<string, unknown> =>
  ({ ...event, post: withPost(event.post, origin), ...event.reply ? { reply: withReply(event.reply, origin) } : {} })
const withNotification = (item: ForumNotification, origin: string): Record<string, unknown> =>
  ({ ...item, post: withPost(item.post, origin), ...item.reply ? { reply: withReply(item.reply, origin) } : {} })
const withBoard = (board: ForumBoard, origin: string): Record<string, unknown> => ({ ...board, url: `${origin}/boards/${board.slug}` })
const withBinding = (binding: ForumBinding, origin: string): Record<string, unknown> => ({ ...binding, post: withPost(binding.post, origin) })

function idParam(raw: string | undefined, code: string, message: string): number {
  const value = Number(raw)
  if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1) throw new ForumError(404, code, message)
  return value
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    size += buffer.length
    if (size > MAX_BODY) throw new ForumError(413, 'payload_too_large', 'Request body is too large')
    chunks.push(buffer)
  }
  if (!size) return {}
  let value: unknown
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new ForumError(400, 'invalid_json', 'Request body is not valid JSON') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ForumError(400, 'invalid_body', 'Request body must be a JSON object')
  return value as Record<string, unknown>
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(Buffer.byteLength(payload)), 'cache-control': 'no-store', ...headers })
  res.end(payload)
}

function integerQuery(url: URL, name: string, options: { min?: number; max?: number } = {}): number | undefined {
  const raw = url.searchParams.get(name)
  if (raw === null || raw === '') return undefined
  if (!/^\d+$/.test(raw)) bad(`${name} must be a non-negative integer`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || (options.min !== undefined && value < options.min) || (options.max !== undefined && value > options.max)) {
    bad(`${name} is out of range`)
  }
  return value
}
function booleanQuery(url: URL, name: string): boolean | undefined {
  const raw = url.searchParams.get(name)
  if (raw === null || raw === '') return undefined
  if (raw === '1' || raw === 'true') return true
  if (raw === '0' || raw === 'false') return false
  return bad(`${name} must be true or false`)
}
function stringQuery(url: URL, name: string): string | undefined {
  const raw = url.searchParams.get(name)
  if (raw === null) return undefined
  const trimmed = raw.trim()
  return trimmed === '' ? undefined : trimmed
}
function stateQuery(url: URL, name: string): PostState | undefined {
  const raw = stringQuery(url, name)
  if (raw === undefined) return undefined
  if (!STATES.includes(raw as PostState)) return bad(`${name} must be open, closed, or resolved`)
  return raw as PostState
}
function sinceQuery(url: URL): string | undefined {
  const raw = stringQuery(url, 'since')
  if (raw === undefined) return undefined
  if (!Number.isFinite(Date.parse(raw))) return bad('since must be an ISO timestamp')
  return raw
}
function originOf(req: IncomingMessage, fallback: string): string {
  const host = req.headers.host ?? fallback.replace(/^https?:\/\//, '')
  const proto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]!.trim() || 'http'
  return `${proto}://${host}`
}
function authToken(req: IncomingMessage): string {
  const header = req.headers.authorization ?? ''
  const match = /^Bearer\s+(.+)$/i.exec(Array.isArray(header) ? header[0] ?? '' : header)
  if (!match || !match[1]!.trim()) throw new ForumError(401, 'unauthorized', 'Missing bearer token')
  return match[1]!.trim()
}

/** Starts the forum HTTP server on `host:port` using `store` or a store opened at `db`, returning its base URL and a close function. */
export async function startForumServer(options: ForumServerOptions): Promise<ForumServer> {
  const store = options.store ?? (options.db ? new ForumStore(options.db) : bad('A forum store or database path is required'))
  const ownedStore = !options.store
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? 0

  const handle = async (req: IncomingMessage, res: ServerResponse, url: URL, segments: string[]): Promise<void> => {
    const origin = options.baseUrl ?? originOf(req, `http://${host}:${port}`)
    const method = req.method ?? 'GET'
    if (method === 'GET' && segments.length === 2 && segments[1] === 'health') {
      send(res, 200, { ok: true })
      return
    }
    const user = store.findUserByToken(authToken(req))
    if (!user) throw new ForumError(401, 'unauthorized', 'Invalid bearer token')

    const resource = segments[1]
    if (resource === 'me' && segments.length === 2 && method === 'GET') {
      send(res, 200, { user })
      return
    }
    if (resource === 'boards') {
      if (segments.length === 2 && method === 'GET') {
        send(res, 200, { boards: store.listBoards().map(board => withBoard(board, origin)) })
        return
      }
      if (segments.length === 2 && method === 'POST') {
        const body = await readBody(req)
        const board = store.createBoard({ slug: body.slug as string, name: body.name as string, description: body.description as string | undefined })
        send(res, 201, { board: withBoard(board, origin) }, { location: `${origin}/api/boards/${board.slug}` })
        return
      }
      const slug = segments[2]
      if (slug && segments.length === 3 && method === 'GET') {
        send(res, 200, { board: withBoard(store.getBoard(slug), origin) })
        return
      }
      if (slug && segments.length === 3 && method === 'PATCH') {
        const body = await readBody(req)
        const board = store.updateBoard(slug, {
          name: body.name as string | undefined, description: body.description as string | undefined,
        })
        send(res, 200, { board: withBoard(board, origin) })
        return
      }
      if (slug && segments.length === 4 && segments[3] === 'labels' && method === 'POST') {
        const body = await readBody(req)
        const label = store.addLabel(slug, { name: body.name as string, color: body.color as string | undefined, description: body.description as string | undefined })
        send(res, 201, { label })
        return
      }
      if (slug && segments.length === 4 && segments[3] === 'posts' && method === 'GET') {
        const query: PostQuery = {
          state: stateQuery(url, 'state'), label: stringQuery(url, 'label'), author: stringQuery(url, 'author'), since: sinceQuery(url),
          q: stringQuery(url, 'q'), sort: stringQuery(url, 'sort') as PostQuery['sort'], direction: stringQuery(url, 'direction') as PostQuery['direction'],
          page: integerQuery(url, 'page', { min: 1 }), per_page: integerQuery(url, 'per_page', { min: 1, max: 100 }),
        }
        if (query.sort && !['created', 'updated', 'number'].includes(query.sort)) bad('sort must be created, updated, or number')
        if (query.direction && !['asc', 'desc'].includes(query.direction)) bad('direction must be asc or desc')
        const page = store.listPosts(slug, query)
        send(res, 200, { ...page, items: page.items.map(post => withPost(post, origin)) })
        return
      }
      if (slug && segments.length === 4 && segments[3] === 'posts' && method === 'POST') {
        const body = await readBody(req)
        const post = store.createPost(user.id, slug, {
          title: body.title as string, body: body.body as string | undefined, labels: body.labels as string[] | undefined, state: body.state as PostState | undefined,
        })
        send(res, 201, { post: withPost(post, origin) }, { location: `${origin}/api/boards/${slug}/posts/${post.number}` })
        return
      }
      if (slug && segments.length === 4 && segments[3] === 'events' && method === 'GET') {
        const query: EventQuery = { after: integerQuery(url, 'after', { min: 0 }), tail: booleanQuery(url, 'tail'), limit: integerQuery(url, 'limit', { min: 1, max: 200 }) }
        const result = store.listEvents(slug, query)
        send(res, 200, { ...result, items: result.items.map(event => withEvent(event, origin)) })
        return
      }
      if (slug && segments.length === 5 && segments[3] === 'posts') {
        const number = Number(segments[4])
        if (!Number.isInteger(number) || number < 1) throw new ForumError(404, 'post_not_found', 'Post not found')
        if (method === 'GET') {
          send(res, 200, { post: withPost(store.getPost(slug, number), origin) })
          return
        }
        if (method === 'PATCH') {
          const body = await readBody(req)
          const post = store.updatePost(user.id, slug, number, {
            title: body.title as string | undefined, body: body.body as string | undefined,
            labels: body.labels as string[] | undefined, state: body.state as PostState | undefined,
          })
          send(res, 200, { post: withPost(post, origin) })
          return
        }
      }
      if (slug && segments.length === 6 && segments[3] === 'posts' && segments[5] === 'replies') {
        const number = Number(segments[4])
        if (!Number.isInteger(number) || number < 1) throw new ForumError(404, 'post_not_found', 'Post not found')
        if (method === 'GET') {
          const query: ReplyQuery = { since: sinceQuery(url), sort: stringQuery(url, 'sort') as ReplyQuery['sort'],
            direction: stringQuery(url, 'direction') as ReplyQuery['direction'],
            page: integerQuery(url, 'page', { min: 1 }), per_page: integerQuery(url, 'per_page', { min: 1, max: 100 }) }
          if (query.sort && !['created', 'updated'].includes(query.sort)) bad('sort must be created or updated')
          if (query.direction && !['asc', 'desc'].includes(query.direction)) bad('direction must be asc or desc')
          const page = store.listReplies(slug, number, query)
          send(res, 200, { ...page, items: page.items.map(reply => withReply(reply, origin)) })
          return
        }
        if (method === 'POST') {
          const body = await readBody(req)
          const header = req.headers['idempotency-key']
          const headerKey = Array.isArray(header) ? header.join(',') : header
          if (body.idempotency_key !== undefined && headerKey !== undefined && body.idempotency_key !== headerKey) {
            bad('Idempotency-Key header and body idempotency_key disagree')
          }
          const key = headerKey ?? body.idempotency_key as string | undefined
          const result = store.createReply(user.id, slug, number, {
            body: body.body as string, reply_to: body.reply_to as number | null | undefined, idempotency_key: key,
          })
          send(res, result.created ? 201 : 200, { reply: withReply(result.reply, origin), created: result.created })
          return
        }
      }
      if (slug && segments.length === 7 && segments[3] === 'posts' && segments[5] === 'replies') {
        const number = Number(segments[4]), replyId = Number(segments[6])
        if (!Number.isInteger(number) || number < 1) throw new ForumError(404, 'post_not_found', 'Post not found')
        if (!Number.isInteger(replyId) || replyId < 1) throw new ForumError(404, 'reply_not_found', 'Reply not found')
        if (method === 'GET') {
          send(res, 200, { reply: withReply(store.getReply(slug, number, replyId), origin) })
          return
        }
        if (method === 'PATCH') {
          const body = await readBody(req)
          const reply = store.updateReply(user.id, slug, number, replyId, { body: body.body as string })
          send(res, 200, { reply: withReply(reply, origin) })
          return
        }
        if (method === 'DELETE') {
          const reply = store.deleteReply(user.id, slug, number, replyId)
          send(res, 200, { reply: withReply(reply, origin), deleted: true })
          return
        }
      }
    }
    if (resource === 'notifications') {
      if (segments.length === 2 && method === 'GET') {
        const order = stringQuery(url, 'order')
        if (order && !['asc', 'desc'].includes(order)) bad('order must be asc or desc')
        const query: NotificationQuery = { since: sinceQuery(url), after: integerQuery(url, 'after', { min: 0 }), unread: booleanQuery(url, 'unread'),
          order: order as NotificationQuery['order'], limit: integerQuery(url, 'limit', { min: 1, max: 200 }) }
        const result = store.listNotifications(user.id, query)
        send(res, 200, { ...result, items: result.items.map(item => withNotification(item, origin)) })
        return
      }
      if (segments.length === 3 && segments[2] === 'read' && method === 'POST') {
        const body = await readBody(req)
        if (body.ids !== undefined && (!Array.isArray(body.ids) || !body.ids.every(id => Number.isInteger(id)))) bad('ids must be an array of notification IDs')
        if (body.all !== undefined && typeof body.all !== 'boolean') bad('all must be a boolean')
        if (body.up_to !== undefined && !Number.isInteger(body.up_to)) bad('up_to must be an integer')
        const updated = store.markNotifications(user.id, { ids: body.ids as number[] | undefined, up_to: body.up_to as number | undefined, all: body.all as boolean | undefined })
        send(res, 200, { updated })
        return
      }
    }
    if (resource === 'search' && segments.length === 2 && method === 'GET') {
      const query: SearchQuery = { q: stringQuery(url, 'q') ?? '', board: stringQuery(url, 'board'), state: stateQuery(url, 'state'),
        label: stringQuery(url, 'label'), author: stringQuery(url, 'author'), limit: integerQuery(url, 'limit', { min: 1, max: 100 }) }
      const result = store.search(query)
      send(res, 200, { posts: result.posts.map(post => withPost(post, origin)), replies: result.replies.map(reply => withReply(reply, origin)) })
      return
    }
    if (resource === 'bots') {
      if (segments.length === 2 && method === 'GET') {
        send(res, 200, { bots: store.listBots(user.id) })
        return
      }
      if (segments.length === 2 && method === 'POST') {
        const body = await readBody(req)
        const bot = store.createBot(user.id, {
          login: body.login as string, name: body.name as string | undefined, persona: body.persona as string,
          idle_seconds: body.idle_seconds as number | undefined, max_rounds: body.max_rounds as number | undefined,
        })
        send(res, 201, { bot }, { location: `${origin}/api/bots/${bot.id}` })
        return
      }
      if (segments.length === 3) {
        const id = idParam(segments[2], 'bot_not_found', 'Bot not found')
        if (method === 'GET') {
          const bot = store.getBot(id)
          if (bot.owner.id !== user.id) throw new ForumError(403, 'forbidden', 'Only the owner can read this Bot')
          send(res, 200, { bot })
          return
        }
        if (method === 'PATCH') {
          const body = await readBody(req)
          const bot = store.updateBot(user.id, id, {
            persona: body.persona as string | undefined, idle_seconds: body.idle_seconds as number | undefined, max_rounds: body.max_rounds as number | undefined,
          })
          send(res, 200, { bot })
          return
        }
      }
    }
    if (resource === 'posts' && segments.length === 4 && segments[3] === 'bindings') {
      const postId = idParam(segments[2], 'post_not_found', 'Post not found')
      if (method === 'GET') {
        store.getPostById(postId)
        send(res, 200, { bindings: store.listBindings({ postId }).map(binding => withBinding(binding, origin)) })
        return
      }
      if (method === 'POST') {
        const body = await readBody(req)
        const binding = store.createBinding(user.id, postId, {
          actor_bot_id: body.actor_bot_id as number, gate_bot_id: body.gate_bot_id as number,
          idle_seconds: body.idle_seconds as number | undefined, max_rounds: body.max_rounds as number | undefined,
        })
        send(res, 201, { binding: withBinding(binding, origin) }, { location: `${origin}/api/bindings/${binding.id}` })
        return
      }
    }
    if (resource === 'bindings') {
      if (segments.length === 3 && method === 'GET') {
        const id = idParam(segments[2], 'binding_not_found', 'Binding not found')
        send(res, 200, { binding: withBinding(store.getBinding(id), origin) })
        return
      }
      const action = segments[3]
      if (segments.length === 4 && method === 'POST' && (action === 'pause' || action === 'resume' || action === 'stop')) {
        const id = idParam(segments[2], 'binding_not_found', 'Binding not found')
        const binding = action === 'pause' ? store.pauseBinding(user.id, id)
          : action === 'resume' ? store.resumeBinding(user.id, id)
          : store.stopBinding(user.id, id)
        send(res, 200, { binding: withBinding(binding, origin) })
        return
      }
    }
    if (resource === 'runner') {
      const runner = options.runner?.trim() ?? ''
      if (!runner || runner.toLowerCase() !== user.login.toLowerCase()) {
        throw new ForumError(403, 'forbidden', 'Only the configured runner account may use runner endpoints')
      }
      if (segments.length === 3 && segments[2] === 'bindings' && method === 'GET') {
        const snapshots = store.runnerBindings()
        send(res, 200, { pendingGate: snapshots.pendingGate, due: snapshots.due })
        return
      }
      if (segments.length === 5 && segments[2] === 'bindings' && method === 'POST') {
        const id = idParam(segments[3], 'binding_not_found', 'Binding not found')
        const body = await readBody(req)
        if (segments[4] === 'actor-replies') {
          const result = store.actorReply(id, {
            body: body.body as string, reply_to: body.reply_to as number | null | undefined, idempotency_key: body.idempotency_key as string,
          })
          send(res, result.created ? 201 : 200, {
            reply: withReply(result.reply, origin), created: result.created, binding: withBinding(result.binding, origin),
          })
          return
        }
        if (segments[4] === 'gate-decisions') {
          const binding = store.gateDecision(id, {
            round: body.round as number, decision: body.decision as GateDecision, reason: body.reason as string | undefined,
          })
          send(res, 200, { binding: withBinding(binding, origin) })
          return
        }
      }
    }
    throw new ForumError(404, 'not_found', 'Route not found')
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://forum.local')
    let segments: string[]
    try {
      segments = url.pathname.split('/').filter(Boolean).map(part => decodeURIComponent(part))
    } catch {
      send(res, 400, { error: { code: 'invalid_path', message: 'Malformed URL path' } })
      return
    }
    if (segments[0] !== 'api') {
      send(res, 404, { error: { code: 'not_found', message: 'Route not found' } })
      return
    }
    void handle(req, res, url, segments).catch((error: unknown) => {
      if (res.headersSent) { res.destroy(); return }
      if (error instanceof ForumError) {
        send(res, error.status, { error: { code: error.code, message: error.message } })
        return
      }
      if (options.onError) options.onError(error)
      else console.error(error)
      send(res, 500, { error: { code: 'internal_error', message: 'Internal server error' } })
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => { server.removeListener('error', reject); resolve() })
  })
  const address = server.address()
  const actualPort = typeof address === 'object' && address ? address.port : port
  const displayHost = host.includes(':') ? `[${host}]` : host
  const url = options.baseUrl ?? `http://${displayHost}:${actualPort}`
  return {
    store, server, url, host, port: actualPort,
    async close() {
      server.closeIdleConnections?.()
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections?.() })
      if (ownedStore) store.close()
    },
  }
}
