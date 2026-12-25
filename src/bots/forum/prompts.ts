/** Per-turn prompts for forum persona Bot Sessions: the actor's ask/organize turn and the Gate's judgement turn. */
import type { ForumThreadSnapshot } from '../../sources/forum-read.ts'
import type { ContextMessage } from '../../sources/kind.ts'

/** Everything a forum Bot Session turn is told: its persona, the bound thread and its replies, its budget, the owner and superagent logins, and its workspace. */
export interface ForumTurnContext {
  persona: string; board: string; number: number; title: string; snapshot: ForumThreadSnapshot
  round: number; maxRounds: number; epoch: number; idleSeconds: number
  ownerLogin: string; superagentLogin: string; workspace: string; pendingBody?: string
}
/** Renders the thread as plain from/at/text lines, marking bot authors because bot messages never authorize work. */
function conversation(messages: ContextMessage[]): string {
  return messages.map(message => `${message.from}${message.bot ? ' [bot]' : ''} at ${message.at}:\n${message.text}`).join('\n\n')
}
function header(ctx: ForumTurnContext): string {
  return [
    `Persona: ${ctx.persona}`,
    `Thread: ${ctx.board} #${ctx.number} — ${ctx.title}`,
    `Round budget: round ${ctx.round} of at most ${ctx.maxRounds} (epoch ${ctx.epoch}); the next round waits ${ctx.idleSeconds}s of thread silence.`,
    `Owner login: ${ctx.ownerLogin}. Superagent login: ${ctx.superagentLogin} (mention @${ctx.superagentLogin} to ask it a question).`,
    `Your workspace: ${ctx.workspace}. Material documents live in ${ctx.workspace}/materials and are read with bot_read / bot_list.`,
    ...ctx.snapshot.truncated ? [`Older replies left out of this snapshot: ${ctx.snapshot.truncated}.`] : [],
  ].join('\n')
}
/** The actor turn prompt: ask superagent a question or organize answers into material, then submit one bot_action. */
export function actorTurnPrompt(ctx: ForumTurnContext): string {
  return `${header(ctx)}\n\nThread conversation:\n${conversation(ctx.snapshot.messages)}\n\n`
    + `Take this round as the actor. Either mention the superagent account (@${ctx.superagentLogin}) with a persona-appropriate question or follow-up, `
    + 'or summarize gathered answers into a Markdown material file in your workspace and name its path with a short summary. '
    + 'Submit exactly one bot_action with the reply to post and, when you organize material, the material filename and content. The runner posts the reply to the thread under your bot account; do not post anywhere yourself.'
}
/** The Gate turn prompt: judge the pending actor round and submit one bot_gate_decision. */
export function gateTurnPrompt(ctx: ForumTurnContext): string {
  return `${header(ctx)}\n\nThread conversation:\n${conversation(ctx.snapshot.messages)}\n\n`
    + `Pending actor round ${ctx.round} to judge:\n${ctx.pendingBody ?? ''}\n\n`
    + 'Judge this round as the Gate. Weigh whether the conversation is progressing and whether questions to superagent remain unanswered. '
    + 'Submit exactly one bot_gate_decision: continue to let the conversation go on, escalate to pause the binding and notify the owner, or error to pause it and notify the owner of a problem. Give one short reason the owner can read.'
}
