/** Per-turn prompts for GitHub persona Bot Sessions: the actor's ask/organize turn and the Gate's judgement turn. */
import type { GithubIssueSnapshot } from '../../sources/github-read.ts'
import type { ContextMessage } from '../../sources/kind.ts'

/** Everything a Bot Session turn is told: its persona, the bound issue and conversation, its budget, the owner and agent logins, and its workspace. */
export interface BotTurnContext {
  persona: string; repository: string; issue: number; title: string; snapshot: GithubIssueSnapshot
  round: number; maxRounds: number; epoch: number; ownerLogin: string; agentLogin: string; workspace: string; pendingBody?: string
}
/** Renders the issue conversation as plain from/at/text lines, marking bot authors because bot messages never authorize work. */
function conversation(messages: ContextMessage[]): string {
  return messages.map(message => `${message.from}${message.bot ? ' [bot]' : ''} at ${message.at}:\n${message.text}`).join('\n\n')
}
function header(ctx: BotTurnContext): string {
  return [
    `Persona: ${ctx.persona}`,
    `Repository: ${ctx.repository} issue #${ctx.issue} — ${ctx.title}`,
    `Round budget: round ${ctx.round} of at most ${ctx.maxRounds} (epoch ${ctx.epoch}).`,
    `Owner login: ${ctx.ownerLogin}. Agent account login: ${ctx.agentLogin}.`,
    `Your workspace: ${ctx.workspace}. Material documents live in ${ctx.workspace}/materials and are read with bot_read / bot_list.`,
  ].join('\n')
}
/** The actor turn prompt: ask the agent a question or organize answers into material, then submit one bot_action. */
export function actorTurnPrompt(ctx: BotTurnContext): string {
  return `${header(ctx)}\n\nIssue conversation:\n${conversation(ctx.snapshot.messages)}\n\n`
    + 'Take this round as the actor. Either mention the agent account with a persona-appropriate question or follow-up, or summarize gathered answers into a Markdown material file in your workspace and name its path with a short summary. '
    + 'Submit exactly one bot_action with the reply to post and, when you organize material, the material filename and content. The runner posts the reply under your GitHub App identity; do not post anywhere yourself.'
}
/** The Gate turn prompt: judge the pending actor round and submit one bot_gate_decision. */
export function gateTurnPrompt(ctx: BotTurnContext): string {
  return `${header(ctx)}\n\nIssue conversation:\n${conversation(ctx.snapshot.messages)}\n\n`
    + `Pending actor round ${ctx.round} to judge:\n${ctx.pendingBody ?? ''}\n\n`
    + 'Judge this round as the Gate. Weigh whether the conversation is progressing and whether questions to the agent remain unanswered. '
    + 'Submit exactly one bot_gate_decision: continue to let the conversation go on, escalate to pause and notify the owner, or error to pause and notify the owner of a problem. Give one short reason the owner can read.'
}