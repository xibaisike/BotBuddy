/**
 * GitHub App discovery and manual-creation verification for the Bots module, over a fake `gh` reader, a real Bots store
 * and a fake App REST API: only installations that reach the watched repository become Bots, re-discovery refreshes App
 * identity alone, a vanished App is reported and kept, a dismissed App stays dismissed across restarts, an account that
 * cannot list installations changes nothing, and discovery never creates a binding, posts or consumes a round. Manual
 * creation is verified with an App JWT over the App client and never returns a secret. The Bots runtime wires discovery to
 * an on-demand run over a fake `gh` executable and reports it on its own health entry.
 */
import { generateKeyPairSync } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { z } from 'zod'
import { CliError, validItems, type Tally } from '../src/infra/commands.ts'
import { GithubApp } from '../src/bots/github/app.ts'
import { DiscoveryError, GithubDiscovery, type DiscoveryGh } from '../src/bots/github/discovery.ts'
import { verifyManualApp } from '../src/bots/github/verify.ts'
import { BotsRuntime } from '../src/bots/runtime.ts'
import { BotsStore, GithubBotError } from '../src/bots/store.ts'

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })

let directory: string
let store: BotsStore
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'bots-discovery-')); store = new BotsStore(join(directory, 'bots.sqlite')) })
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

/** A fake Bots `gh` reader: every path answers from `routes` keyed without its query, an unknown path fails as `gh` does, and calls are recorded. */
function fakeGh(routes: Record<string, unknown>) {
  const calls: string[] = []
  const read = (path: string): unknown => {
    calls.push(path)
    const value = routes[path.split('?')[0]!]
    if (value instanceof Error) throw value
    if (value === undefined) throw new CliError('gh: Not Found (HTTP 404)', 404)
    return value
  }
  const gh: DiscoveryGh = {
    api: async (schema, path) => schema.parse(read(path)),
    pages: async (item, path, tally?: Tally) => { const value = read(path); return validItems(item, Array.isArray(value) ? value : [value], tally) },
  }
  return { gh, calls, discovery: new GithubDiscovery({ gh, store, repository: 'acme/widgets' }) }
}
const installation = (id: number, slug: string, fields: Record<string, unknown> = {}) =>
  ({ id, app_id: 1000 + id, app_slug: slug, repository_selection: 'selected', account: { login: 'acme' }, ...fields })
const botInput = (appLogin: string, fields: Record<string, unknown> = {}) =>
  ({ appLogin, appId: '900', installationId: '901', persona: 'A persona', privateKey, ...fields })

