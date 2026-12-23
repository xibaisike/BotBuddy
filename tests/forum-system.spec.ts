import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ForumStore } from '../src/forum/store.ts'
import { startForumServer, type ForumServer } from '../src/forum/server.ts'
import { main } from '../src/forum/cli.ts'

const directories: string[] = []
const directory = () => {
  const path = mkdtempSync(join(tmpdir(), 'forum-'))
  directories.push(path)
  return path
}
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true })
})

function failed(work: () => unknown): { status: number; code: string; message: string } {
  try { work() }
  catch (error) {
    const failure = error as { status?: number; code?: string; message?: string }
    return { status: failure.status ?? 0, code: failure.code ?? '', message: failure.message ?? '' }
  }
  throw new Error('Expected the call to fail')
}

async function request(server: ForumServer | string, token: string | undefined, method: string, path: string,
  body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any; headers: Headers }> {
  const base = typeof server === 'string' ? server : server.url
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { ...token ? { authorization: `Bearer ${token}` } : {}, ...body !== undefined ? { 'content-type': 'application/json' } : {}, ...headers },
    ...body === undefined ? {} : { body: JSON.stringify(body) },
  })
  return { status: response.status, body: await response.json(), headers: response.headers }
}
const raw = (server: ForumServer, method: string, path: string, body: string, token = 'alice-token-123') =>
  fetch(`${server.url}${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body })

describe('forum store', () => {
  it('stores users, boards, labels, numbered posts and replies with mentions and notifications', () => {
    const store = new ForumStore(':memory:')
    const alice = store.createUser({ login: 'alice', name: 'Alice', token: 'alice-token-123' })
    const bob = store.createUser({ login: 'bob', token: 'bob-token-1234' })
    const carol = store.createUser({ login: 'carol', token: 'carol-token-123' })
    const agent = store.createUser({ login: 'agent', token: 'agent-token-123', bot: true })
    expect(alice.user).toMatchObject({ login: 'alice', name: 'Alice', bot: false })
    expect(store.findUserByToken('alice-token-123')?.login).toBe('alice')
    expect(store.findUserByToken('missing')).toBeUndefined()
    expect(store.findUserByLogin('ALICE')?.id).toBe(alice.user.id)
    expect(store.listUsers()).toHaveLength(4)
    expect(failed(() => store.createUser({ login: 'bad login' }))).toMatchObject({ status: 422, code: 'validation_failed' })
    expect(failed(() => store.createUser({ login: 'alice' }))).toMatchObject({ status: 409, code: 'user_exists' })
    expect(failed(() => store.createUser({ login: 'other', token: 'alice-token-123' }))).toMatchObject({ status: 409, code: 'token_exists' })
    expect(failed(() => store.createUser({ login: 'other', token: 'short' }))).toMatchObject({ status: 422, code: 'validation_failed' })

    const bugs = store.createBoard({ slug: 'bugs', name: 'Bugs', description: 'Broken things' })
    const ideas = store.createBoard({ slug: 'ideas', name: 'Ideas' })
    expect(bugs).toMatchObject({ slug: 'bugs', name: 'Bugs', description: 'Broken things', post_count: 0, latest_event: 0 })
    expect(ideas.slug).toBe('ideas')
    expect(store.listBoards().map(board => board.slug)).toEqual(['bugs', 'ideas'])
    expect(failed(() => store.createBoard({ slug: 'BAD SLUG', name: 'Bad' }))).toMatchObject({ status: 422 })
    expect(failed(() => store.createBoard({ slug: 'bugs', name: 'Again' }))).toMatchObject({ status: 409, code: 'board_exists' })
    expect(failed(() => store.getBoard('missing'))).toMatchObject({ status: 404, code: 'board_not_found' })
    expect(store.updateBoard('bugs', { name: 'Bug reports', description: '  ' })).toMatchObject({ slug: 'bugs', name: 'Bug reports', description: '' })
    expect(store.updateBoard('bugs', { description: 'Fixed things' })).toMatchObject({ slug: 'bugs', name: 'Bug reports', description: 'Fixed things' })
    expect(store.getBoard('ideas')).toMatchObject({ name: 'Ideas', description: '' })
    expect(failed(() => store.updateBoard('bugs', { name: '  ' }))).toMatchObject({ status: 422, code: 'validation_failed' })
    expect(failed(() => store.updateBoard('bugs', { description: 'x'.repeat(501) }))).toMatchObject({ status: 422, code: 'validation_failed' })
    expect(failed(() => store.updateBoard('missing', { name: 'Nope' }))).toMatchObject({ status: 404, code: 'board_not_found' })

    expect(store.addLabel('bugs', { name: 'bug', color: '#ff0000', description: 'Broken' })).toEqual({ name: 'bug', color: '#ff0000', description: 'Broken' })
    expect(store.addLabel('bugs', { name: 'urgent' })).toEqual({ name: 'urgent', color: '#6b7280', description: '' })
    expect(store.getBoard('bugs').labels.map(label => label.name)).toEqual(['bug', 'urgent'])
    expect(failed(() => store.addLabel('bugs', { name: 'BUG' }))).toMatchObject({ status: 409, code: 'label_exists' })
    expect(failed(() => store.addLabel('bugs', { name: 'bad', color: 'red' }))).toMatchObject({ status: 422 })
    expect(failed(() => store.addLabel('missing', { name: 'x' }))).toMatchObject({ status: 404 })

    const first = store.createPost(alice.user.id, 'bugs', { title: 'First', body: 'hello @bob', labels: ['BUG'] })
    expect(first).toMatchObject({ board: 'bugs', number: 1, title: 'First', body: 'hello @bob', state: 'open', labels: ['bug'],
      reply_count: 0, closed_at: null, path: '/boards/bugs/posts/1' })
    const second = store.createPost(bob.user.id, 'bugs', { title: 'Second', body: 'closed already', state: 'closed' })
    expect(second).toMatchObject({ number: 2, state: 'closed', closed_at: expect.any(String) })
    const idea = store.createPost(carol.user.id, 'ideas', { title: 'An idea' })
    expect(idea).toMatchObject({ board: 'ideas', number: 1, body: '' })
    expect(failed(() => store.createPost(alice.user.id, 'bugs', { title: 'x', labels: ['missing'] }))).toMatchObject({ status: 422, code: 'label_not_found' })
    expect(failed(() => store.createPost(alice.user.id, 'bugs', { title: 'x', labels: 'bug' as never }))).toMatchObject({ status: 422 })
    expect(failed(() => store.createPost(alice.user.id, 'bugs', { title: 'x'.repeat(201) }))).toMatchObject({ status: 422 })
    expect(failed(() => store.createPost(alice.user.id, 'bugs', { title: 'x', state: 'invalid' as never }))).toMatchObject({ status: 422 })
    expect(failed(() => store.createPost(999, 'bugs', { title: 'x' }))).toMatchObject({ status: 404, code: 'user_not_found' })
    expect(failed(() => store.getPost('bugs', 99))).toMatchObject({ status: 404, code: 'post_not_found' })

    // Mentions notify mentioned users except the actor; replies notify the post author and the parent author.
    expect(store.listNotifications(bob.user.id).items).toMatchObject([{ reason: 'mention', read: false, actor: { login: 'alice' }, post: { id: first.id } }])
    expect(store.listNotifications(agent.user.id).items).toEqual([])
    const reply = store.createReply(bob.user.id, 'bugs', 1, { body: 'thanks @agent', reply_to: null })
    expect(reply.created).toBe(true)
    expect(reply.reply).toMatchObject({ body: 'thanks @agent', reply_to: null, post: { board: 'bugs', number: 1, title: 'First' },
      path: `/boards/bugs/posts/1#reply-${reply.reply.id}` })
    expect(store.getPost('bugs', 1).reply_count).toBe(1)
    expect(store.listNotifications(agent.user.id).items).toMatchObject([{ reason: 'mention', actor: { login: 'bob' }, reply: { id: reply.reply.id } }])
    expect(store.listNotifications(alice.user.id).items).toMatchObject([{ reason: 'reply', actor: { login: 'bob' } }])
    expect(store.listNotifications(bob.user.id).items).toHaveLength(1)

    // Idempotent replies return the existing reply, even after the post closes; different keys create new replies.
    const repeated = store.createReply(bob.user.id, 'bugs', 1, { body: 'different body', reply_to: null, idempotency_key: undefined })
    expect(repeated.created).toBe(true)
    const keyed = store.createReply(bob.user.id, 'bugs', 1, { body: 'keyed', idempotency_key: 'key-1' })
    expect(keyed.created).toBe(true)
    const duplicate = store.createReply(bob.user.id, 'bugs', 1, { body: 'ignored', idempotency_key: 'key-1' })
    expect(duplicate).toEqual({ reply: keyed.reply, created: false })
    expect(failed(() => store.createReply(bob.user.id, 'bugs', 1, { body: '  ' }))).toMatchObject({ status: 422 })
    expect(failed(() => store.createReply(bob.user.id, 'bugs', 1, { body: 'x', reply_to: 9999 }))).toMatchObject({ status: 422, code: 'invalid_parent' })
    const parentReply = store.createReply(carol.user.id, 'bugs', 1, { body: 'nested @bob', reply_to: reply.reply.id })
    expect(parentReply.reply.reply_to).toBe(reply.reply.id)
    expect(failed(() => store.createReply(bob.user.id, 'bugs', 2, { body: 'closed' }))).toMatchObject({ status: 403, code: 'post_closed' })

    // Only authors may edit; edits bump updated_at and record events and new mentions.
    expect(failed(() => store.updatePost(bob.user.id, 'bugs', 1, { title: 'Nope' }))).toMatchObject({ status: 403, code: 'forbidden' })
    expect(failed(() => store.updateReply(alice.user.id, 'bugs', 1, reply.reply.id, { body: 'Nope' }))).toMatchObject({ status: 403, code: 'forbidden' })
    const beforeEdit = store.getPost('bugs', 1)
    const edited = store.updatePost(alice.user.id, 'bugs', 1, { title: 'First edited', body: 'hello @bob and @carol', labels: ['bug', 'urgent'] })
    expect(edited.title).toBe('First edited')
    expect(edited.labels).toEqual(['bug', 'urgent'])
    expect(Date.parse(edited.updated_at)).toBeGreaterThan(Date.parse(beforeEdit.updated_at))
    expect(store.listNotifications(carol.user.id).items).toMatchObject([{ reason: 'mention', actor: { login: 'alice' }, post: { title: 'First edited' } }])
    const sameEdit = store.updatePost(alice.user.id, 'bugs', 1, { title: 'First edited' })
    expect(sameEdit.updated_at).toBe(edited.updated_at)

    const editedReply = store.updateReply(bob.user.id, 'bugs', 1, reply.reply.id, { body: 'thanks @agent and @carol' })
    expect(editedReply.body).toBe('thanks @agent and @carol')
    expect(Date.parse(editedReply.updated_at)).toBeGreaterThan(Date.parse(reply.reply.updated_at))
    expect(store.listNotifications(carol.user.id).items.filter(item => item.reply?.id === reply.reply.id)).toMatchObject([{ reason: 'mention' }])
    expect(store.updateReply(bob.user.id, 'bugs', 1, reply.reply.id, { body: 'thanks @agent and @carol' }).updated_at).toBe(editedReply.updated_at)

    // A state change notifies the post's participants other than the actor.
    const resolved = store.updatePost(alice.user.id, 'bugs', 1, { state: 'resolved' })
    expect(resolved.state).toBe('resolved')
    expect(store.listNotifications(carol.user.id).items.some(item => item.reason === 'state')).toBe(true)
    expect(store.listNotifications(bob.user.id).items.some(item => item.reason === 'state')).toBe(true)
    expect(store.listNotifications(alice.user.id).items.some(item => item.reason === 'state')).toBe(false)
    expect(failed(() => store.updatePost(alice.user.id, 'bugs', 1, { state: 'nope' as never }))).toMatchObject({ status: 422 })

    // Closing after a keyed reply still returns it idempotently.
    store.updatePost(bob.user.id, 'bugs', 2, { state: 'open' })
    const closingReply = store.createReply(alice.user.id, 'bugs', 2, { body: 'one', idempotency_key: 'close-key' })
    store.updatePost(bob.user.id, 'bugs', 2, { state: 'closed' })
    expect(store.createReply(alice.user.id, 'bugs', 2, { body: 'two', idempotency_key: 'close-key' })).toEqual({ reply: closingReply.reply, created: false })
    expect(failed(() => store.createReply(alice.user.id, 'bugs', 2, { body: 'new' }))).toMatchObject({ status: 403, code: 'post_closed' })

    // Notification reads can target IDs, a watermark, or everything.
    const bobItems = store.listNotifications(bob.user.id, { order: 'asc' }).items
    expect(bobItems.length).toBeGreaterThan(1)
    expect(store.markNotifications(bob.user.id, { ids: [bobItems[0]!.id] })).toBe(1)
    expect(store.listNotifications(bob.user.id, { unread: true }).items.every(item => item.id !== bobItems[0]!.id)).toBe(true)
    expect(store.markNotifications(bob.user.id, { up_to: bobItems[1]!.id })).toBe(1)
    expect(store.listNotifications(bob.user.id, { unread: true }).items.some(item => item.id <= bobItems[1]!.id)).toBe(false)
    expect(store.markNotifications(bob.user.id, { all: true })).toBeGreaterThan(0)
    expect(store.listNotifications(bob.user.id, { unread: true }).items).toEqual([])
    expect(store.listNotifications(bob.user.id, { since: '2999-01-01T00:00:00.000Z' }).items).toEqual([])
    expect(store.markNotifications(bob.user.id, { ids: [bobItems[0]!.id] })).toBe(0)
    expect(failed(() => store.markNotifications(bob.user.id, { up_to: -1 }))).toMatchObject({ status: 422 })
    store.close()
  })

  it('lists and searches posts and replies with filters, sorting, pagination and escaped searches', () => {
    const store = new ForumStore(':memory:')
    const alice = store.createUser({ login: 'alice' })
    const bob = store.createUser({ login: 'bob' })
    store.createBoard({ slug: 'bugs', name: 'Bugs' })
    store.createBoard({ slug: 'ideas', name: 'Ideas' })
    store.addLabel('bugs', { name: 'bug' })
    store.addLabel('bugs', { name: 'docs' })
    store.addLabel('ideas', { name: 'bug' })
    const one = store.createPost(alice.user.id, 'bugs', { title: 'Alpha', body: '100% done', labels: ['bug'] })
    const two = store.createPost(bob.user.id, 'bugs', { title: 'Beta', body: 'needs docs', labels: ['docs'] })
    const three = store.createPost(alice.user.id, 'bugs', { title: 'Gamma', body: 'third', state: 'closed' })
    store.createPost(alice.user.id, 'ideas', { title: 'Alpha idea', body: '100% yes', labels: ['bug'] })
    store.createReply(bob.user.id, 'bugs', 1, { body: 'reply about docs' })
    store.createReply(alice.user.id, 'bugs', 2, { body: 'nested reply' })

    expect(store.listPosts('bugs', { state: 'open' }).items.map(post => post.number)).toEqual([1, 2])
    expect(store.listPosts('bugs', { label: 'BUG' }).items.map(post => post.number)).toEqual([1])
    expect(store.listPosts('bugs', { author: 'BOB' }).items.map(post => post.number)).toEqual([2])
    expect(store.listPosts('bugs', { q: 'alpha' }).items.map(post => post.number)).toEqual([1])
    expect(store.listPosts('bugs', { q: '100%' }).items.map(post => post.number)).toEqual([1])
    expect(store.listPosts('bugs', { q: '100%', sort: 'number', direction: 'desc', per_page: 1, page: 2 })).toMatchObject({
      page: 2, per_page: 1, total: 1, items: [],
    })
    expect(store.listPosts('bugs', { sort: 'number', direction: 'desc', per_page: 2, page: 1 })).toMatchObject({
      page: 1, per_page: 2, total: 3, items: [{ number: 3 }, { number: 2 }],
    })
    expect(store.listPosts('bugs', { since: '2999-01-01T00:00:00.000Z' }).items).toEqual([])
    expect(store.listPosts('bugs', { per_page: 500, page: 0 })).toMatchObject({ per_page: 100, page: 1 })

    expect(store.getReply('bugs', 1, 1).body).toBe('reply about docs')
    expect(failed(() => store.getReply('bugs', 2, 1))).toMatchObject({ status: 404, code: 'reply_not_found' })
    expect(store.listReplies('bugs', 1).items.map(reply => reply.body)).toEqual(['reply about docs'])
    expect(store.listReplies('bugs', 1, { since: '2999-01-01T00:00:00.000Z' }).items).toEqual([])

    expect(store.search({ q: 'alpha' }).posts.map(post => post.title).sort()).toEqual(['Alpha', 'Alpha idea'])
    expect(store.search({ q: 'alpha', board: 'bugs', state: 'open', label: 'bug', author: 'alice' }).posts.map(post => post.number)).toEqual([1])
    expect(store.search({ q: 'docs', board: 'bugs' }).replies.map(reply => reply.body)).toEqual(['reply about docs'])
    expect(store.search({ q: '100%', author: 'alice' }).posts).toHaveLength(2)
    expect(store.search({ q: '100%', author: 'bob' }).posts).toEqual([])
    expect(store.search({ q: 'alpha', limit: 1 }).posts).toHaveLength(1)
    expect(failed(() => store.search({ q: '   ' }))).toMatchObject({ status: 422, code: 'validation_failed' })
    expect(failed(() => store.search({ q: 'alpha', state: 'bad' as never }))).toMatchObject({ status: 422 })
    store.close()
  })

  it('records ordered change events per board with tail and pagination cursors', () => {
    const store = new ForumStore(':memory:')
    const alice = store.createUser({ login: 'alice' })
    const bob = store.createUser({ login: 'bob' })
    store.createBoard({ slug: 'bugs', name: 'Bugs' })
    store.createBoard({ slug: 'ideas', name: 'Ideas' })
    const post = store.createPost(alice.user.id, 'bugs', { title: 'First', body: '' })
    const reply = store.createReply(bob.user.id, 'bugs', 1, { body: 'first reply' })
    store.updateReply(bob.user.id, 'bugs', 1, reply.reply.id, { body: 'edited reply' })
    store.updatePost(alice.user.id, 'bugs', 1, { title: 'First edited' })
    store.createPost(alice.user.id, 'ideas', { title: 'Elsewhere' })

    const tail = store.listEvents('bugs', { tail: true })
    expect(tail.items).toEqual([])
    expect(tail.latest).toBe(4)
    expect(tail.next).toBe(tail.latest)

    const all = store.listEvents('bugs')
    expect(all.items.map(event => event.type)).toEqual(['post.created', 'reply.created', 'reply.updated', 'post.updated'])
    expect(all.items.map(event => event.seq)).toEqual([1, 2, 3, 4])
    expect(all.items[0]).toMatchObject({ type: 'post.created', board: 'bugs', post: { id: post.id } })
    expect(all.items[0]!.reply).toBeUndefined()
    expect(all.items[1]).toMatchObject({ type: 'reply.created', reply: { id: reply.reply.id } })
    expect(all.items[2]).toMatchObject({ type: 'reply.updated', reply: { id: reply.reply.id, body: 'edited reply' } })
    expect(all.items[3]).toMatchObject({ type: 'post.updated', post: { title: 'First edited' } })

    const firstPage = store.listEvents('bugs', { after: 0, limit: 2 })
    expect(firstPage.items.map(event => event.seq)).toEqual([1, 2])
    expect(firstPage.next).toBe(2)
    const secondPage = store.listEvents('bugs', { after: firstPage.next, limit: 2 })
    expect(secondPage.items.map(event => event.seq)).toEqual([3, 4])
    expect(store.listEvents('bugs', { after: 4 }).items).toEqual([])
    expect(store.listEvents('bugs', { after: 4 }).next).toBe(4)
    expect(store.listEvents('ideas').items.map(event => event.type)).toEqual(['post.created'])
    expect(failed(() => store.listEvents('missing'))).toMatchObject({ status: 404 })
    store.close()
  })

  it('lets only the thread author delete replies and keeps nested replies attached', () => {
    const store = new ForumStore(':memory:')
    const alice = store.createUser({ login: 'alice' })
    const bob = store.createUser({ login: 'bob' })
    const carol = store.createUser({ login: 'carol' })
    store.createBoard({ slug: 'bugs', name: 'Bugs' })
    store.createPost(alice.user.id, 'bugs', { title: 'Thread' })
    const root = store.createReply(alice.user.id, 'bugs', 1, { body: 'root' })
    const middle = store.createReply(bob.user.id, 'bugs', 1, { body: 'middle @carol', reply_to: root.reply.id })
    const leaf = store.createReply(carol.user.id, 'bugs', 1, { body: 'leaf', reply_to: middle.reply.id })

    expect(failed(() => store.deleteReply(bob.user.id, 'bugs', 1, middle.reply.id))).toMatchObject({ status: 403, code: 'forbidden' })
    expect(failed(() => store.deleteReply(carol.user.id, 'bugs', 1, middle.reply.id))).toMatchObject({ status: 403, code: 'forbidden' })
    expect(failed(() => store.deleteReply(alice.user.id, 'bugs', 1, 9999))).toMatchObject({ status: 404, code: 'reply_not_found' })
    expect(store.deleteReply(alice.user.id, 'bugs', 1, middle.reply.id)).toMatchObject({ id: middle.reply.id, body: 'middle @carol' })
    expect(failed(() => store.deleteReply(alice.user.id, 'bugs', 1, middle.reply.id))).toMatchObject({ status: 404, code: 'reply_not_found' })

    expect(failed(() => store.getReply('bugs', 1, middle.reply.id))).toMatchObject({ status: 404, code: 'reply_not_found' })
    expect(store.listReplies('bugs', 1).items.map(reply => reply.id)).toEqual([root.reply.id, leaf.reply.id])
    expect(store.getReply('bugs', 1, leaf.reply.id).reply_to).toBe(root.reply.id)
    expect(store.getPost('bugs', 1).reply_count).toBe(2)
    expect(store.listNotifications(carol.user.id).items.some(item => item.reply?.id === middle.reply.id)).toBe(false)
    expect(store.listEvents('bugs').items.every(event => event.reply?.id !== middle.reply.id)).toBe(true)
    expect(store.listEvents('bugs').items.map(event => event.type)).toEqual(['post.created', 'reply.created', 'reply.created'])
    store.close()
  })

  it('keeps users, boards, posts, replies and cursors in a database file across reopens', () => {
    const db = join(directory(), 'forum.sqlite')
    const first = new ForumStore(db)
    const alice = first.createUser({ login: 'alice', token: 'alice-token-123' })
    first.createBoard({ slug: 'bugs', name: 'Bugs' })
    first.addLabel('bugs', { name: 'bug' })
    const post = first.createPost(alice.user.id, 'bugs', { title: 'Persisted', body: 'body', labels: ['bug'] })
    first.createReply(alice.user.id, 'bugs', 1, { body: 'reply' })
    first.close()

    const reopened = new ForumStore(db)
    expect(reopened.findUserByToken('alice-token-123')?.login).toBe('alice')
    expect(reopened.getBoard('bugs').labels.map(label => label.name)).toEqual(['bug'])
    expect(reopened.getPost('bugs', 1)).toMatchObject({ id: post.id, title: 'Persisted', labels: ['bug'] })
    expect(reopened.listReplies('bugs', 1).items).toMatchObject([{ body: 'reply' }])
    expect(reopened.listEvents('bugs').items.map(event => event.type)).toEqual(['post.created', 'reply.created'])
    const next = reopened.createPost(alice.user.id, 'bugs', { title: 'Next' })
    expect(next.number).toBe(2)
    reopened.close()
  })
})

