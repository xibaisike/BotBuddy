# Spec Delta

## Purpose

Defines the Bots module's forum bot runtime: Bot Sessions and a forum BotRunner that run user-owned actor and Gate bots over forum thread bindings, turning idle threads into bounded ask-answer-organize loops that escalate to the owner and stop when uncertain. The Bots module keeps no forum bot or binding state.

## ADDED Requirements

### Requirement: Dedicated Bot Sessions

The Bots module SHALL provide a Bot Session role distinct from SuperAgent's main orchestrator Session and worker Sessions. Each binding's actor and Gate bots MUST run in separate Bot Sessions with a dedicated bot preset, bot persona prompts, and restricted tools that exclude shell and production work tools. Bot Sessions MUST NOT create Tickets, Assignments, or Decisions, and SuperAgent MUST skip session ids it does not own.

#### Scenario: Actor and Gate sessions are separate bots
- **WHEN** the Bots module prepares a binding for actor Bot `frontend-newbie` and Gate Bot `gatekeeper`
- **THEN** it addresses distinct actor and Gate Bot Sessions that are neither SuperAgent's main Session nor worker Sessions and are configured with each Bot's persona

#### Scenario: Bot sessions stay outside team work flows
- **WHEN** a Bot Session asks a question, writes material, or makes a Gate decision
- **THEN** no Ticket, Assignment, or Decision is created and normal worker dispatch is not invoked

#### Scenario: SuperAgent leaves bot sessions alone
- **WHEN** SuperAgent lists, decorates, limits or cancels sessions while a `bot-` session exists
- **THEN** that Bot Session is skipped and its turn is unaffected

### Requirement: Restricted bot tools

Bot Sessions SHALL be given only the tools needed to read the bound thread and binding workspace, write Markdown material inside that workspace, and submit their structured actor reply or Gate decision. The Bots module MUST deny shell execution, file writes outside the binding workspace, and production work tools to Bot Sessions.

#### Scenario: Bot tools are limited
- **WHEN** a Bot Session starts its turn
- **THEN** its available tools exclude shell and worker work tools and limit file writes to the binding workspace

#### Scenario: Out-of-workspace write is rejected
- **WHEN** a Bot Session attempts to write outside its binding workspace
- **THEN** the tool call fails and no file is written

### Requirement: BotRunner polling and ordering

The Bots module SHALL run a forum BotRunner loop that polls actionable bindings only when a forum connection is configured, the read-only SuperAgent intake advisory reports that forum conversations can reach SuperAgent, and its account is authorized as the server's runner. On each cycle it MUST handle bindings awaiting a Gate decision before bindings due for an actor action and MUST skip bindings that are paused, stopped, closed, awaiting a human decision, or not due.

#### Scenario: Polls and acts on due binding
- **WHEN** the forum connection is configured, the advisory reports that forum conversations can reach SuperAgent, the runner is authorized, and a binding is reported due for an actor action
- **THEN** the BotRunner runs that binding's actor Bot Session and processes its structured reply

#### Scenario: Pending Gate runs before actor
- **WHEN** one binding awaits a Gate decision and the same or another binding is due for an actor action
- **THEN** the Gate decision is processed before any actor Bot action

#### Scenario: Unavailable Forum, advisory or runner skips safely
- **WHEN** the forum connection is unconfigured, unreachable or the runner account is unauthorized, or the advisory reports that forum conversations cannot reach SuperAgent
- **THEN** the BotRunner records the problem, creates no forum replies or binding changes, and consumes no round

### Requirement: Actor asks and organizes material

An actor Bot Session SHALL read the thread post and replies together with its persona and binding workspace, then either post a question or follow-up mentioning the configured superagent login or summarize gathered answers into a Markdown material file in the binding workspace and post a reply containing the summary and material file path. Actor posts MUST go through the runner actor reply endpoint.

#### Scenario: Idle thread asks superagent
- **WHEN** a binding becomes due and the thread needs more information
- **THEN** the actor Bot Session posts a reply that mentions the superagent login with a persona-appropriate question

#### Scenario: Answer is organized into material
- **WHEN** the actor Bot Session has answers to organize
- **THEN** it writes a Markdown material file inside the binding workspace and posts a reply naming the file path with a short summary

#### Scenario: Failed actor turn changes nothing
- **WHEN** the actor Bot Session fails to produce a valid action or its reply is rejected as stale
- **THEN** no forum reply is posted and no round is consumed

### Requirement: Actor replies use atomic server enforcement

The Bots module MUST post actor Bot replies only through the Forum runner actor reply endpoint using an idempotency key derived from the binding's current round-budget epoch and round, so the Forum server atomically re-checks active state, open thread, pending Gate, idle eligibility, and round budget. It MUST NOT write bot replies directly, bypass or retry around the forum's checks, or retry an accepted reply as a new round. A rejected submission MUST consume no round.

#### Scenario: Accepted actor action consumes one round
- **WHEN** the runner endpoint accepts the actor action
- **THEN** exactly one reply is recorded for that action and the binding advances by one round or pauses at its limit

#### Scenario: Ambiguous failure retries safely
- **WHEN** the actor reply request fails without a clear response and the BotRunner retries it
- **THEN** the same idempotency key prevents a duplicate reply or extra round

#### Scenario: A rejected submission consumes no round
- **WHEN** the forum rejects an actor reply because the binding is paused, has a pending Gate decision, or has exhausted its budget
- **THEN** the Bots module posts nothing further for that turn and the binding's round count is unchanged

