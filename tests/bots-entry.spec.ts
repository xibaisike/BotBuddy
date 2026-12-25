/** The Bots plugin entry: it stays inactive without a state directory, and activates exactly one runtime with one. */
import { beforeEach, expect, it, vi } from 'vitest'
import { apply, Config } from '../src/bots/index.ts'

const runtimes = vi.hoisted(() => [] as { config: { stateDir: string }; stopped: number; discovered: number }[])
vi.mock('../src/bots/runtime.ts', () => ({ BotsRuntime: class {
  stopped = 0
  discovered = 0
  constructor(_ctx: unknown, readonly config: { stateDir: string }) { runtimes.push(this) }
  async discover() { this.discovered++; return undefined }
  async stop() { this.stopped++ }
} }))

/** A context that records every service lookup and route registration, so a test can assert that the entry touched none. */
function context() {
  const routes: string[] = []
  const disposed: string[] = []
  const ctx = {
    logger: { info: vi.fn(), error: vi.fn() },
    effect: vi.fn(),
    get: vi.fn(),
    inject: vi.fn(),
    webServer: { host: '127.0.0.1', port: 3083, register: (route: { path: string }) => { routes.push(route.path); return () => { disposed.push(route.path) } } },
  }
  return { ctx, routes, disposed }
}

beforeEach(() => { runtimes.length = 0 })

it('starts inactive without a state directory: no runtime with its store, no route, no runner and no error', async () => {
  const { ctx, routes } = context()
  await expect(apply(ctx as never, Config({}))).resolves.toBeUndefined()
  expect(runtimes).toEqual([])
  expect(routes).toEqual([])
  expect(ctx.get).not.toHaveBeenCalled()
  expect(ctx.inject).not.toHaveBeenCalled()
  expect(ctx.effect).not.toHaveBeenCalled()
  expect(ctx.logger.info).toHaveBeenCalledWith(expect.stringContaining('not configured'))
})

it('activates one runtime for a state directory, runs discovery once, and stops it when the plugin unloads', async () => {
  const { ctx, routes, disposed } = context()
  await apply(ctx as never, Config({ stateDir: '/srv/bots', github: { repository: 'acme/widgets', cli: 'gh' } }))
  expect(runtimes).toHaveLength(1)
  expect(runtimes[0]!.config.stateDir).toBe('/srv/bots')
  expect(runtimes[0]!.discovered).toBe(1)
  expect(routes).toEqual(['/bots'])
  const dispose = (ctx.effect.mock.calls[0]![0] as () => () => Promise<void>)()
  await dispose()
  expect(runtimes[0]!.stopped).toBe(1)
  expect(disposed).toEqual(['/bots'])
})

it('refuses a configuration key it does not use before creating anything', async () => {
  const { ctx } = context()
  await expect(apply(ctx as never, Config({ stateDir: '/srv/bots', importfrom: '/srv/state' } as never))).rejects.toThrow('keys it does not use: importfrom')
  expect(runtimes).toEqual([])
  expect(ctx.effect).not.toHaveBeenCalled()
})