describe('forum HTTP API', () => {
  it('authenticates requests and serves boards, labels, posts, replies, notifications, events and search', async () => {
    const store = new ForumStore(':memory:')
    const alice = store.createUser({ login: 'alice', token: 'alice-token-123' })
    const bob = store.createUser({ login: 'bob', token: 'bob-token-1234' })
    const agent = store.createUser({ login: 'agent', token: 'agent-token-123', bot: true })
    const server = await startForumServer({ store })
    try {
      expect(await (await fetch(`${server.url}/api/health`)).json()).toEqual({ ok: true })
      expect((await request(server, undefined, 'GET', '/api/me')).status).toBe(401)
      expect((await request(server, 'wrong-token-123', 'GET', '/api/me')).body.error).toMatchObject({ code: 'unauthorized' })
      expect((await request(server, alice.token, 'GET', '/api/me')).body.user.login).toBe('alice')
      expect((await fetch(`${server.url}/elsewhere`)).status).toBe(404)
      expect((await request(server, alice.token, 'GET', '/api/unknown')).body.error.code).toBe('not_found')

      const createdBoard = await request(server, alice.token, 'POST', '/api/boards', { slug: 'bugs', name: 'Bugs', description: 'Broken things' })
      expect(createdBoard.status).toBe(201)
      expect(createdBoard.body.board).toMatchObject({ slug: 'bugs', name: 'Bugs', url: `${server.url}/boards/bugs` })
      expect(createdBoard.headers.get('location')).toBe(`${server.url}/api/boards/bugs`)
      expect((await request(server, alice.token, 'POST', '/api/boards', { slug: 'bugs', name: 'Again' })).body.error).toMatchObject({ code: 'board_exists' })
      expect((await request(server, alice.token, 'POST', '/api/boards', { slug: 'bad slug', name: 'Bad' })).status).toBe(422)
      expect((await request(server, alice.token, 'GET', '/api/boards')).body.boards.map((board: any) => board.slug)).toEqual(['bugs'])
      expect((await request(server, alice.token, 'GET', '/api/boards/bugs')).body.board.slug).toBe('bugs')
      expect((await request(server, alice.token, 'GET', '/api/boards/missing')).status).toBe(404)
      const patchedBoard = await request(server, bob.token, 'PATCH', '/api/boards/bugs', { name: 'Bug reports', description: 'Edited description' })
      expect(patchedBoard.status).toBe(200)
      expect(patchedBoard.body.board).toMatchObject({ slug: 'bugs', name: 'Bug reports', description: 'Edited description', url: `${server.url}/boards/bugs` })
      expect((await request(server, alice.token, 'PATCH', '/api/boards/bugs', { description: '' })).body.board).toMatchObject({ name: 'Bug reports', description: '' })
      expect((await request(server, alice.token, 'PATCH', '/api/boards/bugs', { name: '' })).status).toBe(422)
      expect((await request(server, alice.token, 'PATCH', '/api/boards/missing', { name: 'Nope' })).status).toBe(404)

      const label = await request(server, alice.token, 'POST', '/api/boards/bugs/labels', { name: 'bug', color: '#123456', description: 'Broken' })
      expect(label.status).toBe(201)
      expect(label.body.label).toEqual({ name: 'bug', color: '#123456', description: 'Broken' })
      expect((await request(server, alice.token, 'POST', '/api/boards/bugs/labels', { name: 'bug' })).status).toBe(409)
      expect((await request(server, alice.token, 'GET', '/api/boards/bugs')).body.board.labels).toHaveLength(1)

      const createdPost = await request(server, alice.token, 'POST', '/api/boards/bugs/posts',
        { title: 'Broken @agent', body: 'Please look', labels: ['bug'] })
      expect(createdPost.status).toBe(201)
      expect(createdPost.body.post).toMatchObject({ number: 1, title: 'Broken @agent', body: 'Please look', state: 'open', labels: ['bug'],
        author: { login: 'alice' }, url: `${server.url}/boards/bugs/posts/1` })
      expect(createdPost.headers.get('location')).toBe(`${server.url}/api/boards/bugs/posts/1`)
      expect((await request(server, alice.token, 'POST', '/api/boards/bugs/posts', { body: 'no title' })).status).toBe(422)
      expect((await raw(server, 'POST', '/api/boards/bugs/posts', '{')).status).toBe(400)
      const arrayBody = await raw(server, 'POST', '/api/boards/bugs/posts', '[]')
      expect(arrayBody.status).toBe(400)
      expect((await arrayBody.json()).error.code).toBe('invalid_body')
      expect((await raw(server, 'POST', '/api/boards/bugs/posts', JSON.stringify({ title: 'x' }))).status).toBe(201)

      expect((await request(server, alice.token, 'GET', '/api/boards/bugs/posts/1')).body.post.title).toBe('Broken @agent')
      expect((await request(server, bob.token, 'PATCH', '/api/boards/bugs/posts/1', { title: 'Nope' })).body.error).toMatchObject({ code: 'forbidden' })
      const patched = await request(server, alice.token, 'PATCH', '/api/boards/bugs/posts/1', { title: 'Edited', body: 'Updated @bob' })
      expect(patched.status).toBe(200)
      expect(patched.body.post).toMatchObject({ title: 'Edited', body: 'Updated @bob' })

      const listed = await request(server, alice.token, 'GET', '/api/boards/bugs/posts?state=open&label=bug&author=alice&sort=number&direction=asc&per_page=1&page=1')
      expect(listed.body).toMatchObject({ page: 1, per_page: 1, total: 1, items: [{ title: 'Edited' }] })
      expect((await request(server, alice.token, 'GET', '/api/boards/bugs/posts?sort=bad')).status).toBe(400)
      expect((await request(server, alice.token, 'GET', '/api/boards/bugs/posts?since=not-a-date')).status).toBe(400)
      expect((await request(server, alice.token, 'GET', '/api/boards/bugs/posts?page=0')).status).toBe(400)
      expect((await request(server, alice.token, 'GET', '/api/boards/bugs/posts?per_page=101')).status).toBe(400)

      const reply = await request(server, bob.token, 'POST', '/api/boards/bugs/posts/1/replies', { body: 'Taking a look' }, { 'idempotency-key': 'reply-key-1' })
      expect(reply.status).toBe(201)
      expect(reply.body.created).toBe(true)
      expect(reply.body.reply).toMatchObject({ body: 'Taking a look', author: { login: 'bob' }, reply_to: null,
        url: `${server.url}/boards/bugs/posts/1#reply-${reply.body.reply.id}` })
      const repeated = await request(server, bob.token, 'POST', '/api/boards/bugs/posts/1/replies', { body: 'Different' }, { 'idempotency-key': 'reply-key-1' })
      expect(repeated.status).toBe(200)
      expect(repeated.body).toMatchObject({ created: false, reply: { id: reply.body.reply.id, body: 'Taking a look' } })
      const bodyKey = await request(server, bob.token, 'POST', '/api/boards/bugs/posts/1/replies', { body: 'Again', idempotency_key: 'reply-key-1' })
      expect(bodyKey.status).toBe(200)
      expect((await request(server, bob.token, 'POST', '/api/boards/bugs/posts/1/replies', { body: 'Again', idempotency_key: 'other' }, { 'idempotency-key': 'reply-key-1' })).status).toBe(400)
      expect((await request(server, bob.token, 'POST', '/api/boards/bugs/posts/1/replies', { body: 'bad parent', reply_to: 999 })).body.error).toMatchObject({ code: 'invalid_parent' })

      const nested = await request(server, alice.token, 'POST', '/api/boards/bugs/posts/1/replies', { body: 'Nested reply', reply_to: reply.body.reply.id })
      expect(nested.status).toBe(201)
      expect(nested.body.reply.reply_to).toBe(reply.body.reply.id)
      const replyList = await request(server, alice.token, 'GET', '/api/boards/bugs/posts/1/replies?sort=created&direction=asc')
      expect(replyList.body).toMatchObject({ page: 1, per_page: 20, total: 2 })
      expect(replyList.body.items.map((item: any) => item.body)).toEqual(['Taking a look', 'Nested reply'])
      expect((await request(server, alice.token, 'GET', `/api/boards/bugs/posts/1/replies/${reply.body.reply.id}`)).body.reply.body).toBe('Taking a look')
      expect((await request(server, alice.token, 'PATCH', `/api/boards/bugs/posts/1/replies/${reply.body.reply.id}`, { body: 'Nope' })).status).toBe(403)
      expect((await request(server, bob.token, 'PATCH', `/api/boards/bugs/posts/1/replies/${reply.body.reply.id}`, { body: 'Edited reply' })).body.reply.body).toBe('Edited reply')
      expect((await request(server, alice.token, 'GET', '/api/boards/bugs/posts/1/replies?sort=bad')).status).toBe(400)

      const notifications = await request(server, agent.token, 'GET', '/api/notifications?order=asc')
      expect(notifications.body.items).toMatchObject([{ reason: 'mention', read: false, actor: { login: 'alice' }, post: { title: 'Edited' } }])
      expect(notifications.body.items[0].post.url).toBe(`${server.url}/boards/bugs/posts/1`)
      const notificationId = notifications.body.items[0].id
      expect((await request(server, alice.token, 'GET', '/api/notifications?unread=true')).body.items.some((item: any) => item.reply?.id === reply.body.reply.id)).toBe(true)
      expect((await request(server, agent.token, 'POST', '/api/notifications/read', { ids: [notificationId] })).body).toEqual({ updated: 1 })
      expect((await request(server, agent.token, 'GET', '/api/notifications?unread=true&order=asc')).body.items).toEqual([])
      expect((await request(server, agent.token, 'POST', '/api/notifications/read', { all: true })).body).toEqual({ updated: 0 })
      expect((await request(server, agent.token, 'POST', '/api/notifications/read', { ids: ['bad'] })).status).toBe(400)
      expect((await request(server, agent.token, 'POST', '/api/notifications/read', { all: 'yes' })).status).toBe(400)
      expect((await request(server, agent.token, 'POST', '/api/notifications/read', { up_to: 'x' })).status).toBe(400)

      const tail = await request(server, alice.token, 'GET', '/api/boards/bugs/events?tail=1')
      expect(tail.body.items).toEqual([])
      expect(tail.body.next).toBe(tail.body.latest)
      expect(tail.body.latest).toBeGreaterThan(0)
      const events = await request(server, alice.token, 'GET', '/api/boards/bugs/events?after=0&limit=2')
      expect(events.body.items).toHaveLength(2)
      expect(events.body.items[0]).toMatchObject({ seq: 1, type: 'post.created', post: { url: `${server.url}/boards/bugs/posts/1` } })
      const after = await request(server, alice.token, 'GET', `/api/boards/bugs/events?after=${events.body.next}&limit=10`)
      expect(after.body.items.length).toBeGreaterThan(0)
      expect(after.body.items[0].seq).toBeGreaterThan(events.body.next)
      expect((await request(server, alice.token, 'GET', '/api/boards/bugs/events?tail=maybe')).status).toBe(400)
      expect((await request(server, alice.token, 'GET', '/api/boards/bugs/events?after=-1')).status).toBe(400)

      const search = await request(server, alice.token, 'GET', '/api/search?q=edited&board=bugs&state=open&label=bug&author=bob')
      expect(search.body.posts).toEqual([])
      expect(search.body.replies).toMatchObject([{ body: 'Edited reply', url: `${server.url}/boards/bugs/posts/1#reply-${reply.body.reply.id}` }])
      expect((await request(server, alice.token, 'GET', '/api/search?q=edited')).body.posts).toMatchObject([{ title: 'Edited' }])
      expect((await request(server, alice.token, 'GET', '/api/search')).status).toBe(422)
      expect((await request(server, alice.token, 'GET', '/api/search?q=edited&state=bad')).status).toBe(400)

      const closed = await request(server, alice.token, 'PATCH', '/api/boards/bugs/posts/1', { state: 'closed' })
      expect(closed.body.post.state).toBe('closed')
      expect((await request(server, bob.token, 'POST', '/api/boards/bugs/posts/1/replies', { body: 'too late' })).body.error).toMatchObject({ code: 'post_closed' })
      expect((await request(server, bob.token, 'POST', '/api/boards/bugs/posts/1/replies', { body: 'cached' }, { 'idempotency-key': 'reply-key-1' })).status).toBe(200)
    } finally {
      await server.close()
      store.close()
    }
  })

  it('lets the thread author delete replies and rejects other users', async () => {
    const store = new ForumStore(':memory:')
    const server = await startForumServer({ store })
    try {
      const alice = store.createUser({ login: 'alice', token: 'alice-token-123' })
      const bob = store.createUser({ login: 'bob', token: 'bob-token-1234' })
      store.createBoard({ slug: 'bugs', name: 'Bugs' })
      store.createPost(alice.user.id, 'bugs', { title: 'Thread' })
      const parent = await request(server, bob.token, 'POST', '/api/boards/bugs/posts/1/replies', { body: 'parent' })
      const child = await request(server, bob.token, 'POST', '/api/boards/bugs/posts/1/replies', { body: 'child', reply_to: parent.body.reply.id })
      const path = `/api/boards/bugs/posts/1/replies/${parent.body.reply.id}`

      expect((await request(server, undefined, 'DELETE', path)).status).toBe(401)
      expect((await request(server, bob.token, 'DELETE', path)).status).toBe(403)
      const deleted = await request(server, alice.token, 'DELETE', path)
      expect(deleted.status).toBe(200)
      expect(deleted.body).toMatchObject({ deleted: true, reply: { id: parent.body.reply.id, body: 'parent',
        url: `${server.url}/boards/bugs/posts/1#reply-${parent.body.reply.id}` } })
      expect((await request(server, alice.token, 'GET', path)).status).toBe(404)
      expect((await request(server, alice.token, 'DELETE', path)).status).toBe(404)
      const list = await request(server, alice.token, 'GET', '/api/boards/bugs/posts/1/replies')
      expect(list.body).toMatchObject({ total: 1, items: [{ id: child.body.reply.id, reply_to: null }] })
    } finally {
      await server.close()
      store.close()
    }
  })

  it('limits request bodies, reports malformed paths, and owns the store it opens from a database path', async () => {
    const db = join(directory(), 'forum.sqlite')
    const seeded = new ForumStore(db)
    const alice = seeded.createUser({ login: 'alice', token: 'alice-token-123' })
    seeded.createBoard({ slug: 'bugs', name: 'Bugs' })
    seeded.close()

    const errors: unknown[] = []
    const server = await startForumServer({ db, baseUrl: 'https://forum.example', onError: error => { errors.push(error) } })
    const origin = `http://127.0.0.1:${server.port}`
    expect(server.url).toBe('https://forum.example')
    expect(server.port).toBeGreaterThan(0)
    try {
      const oversized = await fetch(`${origin}/api/boards`, {
        method: 'POST', headers: { authorization: 'Bearer alice-token-123', 'content-type': 'application/json' },
        body: JSON.stringify({ slug: 'big', name: 'Big', description: 'x'.repeat(1024 * 1024 + 10) }),
      })
      expect(oversized.status).toBe(413)
      expect(await oversized.json()).toMatchObject({ error: { code: 'payload_too_large' } })

      const malformed = await fetch(`${origin}/api/boards/%E0%A4%A`, { headers: { authorization: 'Bearer alice-token-123' } })
      expect(malformed.status).toBe(400)
      expect(await malformed.json()).toMatchObject({ error: { code: 'invalid_path' } })

      const created = await request(origin, 'alice-token-123', 'POST', '/api/boards/bugs/posts', { title: 'Hosted' })
      expect(created.body.post.url).toBe('https://forum.example/boards/bugs/posts/1')
      const events = await request(origin, 'alice-token-123', 'GET', '/api/boards/bugs/events?after=0')
      expect(events.body.items[0].post.url).toBe('https://forum.example/boards/bugs/posts/1')
      expect(events.body.items[0].post.author.login).toBe(alice.user.login)
      expect(errors).toEqual([])
    } finally {
      await server.close()
    }
    const reopened = new ForumStore(db)
    expect(reopened.getPost('bugs', 1).title).toBe('Hosted')
    reopened.close()
  })
})