describe('GithubDiscovery', () => {
  it('creates a Bot for every installation that reaches the watched repository and none for the others', async () => {
    const { discovery, calls } = fakeGh({
      '/user': { login: 'agent-bot' },
      '/user/installations': [installation(1, 'reviewer'), installation(2, 'elsewhere'), installation(3, 'ci', { repository_selection: 'all' }),
        installation(4, 'stranger', { repository_selection: 'all', account: { login: 'someone-else' } })],
      '/user/installations/1/repositories': [{ full_name: 'Acme/Widgets' }],
      '/user/installations/2/repositories': [{ full_name: 'acme/gadgets' }],
      '/apps/reviewer': { name: 'Reviewer', description: 'Reviews issues.' },
      '/apps/ci': { name: null, description: null },
    })
    const report = await discovery.discover()
    expect(report).toMatchObject({ account: 'agent-bot', created: ['reviewer[bot]', 'ci[bot]'], reconciled: [], missing: [], skipped: [], problems: [] })
    const bots = store.listBots()
    expect(bots.map(bot => bot.appLogin)).toEqual(['reviewer[bot]', 'ci[bot]'])
    expect(bots[0]).toMatchObject({ appId: '1001', installationId: '1', idleSeconds: 180, maxRounds: 6, credentialReady: false, owner: 'discovery' })
    expect(bots[0]!.persona).toContain('Reviewer')
    expect(bots[0]!.persona).toContain('Reviews issues.')
    // An App with no name and no description still gets a neutral persona an operator can edit.
    expect(bots[1]!.persona).toBe('You are a GitHub App installed on this repository.')
    expect(store.listBindings()).toEqual([])
    expect(calls).toContain('/user/installations?per_page=100')
    expect(calls).not.toContain('/apps/stranger')
  })

  it('re-discovers without duplicates, refreshes App identity only, and reports a vanished App without deleting it', async () => {
    const routes: Record<string, unknown> = {
      '/user': { login: 'agent-bot' },
      '/user/installations': [installation(1, 'reviewer')],
      '/user/installations/1/repositories': [{ full_name: 'acme/widgets' }],
      '/apps/reviewer': { name: 'Reviewer', description: 'Reviews issues.' },
    }
    const { discovery } = fakeGh(routes)
    await discovery.discover()
    const discovered = store.listBots()[0]!
    store.updateBot(discovered.id, { persona: 'Edited by the operator', idleSeconds: 60, maxRounds: 3 })
    const gone = store.createBot(botInput('gone[bot]'))

    // The App was reinstalled: GitHub reports another installation id and App id.
    routes['/user/installations'] = [installation(11, 'reviewer')]
    routes['/user/installations/11/repositories'] = [{ full_name: 'acme/widgets' }]
    const report = await fakeGh(routes).discovery.discover()
    expect(report).toMatchObject({ created: [], reconciled: ['reviewer[bot]'], missing: ['gone[bot]'], skipped: [] })
    expect(store.listBots().map(bot => bot.appLogin)).toEqual(['reviewer[bot]', 'gone[bot]'])
    expect(store.getBot(discovered.id)).toMatchObject({ appId: '1011', installationId: '11', persona: 'Edited by the operator', idleSeconds: 60, maxRounds: 3 })
    expect(store.getBot(gone.id)).toMatchObject({ appId: '900', installationId: '901' })
    // A second run over unchanged GitHub data creates nothing and reconciles nothing.
    expect(await fakeGh(routes).discovery.discover()).toMatchObject({ created: [], reconciled: [] })
  })

  it('skips a dismissed App across restarts, and dismissal removes an unbound definition but refuses a bound one', async () => {
    const routes: Record<string, unknown> = {
      '/user': { login: 'agent-bot' },
      '/user/installations': [installation(1, 'reviewer'), installation(2, 'ci', { repository_selection: 'all' })],
      '/user/installations/1/repositories': [{ full_name: 'acme/widgets' }],
      '/apps/reviewer': { name: 'Reviewer', description: '' },
      '/apps/ci': { name: 'CI', description: '' },
    }
    await fakeGh(routes).discovery.discover()
    const reviewer = store.listBots().find(bot => bot.appLogin === 'reviewer[bot]')!
    const gate = store.createBot(botInput('gate[bot]'))
    const actor = store.createBot(botInput('actor[bot]'))
    store.createBinding({ repository: 'acme/widgets', issueNumber: 7, actorBotId: actor.id, gateBotId: gate.id, issueOpen: true })
    // A Bot a binding still uses cannot be dismissed, so a dismissal never strands a binding.
    expect(() => store.dismissApp('actor[bot]')).toThrow(/Stop the bindings/)
    expect(store.getBot(actor.id)).toBeDefined()
    // Dismissing an unbound discovered Bot removes its definition, and later discovery does not recreate it.
    store.dismissApp('reviewer[bot]')
    expect(store.getBot(reviewer.id)).toBeUndefined()
    store.close()
    store = new BotsStore(join(directory, 'bots.sqlite'))
    expect(store.dismissedLogins()).toEqual(['reviewer[bot]'])
    const report = await fakeGh(routes).discovery.discover()
    expect(report).toMatchObject({ created: [], skipped: ['reviewer[bot]'] })
    expect(store.listBots().map(bot => bot.appLogin)).toEqual(['ci[bot]', 'gate[bot]', 'actor[bot]'])
    // Restoring lets discovery create it again.
    store.restoreApp('reviewer[bot]')
    expect(await fakeGh(routes).discovery.discover()).toMatchObject({ created: ['reviewer[bot]'] })
  })

  it('skips a login the Policy bots pattern cannot hold and never reads its App metadata', async () => {
    const { discovery, calls } = fakeGh({
      '/user': { login: 'agent-bot' },
      '/user/installations': [installation(1, 'my_app'), installation(2, 'reviewer')],
      '/user/installations/1/repositories': [{ full_name: 'acme/widgets' }],
      '/user/installations/2/repositories': [{ full_name: 'acme/widgets' }],
      '/apps/reviewer': { name: 'Reviewer', description: '' },
    })
    const report = await discovery.discover()
    expect(report).toMatchObject({ created: ['reviewer[bot]'], skipped: ['my_app[bot]'] })
    expect(store.listBots().map(bot => bot.appLogin)).toEqual(['reviewer[bot]'])
    expect(calls).not.toContain('/apps/my_app')
  })

  it('reports an account that cannot list installations and changes nothing', async () => {
    const existing = store.createBot(botInput('keeper[bot]'))
    const binding = store.createBinding({ repository: 'acme/widgets', issueNumber: 7, actorBotId: existing.id, gateBotId: store.createBot(botInput('gate[bot]')).id, issueOpen: true })
    const denied = new CliError('You must authenticate with an access token authorized to a GitHub App in order to list installations (HTTP 403)', 403)
    const { discovery } = fakeGh({ '/user': { login: 'agent-bot' }, '/user/installations': denied })
    const failure = await discovery.discover().catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(DiscoveryError)
    expect(String(failure)).toMatch(/cannot list App installations/)
    expect(String(failure)).toMatch(/HTTP 403/)
    expect(store.listBots().map(bot => bot.appLogin)).toEqual(['keeper[bot]', 'gate[bot]'])
    expect(store.getBinding(binding.id)).toEqual(binding)
    // A signed-out CLI is reported the same way, with nothing written.
    const signedOut = fakeGh({ '/user': new CliError('gh: To get started with GitHub CLI, please run: gh auth login', 4) })
    await expect(signedOut.discovery.discover()).rejects.toThrow(/cannot read the signed-in account/)
    expect(store.listBots()).toHaveLength(2)
  })

  it('leaves an App whose metadata cannot be read without a definition and reports it', async () => {
    const { discovery } = fakeGh({
      '/user': { login: 'agent-bot' },
      '/user/installations': [installation(1, 'reviewer'), installation(2, 'ci', { repository_selection: 'all' })],
      '/user/installations/1/repositories': [{ full_name: 'acme/widgets' }],
      '/apps/reviewer': new CliError('gh: Not Found (HTTP 404)', 404),
      '/apps/ci': { name: 'CI', description: '' },
    })
    const report = await discovery.discover()
    expect(report.created).toEqual(['ci[bot]'])
    expect(report.problems).toEqual([expect.stringContaining('reviewer[bot]')])
    expect(store.listBots().map(bot => bot.appLogin)).toEqual(['ci[bot]'])
  })

  it('creates no binding, posts nothing and changes no round count', async () => {
    const actor = store.createBot(botInput('actor[bot]'))
    const gate = store.createBot(botInput('gate[bot]'))
    const binding = store.createBinding({ repository: 'acme/widgets', issueNumber: 7, actorBotId: actor.id, gateBotId: gate.id, issueOpen: true })
    store.reserveRound(binding.id, { body: 'Question', issueOpen: true, lastActivityAt: '2026-10-01T00:00:00.000Z', now: Date.parse('2026-10-01T00:10:00.000Z') })
    const before = store.getBinding(binding.id)
    const { discovery } = fakeGh({
      '/user': { login: 'agent-bot' },
      '/user/installations': [installation(1, 'reviewer')],
      '/user/installations/1/repositories': [{ full_name: 'acme/widgets' }],
      '/apps/reviewer': { name: 'Reviewer', description: '' },
    })
    const report = await discovery.discover()
    expect(report.created).toEqual(['reviewer[bot]'])
    expect(store.listBindings()).toEqual([before])
    expect(store.getBinding(binding.id)).toEqual(before)
    // No App client is involved in discovery at all, so nothing can be posted.
    expect(store.getBinding(binding.id)!.rounds).toBe(1)
  })
})

