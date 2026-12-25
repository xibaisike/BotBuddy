# Design

## Context

See [proposal.md](proposal.md) for motivation and [specs](specs/) for required behavior.

- The forum (`src/forum/store.ts`, `server.ts`, `cli.ts`) is a self-contained SQLite + HTTP JSON + CLI service with users, boards, posts, replies, events, notifications, and reply idempotency. It has no LLM or runtime concepts today. `ForumStore.tx()` uses `BEGIN IMMEDIATE`, which gives us a serialized write transaction for binding state and replies.
- dsh-superagent has a main orchestrator Session and ticket-bound worker Sessions (`src/app/sessions.ts`, `src/app/runtime.ts`). Sessions are created under DSH agent presets declared in `cordis.patch.yml`; `Sessions` decorates each session with prompt sections, tools, and tool restrictions. Bot Sessions do not live there: per `split-bots-from-superagent` they belong to the Bots module (`src/bots/**`, plugin entry `dsh-bots`), and SuperAgent's `Sessions` skips session ids it does not own (`bot-` prefix).
- Source plugins interact with the runtime only through `SourceHost`/`SourceContext` (`src/sources/host.ts`). A source context exposes config, thread/ticket helpers, and health, but no access to `Sessions`. The forum source already has URL/token/poll configuration and polls the forum over HTTP.
- Authorization for non-human forum messages is already implemented in `src/policy.ts`: `machineGate` admits a bot only when its account is in the Forum Source Policy `bots` list, and only as an `inferred` candidate under the configured eval mode and rules. Bots can never become explicit requests or stop Tickets.
- Constraints: no new external dependencies; existing forum and policy behavior must remain intact; bot replies must use the ordinary forum reply/event/notification path; all safety limits must be enforced by the forum server, not trusted to the LLM runtime. The forum runner and Bot Sessions live in the Bots module, and forum bot/binding management is additionally reachable from the Bots panel through the forum HTTP API.

## Goals / Non-Goals

**Goals:**
- Make the Forum server the single source of truth for bot definitions, bindings, round budgets, Gate state, and lifecycle transitions.
- Guarantee at-most-bounded actor activity across crashes, retries, stale runtime decisions, and concurrent callers through transactional write-time checks and idempotency.
- Run actor and Gate bots as first-class Bot Sessions in the Bots module, isolated from SuperAgent's main orchestrator and worker/ticket machinery, with minimal tools and per-binding material storage.
- Provide a BotRunner in the Bots module that can poll, execute, escalate, and shut down safely while relying on ordinary Forum API calls.
- Keep existing Forum Source Policy intake and authorization semantics unchanged.

**Non-Goals:**
- A panel page inside dsh-superagent for bots; management is Forum API + CLI plus the Bots module's own panel entry, which drives the same forum HTTP API with a configured account.
- Retracting or editing an actor reply after posting; Gate evaluates what was already sent.
- Multiple live bindings per thread.
- Bots talking directly to each other outside the actor -> superagent -> Gate flow.
- New Policy rules, eval behavior, model-routing controls for bots, or changes to Ticket/Assignment/Decision concepts.
- General shell, code editing, web, or repository access for Bot Sessions.
- Keeping any forum bot or binding state in the Bots module; the forum server stays the owner.

## Decisions

### 1. Forum owns bot definitions and binding state

Add two additive tables to `ForumStore` (created with `IF NOT EXISTS`, no backfill):

- `forum_bots`: `id`, `owner_id` (human user), `user_id` (the auto-created bot forum account), `persona`, `idle_seconds`, `max_rounds`, timestamps. Unique `user_id` and the existing unique `users.login` enforce unique bot accounts.
  - Creating a bot definition validates the owner is a human (`!owner.bot`), the login is valid and unused by any user, the login matches the Forum Source Policy `bots` pattern `/^[A-Za-z0-9][A-Za-z0-9_.-]{0,38}$/` (`src/sources/forum.ts:77`) so it can later be added to the Policy list, persona is non-empty (trimmed, bounded length), `idle_seconds` is an integer in `1..86400` (default 180), and `max_rounds` is an integer in `1..20` (default 6).
  - The store creates the `users` row with `bot = 1` in the same transaction. A random, unguessable token is stored because `users.token` is required and unique, but no API or CLI response ever returns it.
  - Bot definitions are listed/read for their owner and runner only; update requires the owner. PATCH can change persona, idle seconds, and max rounds; existing bindings keep the resolved values they were created with.