describe('forum CLI', () => {
  it('adds and lists users and boards, reports refusals, and connects to a served database', async () => {
    const db = join(directory(), 'cli.sqlite')
    const invoke = async (...argv: string[]) => {
      const stdout: string[] = [], stderr: string[] = []
      const code = await main(argv, { stdout: text => stdout.push(text), stderr: text => stderr.push(text) })
      return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') }
    }
    expect((await invoke()).code).toBe(2)
    expect((await invoke('help')).code).toBe(0)
    expect((await invoke('unknown')).code).toBe(1)

    const alice = await invoke('user', 'add', 'alice', '--db', db, '--name', 'Alice', '--token', 'alice-token-123')
    expect(alice.code).toBe(0)
    expect(JSON.parse(alice.stdout)).toMatchObject({ user: { login: 'alice', name: 'Alice', bot: false }, token: 'alice-token-123' })
    const bot = await invoke('user', 'add', 'bot', '--db', db, '--bot')
    expect(bot.code).toBe(0)
    expect(JSON.parse(bot.stdout).user).toMatchObject({ login: 'bot', bot: true })
    expect(JSON.parse(bot.stdout).token).toMatch(/^frm_/)
    expect((await invoke('user', 'add', 'alice', '--db', db)).code).toBe(1)
    expect((await invoke('user', 'list', '--db', db)).stdout).toContain('"login":"bot"')
    const home = directory()
    const previousHome = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      expect((await invoke('user', 'list')).code).toBe(0)
      expect(existsSync(join(home, 'forum.db'))).toBe(true)
    } finally {
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
    }
    expect((await invoke('user')).code).toBe(1)

    const bugs = await invoke('board', 'add', 'bugs', 'Bugs', '--db', db, '--description', 'Broken things', '--label', 'bug', '--label', 'urgent')
    expect(bugs.code).toBe(0)
    expect(JSON.parse(bugs.stdout).board).toMatchObject({ slug: 'bugs', name: 'Bugs', description: 'Broken things' })
    expect(JSON.parse(bugs.stdout).board.labels.map((label: any) => label.name)).toEqual(['bug', 'urgent'])
    const ideas = await invoke('board', 'add', 'ideas', 'Ideas', '--db', db)
    expect(ideas.code).toBe(0)
    expect((await invoke('board', 'add', 'bugs', 'Again', '--db', db)).code).toBe(1)
    expect((await invoke('board', 'add', 'x', '--db', db)).code).toBe(1)
    const updated = await invoke('board', 'update', 'bugs', '--db', db, '--name', 'Bug reports', '--description', 'Edited')
    expect(JSON.parse(updated.stdout).board).toMatchObject({ slug: 'bugs', name: 'Bug reports', description: 'Edited' })
    expect(JSON.parse((await invoke('board', 'update', 'bugs', '--db', db, '--description', '')).stdout).board).toMatchObject({ name: 'Bug reports', description: '' })
    expect((await invoke('board', 'update', 'bugs', '--db', db)).code).toBe(1)
    expect((await invoke('board', 'update', 'missing', '--db', db, '--name', 'Nope')).code).toBe(1)
    expect(JSON.parse((await invoke('board', 'list', '--db', db)).stdout).boards.map((board: any) => board.slug)).toEqual(['bugs', 'ideas'])
    expect((await invoke('board', 'bad', '--db', db)).code).toBe(1)
    expect((await invoke('board', 'list', '--db', db, '--bogus')).code).toBe(1)

    const server = await startForumServer({ db, port: 0 })
    try {
      const me = await request(server, 'alice-token-123', 'GET', '/api/me')
      expect(me.body.user.login).toBe('alice')
      const post = await request(server, 'alice-token-123', 'POST', '/api/boards/bugs/posts', { title: 'From CLI data', labels: ['bug'] })
      expect(post.status).toBe(201)
      expect((await request(server, 'alice-token-123', 'GET', '/api/boards/bugs/labels' )).status).toBe(404)
    } finally {
      await server.close()
    }
    const checked = new ForumStore(db)
    expect(checked.getPost('bugs', 1).labels).toEqual(['bug'])
    checked.close()
  })
})