/** A `GithubApp` over a fake REST API: `routes` maps a path to its response, an unknown path answers 404, and every request is recorded. */
function fakeApp(routes: Record<string, () => Response>) {
  const seen: { path: string; authorization: string }[] = []
  const fetch = (async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname
    seen.push({ path, authorization: String((init.headers as Record<string, string> | undefined)?.authorization ?? '') })
    return routes[path]?.() ?? new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 })
  }) as typeof globalThis.fetch
  return { app: new GithubApp({ fetch, now: () => Date.parse('2026-10-01T00:00:00.000Z'), apiBase: 'https://api.test' }), seen }
}
const ok = (body: unknown) => () => new Response(JSON.stringify(body), { status: 200 })
const installed = { id: 456, app_id: 123, app_slug: 'reviewer' }

describe('verifyManualApp', () => {
  it('confirms the installation with an App JWT and returns the identity without any secret', async () => {
    const { app, seen } = fakeApp({ '/repos/acme/widgets/installation': ok(installed), '/app/installations/456': ok(installed) })
    const verified = await verifyManualApp(app, 'acme/widgets', { appId: '123', installationId: '456', privateKey, appLogin: 'Reviewer[bot]' })
    expect(verified).toEqual({ appLogin: 'reviewer[bot]', appId: '123', installationId: '456' })
    expect(seen.map(call => call.path)).toEqual(['/repos/acme/widgets/installation', '/app/installations/456'])
    for (const call of seen) expect(call.authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/)
    expect(JSON.stringify(verified)).not.toContain('BEGIN')
  })

  it('rejects an App that is not installed, a mismatched installation and one that belongs to another App', async () => {
    const missing = fakeApp({})
    await expect(verifyManualApp(missing.app, 'acme/widgets', { appId: '123', installationId: '456', privateKey }))
      .rejects.toThrow(/not installed on acme\/widgets/)
    expect(missing.seen.map(call => call.path)).toEqual(['/repos/acme/widgets/installation'])

    const wrong = fakeApp({ '/repos/acme/widgets/installation': ok({ ...installed, id: 999 }) })
    await expect(verifyManualApp(wrong.app, 'acme/widgets', { appId: '123', installationId: '456', privateKey }))
      .rejects.toThrow(/does not match the supplied App id and installation id/)

    const other = fakeApp({ '/repos/acme/widgets/installation': ok(installed) })
    await expect(verifyManualApp(other.app, 'acme/widgets', { appId: '123', installationId: '456', privateKey }))
      .rejects.toThrow(/does not belong to this App/)

    const claimed = fakeApp({ '/repos/acme/widgets/installation': ok(installed), '/app/installations/456': ok(installed) })
    await expect(verifyManualApp(claimed.app, 'acme/widgets', { appId: '123', installationId: '456', privateKey, appLogin: 'other[bot]' }))
      .rejects.toThrow(/bot login is reviewer\[bot\]/)
    for (const failure of [missing, wrong, other, claimed]) expect(failure.seen.every(call => !call.path.includes('access_tokens'))).toBe(true)
  })

  it('refuses an incomplete request before any call is made', async () => {
    const { app, seen } = fakeApp({ '/repos/acme/widgets/installation': ok(installed), '/app/installations/456': ok(installed) })
    for (const identity of [{ appId: '123', installationId: '456', privateKey: '   ' }, { appId: 'abc', installationId: '456', privateKey },
      { appId: '123', installationId: '456/../7', privateKey }]) {
      const failure = await verifyManualApp(app, 'acme/widgets', identity).catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(GithubBotError)
    }
    await expect(verifyManualApp(app, 'acme/widgets/extra', { appId: '123', installationId: '456', privateKey })).rejects.toThrow(/owner\/name/)
    expect(seen).toEqual([])
  })
})

