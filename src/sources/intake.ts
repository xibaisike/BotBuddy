/** Read-only description of what SuperAgent's Sources admit from bots; a peer Bots module reads it to decide whether a bot turn can reach SuperAgent, and nothing here writes settings or Policy. */
import type { Deployment } from '../deployment.ts'
import type { ForumConfig } from './forum.ts'
import type { GithubConfig } from './github.ts'
import type { SourceRegistry } from './registry.ts'

/** A forum board SuperAgent listens to, and whether it receives every post there or only the ones mentioning the agent. */
export interface IntakeBoard { id: string; listen: 'mentions' | 'all' }
export interface IntakeAdvisory {
  /** False while SuperAgent is waiting for setup; then nothing a bot posts reaches it. */
  configured: boolean
  /** The agent account a bot mentions to reach SuperAgent; empty while setup is pending. */
  agentLogin: string
  /** The repository SuperAgent watches, as `owner/name`; empty while setup is pending. */
  repository: string
  github: {
    /** Whether the GitHub Source is installed and enabled. */
    enabled: boolean
    /** Whether it has the repository and CLI it polls with. */
    configured: boolean
    /** Whether it receives new Issues that do not mention the agent. */
    observesIssues: boolean
    /** Whether it receives comments that do not mention the agent. */
    observesComments: boolean
    /** Logins of the GitHub Policy `bots` list, whose comments may become candidates. */
    bots: string[]
  }
  forum: {
    enabled: boolean
    /** Whether it has the forum URL and access token it polls with. */
    configured: boolean
    boards: IntakeBoard[]
    /** Logins of the forum Policy `bots` list, whose posts may become candidates. */
    bots: string[]
  }
}
const listed = (part: unknown): string[] => ((part as { bots?: { id: string }[] } | undefined)?.bots ?? []).map(bot => bot.id)

/** Reads the advisory from a resolved deployment (absent while setup is pending) and the Source registry; a Source whose kind is not installed reports nothing. */
export function intakeAdvisory(deployment: Deployment | undefined, sources: Pick<SourceRegistry, 'instance' | 'policyPart'>): IntakeAdvisory {
  const github = sources.instance<GithubConfig>('github')
  const forum = sources.instance<ForumConfig>('forum')
  return {
    configured: deployment !== undefined,
    agentLogin: deployment?.github.login ?? '',
    repository: deployment?.repository ?? '',
    github: {
      enabled: github?.enabled ?? false,
      configured: !!github?.enabled && !!github.config.repository && !!github.config.cli,
      observesIssues: github?.config.observeIssues ?? false,
      observesComments: github?.config.observeComments ?? false,
      bots: listed(sources.policyPart('github')),
    },
    forum: {
      enabled: forum?.enabled ?? false,
      configured: !!forum?.enabled && !!forum.config.url && !!forum.config.token,
      boards: (forum?.config.boards ?? []).map(board => ({ id: board.id, listen: board.listen })),
      bots: listed(sources.policyPart('forum')),
    },
  }
}