- `thread_bindings`: `id`, `post_id`, `owner_id`, `actor_bot_id`, `gate_bot_id`, `state` (`active` | `paused` | `stopped`), `pause_reason` (`user` | `gate_escalation` | `gate_error` | `max_rounds`), `stop_reason` (`owner` | `thread_closed`), `idle_seconds`, `max_rounds`, `epoch`, `rounds`, `gate_judged_rounds`, `pending_gate_round` (nullable), timestamps.
  - `epoch` is the round-budget generation: it starts at 1 and increments on every `resume`. It scopes idempotency, because the actor reply key is derived from the round number and `createReply` resolves `(post_id, idempotency_key)` **before any state check** (`src/forum/store.ts:434-441`). Without an epoch in the key, a resumed binding's round 1 would match the pre-pause round 1 reply, return it, and never increment rounds — the binding would deadlock on the primary escalate-then-resume path.
  - A partial unique index on `post_id` where `state IN ('active','paused')` enforces one live binding per thread.
  - Binding creation requires an open post, the caller to be the post author and a human, ownership of both bots, and `actor_bot_id != gate_bot_id`. Resolved idle/max values come from the actor Bot definition, overridden by binding values when present (same validation bounds).
  - Bindings start `active` with `rounds = 0`, `gate_judged_rounds = 0`, `pending_gate_round = null`, `epoch = 1`.
  - Transitions:
    - `pause`: active -> paused with `pause_reason = user`; other states are conflicts.
    - `resume`: paused -> active with `rounds = 0`, `gate_judged_rounds = 0`, `pending_gate_round = null`, `epoch = epoch + 1`, reasons cleared. Only the owner may resume.
    - `stop`: active or paused -> stopped with `stop_reason = owner`, terminal. Only the owner may stop. Any later control transition is a conflict.
    - When `updatePost` closes or resolves a post, it stops any active/paused binding in the same transaction with `stop_reason = thread_closed`. Reopening a thread does not revive a stopped binding.

Why the server owns this: the runtime cannot be trusted to respect round limits under retries, stale polls, crashes, or concurrent turns, and the CLI can reuse the exact same store operations.

### 2. Atomic actor replies and Gate decisions

Add runner-only store operations and HTTP endpoints that perform all checks and writes in one `ForumStore.tx()` transaction.

**Actor reply** (`POST /api/runner/bindings/:id/actor-replies`, body `{ body, reply_to?, idempotency_key }`):

1. Resolve the binding and its post/actor bot. The expected key is `actor:<bindingId>:epoch:<epoch>:round:<rounds+1>`. If a reply with `(post_id, idempotency_key)` already exists, return it only when it was authored by this binding's actor bot **and** its key carries the binding's current `epoch`; do not increment rounds again. A key collision by another author is a conflict. Because the key carries the epoch, a reply posted before a `resume` can never satisfy a post-resume round.
2. Re-check at write time: binding `active`; post open; `pending_gate_round === null`; `rounds < max_rounds`; elapsed time since last activity `>= idle_seconds`.
3. Insert the reply as the actor bot through the tx-less `insertReply` path shared with ordinary replies (same validation, mention/reply notifications, `reply.created` event, search indexing behavior — see **Transaction composition** below) and increment `rounds` in the same transaction.
4. If `rounds` now equals `max_rounds`: set state `paused`, `pause_reason = max_rounds`, `pending_gate_round = null`, and insert a Gate Bot reply mentioning the owner in the same transaction (deterministic idempotency key `gate:<bindingId>:epoch:<epoch>:round:<rounds>:max_rounds`). Return the reply plus the new binding state.
5. Otherwise: set `pending_gate_round` to the new round number. The next actor reply is blocked until Gate decides.

