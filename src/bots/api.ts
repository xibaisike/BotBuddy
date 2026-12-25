/** Type-only management API contract of the Bots module, imported by the Bots panel without bundling host code. */
import type { BindingInput, BotInput, BotPatch, ForumBinding, ForumBot } from '../sources/forum-api.ts'
import type { Health } from '../sources/host.ts'
import type { DiscoveryReport } from './github/discovery.ts'
import type { BindingCreateInput, BotCreateInput, BotUpdateInput, GithubBinding, GithubBotView } from './store.ts'

/** What the Bots panel shows about the module itself: its health entries, which surfaces are configured and the dismissed App logins. */
export interface BotsStateView {
  health: Record<string, Health>
  github: { configured: boolean; repository: string }
  forum: { configured: boolean }
  dismissed: string[]
}

/**
 * The Bots management routes under `/bots/api/…`. No response carries a secret: a GitHub App private key is written and
 * never read back, and neither a forum user token nor a forum bot token is part of any forum payload.
 */
export interface BotsApi {
  'GET state': { response: BotsStateView }
  'POST discovery': { response: { report: DiscoveryReport | null } }
  'POST apps/:login/dismiss': { response: { dismissed: string[] } }
  'POST apps/:login/restore': { response: { dismissed: string[] } }
  'GET github-bots': { response: GithubBotView[] }
  'POST github-bots': { body: BotCreateInput; response: GithubBotView }
  'GET github-bots/:id': { response: GithubBotView }
  'PATCH github-bots/:id': { body: BotUpdateInput; response: GithubBotView }
  'PUT github-bots/:id/credential': { body: { privateKey: string }; response: GithubBotView }
  'GET github-issue-bindings': { response: GithubBinding[] }
  'POST github-issue-bindings': { body: BindingCreateInput; response: GithubBinding }
  'GET github-issue-bindings/:id': { response: GithubBinding }
  'POST github-issue-bindings/:id/pause': { response: GithubBinding }
  'POST github-issue-bindings/:id/resume': { response: GithubBinding }
  'POST github-issue-bindings/:id/stop': { response: GithubBinding }
  'GET forum-bots': { response: ForumBot[] }
  'POST forum-bots': { body: BotInput; response: ForumBot }
  'GET forum-bots/:id': { response: ForumBot }
  'PATCH forum-bots/:id': { body: BotPatch; response: ForumBot }
  'GET forum-posts/:id/bindings': { response: ForumBinding[] }
  'POST forum-posts/:id/bindings': { body: BindingInput; response: ForumBinding }
  'GET forum-bindings/:id': { response: ForumBinding }
  'POST forum-bindings/:id/pause': { response: ForumBinding }
  'POST forum-bindings/:id/resume': { response: ForumBinding }
  'POST forum-bindings/:id/stop': { response: ForumBinding }
}
type Path<K> = K extends `${string} ${infer P}` ? P : never
type Params<P> = P extends `${string}:${infer Name}/${infer Rest}` ? Record<Name, string> & Params<Rest>
  : P extends `${string}:${infer Name}` ? Record<Name, string> : unknown
export type BotsRouteParams<K extends keyof BotsApi> = Params<Path<K>>
export type BotsApiRequest<K extends keyof BotsApi> = BotsRouteParams<K> & Omit<BotsApi[K], 'response'>
export type BotsApiResponse<K extends keyof BotsApi> = BotsApi[K]['response']
