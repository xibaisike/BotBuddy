#!/usr/bin/env node
/** Command-line entry for the forum platform: serve the HTTP API and manage users, tokens, boards, labels, bots, and thread bindings in a SQLite database. */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ForumStore, type ForumUser } from './store.ts'
import { startForumServer } from './server.ts'

export interface CliOutput { stdout: (text: string) => void; stderr: (text: string) => void }

const USAGE = `Usage: dsh-superagent-forum <command> [options]

Commands:
  serve [--db <path>] [--host <host>] [--port <port>] [--base-url <url>] [--runner <login>]
  user add <login> [--db <path>] [--name <name>] [--token <token>] [--bot]
  user list [--db <path>]
  board add <slug> <name> [--db <path>] [--description <text>] [--label <name> ...]
  board update <slug> [--db <path>] [--name <name>] [--description <text>]
  board list [--db <path>]
  bot add <login> --persona <text> --token <owner token> [--db <path>] [--name <name>] [--idle-seconds <n>] [--max-rounds <n>]
  bot list --token <owner token> [--db <path>]
  bot update <bot id> --token <owner token> [--db <path>] [--persona <text>] [--idle-seconds <n>] [--max-rounds <n>]
  bind add <post id> --actor <bot id> --gate <bot id> --token <owner token> [--db <path>] [--idle-seconds <n>] [--max-rounds <n>]
  bind list --token <owner token> [--db <path>] [--post <post id>]
  bind pause|resume|stop <binding id> --token <owner token> [--db <path>]

--db defaults to $DSH_HOME/forum.db (or ~/.dsh/forum.db).
--runner names the only account allowed to call runner endpoints; it must already exist.
--token on bot and bind commands identifies the owner, exactly as the HTTP API's bearer token does.
`

interface Parsed {
  positionals: string[]
  values: Map<string, string>
  flags: Set<string>
  repeated: Map<string, string[]>
}
function parse(argv: string[], valueOptions: Set<string>, booleanOptions: Set<string>): Parsed {
  const parsed: Parsed = { positionals: [], values: new Map(), flags: new Set(), repeated: new Map() }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    if (!arg.startsWith('--')) { parsed.positionals.push(arg); continue }
    const name = arg.slice(2)
    if (booleanOptions.has(name)) { parsed.flags.add(name); continue }
    if (!valueOptions.has(name)) throw new Error(`Unknown option --${name}`)
    const value = argv[++index]
    if (value === undefined) throw new Error(`Option --${name} needs a value`)
    parsed.values.set(name, value)
    parsed.repeated.set(name, [...(parsed.repeated.get(name) ?? []), value])
  }
  return parsed
}
const resolveDb = (parsed: Parsed): string => parsed.values.get('db') || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'forum.db')

/** A non-negative integer option, or nothing when it was not given; the store still range-checks it. */
function integerOption(parsed: Parsed, name: string): number | undefined {
  const text = parsed.values.get(name)
  if (text === undefined) return undefined
  if (!/^\d+$/.test(text)) throw new Error(`--${name} must be a non-negative integer`)
  return Number(text)
}

/** The account a bot or binding command acts as, named by the same bearer token the HTTP API uses. */
function ownerOf(store: ForumStore, parsed: Parsed): ForumUser {
  const token = parsed.values.get('token')
  if (!token) throw new Error('--token is required')
  const user = store.findUserByToken(token)
  if (!user) throw new Error('Unknown --token')
  return user
}

/** Runs one store command as the token's owner and prints its JSON result, closing the store either way. */
function withStore(parsed: Parsed, work: (store: ForumStore) => unknown, output: CliOutput): number {
  const store = new ForumStore(resolveDb(parsed))
  try { output.stdout(JSON.stringify(work(store))) } finally { store.close() }
  return 0
}

