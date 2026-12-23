/** SQLite persistence and domain operations for the forum platform: users, boards, labels, numbered posts, replies, notifications, search, and change events. */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { ForumError } from './errors.ts'

export type PostState = 'open' | 'closed' | 'resolved'
export type NotificationReason = 'mention' | 'reply' | 'state'
export type EventType = 'post.created' | 'post.updated' | 'reply.created' | 'reply.updated'

export interface ForumUser { id: number; login: string; name: string; bot: boolean; created_at: string }
export interface ForumLabel { name: string; color: string; description: string }
export interface ForumBoard { id: number; slug: string; name: string; description: string; created_at: string; labels: ForumLabel[]; post_count: number; latest_event: number }
export interface ForumPost {
  id: number; board: string; number: number; title: string; body: string; state: PostState; author: ForumUser;
  labels: string[]; reply_count: number; created_at: string; updated_at: string; closed_at: string | null; path: string
}
export interface ForumReply {
  id: number; post: { board: string; number: number; title: string }; author: ForumUser; body: string;
  reply_to: number | null; created_at: string; updated_at: string; path: string
}
export interface ForumNotification {
  id: number; reason: NotificationReason; read: boolean; created_at: string;
  actor: ForumUser; post: ForumPost; reply?: ForumReply
}
export interface ForumEvent {
  seq: number; type: EventType; at: string; board: string; post: ForumPost; reply?: ForumReply
}
export interface Page<T> { items: T[]; page: number; per_page: number; total: number }

export interface PostInput { title: string; body?: string; labels?: string[]; state?: PostState }
export interface PostPatch { title?: string; body?: string; labels?: string[]; state?: PostState }
export interface PostQuery {
  state?: PostState; label?: string; author?: string; since?: string; q?: string;
  sort?: 'created' | 'updated' | 'number'; direction?: 'asc' | 'desc'; page?: number; per_page?: number
}
export interface ReplyInput { body: string; reply_to?: number | null; idempotency_key?: string }
export interface ReplyQuery { since?: string; sort?: 'created' | 'updated'; direction?: 'asc' | 'desc'; page?: number; per_page?: number }
export interface EventQuery { after?: number; tail?: boolean; limit?: number }
export interface NotificationQuery { since?: string; after?: number; unread?: boolean; order?: 'asc' | 'desc'; limit?: number }
export interface SearchQuery { q: string; board?: string; state?: PostState; label?: string; author?: string; limit?: number }

const STATES: readonly PostState[] = ['open', 'closed', 'resolved']
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,38}$/
const SLUG = /^[a-z0-9][a-z0-9-]{0,31}$/
const LABEL = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,31}$/
const COLOR = /^#[0-9a-fA-F]{3,8}$/
const TOKEN = /^[A-Za-z0-9._~-]{8,200}$/
const MENTION = /(^|[^A-Za-z0-9_@])@([A-Za-z0-9][A-Za-z0-9_.-]*)/g
const now = () => new Date().toISOString()
const invalid = (field: string, message: string): never => { throw new ForumError(422, 'validation_failed', `${field} ${message}`) }

const text = (value: unknown, field: string, max: number, min = 1): string => {
  if (typeof value !== 'string') return invalid(field, 'must be a string')
  const trimmed = value.trim()
  if (trimmed.length < min) return invalid(field, min === 1 ? 'is required' : `must be at least ${min} characters`)
  if (trimmed.length > max) return invalid(field, `must be at most ${max} characters`)
  return trimmed
}
const bodyText = (value: unknown, field: string, max: number): string => {
  if (typeof value !== 'string') return invalid(field, 'must be a string')
  const trimmed = value.trim()
  if (!trimmed) return invalid(field, 'is required')
  if (trimmed.length > max) return invalid(field, `must be at most ${max} characters`)
  return trimmed
}
const optionalBody = (value: unknown, field: string, max: number): string => {
  if (typeof value !== 'string') return invalid(field, 'must be a string')
  if (value.length > max) return invalid(field, `must be at most ${max} characters`)
  return value
}
const nextAt = (previous: string): string => {
  const at = now()
  if (at > previous) return at
  const ms = Date.parse(previous)
  return Number.isFinite(ms) ? new Date(ms + 1).toISOString() : at
}
function stateOf(value: unknown): PostState {
  if (typeof value !== 'string' || !STATES.includes(value as PostState)) return invalid('state', 'must be open, closed, or resolved')
  return value as PostState
}
function mentionedLogins(value: string): string[] {
  return [...new Set([...value.matchAll(MENTION)].map(match => match[2]!.toLowerCase()))]
}

