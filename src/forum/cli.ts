#!/usr/bin/env node
/** Command-line entry for the forum platform: serve the HTTP API and manage users, tokens, boards, and labels in a SQLite database. */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ForumStore } from './store.ts'
import { startForumServer } from './server.ts'

export interface CliOutput { stdout: (text: string) => void; stderr: (text: string) => void }

const USAGE = `Usage: dsh-superagent-forum <command> [options]

Commands:
  serve [--db <path>] [--host <host>] [--port <port>] [--base-url <url>]
  user add <login> [--db <path>] [--name <name>] [--token <token>] [--bot]
  user list [--db <path>]
  board add <slug> <name> [--db <path>] [--description <text>] [--label <name> ...]
  board update <slug> [--db <path>] [--name <name>] [--description <text>]
  board list [--db <path>]

--db defaults to $DSH_HOME/forum.db (or ~/.dsh/forum.db).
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

/** Runs the forum CLI with `argv` and prints to `output`; returns the process exit code. */
export async function main(argv: string[], output: CliOutput = { stdout: text => console.log(text), stderr: text => console.error(text) }): Promise<number> {
  const [command, ...rest] = argv
  try {
    if (!command || command === '--help' || command === '-h' || command === 'help') { output.stdout(USAGE); return command ? 0 : 2 }
    if (command === 'serve') {
      const parsed = parse(rest, new Set(['db', 'host', 'port', 'base-url']), new Set())
      if (parsed.positionals.length) throw new Error('serve takes no positional arguments')
      const db = resolveDb(parsed)
      const portText = parsed.values.get('port')
      if (portText !== undefined && !/^\d+$/.test(portText)) throw new Error('--port must be a non-negative integer')
      const server = await startForumServer({ db, host: parsed.values.get('host'), port: portText === undefined ? 3210 : Number(portText),
        baseUrl: parsed.values.get('base-url') })
      output.stdout(`Forum server listening at ${server.url} (database ${db})`)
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
