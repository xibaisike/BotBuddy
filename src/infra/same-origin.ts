/** Loopback and same-origin request guard shared by the management surfaces of dsh-superagent and the Bots module. */
import { isLoopbackHost, normalizeBindAddress } from '@deepseek-ai/dsh-host-webserver'
import type { IncomingMessage } from 'node:http'

/** The header a management page sends to mark its request as coming from the panel rather than from another site. */
export const MANAGEMENT_HEADER = 'x-orchestrator-request'
/** Canonical URL-host spelling of a bind address, bracketing IPv6. */
export function bindUrlHost(host: string): string {
  const address = normalizeBindAddress(host)
  return address.includes(':') ? `[${address}]` : address
}
/**
 * Whether a management request came from the bound host over a same-origin page: its host header must name the bound
 * address (or `localhost` on a loopback bind), it must carry the panel header, and any origin must match that host.
 */
export function sameOrigin(req: Pick<IncomingMessage, 'headers'>, host: string, port: number): boolean {
  const header = req.headers.host
  if (header !== `${bindUrlHost(host)}:${port}` && !(isLoopbackHost(host) && header === `localhost:${port}`)) return false
  return req.headers[MANAGEMENT_HEADER] === '1' && (req.headers.origin === undefined || req.headers.origin === `http://${header}`)
}