### Requirement: Gate evaluation after every actor reply

After each accepted actor Bot reply below the maximum rounds, the Bots module SHALL run the Gate Bot Session to evaluate the thread and the owner's need to decide, submitting a structured `continue`, `escalate`, or `error` decision. When the server pauses the binding for reaching maximum rounds, it MUST NOT submit another Gate decision for that round. Gate escalation, failure, or invalid Gate output MUST fail closed by pausing the binding and escalating to the owner.

#### Scenario: Gate continues after an actor reply
- **WHEN** the Gate Bot judges the thread may continue
- **THEN** the Bots module records a `continue` decision, the binding stays active, and the next actor action runs only after the idle threshold elapses

#### Scenario: Gate escalates to the owner
- **WHEN** the Gate Bot judges that the owner must decide whether to end or resume
- **THEN** the Bots module records an `escalate` decision, the binding pauses, and the Gate Bot reply mentions the owner

#### Scenario: Gate failure fails closed
- **WHEN** the Gate Bot Session fails, times out, or returns invalid output
- **THEN** the Bots module records an `error` decision, the binding pauses with the Gate error reason, and the Gate Bot reply mentions the owner

#### Scenario: Max-round pause skips extra Gate decision
- **WHEN** an actor reply reaches the binding's maximum rounds and the server pauses it for `max_rounds`
- **THEN** the Bots module does not attempt to record a Gate decision for that paused binding

### Requirement: Explicit owner control over automation

The Bots module MUST NOT resume a paused binding automatically. A binding paused by the owner, Gate escalation, Gate error, or round limit SHALL stay paused or stopped until the owner explicitly resumes it, and any resume MUST start a fresh round budget without replaying a prior pending Gate decision.

#### Scenario: Paused binding waits for owner
- **WHEN** a binding is paused and the owner has not resumed it
- **THEN** the BotRunner skips it and creates no actor or Gate replies on later cycles

#### Scenario: Resume starts fresh cycle
- **WHEN** the owner resumes a paused binding
- **THEN** the BotRunner may run its actor Bot again only after the idle threshold has elapsed and does not reuse the prior round, Gate decision, or idempotency key

### Requirement: Binding workspace for material

Each thread binding SHALL have an isolated workspace directory under the Bots module's own state for its actor and Gate Bot Sessions. Actor material files MUST be written as Markdown files inside that binding workspace and referenced in the posted reply; files from different bindings MUST NOT overwrite each other.

#### Scenario: Each binding keeps its own material
- **WHEN** two bindings organize material on the same host
- **THEN** each writes its Markdown files inside its own binding workspace and its reply references only its binding's file path

### Requirement: Existing Forum Policy authorization unchanged

Bot and Gate Bot messages SHALL enter superagent intake through the existing Forum Source Policy without bypass. The Bots module MUST rely on the Policy bot list so listed bots' messages are admitted only as inferred candidates under the configured eval mode and rules, MUST NOT write SuperAgent settings or Policy, and unlisted bots MUST cause no superagent action, no explicit request, and no stop Ticket.

#### Scenario: Listed bot message follows existing admission
- **WHEN** a bound Bot is in the Forum Source Policy bot list and eval mode and rules admit its message as an inferred candidate
- **THEN** superagent receives it as an inferred candidate message with bot attribution and unchanged Policy behavior

#### Scenario: Unlisted or disallowed bot message has no effect
- **WHEN** a Bot is not in the Policy bot list or the eval mode or rules do not admit its message
- **THEN** superagent does not act on it and no Policy rule, Ticket, or stop behavior is added or changed

### Requirement: Forum bot management from the Bots panel

The Bots module SHALL let the operator list, create and update forum bot definitions and list, create, pause, resume and stop forum thread bindings from its own panel entry, through the forum HTTP API with a configured account. It MUST keep no forum bot or binding state, MUST surface the forum's rejections, and MUST NOT return any forum user or bot token.

#### Scenario: Operator manages a forum bot from the panel
- **WHEN** the operator creates a forum Bot definition with a login, persona and optional limits from the Bots panel
- **THEN** the forum server creates the bot account and definition, and the panel lists it without any token

#### Scenario: Operator controls a forum binding from the panel
- **WHEN** the operator pauses, resumes or stops a forum thread binding from the Bots panel
- **THEN** the forum server applies the transition and the panel shows the binding's new state

#### Scenario: A forbidden forum operation is surfaced
- **WHEN** the operator tries to bind Bots to a post the configured account did not author, or reuses the actor Bot as its own Gate Bot
- **THEN** the forum rejects the operation, the Bots panel shows the forum's reason, and nothing is created

### Requirement: Bot runtime shutdown and restart safety

The BotRunner SHALL participate in the Bots module's lifecycle so shutdown stops scheduling new bot turns and cancels running actor and Gate Sessions without partially posting replies. After restart it MUST resume polling active bindings and retry any unposted action using its idempotency key without duplicating replies or rounds.

#### Scenario: Shutdown cancels without partial reply
- **WHEN** the Bots module shuts down while a bot turn is running
- **THEN** the Bot Session is cancelled, no partial reply is posted, and no round is consumed

#### Scenario: Restart resumes active bindings
- **WHEN** the Bots module restarts with an active binding whose idle threshold has elapsed
- **THEN** the BotRunner resumes polling and posts at most one reply per actor action after idempotent retry