/** A fake `gh` executable in `directory`, built from the shell lines of one of the scripts below. */
function fakeCli(directory: string, lines: string[]): string {
  const cli = join(directory, 'gh')
  writeFileSync(cli, ['#!/bin/sh', ...lines].join('\n'))
  chmodSync(cli, 0o755)
  return cli
}
const WORKING_CLI = [
  'for arg in "$@"; do',
  '  case "$arg" in',
  '    /user) printf \'{"login":"agent-bot"}\\n\'; exit 0 ;;',
  '    */installations/*/repositories*) printf \'[[{"full_name":"acme/widgets"}]]\\n\'; exit 0 ;;',
  '    /user/installations*) printf \'[[{"id":1,"app_id":1001,"app_slug":"reviewer","repository_selection":"selected","account":{"login":"acme"}}]]\\n\'; exit 0 ;;',
  '    /apps/reviewer) printf \'{"name":"Reviewer","description":"Reviews issues."}\\n\'; exit 0 ;;',
  '  esac',
  'done',
  'echo "gh: Not Found (HTTP 404)" >&2',
  'exit 1',
]
const DENIED_CLI = [
  'for arg in "$@"; do',
  '  case "$arg" in',
  '    /user) printf \'{"login":"agent-bot"}\\n\'; exit 0 ;;',
  '    */installations*) echo "gh: You must authenticate with an access token authorized to a GitHub App in order to list installations (HTTP 403)" >&2; exit 1 ;;',
  '  esac',
  'done',
  'echo "gh: Not Found (HTTP 404)" >&2',
  'exit 1',
]
/** A context with no SuperAgent behind it: the advisory is absent and no DSH service answers, so no Bot Session is created. */
const contextStub = () => ({ logger: { info: () => {}, error: () => {}, warn: () => {} }, on: () => {}, inject: () => {}, get: () => undefined }) as never

