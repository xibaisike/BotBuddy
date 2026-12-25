/**
 * The Bots module's own health board: the four entries it claims, none of which a SuperAgent entry reports, the skipped
 * reasons its GitHub runner reports when a bot comment cannot reach SuperAgent, and the last problem an entry keeps after a
 * cycle that reports none.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { BotsHealthEntry } from '../src/bots/health.ts'
import { BotsRuntime } from '../src/bots/runtime.ts'
import { HealthBoard } from '../src/infra/health.ts'
import type { IntakeAdvisory } from '../src/sources/intake.ts'
import { startRuntime } from './fixtures/host.ts'

/** SuperAgent's advisory for a deployment whose GitHub Source observes everything and lists both bound Bot logins. */
const advisoryOf = (github: Partial<IntakeAdvisory['github']> = {}): IntakeAdvisory => ({
  configured: true, agentLogin: 'agent-bot', repository: 'acme/widgets',
  github: { enabled: true, configured: true, observesIssues: true, observesComments: true, bots: ['actor[bot]', 'gate[bot]'], ...github },
  forum: { enabled: false, configured: false, boards: [], bots: [] },
})
const botInput = (appLogin: string) => ({ appLogin, appId: '900', installationId: '901', persona: 'A persona', privateKey: 'a key' })

let directory: string
let advisory: IntakeAdvisory | undefined
let runtimes: BotsRuntime[]
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'bots-health-')); advisory = undefined; runtimes = [] })
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.stop()
  rmSync(directory, { recursive: true, force: true })
})

/** A context whose only service is SuperAgent's read-only intake advisory, which `advisory` decides. */
const contextStub = () => ({ logger: { info: () => {}, error: () => {}, warn: () => {} }, on: () => {}, inject: () => {},
  get: () => ({ intake: () => advisory }) }) as never
/** A Bots runtime over its own state directory whose background loop has ended, so every cycle below is an explicit `tick`. */
async function start(): Promise<BotsRuntime> {
  const runtime = new BotsRuntime(contextStub(), { stateDir: join(directory, 'state'), github: { repository: 'acme/widgets', cli: 'gh' } })
  runtimes.push(runtime)
  await runtime.github?.stop()
  await new Promise(resolve => { setTimeout(resolve, 0) })
  return runtime
}
const entry = (runtime: BotsRuntime, name: string) => runtime.health.all[name]

it('claims its four entries on its own board, none of which a SuperAgent entry reports', async () => {
  const host = await startRuntime()
  const runtime = await start()
  expect(Object.keys(runtime.health.all).sort()).toEqual(['bots', 'bots-discovery', 'bots-forum', 'bots-github'])
  expect(Object.keys(runtime.health.all).filter(name => name in host.runtime.health)).toEqual([])
  // The module entry reports what is configured, and the forum entry says why no forum bot runs.
  expect(entry(runtime, 'bots')).toMatchObject({ state: 'ready' })
  expect(String(entry(runtime, 'bots')?.detail)).toMatch(/forum surface not configured \(forum\.url and forum\.token\)/)
  expect(entry(runtime, 'bots-forum')).toMatchObject({ state: 'paused' })
  expect(String(entry(runtime, 'bots-forum')?.detail)).toMatch(/forum surface is not configured/)
  await host.stop()
})

it('reports every reason a bot comment cannot reach SuperAgent and runs no turn for it', async () => {
  const runtime = await start()
  // No advisory at all: SuperAgent is not deployed, so nothing a bot posts can reach it.
  await runtime.github!.tick(Date.now())
  expect(entry(runtime, 'bots-github')).toMatchObject({ state: 'paused' })
  expect(String(entry(runtime, 'bots-github')?.detail)).toMatch(/advisory is absent/)

  // The Source does not observe the conversations the bots use.
  advisory = advisoryOf({ observesComments: false })
  await runtime.github!.tick(Date.now())
  expect(entry(runtime, 'bots-github')).toMatchObject({ state: 'paused' })
  expect(String(entry(runtime, 'bots-github')?.detail)).toMatch(/must observe comments and issues/)

  // A bound Bot login the Policy bots list does not carry.
  advisory = advisoryOf({ bots: [] })
  const actor = runtime.store.createBot(botInput('actor[bot]'))
  const gate = runtime.store.createBot(botInput('gate[bot]'))
  const binding = runtime.store.createBinding({ repository: 'acme/widgets', issueNumber: 7, actorBotId: actor.id, gateBotId: gate.id, issueOpen: true })
  await runtime.github!.tick(Date.now())
  expect(entry(runtime, 'bots-github')).toMatchObject({ state: 'paused' })
  expect(String(entry(runtime, 'bots-github')?.detail)).toMatch(/actor\[bot\] is not in the GitHub Policy bots list/)
  // The skipped binding consumed no round and reserved no post.
  expect(runtime.store.getBinding(binding.id)).toMatchObject({ rounds: 0, postingState: 'idle' })
})

it('keeps the last problem on an entry whose current cycle reports none', () => {
  const board = new HealthBoard()
  const bots = new BotsHealthEntry(board.claim('bots-github'))
  bots.set({ state: 'error', detail: 'gh: Not Found (HTTP 404)', at: '2026-01-01T00:00:00.000Z' })
  expect(board.all['bots-github']).toMatchObject({ state: 'error', detail: 'gh: Not Found (HTTP 404)' })
  bots.set({ state: 'ready', detail: '1 active GitHub bot binding', at: '2026-01-01T00:01:00.000Z' })
  expect(board.all['bots-github']).toMatchObject({ state: 'ready', detail: '1 active GitHub bot binding; last problem: gh: Not Found (HTTP 404)' })
})
