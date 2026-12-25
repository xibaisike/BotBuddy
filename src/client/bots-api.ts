/** Same-origin client and polling hook for the Bots module's own management API under `/bots/api/…`; it reads no SuperAgent module. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { BotsApi, BotsApiRequest, BotsApiResponse } from '../bots/api.ts'

/**
 * A failed Bots management request with its localized message and status. `unreachable` marks an answer the Bots routes
 * never sent, such as the host's empty 404 while `dsh-bots` has no state directory, in which case a 404 does not mean a
 * record is missing.
 */
export class BotsApiError extends Error {
  constructor(message: string, readonly status: number, readonly unreachable = false) { super(message) }
}
export interface BotsMessages { offline: string; notRunning: string; serverError: (status: number) => string; requestFailed: (status: number) => string }

/** Calls one Bots management route; the `x-orchestrator-request` header marks the request as originating from this panel. */
async function botsRequest<T>(messages: BotsMessages, path: string, method: string, body?: unknown): Promise<T> {
  let response: Response
  const json = body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
  try {
    response = await fetch(`/bots/api/${path}`, { method, ...json, headers: { 'x-orchestrator-request': '1', ...json.headers } })
  } catch {
    throw new BotsApiError(messages.offline, 0, true)
  }
  const text = await response.text()
  let value: unknown
  try { value = text ? JSON.parse(text) : {} } catch { value = undefined }
  if (!response.ok) {
    // The Bots routes always answer with a body, and a rejection the Bots module passes on (the forum's own, for one) keeps
    // its message; an empty 404 comes from the DSH web server while the Bots routes are unmounted.
    const failure = (value ?? {}) as { error?: unknown }
    const { status } = response
    const message = typeof failure.error === 'string' ? failure.error : !text && status === 404 ? messages.notRunning
      : status >= 500 ? messages.serverError(status) : messages.requestFailed(status)
    throw new BotsApiError(message, status, !text)
  }
  return value as T
}

const HIDDEN_FACTOR = 6
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b)
/**
 * Poll a Bots route while mounted, backing off when the document is hidden. It keeps the last successful value across
 * dependency changes and errors, sets no state for an unchanged response, and drops a stale response.
 */
export function useBotsPoll<T>(load: () => Promise<T>, deps: readonly unknown[], intervalMs = 5000) {
  const [state, setState] = useState<{ data?: T; error?: Error }>({})
  const loader = useRef(load)
  loader.current = load
  const refresh = useRef<() => Promise<void>>(async () => {})
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    // Serialize requests so a manual reload after a mutation runs after the current poll finishes.
    let queue = Promise.resolve()
    const once = async () => {
      clearTimeout(timer)
      try {
        const value = await loader.current()
        if (active) setState(previous => same(previous.data, value) ? previous.error ? { data: previous.data as T } : previous : { data: value })
      } catch (failure) {
        if (active) setState(previous => ({ ...previous, error: failure instanceof Error ? failure : new Error(String(failure)) }))
      } finally {
        if (active) timer = setTimeout(run, document.hidden ? intervalMs * HIDDEN_FACTOR : intervalMs)
      }
    }
    const run = () => (queue = queue.then(once))
    const shown = () => { if (!document.hidden) void run() }
    refresh.current = run
    void run()
    document.addEventListener('visibilitychange', shown)
    return () => { active = false; clearTimeout(timer); document.removeEventListener('visibilitychange', shown) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, intervalMs])
  const reload = useCallback(() => refresh.current(), [])
  return { data: state.data, error: state.error, reload }
}

export type BotsCall = <K extends keyof BotsApi>(route: K, ...request: {} extends BotsApiRequest<K> ? [request?: BotsApiRequest<K>]
  : [request: BotsApiRequest<K>]) => Promise<BotsApiResponse<K>>
/** Build a typed route caller that resolves localized error messages on each request. */
export function botsCaller(messages: () => BotsMessages): BotsCall {
  return (route, ...[request]) => {
    const [method, pattern] = route.split(' ') as [string, string]
    const values = (request ?? {}) as Record<string, unknown> & { body?: unknown }
    const path = pattern.replace(/:(\w+)/g, (_match, name: string) => encodeURIComponent(String(values[name])))
    return botsRequest(messages(), path, method, values.body)
  }
}