describe('BotsRuntime discovery wiring', () => {
  const directories: string[] = []
  const stateDir = () => { const dir = mkdtempSync(join(tmpdir(), 'bots-runtime-')); directories.push(dir); return dir }
  afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }) })

  it('creates Bots on an on-demand run and reports what it did on its own health entry', async () => {
    const dir = stateDir()
    const runtime = new BotsRuntime(contextStub(), { stateDir: dir, github: { repository: 'acme/widgets', cli: fakeCli(dir, WORKING_CLI) } })
    const report = await runtime.discover()
    expect(report?.created).toEqual(['reviewer[bot]'])
    expect(runtime.health.all['bots-discovery']).toMatchObject({ state: 'ready' })
    expect(runtime.store.listBots().map(bot => bot.appLogin)).toEqual(['reviewer[bot]'])
    // A second on-demand run creates nothing and stays ready.
    expect(await runtime.discover()).toMatchObject({ created: [], reconciled: [] })
    expect(runtime.health.all['bots-discovery']).toMatchObject({ state: 'ready' })
    await runtime.stop()
  })

  it('reports an unprivileged or unavailable gh in health and leaves every Bot and binding unchanged', async () => {
    const dir = stateDir()
    const runtime = new BotsRuntime(contextStub(), { stateDir: dir, github: { repository: 'acme/widgets', cli: fakeCli(dir, DENIED_CLI) } })
    const actor = runtime.store.createBot(botInput('keeper[bot]'))
    const gate = runtime.store.createBot(botInput('gate[bot]'))
    const binding = runtime.store.createBinding({ repository: 'acme/widgets', issueNumber: 7, actorBotId: actor.id, gateBotId: gate.id, issueOpen: true })
    expect(await runtime.discover()).toBeUndefined()
    expect(runtime.health.all['bots-discovery']).toMatchObject({ state: 'error' })
    expect(String(runtime.health.all['bots-discovery']?.detail)).toMatch(/cannot list App installations/)
    expect(runtime.store.listBots().map(bot => bot.appLogin)).toEqual(['keeper[bot]', 'gate[bot]'])
    expect(runtime.store.getBinding(binding.id)).toEqual(binding)
    await runtime.stop()

    const other = stateDir()
    const missing = new BotsRuntime(contextStub(), { stateDir: other, github: { repository: 'acme/widgets', cli: join(other, 'no-such-gh') } })
    expect(await missing.discover()).toBeUndefined()
    expect(missing.health.all['bots-discovery']).toMatchObject({ state: 'error' })
    expect(missing.store.listBots()).toEqual([])
    await missing.stop()
  })

  it('reports a skipped reason when the GitHub surface is not configured', async () => {
    const runtime = new BotsRuntime(contextStub(), { stateDir: stateDir() })
    expect(await runtime.discover()).toBeUndefined()
    expect(runtime.health.all['bots-discovery']).toMatchObject({ state: 'paused' })
    expect(String(runtime.health.all['bots-discovery']?.detail)).toMatch(/not configured/)
    await runtime.stop()
  })
})