/** SQLite store holding the forum's users, boards, labels, posts, replies, notifications, and ordered change events. */
export class ForumStore {
  readonly db: DatabaseSync

  constructor(readonly path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT, login TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT NOT NULL,
        token TEXT NOT NULL UNIQUE, bot INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS boards (
        id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '', next_number INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS labels (
        board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE, name TEXT NOT NULL COLLATE NOCASE,
        color TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', PRIMARY KEY (board_id, name));
      CREATE TABLE IF NOT EXISTS posts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
        number INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','closed','resolved')),
        author_id INTEGER NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, closed_at TEXT,
        UNIQUE (board_id, number));
      CREATE TABLE IF NOT EXISTS post_labels (
        post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE, label TEXT NOT NULL COLLATE NOCASE,
        PRIMARY KEY (post_id, label));
      CREATE TABLE IF NOT EXISTS replies (
        id INTEGER PRIMARY KEY AUTOINCREMENT, post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
        author_id INTEGER NOT NULL REFERENCES users(id), body TEXT NOT NULL,
        reply_to INTEGER REFERENCES replies(id), idempotency_key TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        UNIQUE (post_id, idempotency_key));
      CREATE TABLE IF NOT EXISTS notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        actor_id INTEGER NOT NULL REFERENCES users(id), reason TEXT NOT NULL CHECK (reason IN ('mention','reply','state')),
        post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE, reply_id INTEGER REFERENCES replies(id),
        read INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS notifications_user ON notifications (user_id, id);
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
        type TEXT NOT NULL CHECK (type IN ('post.created','post.updated','reply.created','reply.updated')),
        post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE, reply_id INTEGER REFERENCES replies(id),
        created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_board ON events (board_id, seq);
    `)
  }

  close(): void { this.db.close() }

  private tx<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private userById(id: number): ForumUser {
    const row = this.db.prepare('SELECT id, login, name, bot, created_at FROM users WHERE id=?').get(id)
    if (!row) throw new ForumError(404, 'user_not_found', 'User not found')
    return { id: Number(row.id), login: String(row.login), name: String(row.name), bot: Number(row.bot) !== 0, created_at: String(row.created_at) }
  }

  createUser(input: { login: string; name?: string; bot?: boolean; token?: string }): { user: ForumUser; token: string } {
    const login = typeof input.login === 'string' ? input.login.trim() : ''
    if (!LOGIN.test(login)) return invalid('login', 'must start with a letter or digit and contain only letters, digits, _, ., or - (up to 39 characters)')
    const name = input.name === undefined || input.name.trim() === '' ? login : text(input.name, 'name', 100)
    const token = input.token === undefined ? `frm_${randomBytes(24).toString('hex')}` : input.token.trim()
    if (!TOKEN.test(token)) return invalid('token', 'must be 8 to 200 characters of letters, digits, _, ., ~, or -')
    return this.tx(() => {
      if (this.db.prepare('SELECT 1 FROM users WHERE login=? COLLATE NOCASE').get(login)) throw new ForumError(409, 'user_exists', 'Login already exists')
      if (this.db.prepare('SELECT 1 FROM users WHERE token=?').get(token)) throw new ForumError(409, 'token_exists', 'Token already exists')
      const createdAt = now()
      const result = this.db.prepare('INSERT INTO users (login, name, token, bot, created_at) VALUES (?,?,?,?,?)')
        .run(login, name, token, input.bot ? 1 : 0, createdAt)
      return { user: this.userById(Number(result.lastInsertRowid)), token }
    })
  }

  findUserByToken(token: string): ForumUser | undefined {
    if (!token) return undefined
    const row = this.db.prepare('SELECT id FROM users WHERE token=?').get(token)
    return row ? this.userById(Number(row.id)) : undefined
  }

  findUserByLogin(login: string): ForumUser | undefined {
    const row = this.db.prepare('SELECT id FROM users WHERE login=? COLLATE NOCASE').get(login)
    return row ? this.userById(Number(row.id)) : undefined
  }

  listUsers(): ForumUser[] {
    return this.db.prepare('SELECT id FROM users ORDER BY id').all().map(row => this.userById(Number(row.id)))
  }

  private boardById(id: number): ForumBoard {
    const row = this.db.prepare(`SELECT b.*, (SELECT COUNT(*) FROM posts p WHERE p.board_id=b.id) AS post_count,
      COALESCE((SELECT MAX(e.seq) FROM events e WHERE e.board_id=b.id), 0) AS latest_event FROM boards b WHERE b.id=?`).get(id)
    if (!row) throw new ForumError(404, 'board_not_found', 'Board not found')
    return {
      id: Number(row.id), slug: String(row.slug), name: String(row.name), description: String(row.description), created_at: String(row.created_at),
      labels: this.db.prepare('SELECT name, color, description FROM labels WHERE board_id=? ORDER BY name COLLATE NOCASE').all(id)
        .map(label => ({ name: String(label.name), color: String(label.color), description: String(label.description) })),
      post_count: Number(row.post_count), latest_event: Number(row.latest_event),
    }
  }

  private boardRow(slug: string): { id: number; next_number: number } {
    if (typeof slug !== 'string' || !SLUG.test(slug)) throw new ForumError(404, 'board_not_found', 'Board not found')
    const row = this.db.prepare('SELECT id, next_number FROM boards WHERE slug=? COLLATE NOCASE').get(slug)
    if (!row) throw new ForumError(404, 'board_not_found', 'Board not found')
    return { id: Number(row.id), next_number: Number(row.next_number) }
  }

  createBoard(input: { slug: string; name: string; description?: string }): ForumBoard {
    const slug = typeof input.slug === 'string' ? input.slug.trim().toLowerCase() : ''
    if (!SLUG.test(slug)) return invalid('slug', 'must start with a lowercase letter or digit and contain only lowercase letters, digits, or - (up to 32 characters)')
    const name = text(input.name, 'name', 80)
    const description = input.description === undefined ? '' : text(input.description, 'description', 500, 0)
    return this.tx(() => {
      if (this.db.prepare('SELECT 1 FROM boards WHERE slug=? COLLATE NOCASE').get(slug)) throw new ForumError(409, 'board_exists', 'Board already exists')
      const result = this.db.prepare('INSERT INTO boards (slug, name, description, created_at) VALUES (?,?,?,?)').run(slug, name, description, now())
      return this.boardById(Number(result.lastInsertRowid))
    })
  }

  updateBoard(slug: string, patch: { name?: string; description?: string }): ForumBoard {
    const board = this.boardRow(slug)
    const name = patch.name === undefined ? undefined : text(patch.name, 'name', 80)
    const description = patch.description === undefined ? undefined : text(patch.description, 'description', 500, 0)
    if (name === undefined && description === undefined) return this.boardById(board.id)
    return this.tx(() => {
      if (name !== undefined) this.db.prepare('UPDATE boards SET name=? WHERE id=?').run(name, board.id)
      if (description !== undefined) this.db.prepare('UPDATE boards SET description=? WHERE id=?').run(description, board.id)
      return this.boardById(board.id)
    })
  }

  getBoard(slug: string): ForumBoard { return this.boardById(this.boardRow(slug).id) }

  listBoards(): ForumBoard[] {
    return this.db.prepare('SELECT id FROM boards ORDER BY slug COLLATE NOCASE').all().map(row => this.boardById(Number(row.id)))
  }

  addLabel(boardSlug: string, input: { name: string; color?: string; description?: string }): ForumLabel {
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (!LABEL.test(name)) return invalid('name', 'must start with a letter or digit and contain only letters, digits, spaces, _, ., or - (up to 32 characters)')
    const color = input.color === undefined ? '#6b7280' : input.color.trim()
    if (!COLOR.test(color)) return invalid('color', 'must be a hex color such as #6b7280')
    const description = input.description === undefined ? '' : text(input.description, 'description', 300, 0)
    return this.tx(() => {
      const board = this.boardRow(boardSlug)
      if (this.db.prepare('SELECT 1 FROM labels WHERE board_id=? AND name=? COLLATE NOCASE').get(board.id, name)) {
        throw new ForumError(409, 'label_exists', 'Label already exists on this board')
      }
      this.db.prepare('INSERT INTO labels (board_id, name, color, description) VALUES (?,?,?,?)').run(board.id, name, color, description)
      return { name, color, description }
    })
  }

  private postRow(boardId: number, number: number): number {
    const row = this.db.prepare('SELECT id FROM posts WHERE board_id=? AND number=?').get(boardId, number)
    if (!row) throw new ForumError(404, 'post_not_found', 'Post not found')
    return Number(row.id)
  }

  private postById(id: number): ForumPost {
    const row = this.db.prepare(`SELECT p.id, p.number, p.title, p.body, p.state, p.created_at, p.updated_at, p.closed_at,
      b.slug AS board_slug, u.id AS author_id, u.login AS author_login, u.name AS author_name, u.bot AS author_bot, u.created_at AS author_created_at,
      (SELECT COUNT(*) FROM replies r WHERE r.post_id=p.id) AS reply_count
      FROM posts p JOIN boards b ON b.id=p.board_id JOIN users u ON u.id=p.author_id WHERE p.id=?`).get(id)
    if (!row) throw new ForumError(404, 'post_not_found', 'Post not found')
    const labels = this.db.prepare('SELECT label FROM post_labels WHERE post_id=? ORDER BY rowid').all(id).map(label => String(label.label))
    const board = String(row.board_slug), number = Number(row.number)
    return {
      id, board, number, title: String(row.title), body: String(row.body), state: String(row.state) as PostState,
      author: { id: Number(row.author_id), login: String(row.author_login), name: String(row.author_name), bot: Number(row.author_bot) !== 0, created_at: String(row.author_created_at) },
      labels, reply_count: Number(row.reply_count), created_at: String(row.created_at), updated_at: String(row.updated_at),
      closed_at: row.closed_at == null ? null : String(row.closed_at), path: `/boards/${encodeURIComponent(board)}/posts/${number}`,
    }
  }

  private canonicalLabels(boardId: number, labels: unknown): string[] {
    if (!Array.isArray(labels)) return invalid('labels', 'must be an array of label names')
    const canonical: string[] = []
    for (const raw of labels) {
      const name = typeof raw === 'string' ? raw.trim() : ''
      if (!LABEL.test(name)) return invalid('labels', 'must contain valid label names')
      const row = this.db.prepare('SELECT name FROM labels WHERE board_id=? AND name=? COLLATE NOCASE').get(boardId, name)
      if (!row) throw new ForumError(422, 'label_not_found', `Unknown label ${name}`)
      const stored = String(row.name)
      if (!canonical.some(item => item.toLowerCase() === stored.toLowerCase())) canonical.push(stored)
    }
    return canonical
  }

  private saveLabels(postId: number, labels: string[]): void {
    this.db.prepare('DELETE FROM post_labels WHERE post_id=?').run(postId)
    const insert = this.db.prepare('INSERT INTO post_labels (post_id, label) VALUES (?,?)')
    for (const label of labels) insert.run(postId, label)
  }

  private mentionUsers(value: string): ForumUser[] {
    const logins = mentionedLogins(value)
    if (!logins.length) return []
    return this.db.prepare(`SELECT id FROM users WHERE login COLLATE NOCASE IN (${logins.map(() => '?').join(',')})`)
      .all(...logins).map(row => this.userById(Number(row.id)))
  }

  private notify(actorId: number, userIds: Iterable<number>, reason: NotificationReason, postId: number, replyId: number | null = null): void {
    const insert = this.db.prepare('INSERT INTO notifications (user_id, actor_id, reason, post_id, reply_id, read, created_at) VALUES (?,?,?,?,?,0,?)')
    const sent = new Set<number>()
    for (const userId of userIds) {
      if (userId === actorId || sent.has(userId)) continue
      sent.add(userId)
      insert.run(userId, actorId, reason, postId, replyId, now())
    }
  }

  private recordEvent(boardId: number, type: EventType, postId: number, replyId: number | null = null, at = now()): void {
    this.db.prepare('INSERT INTO events (board_id, type, post_id, reply_id, created_at) VALUES (?,?,?,?,?)').run(boardId, type, postId, replyId, at)
  }

  createPost(actorId: number, boardSlug: string, input: PostInput): ForumPost {
    const title = bodyText(input.title, 'title', 200)
    const body = input.body === undefined ? '' : optionalBody(input.body, 'body', 100_000)
    const state = input.state === undefined ? 'open' : stateOf(input.state)
    return this.tx(() => {
      const board = this.boardRow(boardSlug)
      this.userById(actorId)
      const labels = input.labels === undefined ? [] : this.canonicalLabels(board.id, input.labels)
      const at = now()
      const number = board.next_number
      this.db.prepare('UPDATE boards SET next_number=? WHERE id=?').run(number + 1, board.id)
      const result = this.db.prepare(`INSERT INTO posts (board_id, number, title, body, state, author_id, created_at, updated_at, closed_at)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(board.id, number, title, body, state, actorId, at, at, state === 'open' ? null : at)
      const postId = Number(result.lastInsertRowid)
      this.saveLabels(postId, labels)
      this.recordEvent(board.id, 'post.created', postId, null, at)
      this.notify(actorId, this.mentionUsers(`${title}\n${body}`).map(user => user.id), 'mention', postId)
      return this.postById(postId)
    })
  }

  getPost(boardSlug: string, number: number): ForumPost {
    const board = this.boardRow(boardSlug)
    if (!Number.isInteger(number) || number < 1) throw new ForumError(404, 'post_not_found', 'Post not found')
    return this.postById(this.postRow(board.id, number))
  }

  private postQueryWhere(boardId: number, query: PostQuery, params: SQLInputValue[]): string {
    const where = ['p.board_id=?']
    params.push(boardId)
    if (query.state) { where.push('p.state=?'); params.push(stateOf(query.state)) }
    if (query.author) { where.push('u.login=? COLLATE NOCASE'); params.push(query.author) }
    if (query.since) { where.push('p.updated_at >= ?'); params.push(query.since) }
    if (query.label) {
      where.push('EXISTS (SELECT 1 FROM post_labels pl WHERE pl.post_id=p.id AND pl.label=? COLLATE NOCASE)')
      params.push(query.label)
    }
    if (query.q) { where.push("(p.title LIKE ? ESCAPE '\\' OR p.body LIKE ? ESCAPE '\\')"); const like = `%${query.q.replace(/[\\%_]/g, '\\$&')}%`; params.push(like, like) }
    return where.join(' AND ')
  }

  listPosts(boardSlug: string, query: PostQuery = {}): Page<ForumPost> {
    return this.tx(() => {
      const board = this.boardRow(boardSlug)
      const params: SQLInputValue[] = [], where = this.postQueryWhere(board.id, query, params)
      const total = Number(this.db.prepare(`SELECT COUNT(*) AS count FROM posts p JOIN users u ON u.id=p.author_id WHERE ${where}`).get(...params)?.count ?? 0)
      const perPage = Math.min(Math.max(Math.trunc(query.per_page ?? 20), 1), 100)
      const page = Math.max(Math.trunc(query.page ?? 1), 1)
      const sort = query.sort === 'updated' ? 'p.updated_at' : query.sort === 'number' ? 'p.number' : 'p.created_at'
      const direction = query.direction === 'desc' ? 'DESC' : 'ASC'
      const rows = this.db.prepare(`SELECT p.id FROM posts p JOIN users u ON u.id=p.author_id WHERE ${where}
        ORDER BY ${sort} ${direction}, p.id ${direction} LIMIT ? OFFSET ?`).all(...params, perPage, (page - 1) * perPage)
      return { items: rows.map(row => this.postById(Number(row.id))), page, per_page: perPage, total }
    })
  }

  updatePost(actorId: number, boardSlug: string, number: number, patch: PostPatch): ForumPost {
    return this.tx(() => {
      const board = this.boardRow(boardSlug)
      const postId = this.postRow(board.id, number)
      const current = this.postById(postId)
      if (current.author.id !== actorId) throw new ForumError(403, 'forbidden', 'Only the author can edit this post')
      const title = patch.title === undefined ? current.title : bodyText(patch.title, 'title', 200)
      const body = patch.body === undefined ? current.body : optionalBody(patch.body, 'body', 100_000)
      const state = patch.state === undefined ? current.state : stateOf(patch.state)
      const labels = patch.labels === undefined ? current.labels : this.canonicalLabels(board.id, patch.labels)
      const changed = title !== current.title || body !== current.body || state !== current.state
        || JSON.stringify(labels) !== JSON.stringify(current.labels)
      if (!changed) return current
      const at = nextAt(current.updated_at)
      const closedAt = state === 'open' ? null : current.closed_at ?? at
      this.db.prepare('UPDATE posts SET title=?, body=?, state=?, updated_at=?, closed_at=? WHERE id=?').run(title, body, state, at, closedAt, postId)
      if (patch.labels !== undefined) this.saveLabels(postId, labels)
      this.recordEvent(board.id, 'post.updated', postId, null, at)
      const previous = new Set(mentionedLogins(`${current.title}\n${current.body}`))
      const added = this.mentionUsers(`${title}\n${body}`).filter(user => !previous.has(user.login.toLowerCase()))
      this.notify(actorId, added.map(user => user.id), 'mention', postId)
      if (state !== current.state) {
        const participants = this.db.prepare('SELECT DISTINCT author_id FROM replies WHERE post_id=?').all(postId)
          .map(row => Number(row.author_id))
        this.notify(actorId, [current.author.id, ...participants], 'state', postId)
      }
      return this.postById(postId)
    })
  }

  private replyById(id: number): ForumReply {
    const row = this.db.prepare(`SELECT r.id, r.body, r.reply_to, r.created_at, r.updated_at,
      p.number AS post_number, p.title AS post_title, p.id AS post_id, b.slug AS board_slug,
      u.id AS author_id, u.login AS author_login, u.name AS author_name, u.bot AS author_bot, u.created_at AS author_created_at
      FROM replies r JOIN posts p ON p.id=r.post_id JOIN boards b ON b.id=p.board_id JOIN users u ON u.id=r.author_id WHERE r.id=?`).get(id)
    if (!row) throw new ForumError(404, 'reply_not_found', 'Reply not found')
    const board = String(row.board_slug), number = Number(row.post_number)
    return {
      id, post: { board, number, title: String(row.post_title) }, body: String(row.body),
      author: { id: Number(row.author_id), login: String(row.author_login), name: String(row.author_name), bot: Number(row.author_bot) !== 0, created_at: String(row.author_created_at) },
      reply_to: row.reply_to == null ? null : Number(row.reply_to), created_at: String(row.created_at), updated_at: String(row.updated_at),
      path: `/boards/${encodeURIComponent(board)}/posts/${number}#reply-${id}`,
    }
  }

  private replyPostRow(boardId: number, number: number, replyId: number): { postId: number; reply: ForumReply } {
    const postId = this.postRow(boardId, number)
    const row = this.db.prepare('SELECT id FROM replies WHERE id=? AND post_id=?').get(replyId, postId)
    if (!row) throw new ForumError(404, 'reply_not_found', 'Reply not found')
    return { postId, reply: this.replyById(replyId) }
  }

  createReply(actorId: number, boardSlug: string, number: number, input: ReplyInput): { reply: ForumReply; created: boolean } {
    const body = bodyText(input.body, 'body', 50_000)
    const key = input.idempotency_key === undefined ? undefined : text(input.idempotency_key, 'idempotency_key', 200)
    return this.tx(() => {
      const board = this.boardRow(boardSlug)
      const postId = this.postRow(board.id, number)
      this.userById(actorId)
      const post = this.postById(postId)
      if (key !== undefined) {
        const existing = this.db.prepare('SELECT id FROM replies WHERE post_id=? AND idempotency_key=?').get(postId, key)
        if (existing) return { reply: this.replyById(Number(existing.id)), created: false }
      }
      if (post.state !== 'open') throw new ForumError(403, 'post_closed', 'Post is closed')
      const replyTo = input.reply_to == null ? null : Number(input.reply_to)
      let parentAuthorId: number | undefined
      if (replyTo !== null) {
        if (!Number.isInteger(replyTo)) return invalid('reply_to', 'must be a reply ID')
        const parent = this.db.prepare('SELECT id, author_id FROM replies WHERE id=? AND post_id=?').get(replyTo, postId)
        if (!parent) throw new ForumError(422, 'invalid_parent', 'Reply target does not belong to this post')
        parentAuthorId = Number(parent.author_id)
      }
      const at = now()
      const result = this.db.prepare('INSERT INTO replies (post_id, author_id, body, reply_to, idempotency_key, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
        .run(postId, actorId, body, replyTo, key ?? null, at, at)
      const replyId = Number(result.lastInsertRowid)
      this.db.prepare('UPDATE posts SET updated_at=? WHERE id=?').run(nextAt(post.updated_at), postId)
      this.recordEvent(board.id, 'reply.created', postId, replyId, at)
      const mentioned = new Set(this.mentionUsers(body).map(user => user.id))
      this.notify(actorId, mentioned, 'mention', postId, replyId)
      this.notify(actorId, [post.author.id, ...parentAuthorId === undefined ? [] : [parentAuthorId]], 'reply', postId, replyId)
      return { reply: this.replyById(replyId), created: true }
    })
  }

  getReply(boardSlug: string, number: number, replyId: number): ForumReply {
    const board = this.boardRow(boardSlug)
    return this.replyPostRow(board.id, number, replyId).reply
  }

  listReplies(boardSlug: string, number: number, query: ReplyQuery = {}): Page<ForumReply> {
    return this.tx(() => {
      const board = this.boardRow(boardSlug)
      const postId = this.postRow(board.id, number)
      const where = ['r.post_id=?']
      const params: SQLInputValue[] = [postId]
      if (query.since) { where.push('r.updated_at >= ?'); params.push(query.since) }
      const total = Number(this.db.prepare(`SELECT COUNT(*) AS count FROM replies r WHERE ${where.join(' AND ')}`).get(...params)?.count ?? 0)
      const perPage = Math.min(Math.max(Math.trunc(query.per_page ?? 20), 1), 100)
      const page = Math.max(Math.trunc(query.page ?? 1), 1)
      const sort = query.sort === 'updated' ? 'r.updated_at' : 'r.created_at'
      const direction = query.direction === 'desc' ? 'DESC' : 'ASC'
      const rows = this.db.prepare(`SELECT r.id FROM replies r WHERE ${where.join(' AND ')}
        ORDER BY ${sort} ${direction}, r.id ${direction} LIMIT ? OFFSET ?`).all(...params, perPage, (page - 1) * perPage)
      return { items: rows.map(row => this.replyById(Number(row.id))), page, per_page: perPage, total }
    })
  }

  updateReply(actorId: number, boardSlug: string, number: number, replyId: number, patch: { body: string }): ForumReply {
    const body = bodyText(patch.body, 'body', 50_000)
    return this.tx(() => {
      const board = this.boardRow(boardSlug)
      const { postId, reply } = this.replyPostRow(board.id, number, replyId)
      if (reply.author.id !== actorId) throw new ForumError(403, 'forbidden', 'Only the author can edit this reply')
      if (body === reply.body) return reply
      const at = nextAt(reply.updated_at)
      this.db.prepare('UPDATE replies SET body=?, updated_at=? WHERE id=?').run(body, at, replyId)
      this.recordEvent(board.id, 'reply.updated', postId, replyId, at)
      const previous = new Set(mentionedLogins(reply.body))
      const added = this.mentionUsers(body).filter(user => !previous.has(user.login.toLowerCase()))
      this.notify(actorId, added.map(user => user.id), 'mention', postId, replyId)
      return this.replyById(replyId)
    })
  }

  deleteReply(actorId: number, boardSlug: string, number: number, replyId: number): ForumReply {
    return this.tx(() => {
      const board = this.boardRow(boardSlug)
      const { postId, reply } = this.replyPostRow(board.id, number, replyId)
      const post = this.postById(postId)
      if (post.author.id !== actorId) throw new ForumError(403, 'forbidden', 'Only the thread author can delete this reply')
      this.db.prepare('UPDATE replies SET reply_to=? WHERE post_id=? AND reply_to=?').run(reply.reply_to, postId, replyId)
      this.db.prepare('DELETE FROM notifications WHERE reply_id=?').run(replyId)
      this.db.prepare('DELETE FROM events WHERE reply_id=?').run(replyId)
      this.db.prepare('DELETE FROM replies WHERE post_id=? AND id=?').run(postId, replyId)
      return reply
    })
  }

  listEvents(boardSlug: string, query: EventQuery = {}): { items: ForumEvent[]; next: number; latest: number } {
    const board = this.boardRow(boardSlug)
    const latest = Number(this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM events WHERE board_id=?').get(board.id)?.seq ?? 0)
    if (query.tail) return { items: [], next: latest, latest }
    const after = Number.isInteger(query.after) && query.after! >= 0 ? query.after! : 0
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 100), 1), 200)
    const rows = this.db.prepare(`SELECT e.seq, e.type, e.created_at, e.post_id, e.reply_id, b.slug AS board_slug
      FROM events e JOIN boards b ON b.id=e.board_id WHERE e.board_id=? AND e.seq>? ORDER BY e.seq ASC LIMIT ?`).all(board.id, after, limit)
    const items: ForumEvent[] = rows.map(row => {
      const post = this.postById(Number(row.post_id))
      const reply = row.reply_id == null ? undefined : this.replyById(Number(row.reply_id))
      return { seq: Number(row.seq), type: String(row.type) as EventType, at: String(row.created_at), board: String(row.board_slug), post,
        ...reply ? { reply } : {} }
    })
    return { items, next: items.length ? items[items.length - 1]!.seq : after, latest }
  }

  listNotifications(userId: number, query: NotificationQuery = {}): { items: ForumNotification[]; latest: number } {
    this.userById(userId)
    const latest = Number(this.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM notifications WHERE user_id=?').get(userId)?.id ?? 0)
    const where = ['n.user_id=?']
    const params: SQLInputValue[] = [userId]
    if (query.since) { where.push('n.created_at >= ?'); params.push(query.since) }
    if (query.after !== undefined) { where.push('n.id > ?'); params.push(query.after) }
    if (query.unread) where.push('n.read=0')
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50), 1), 200)
    const order = query.order === 'asc' ? 'ASC' : 'DESC'
    const rows = this.db.prepare(`SELECT n.id, n.reason, n.read, n.created_at, n.post_id, n.reply_id, n.actor_id
      FROM notifications n WHERE ${where.join(' AND ')} ORDER BY n.id ${order} LIMIT ?`).all(...params, limit)
    const items: ForumNotification[] = rows.map(row => ({
      id: Number(row.id), reason: String(row.reason) as NotificationReason, read: Number(row.read) !== 0, created_at: String(row.created_at),
      actor: this.userById(Number(row.actor_id)), post: this.postById(Number(row.post_id)),
      ...row.reply_id == null ? {} : { reply: this.replyById(Number(row.reply_id)) },
    }))
    return { items, latest }
  }

  markNotifications(userId: number, input: { ids?: number[]; up_to?: number; all?: boolean }): number {
    this.userById(userId)
    return this.tx(() => {
      if (input.all) return Number(this.db.prepare('UPDATE notifications SET read=1 WHERE user_id=? AND read=0').run(userId).changes)
      if (input.up_to !== undefined) {
        if (!Number.isInteger(input.up_to) || input.up_to < 0) return invalid('up_to', 'must be a non-negative integer')
        return Number(this.db.prepare('UPDATE notifications SET read=1 WHERE user_id=? AND read=0 AND id<=?').run(userId, input.up_to).changes)
      }
      const ids = (input.ids ?? []).map(Number).filter(Number.isInteger)
      if (!ids.length) return 0
      const marks = ids.map(() => '?').join(',')
      return Number(this.db.prepare(`UPDATE notifications SET read=1 WHERE user_id=? AND read=0 AND id IN (${marks})`).run(userId, ...ids).changes)
    })
  }

  search(query: SearchQuery): { posts: ForumPost[]; replies: ForumReply[] } {
    const q = typeof query.q === 'string' ? query.q.trim() : ''
    if (!q) return invalid('q', 'is required')
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 20), 1), 100)
    const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`
    const postWhere = ["(p.title LIKE ? ESCAPE '\\' OR p.body LIKE ? ESCAPE '\\')"]
    const postParams: SQLInputValue[] = [like, like]
    if (query.board) { postWhere.push('b.slug=? COLLATE NOCASE'); postParams.push(query.board) }
    if (query.state) { postWhere.push('p.state=?'); postParams.push(stateOf(query.state)) }
    if (query.author) { postWhere.push('u.login=? COLLATE NOCASE'); postParams.push(query.author) }
    if (query.label) {
      postWhere.push('EXISTS (SELECT 1 FROM post_labels pl WHERE pl.post_id=p.id AND pl.label=? COLLATE NOCASE)')
      postParams.push(query.label)
    }
    const posts = this.db.prepare(`SELECT p.id FROM posts p JOIN boards b ON b.id=p.board_id JOIN users u ON u.id=p.author_id
      WHERE ${postWhere.join(' AND ')} ORDER BY p.updated_at DESC, p.id DESC LIMIT ?`).all(...postParams, limit).map(row => this.postById(Number(row.id)))
    const replyWhere = ["r.body LIKE ? ESCAPE '\\'"]
    const replyParams: SQLInputValue[] = [like]
    if (query.board) { replyWhere.push('b.slug=? COLLATE NOCASE'); replyParams.push(query.board) }
    if (query.state) { replyWhere.push('p.state=?'); replyParams.push(stateOf(query.state)) }
    if (query.author) { replyWhere.push('u.login=? COLLATE NOCASE'); replyParams.push(query.author) }
    if (query.label) {
      replyWhere.push('EXISTS (SELECT 1 FROM post_labels pl WHERE pl.post_id=p.id AND pl.label=? COLLATE NOCASE)')
      replyParams.push(query.label)
    }
    const replies = this.db.prepare(`SELECT r.id FROM replies r JOIN posts p ON p.id=r.post_id JOIN boards b ON b.id=p.board_id
      JOIN users u ON u.id=r.author_id WHERE ${replyWhere.join(' AND ')} ORDER BY r.updated_at DESC, r.id DESC LIMIT ?`)
      .all(...replyParams, limit).map(row => this.replyById(Number(row.id)))
    return { posts, replies }
  }
}