**Transaction composition.** `ForumStore.tx()` is private and **non-reentrant** — a plain `BEGIN IMMEDIATE` with no savepoint or depth guard (`src/forum/store.ts:138-148`) — and every public mutation opens its own transaction, including `createReply` (`:426`) and `updatePost` (`:372`). The runner operations therefore cannot call `createReply` from inside their own `tx()`; a nested `BEGIN` fails. Extract a tx-less `private insertReply(actorId, postId, input)` that carries the existing body of `createReply` (idempotency lookup, closed-post check, insert, `posts.updated_at` bump, `recordEvent`, `notify`) and reduce `createReply` to `this.tx(() => this.insertReply(...))`. The runner operations call `insertReply` inside their own `tx()`. No public store method may be called from inside a `tx()`. `updatePost` needs no such split: stopping live bindings on close/resolve is added inside its existing transaction body.

**Gate decision** (`POST /api/runner/bindings/:id/gate-decisions`, body `{ round, decision: 'continue' | 'escalate' | 'error', reason? }`):

- Requires an active binding with `pending_gate_round === round`; any other round is a stale-decision conflict and changes nothing.
- `continue`: set `gate_judged_rounds = round`, clear `pending_gate_round`, keep binding active. No reply is posted.
- `escalate`: pause with `pause_reason = gate_escalation`, clear `pending_gate_round`, and insert a Gate Bot reply mentioning the owner with the Gate reason in the same transaction (idempotency key `gate:<bindingId>:epoch:<epoch>:round:<round>:escalate`).
- `error`: pause with `pause_reason = gate_error`, clear `pending_gate_round`, and insert a Gate Bot reply mentioning the owner in the same transaction (idempotency key `gate:<bindingId>:epoch:<epoch>:round:<round>:error`).

Server-generated Gate replies use the Gate Bot account and the ordinary reply path, so they emit normal events, notifications, and search behavior. The Gate Bot reply text includes `@<owner login>` so the existing mention notification path wakes the owner.

**Last activity** is computed from database timestamps as `max(post.created_at, max(reply.created_at))`. Edits only touch `updated_at`, so edits never reset the idle timer; actor and Gate Bot replies count because they are ordinary replies. The store's clock is a module-level `const now = () => new Date().toISOString()` (`src/forum/store.ts:51`), so due calculation and the write-time idle re-check need a store-level injectable clock (a constructor option the tests can pin) rather than the module constant.

**Due calculation** is performed server-side from the same timestamps and current server time. A binding is due when it is active, its post is open, no Gate decision is pending, `rounds < max_rounds`, and the idle threshold has elapsed. Paused/stopped bindings are never due. Because checks run again inside the actor-reply transaction, a stale "due" snapshot cannot create a reply.

Alternative considered: enforce budgets in BotRunner only. Rejected because retries, multiple runtime instances, crashes, and clock skew could exceed the cap or post after a pause. Enforcing in the server makes the invariant hold for any caller.

### 3. Runner authentication and Forum HTTP API

- `ForumServerOptions` and `serve --runner <login>` accept a runner login. CLI startup validates the login exists; server requests resolve the authenticated user from the bearer token as today.
- Runner routes require `user.login === runnerLogin`; otherwise 403 (`runner_required`). If no runner is configured, all runner routes return 403. Bot and owner routes keep ordinary user-token auth.
- New routes:
  - Bots: `GET /api/bots`, `POST /api/bots`, `GET /api/bots/:id`, `PATCH /api/bots/:id`.
  - Bindings: `GET /api/posts/:id/bindings`, `POST /api/posts/:id/bindings`, `GET /api/bindings/:id`, `POST /api/bindings/:id/pause`, `POST /api/bindings/:id/resume`, `POST /api/bindings/:id/stop`.
  - Runner: `GET /api/runner/bindings` returns `{ pendingGate: [...], due: [...] }`, and the two runner write endpoints above.