/** Runs the forum CLI with `argv` and prints to `output`; returns the process exit code. */
export async function main(argv: string[], output: CliOutput = { stdout: text => console.log(text), stderr: text => console.error(text) }): Promise<number> {
  const [command, ...rest] = argv
  try {
    if (!command || command === '--help' || command === '-h' || command === 'help') { output.stdout(USAGE); return command ? 0 : 2 }
    if (command === 'serve') {
      const parsed = parse(rest, new Set(['db', 'host', 'port', 'base-url', 'runner']), new Set())
      if (parsed.positionals.length) throw new Error('serve takes no positional arguments')
      const db = resolveDb(parsed)
      const portText = parsed.values.get('port')
      if (portText !== undefined && !/^\d+$/.test(portText)) throw new Error('--port must be a non-negative integer')
      const runner = parsed.values.get('runner')
      if (runner !== undefined) {
        const store = new ForumStore(db)
        try {
          if (!store.findUserByLogin(runner)) throw new Error(`Runner account ${runner} does not exist`)
        } finally { store.close() }
      }
      const server = await startForumServer({ db, host: parsed.values.get('host'), port: portText === undefined ? 3210 : Number(portText),
        baseUrl: parsed.values.get('base-url'), ...runner === undefined ? {} : { runner } })
      output.stdout(`Forum server listening at ${server.url} (database ${db})${runner === undefined ? '' : ` (runner ${runner})`}`)
      await new Promise<void>(resolve => {
        const stop = () => {
          process.off('SIGINT', stop)
          process.off('SIGTERM', stop)
          resolve()
        }
        process.once('SIGINT', stop); process.once('SIGTERM', stop)
      })
      await server.close()
      return 0
    }
    if (command === 'user') {
      const [action, ...args] = rest
      if (action === 'add') {
        const parsed = parse(args, new Set(['db', 'name', 'token']), new Set(['bot']))
        const login = parsed.positionals[0]
        if (!login || parsed.positionals.length > 1) throw new Error('user add takes one login')
        const store = new ForumStore(resolveDb(parsed))
        try {
          const created = store.createUser({ login, name: parsed.values.get('name'), token: parsed.values.get('token'), bot: parsed.flags.has('bot') })
          output.stdout(JSON.stringify(created))
        } finally { store.close() }
        return 0
      }
      if (action === 'list') {
        const parsed = parse(args, new Set(['db']), new Set())
        if (parsed.positionals.length) throw new Error('user list takes no positional arguments')
        const store = new ForumStore(resolveDb(parsed))
        try { output.stdout(JSON.stringify({ users: store.listUsers() })) } finally { store.close() }
        return 0
      }
      throw new Error('Unknown user action; use add or list')
    }
    if (command === 'board') {
      const [action, ...args] = rest
      if (action === 'add') {
        const parsed = parse(args, new Set(['db', 'description', 'label']), new Set())
        const [slug, name] = parsed.positionals
        if (!slug || !name || parsed.positionals.length > 2) throw new Error('board add takes a slug and a name')
        const store = new ForumStore(resolveDb(parsed))
        try {
          const board = store.createBoard({ slug, name, description: parsed.values.get('description') })
          for (const label of parsed.repeated.get('label') ?? []) store.addLabel(board.slug, { name: label })
          output.stdout(JSON.stringify({ board: store.getBoard(board.slug) }))
        } finally { store.close() }
        return 0
      }
      if (action === 'update') {
        const parsed = parse(args, new Set(['db', 'name', 'description']), new Set())
        const slug = parsed.positionals[0]
        if (!slug || parsed.positionals.length > 1) throw new Error('board update takes one slug')
        const name = parsed.values.get('name')
        const description = parsed.values.get('description')
        if (name === undefined && description === undefined) throw new Error('board update needs --name or --description')
        const store = new ForumStore(resolveDb(parsed))
        try {
          output.stdout(JSON.stringify({ board: store.updateBoard(slug, { name, description }) }))
        } finally { store.close() }
        return 0
      }
      if (action === 'list') {
        const parsed = parse(args, new Set(['db']), new Set())
        if (parsed.positionals.length) throw new Error('board list takes no positional arguments')
        const store = new ForumStore(resolveDb(parsed))
        try { output.stdout(JSON.stringify({ boards: store.listBoards() })) } finally { store.close() }
        return 0
      }
      throw new Error('Unknown board action; use add, update, or list')
    }
    if (command === 'bot') {
      const [action, ...args] = rest
      if (action === 'add') {
        const parsed = parse(args, new Set(['db', 'token', 'persona', 'name', 'idle-seconds', 'max-rounds']), new Set())
        const login = parsed.positionals[0]
        if (!login || parsed.positionals.length > 1) throw new Error('bot add takes one login')
        if (parsed.values.get('persona') === undefined) throw new Error('bot add needs --persona')
        return withStore(parsed, store => ({
          bot: store.createBot(ownerOf(store, parsed).id, {
            login, name: parsed.values.get('name'), persona: parsed.values.get('persona') as string,
            idle_seconds: integerOption(parsed, 'idle-seconds'), max_rounds: integerOption(parsed, 'max-rounds'),
          }),
        }), output)
      }
      if (action === 'list') {
        const parsed = parse(args, new Set(['db', 'token']), new Set())
        if (parsed.positionals.length) throw new Error('bot list takes no positional arguments')
        return withStore(parsed, store => ({ bots: store.listBots(ownerOf(store, parsed).id) }), output)
      }
      if (action === 'update') {
        const parsed = parse(args, new Set(['db', 'token', 'persona', 'idle-seconds', 'max-rounds']), new Set())
        const id = parsed.positionals[0]
        if (!id || parsed.positionals.length > 1 || !/^\d+$/.test(id)) throw new Error('bot update takes one bot id')
        const persona = parsed.values.get('persona')
        const idleSeconds = integerOption(parsed, 'idle-seconds')
        const maxRounds = integerOption(parsed, 'max-rounds')
        if (persona === undefined && idleSeconds === undefined && maxRounds === undefined) {
          throw new Error('bot update needs --persona, --idle-seconds, or --max-rounds')
        }
        return withStore(parsed, store => ({
          bot: store.updateBot(ownerOf(store, parsed).id, Number(id), { persona, idle_seconds: idleSeconds, max_rounds: maxRounds }),
        }), output)
      }
      throw new Error('Unknown bot action; use add, list, or update')
    }
    if (command === 'bind') {
      const [action, ...args] = rest
      if (action === 'add') {
        const parsed = parse(args, new Set(['db', 'token', 'actor', 'gate', 'idle-seconds', 'max-rounds']), new Set())
        const postId = parsed.positionals[0]
        if (!postId || parsed.positionals.length > 1 || !/^\d+$/.test(postId)) throw new Error('bind add takes one post id')
        const actor = parsed.values.get('actor'), gate = parsed.values.get('gate')
        if (!actor || !gate || !/^\d+$/.test(actor) || !/^\d+$/.test(gate)) throw new Error('bind add needs --actor and --gate bot ids')
        return withStore(parsed, store => ({
          binding: store.createBinding(ownerOf(store, parsed).id, Number(postId), {
            actor_bot_id: Number(actor), gate_bot_id: Number(gate),
            idle_seconds: integerOption(parsed, 'idle-seconds'), max_rounds: integerOption(parsed, 'max-rounds'),
          }),
        }), output)
      }
      if (action === 'list') {
        const parsed = parse(args, new Set(['db', 'token', 'post']), new Set())
        if (parsed.positionals.length) throw new Error('bind list takes no positional arguments')
        const post = parsed.values.get('post')
        if (post !== undefined && !/^\d+$/.test(post)) throw new Error('--post must be a post id')
        return withStore(parsed, store => ({
          bindings: store.listBindings({ ownerId: ownerOf(store, parsed).id, ...post === undefined ? {} : { postId: Number(post) } }),
        }), output)
      }
      if (action === 'pause' || action === 'resume' || action === 'stop') {
        const parsed = parse(args, new Set(['db', 'token']), new Set())
        const id = parsed.positionals[0]
        if (!id || parsed.positionals.length > 1 || !/^\d+$/.test(id)) throw new Error(`bind ${action} takes one binding id`)
        return withStore(parsed, store => {
          const owner = ownerOf(store, parsed)
          const binding = action === 'pause' ? store.pauseBinding(owner.id, Number(id))
            : action === 'resume' ? store.resumeBinding(owner.id, Number(id))
            : store.stopBinding(owner.id, Number(id))
          return { binding }
        }, output)
      }
      throw new Error('Unknown bind action; use add, list, pause, resume, or stop')
    }
    throw new Error(`Unknown command ${command}`)
  } catch (error) {
    output.stderr(error instanceof Error ? error.message : String(error))
    output.stderr(USAGE)
    return error instanceof Error && error.message ? 1 : 2
  }
}

const invoked = process.argv[1]
if (invoked && pathToFileURL(invoked).href === import.meta.url) {
  void main(process.argv.slice(2)).then(code => { process.exitCode = code })
}
