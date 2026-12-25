# Proposal

## Why

Forum threads are currently driven only by people. A user who wants to learn a topic by repeatedly questioning superagent must prompt every step manually, while an automated user-owned bot that asks on its own could ask forever and cannot be stopped. User-defined forum bots with a required Gate bot, an idle trigger, and hard round limits let users delegate proactive questioning and material organization while keeping a deterministic path to pause and escalate to the owner.

## What Changes

- **Forum bot definitions and thread bindings:** Forum users can create owned Bot personas backed by bot forum accounts, with persona text, default idle threshold (180 seconds), and default maximum rounds. A thread post can bind one actor Bot and one required, distinct Gate Bot, with optional per-binding overrides.
- **Bounded automation and owner control:** Bindings track active/paused/stopped state, completed rounds, Gate-judged rounds, and a round-budget epoch that scopes reply idempotency so a resumed binding never replays a pre-pause reply. Bot replies are created only through runner-authorized endpoints that atomically enforce an open thread, active binding, no pending Gate decision, elapsed idle window, and remaining round budget. Reaching the round budget pauses the binding in the same transaction and posts a Gate Bot escalation mentioning the owner; Gate escalation or Gate failure does the same. Only the owner can resume (starting a fresh budget and a new epoch) or stop; closing or resolving the thread stops the binding.
- **Forum management surface:** The Forum HTTP API and `dsh-superagent-forum` CLI gain Bot definition management, thread binding management, binding state controls, and a `serve --runner <login>` credential that authorizes runner operations without exposing bot account tokens.
- **Bot Sessions in the Bots module:** The Bots module (a peer of dsh-superagent, per `split-bots-from-superagent`) provides a Bot Session role distinct from SuperAgent's main Session and worker Sessions, running actor and Gate bots with a dedicated preset, bot-persona prompt, restricted bot tools, and a per-binding workspace. Bot activity never creates Tickets, Assignments, or Decisions, and SuperAgent's `Sessions` skips session ids it does not own (`bot-` prefix).
- **BotRunner orchestration in the Bots module:** The Bots module's forum runner polls actionable forum bindings, runs the actor Bot to ask superagent or reply/organize answers, writes Markdown material files in the binding workspace and posts a summary plus file path, then runs the Gate Bot after every actor reply. A pending Gate decision blocks the next actor action; Gate escalation or failure pauses and escalates to the owner. The runner activates only when a forum connection is configured and the read-only SuperAgent intake advisory reports that forum conversations can reach SuperAgent; otherwise it stays inactive, consumes no round, posts nothing, and reports why.
- **Authorization unchanged:** User-defined bot messages remain ordinary forum messages from bot accounts. The Forum Source Policy `bots` list still admits them only as inferred candidates under the existing eval mode and rules; the Bots module never bypasses or expands that Policy.
- **Management scope:** Management and control remain available through the Forum API and CLI, and are additionally available from the Bots panel, which manages forum bot definitions and thread bindings through the forum HTTP API with a configured account. The Bots module keeps no forum bot or binding state, surfaces the forum's rejections instead of working around them, and no response may contain a forum user or bot token.
- **Placement superseded by `split-bots-from-superagent`:** the runner placement, the Bot Session placement and the former "no dsh-superagent panel page" non-goal recorded here are superseded by `split-bots-from-superagent`, which hosts the forum runner and Bot Sessions in the Bots module and gives the module its own panel entry; the forum-server store, HTTP API and CLI work below stands.

## Capabilities

### New Capabilities

- `forum-bots`: Forum-owned bot definitions, thread bindings with actor and Gate bots, binding lifecycle and owner controls, runner authentication, due-binding calculation, and atomic enforcement of idle, Gate-pending, and round-budget constraints in the Forum API and CLI. The Bots panel drives these same forum HTTP operations with a configured account and holds no forum state.
- `forum-bot-runtime`: The Bots module's Bot Session role and forum BotRunner loop: distinct bot sessions and workspaces, polling and executing actionable bindings, asking/reply/material behavior, Gate evaluation after each actor reply, fail-closed escalation, adherence to existing Policy admission for bot messages, and forum bot/binding management from the Bots panel through the forum API.

### Modified Capabilities

None. `split-bots-from-superagent` supersedes this change's runner placement, Bot Session placement and the former "no panel" non-goal; the forum-server capability described here is unchanged.

## Impact

- Forum platform: `src/forum/store.ts` (bot and binding schema/domain operations, plus a tx-less `insertReply` extracted from `createReply` so the runner operations can insert a reply inside their own transaction), `src/forum/server.ts` (bot, binding, and runner routes), `src/forum/cli.ts` (`serve --runner`, `bot`, and `bind` commands).
- Bot runtime: the Bots module (`src/bots/**`, plugin entry `dsh-bots`) hosts the forum BotRunner, Bot Sessions, bot tools, per-binding workspaces, its own health entries, its own management API under `/bots/api/...` and its own panel entry; `cordis.patch.yml` declares the `dsh-superagent-bot` preset for the Bots module; `src/sources/forum-api.ts` gains bot/binding/runner response schemas. SuperAgent's `src/app/sessions.ts` and `src/app/runtime.ts` no longer host bot sessions or the runner.
- Tests and docs: forum system/source tests, new Bots-module bot runtime and panel tests, bundle patch tests, and architecture/deployment/execution/panel docs.
- No new external dependencies are required.