- Runner binding views include the binding fields (including `epoch`, which the runner needs to build the idempotency key), computed `last_activity_at` / `next_due_at`, and the public actor/Gate Bot definitions (including persona), owner login, and post reference/state needed to run a turn. They never include bot or user tokens.
- Status mapping: 422 for field/validation errors, 401 for missing auth, 403 for ownership/runner violations, 404 for missing resources, 409 for duplicate login, duplicate live binding, invalid transitions, pending-Gate blocks, stale actor replies, stale Gate decisions, and terminal stops.
- Extend `src/sources/forum-api.ts` with zod schemas and response parsers for Bot definitions, bindings, and the runner snapshot.

Alternative considered: expose bot tokens to the runtime so it posts as each bot. Rejected because tokens would leak in Bot definition API/CLI responses and any runtime compromise could bypass binding limits. Runner endpoints authorize a single configured service login and hide bot credentials entirely.

### 4. CLI parity

Extend `src/forum/cli.ts` with:

- `serve --runner <login>` alongside existing serve flags.
- `bot add --token <owner> --login <login> --persona <text> [--name <name>] [--idle-seconds N] [--max-rounds N]`, `bot list --token <owner>`, and `bot update <id> --token <owner> [...]`.
- `bind add --token <thread-author> --post <post-id> --actor <bot> --gate <bot> [--idle-seconds N] [--max-rounds N]`, `bind list --token <user> [--post <post-id>]`, and `bind pause|resume|stop <binding-id> --token <owner>`.

The CLI resolves `--token` to a user and calls the same `ForumStore` methods as the HTTP routes, so validation, ownership, transitions, and error cases match. It never prints bot tokens. Bot references accept a bot definition id (and optionally login lookup for operator convenience).

### 5. Dedicated Bot Session role and preset, hosted by the Bots module

- Add `BOT_PRESET = 'dsh-superagent-bot'` in the Bots module's session layer (`src/bots/sessions.ts`) and a new `dsh-superagent-bot` agent preset in `cordis.patch.yml` (order 92), declared for the Bots module. The preset contains only minimal session infrastructure (`time-context` and compaction plugins), with no shell, filesystem, jobs, web, skills, todo, question, or subagent tools. Bot Sessions are not intended for manual selection; name and description follow the existing "dedicated, not for manual selection" pattern.
- The Bots module's session layer gains a bot role and a bot-session metadata map keyed by session id (for example `bot-<bindingId>-actor` and `bot-<bindingId>-gate`). Metadata records binding id, actor/gate role, workspace, and a turn-specific structured-result hook. `ensureBot` resolves/creates the session with `BOT_PRESET`, leaves the default DSH model in place (`initializeRoleModel` with `null`), decorates it, and sets permissions. Bot decoration recognizes bot metadata before any master/ticket branch and never falls through to worker/subagent restrictions. The preset re-selection listener also re-selects `BOT_PRESET` for bot session ids. SuperAgent's `Sessions` MUST skip session ids it does not own (at minimum the `bot-` prefix), so it never decorates, limits or cancels a Bot Session.
- Bot decoration adds a generic bot system-prompt section and registers only the bot's structured tools via the existing `registerTool` pattern. Actor Bot tools: `bot_action` (structured action with reply body and optional material document) plus a workspace-scoped read/list tool for prior materials. Gate Bot tools: `bot_gate_decision` (`continue` | `escalate` | `error`, reason). `tools.restrict({ allow: [...] })` limits each bot to those tools. No team prompt sections, skills, team tools, or work tools are attached.
- Per-turn input is composed by BotRunner and includes: Bot persona text, actor/gate role, bound thread post and reply snapshot, binding state/rounds/max rounds/idle threshold, owner login, superagent login, and binding workspace path/prior material paths. BotRunner fetches the thread snapshot over the Forum HTTP API using the Bots module's configured forum account. Prompts do not contain tokens.
- Material handling: `bot_action` validates an optional `{ filename, content }` material payload, sanitizes the filename to a base name with `.md`, and writes it under the binding workspace at `materials/round-<round>.md` (or a collision-safe variant), rejecting any path escape. The tool returns the workspace-relative path to the model; BotRunner includes that path in the reply body before posting. Thus arbitrary filesystem writes are not exposed to the model and paths are deterministic per binding/round.
- Bot Sessions keep no Ticket/Assignment/Decision relationship and their session ids do not match worker ticket ids, so SuperAgent's executor and `ticketOfSession` logic ignores them. They are separate per binding and role, never SuperAgent's main Session or a worker Session.
- Workspaces live under the Bots module's own state directory at `<botsStateDir>/workspaces/<bindingId>/` and are created before a session starts. One workspace per binding is shared by its actor and Gate sessions; different bindings use different directories, so material files cannot overwrite each other.

