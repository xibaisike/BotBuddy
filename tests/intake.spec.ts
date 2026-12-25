import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { forumKind } from '../src/sources/forum.ts'
import { githubKind } from '../src/sources/github.ts'
import { intakeAdvisory } from '../src/sources/intake.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { startRuntime } from './fixtures/host.ts'

let directory: string
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'orchestrator-intake-')) })
afterEach(() => { rmSync(directory, { recursive: true, force: true }) })

const CONFIGURED = {
  policy: { sources: { github: { allowed: [], bots: [{ id: 'persona[bot]' }] }, forum: { allowed: [], bots: [{ id: 'helper' }] } } },
  sources: {
    github: { enabled: true, config: { repository: 'acme/widgets', cli: '/bin/false', observeIssues: true, observeComments: true } },
    forum: { enabled: true, config: { url: 'http://127.0.0.1:3210', token: 'token', boards: [{ id: 'general', listen: 'all' }, { id: 'ideas', listen: 'mentions' }] } },
  },
}
const NOTHING = {
  configured: false, agentLogin: '', repository: '',
  github: { enabled: false, configured: false, observesIssues: false, observesComments: false, bots: [] },
  forum: { enabled: false, configured: false, boards: [], bots: [] },
}
/** Reads the advisory over a real Store and reports whether reading it changed the saved settings or their history. */
function advisory(settings: unknown, { pending = false, install = true } = {}) {
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  try {
    store.saveSettings(settings)
    const sources = new SourceRegistry(() => store.settings())
    if (install) { sources.register(githubKind); sources.register(forumKind) }
    const before = JSON.stringify([store.settings(), store.settingsHistory()])
    const value = intakeAdvisory(pending ? undefined : testDeployment(), sources)
    return { value, wrote: JSON.stringify([store.settings(), store.settingsHistory()]) !== before }
  } finally { store.close() }
}

it('reports the agent login, the watched repository, what each Source observes and the Policy bots', () => {
  const { value, wrote } = advisory(CONFIGURED)
  expect(value).toEqual({
    configured: true, agentLogin: 'agent-bot', repository: 'acme/widgets',
    github: { enabled: true, configured: true, observesIssues: true, observesComments: true, bots: ['persona[bot]'] },
    forum: { enabled: true, configured: true, boards: [{ id: 'general', listen: 'all' }, { id: 'ideas', listen: 'mentions' }], bots: ['helper'] },
  })
  expect(wrote).toBe(false)
})

it('reports nothing for a Source whose kind is not installed, and no accounts while setup is pending', () => {
  expect(advisory(CONFIGURED, { pending: true, install: false }).value).toEqual(NOTHING)
  const pending = advisory(CONFIGURED, { pending: true })
  expect(pending.value).toMatchObject({ configured: false, agentLogin: '', repository: '', github: { enabled: true, configured: true }, forum: { enabled: true, configured: true } })
  expect(pending.wrote).toBe(false)
})

it('reports a Source that is disabled or lacks the configuration it polls with', () => {
  const off = advisory({ ...CONFIGURED, sources: { github: { enabled: false, config: {} }, forum: { enabled: true, config: {} } } })
  expect(off.value).toEqual({ ...NOTHING, configured: true, agentLogin: 'agent-bot', repository: 'acme/widgets',
    github: { ...NOTHING.github, bots: ['persona[bot]'] }, forum: { enabled: true, configured: false, boards: [], bots: ['helper'] } })
  expect(off.wrote).toBe(false)
})

it('is served by the orchestrator service and writes no settings or Policy', async () => {
  const host = await startRuntime()
  try {
    const before = JSON.stringify(host.runtime.store.settings())
    expect(host.runtime.intake()).toEqual({
      configured: true, agentLogin: 'agent-bot', repository: 'acme/widgets',
      github: { enabled: true, configured: true, observesIssues: false, observesComments: false, bots: [] },
      forum: { enabled: false, configured: false, boards: [], bots: [] },
    })
    expect(JSON.stringify(host.runtime.store.settings())).toBe(before)
  } finally { await host.stop() }
})
