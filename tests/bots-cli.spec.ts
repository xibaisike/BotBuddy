/**
 * The Bots module's own `gh` runner over a fake `gh` executable: the allowlist refuses a path before any process starts,
 * an allowed path is called as written and a relative path is read inside the watched repository, pages are flattened with
 * invalid items counted, and a failure, output that is not JSON or an aborted call becomes an error that never echoes the
 * arguments.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { BotsGh } from '../src/bots/github/cli.ts'
import { CliError } from '../src/infra/commands.ts'

const fixtures: { dir: string }[] = []
afterEach(() => { for (const fixture of fixtures.splice(0)) rmSync(fixture.dir, { recursive: true, force: true }) })

/** A fake `gh` that records every invocation and its arguments, then prints `$OUT`, or fails with `$FAIL` and `$STDERR`. */
function fakeGh(output = '{"login":"agent-bot"}') {
  const dir = mkdtempSync(join(tmpdir(), 'bots-gh-'))
  fixtures.push({ dir })
  const cli = join(dir, 'gh'), runs = join(dir, 'runs'), argv = join(dir, 'argv')
  writeFileSync(cli, ['#!/bin/sh', 'echo run >> "$BOTS_GH_RUNS"', ': > "$BOTS_GH_ARGV"', 'for arg in "$@"; do echo "$arg" >> "$BOTS_GH_ARGV"; done',
    'if [ -n "$FAIL" ]; then echo "$STDERR" >&2; exit "$FAIL"; fi', 'printf "%s\\n" "$OUT"'].join('\n'))
  chmodSync(cli, 0o755)
  process.env.BOTS_GH_RUNS = runs; process.env.BOTS_GH_ARGV = argv; process.env.OUT = output
  delete process.env.FAIL; delete process.env.STDERR
  const started = () => { try { return readFileSync(runs, 'utf8').split('\n').filter(Boolean).length } catch { return 0 } }
  const args = () => { try { return readFileSync(argv, 'utf8').split('\n').filter(Boolean) } catch { return [] } }
  return { dir, cli, started, args, fail: (code: number, stderr: string) => { process.env.FAIL = String(code); process.env.STDERR = stderr } }
}

describe('BotsGh path allowlist', () => {
  it('refuses a path outside the watched repository, the user, its installations and App metadata before any process starts', async () => {
    const gh = fakeGh()
    const runner = new BotsGh({ cli: gh.cli, repository: 'acme/widgets' })
    const schema = z.unknown()
    for (const path of ['/repos/other/repo', '/repos/acme/widgets/../other', '/user/repos', '/user/installations/12/secrets', '/apps/persona/extra',
      '/orgs/acme/installations', 'https://api.github.com/user', '../../someone/else/issues', 'issues/../../escape', '/user ', '/apps/per sona', '/user/installations/12/repositories/7']) {
      await expect(runner.api(schema, path)).rejects.toThrow(/refused an API path/)
    }
    expect(gh.started()).toBe(0)
  })

  it('calls an allowlisted absolute path as written and reads a relative path inside the watched repository', async () => {
    const gh = fakeGh()
    const runner = new BotsGh({ cli: gh.cli, repository: 'acme/widgets' })
    expect(await runner.api(z.object({ login: z.string() }), '/user')).toEqual({ login: 'agent-bot' })
    expect(gh.args()).toEqual(['api', '/user'])
    await runner.api(z.unknown(), '/user/installations?per_page=100', '--paginate')
    expect(gh.args()).toEqual(['api', '/user/installations?per_page=100', '--paginate'])
    await runner.api(z.unknown(), '/apps/persona-bot')
    expect(gh.args()).toEqual(['api', '/apps/persona-bot'])
    await runner.api(z.unknown(), 'issues/7')
    expect(gh.args()).toEqual(['api', 'repos/acme/widgets/issues/7'])
    await runner.api(z.unknown(), '')
    expect(gh.args()).toEqual(['api', 'repos/acme/widgets'])
    await runner.api(z.unknown(), '/repos/acme/widgets/issues/7/comments')
    expect(gh.args()).toEqual(['api', '/repos/acme/widgets/issues/7/comments'])
  })

  it('needs the watched repository as owner/name', () => {
    const gh = fakeGh()
    for (const repository of ['widgets', 'acme/widgets/extra', '/acme/widgets', 'acme/wid gets']) {
      expect(() => new BotsGh({ cli: gh.cli, repository })).toThrow(/owner\/name/)
    }
    expect(gh.started()).toBe(0)
  })
})

describe('BotsGh calls', () => {
  it('flattens every page of a list and counts the items that fail validation', async () => {
    const gh = fakeGh('[[{"n":1},{"n":2}],[{"n":"x"},{"n":3}]]')
    const runner = new BotsGh({ cli: gh.cli, repository: 'acme/widgets' })
    const tally = { skipped: 0 }
    expect(await runner.pages(z.object({ n: z.number() }), 'issues/7/comments', tally)).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }])
    expect(tally.skipped).toBe(1)
    expect(gh.args()).toEqual(['api', 'repos/acme/widgets/issues/7/comments', '--paginate', '--slurp'])
  })

  it('turns a non-zero exit into an error that never echoes the arguments', async () => {
    const gh = fakeGh()
    gh.fail(1, 'gh: Resource not accessible by integration (HTTP 403)')
    const runner = new BotsGh({ cli: gh.cli, repository: 'acme/widgets' })
    const failure = await runner.api(z.unknown(), '/user/installations', '-f', 'secret=do-not-echo').catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(CliError)
    expect(String(failure)).toContain('HTTP 403')
    expect(String(failure)).not.toContain('do-not-echo')
    expect(String(failure)).not.toContain('/user/installations')
    expect(gh.started()).toBe(1)
  })

  it('turns output that is not JSON into an error without its content, and ends a call when the module stops', async () => {
    const gh = fakeGh('not json at all')
    const runner = new BotsGh({ cli: gh.cli, repository: 'acme/widgets' })
    await expect(runner.api(z.unknown(), '/user')).rejects.toThrow(/not JSON/)
    const stopped = new BotsGh({ cli: gh.cli, repository: 'acme/widgets' }, AbortSignal.abort())
    await expect(stopped.api(z.unknown(), '/user')).rejects.toThrow()
  })
})