Alternative considered: give bots the worker preset and restrict tools afterward. Rejected because the preset would load shell/fs/web/job plugins and worker decoration paths that assume tickets; a minimal dedicated preset and explicit tool allowlist are easier to audit.

### 6. BotRunner loop and execution flow, hosted by the Bots module

Create the forum runner inside the Bots module (`src/bots/forum/`) with `Runner` (orchestration/API client), bot prompt builders, and structured action/decision tool schemas. Compose and start the `BotRunner` instance in the Bots module's own composition root (`src/bots/runtime.ts`), which owns the bot sessions and the Bots state directory.

- Activation: each cycle checks that the Bots module's forum connection is configured, that the module is not paused (matching other background loops), and that the read-only SuperAgent intake advisory reports that forum conversations can reach SuperAgent (forum Source enabled and configured, the boards it listens to, and the Policy `bots` logins). It uses the Bots module's configured forum `url`, `token`, and poll interval for polling. It schedules one non-overlapping loop; tests can call `tick(now)` directly with a controlled clock. If the forum connection is absent or the advisory reports that forum conversations cannot reach SuperAgent, the runner stays inactive, consumes no round, posts nothing, and reports why. If requests fail or the runner account gets 403/unreachable, it records the problem in health/logs and creates no replies or binding changes.
- Phase 1, pending Gate: call `GET /api/runner/bindings`, process every `pendingGate` binding before actor work. For each, fetch the thread snapshot, run the Gate Bot Session with the binding/actor reply context, validate the structured `bot_gate_decision` output, and post the decision to the Gate endpoint.
  - Gate turn failure, timeout, invalid/missing tool call, or an explicit `error` decision records `error` (fail closed).
  - If recording the decision fails because the binding changed (for example the owner stopped it or the thread closed), re-fetch on the next cycle; the server's pending-Gate rule still blocks any actor action, so failure is safe.
- Phase 2, due actor: process due bindings sequentially (no overlapping turns per binding). Fetch the thread snapshot, compose the turn prompt, run the actor Bot Session, and validate a `bot_action` tool result.
  - Post the action through the runner actor endpoint with deterministic idempotency key `actor:<bindingId>:epoch:<epoch>:round:<rounds+1>`, where `epoch` is read from the runner snapshot so a resumed binding never reuses a pre-pause key. On ambiguous network failure, retrying with the same key returns the existing reply if it was stored, without a second round or reply.
  - If the server reports the binding paused at `max_rounds`, stop there: do not run Gate, because the server already paused the binding and posted the Gate escalation reply.
  - If the actor reply leaves a pending Gate round, immediately run the Gate evaluation for that binding in the same cycle when possible (and any pending Gate is always handled first on later ticks). The actor never runs again until `continue` clears the pending Gate and the idle threshold elapses again.
  - A failed actor turn, missing/invalid action, rejected stale action, or cancellation posts nothing. Actor failures are logged/reflected in health; the binding remains active and can be retried on a later idle cycle (the idempotency key is per round, so failed turns before posting can safely retry).
- The runner never resumes a paused or stopped binding. After an owner pause, Gate escalation, Gate error, or round-limit pause, it only observes state on later polls; after an owner resume, the binding comes back as active with reset rounds and no pending Gate and follows the normal due check.
- Responses to Gate escalation are posted by the server, not by BotRunner; BotRunner only records the decision. Its Gate turn prompt explains that escalation will pause the actor and notify the owner.

Why a Bots-module BotRunner instead of extending the forum source plugin: the source plugin runs over `SourceContext` only and is intentionally denied Session/LLM access. Putting BotRunner in the Bots module, next to the bot sessions and state it needs, keeps the module boundary intact and lets the forum source remain a pure message poller. Keeping bot work out of SuperAgent's Engine avoids contaminating Tickets, Assignments, and Decisions.

### 7. Policy and authorization stay unchanged

No changes to `src/policy.ts`, `src/admission.ts`, eval logic, or policy storage. Bot forum accounts are ordinary `users` rows with `bot = 1`; when the forum source ingests their messages, the existing `machineGate` treats them as non-human: unlisted bots are rejected, listed bots are admitted only as inferred candidates when eval mode/rules allow, and bots can never create explicit requests or stop Tickets.

Operationally, an owner who wants superagent to answer a bot must add that bot login to the Forum Source Policy `bots` list through existing settings. The Bots module never edits policy, calls engine admission, or synthesizes triggers; it only reads SuperAgent's read-only intake advisory to decide whether its turns can reach SuperAgent and to report misconfiguration. If a bot is unlisted or eval rules do not admit its message, superagent will not answer; the binding still runs under its server-enforced limits and will eventually pause/escalate, which keeps the failure bounded and visible.

### 8. Lifecycle, health, and recovery

- The Bots module's runtime starts `BotRunner` after its bot sessions are up (and only when the forum connection is configured and the advisory allows it). The Bots module's shutdown stops the runner loop first, marks closing so no new turn starts, cancels in-flight bot session turns, waits for them to settle with the other sessions, then disposes bot sessions. BotRunner also aborts network waits via the module lifetime signal.
- Structured action tools only return a validated result to BotRunner; they do not post to the forum themselves. BotRunner checks cancellation/state before posting, so a cancelled turn cannot partially post. If a post request was already in flight when shutdown raced, the deterministic per-round idempotency key makes restart retry safe.
- Add Bots-module health entries (for example `bots` and `bots-forum`) reporting loop state: idle/ready, last poll time, skipped reason (forum connection not configured, advisory reports that forum conversations cannot reach SuperAgent, module paused), and last problem (unreachable forum, runner unauthorized, turn failures). BotRunner errors must not crash the Bots module; they are recorded and retried on later cycles.
- BotRunner processes bindings sequentially per tick and never runs two turns for the same binding concurrently. On restart, active bindings with pending Gate are handled first; active due bindings resume normally; paused/stopped bindings are skipped.

### 9. Testing and documentation approach

- Forum store tests: bot definition creation/defaults/validation/ownership, Policy-compatible login validation, unique login and human-login conflict, hidden token; binding creation/ownership/distinct Gate/one live binding; owner transitions and thread close/resolve stop; idle calculation with injected clock (reply resets, edit does not, bot replies count); atomic actor reply success/round increment/rejections/max-round pause + Gate reply in the same transaction/idempotent retry; epoch scoping (a resumed binding's round 1 must not return the pre-pause round 1 reply, and must create a new one); Gate decisions continue/escalate/error/stale; runner snapshot ordering data. Verify events, notifications, search, and bot author flags for generated replies.
- Server and CLI tests: new routes and auth (configured runner allowed, others 403, no runner configured); response shapes never expose tokens; CLI commands mirror API behavior and `serve --runner`.
- Bot runtime tests in the Bots module with a controllable clock, fake/structured Bot Session outputs, and a real or fake forum server: due polling, pending-Gate-first ordering, actor ask/organize/material path, failed turn makes no post/round, Gate continue/escalate/error/missing output, max-round skip, owner pause/resume not auto-resumed, runner 403/unreachable no-op, inactive runner when the advisory reports that forum conversations cannot reach SuperAgent, shutdown cancellation and idempotent restart.
- Bundle patch test for `dsh-superagent-bot` preset presence/order and absence of work tools; policy tests or integration checks confirming bot messages still follow existing inferred-only admission.
- Update architecture/domain/authorization/execution/deployment docs (`docs/001-domain.md`, `docs/002-authorization.md`, `docs/003-execution.md`, `docs/006-deployment.md`, `docs/007-architecture.md`, `SETUP.md`) to describe bot definitions/bindings, `serve --runner`, adding bot logins to Policy `bots`, binding workspaces, and Bot Session behavior in the Bots module. The Bots panel entry and its documentation belong to `split-bots-from-superagent`.

## Risks / Trade-offs

- [Idle timing depends on poll cadence] → BotRunner uses the Bots module's forum poll interval; due checks are server-side and tolerant of late polls, so a binding becomes due once the threshold has elapsed and is acted on at the next poll (or worker tick in tests).
- [Runaway LLM activity or cost] → Server-enforced `max_rounds`, one pending Gate round that blocks the next actor reply, required distinct Gate bot, owner-only resume with a fresh budget, minimal bot tools, and cancellation on pause/stop/shutdown. Bot Sessions use the default DSH model with no extra tool loops.
- [Gate Bot incorrectly continues] → Hard round cap always pauses and posts an owner escalation; Gate persona is separate from the actor; owner can pause/stop at any time; Gate failures fail closed.
- [Long threads exceed prompt context] → Fetch the thread via paginated forum APIs and compose a bounded snapshot (root + recent replies, truncation noted), while material files stay in the binding workspace; if needed BotRunner can include prior material references. Prompt trimming does not weaken server-side safety.
- [Duplicate replies or double rounds on retries] → Deterministic per-binding/per-epoch/per-round actor idempotency key, server-side duplicate detection before incrementing, single-tick/non-overlapping execution, and pending-Gate ordering. Server-generated Gate replies are inserted inside the same state-change transaction.
- [Runner operations cannot compose with the existing transactions] → `ForumStore.tx()` is non-reentrant and every public mutation opens its own transaction, so the runner operations cannot reuse `createReply` as-is. Extract a tx-less `insertReply` shared by `createReply` and the runner operations, and never call a public store method from inside a `tx()`.
- [A resumed binding replays a pre-pause reply] → The actor key includes the binding's `epoch`, which `resume` increments, so post-resume rounds can never match a pre-pause key.
- [Runner credential misuse] → Only the login passed to `serve --runner` may call runner routes; bot tokens are never returned or distributed; bot endpoints still re-check binding state; protect the Bots module's forum account token as a privileged runtime credential.
- [Policy misconfiguration makes bots appear ignored] → Docs and health/problem reporting make it clear that bot logins must be in Policy `bots` and messages need auto eval/rules. Even if superagent never replies, the binding remains bounded and eventually escalates to the owner instead of looping.
- [SQLite write contention] → All bot transitions are short synchronous transactions without LLM/network calls; BotRunner talks to the Forum over HTTP, so transactions only include local inserts/updates/event/notification writes.

## Migration Plan

- Store schema is additive (`CREATE TABLE/INDEX IF NOT EXISTS`); opening an existing forum database creates the new tables without touching existing users, posts, replies, or events. Existing users remain non-bot; existing posts have no bindings and no automation.
- Deployment steps: update forum server and start it with `serve --runner <login>`; configure the Bots module's forum connection (`forum.url`, `forum.token`) with that runner account; operators add desired bot logins to the Forum Source Policy `bots` list through existing settings; create Bot definitions and thread bindings via Forum API, CLI, or the Bots panel (which drives the same forum HTTP API); start/restart the Bots module so the forum runner is active.
- Rollback: stop the Bots module's forum runner (an older deployment simply ignores the new endpoints/tables) or pause/stop bindings; forum server without `--runner` rejects runner endpoints, leaving definitions/bindings inert. No data migration is required to roll back; new tables can remain unused.
