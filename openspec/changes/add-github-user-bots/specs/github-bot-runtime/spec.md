# Spec Delta

## Purpose

Adds a bot runtime, owned by the Bots module, that runs user-owned actor and Gate bot sessions over GitHub issue bindings, turning idle issues into bounded ask-answer-organize loops that post under GitHub App identities, escalate to the owner, and stop when uncertain.

## ADDED Requirements

### Requirement: Dedicated Bot Sessions

The Bots module SHALL provide a Bot Session role distinct from SuperAgent's main Session and worker Sessions. Each binding's actor and Gate bots MUST run in separate Bot Sessions with a dedicated bot preset, bot persona prompts, and restricted tools that exclude shell and production work tools. Bot Sessions MUST NOT create Tickets, Assignments, or Decisions.

#### Scenario: Actor and Gate sessions are separate bots
- **WHEN** the Bots module prepares a binding for an actor Bot and a Gate Bot
- **THEN** it addresses distinct actor and Gate Bot Sessions that are neither SuperAgent's main Session nor worker Sessions and are configured with each Bot's persona

#### Scenario: Bot sessions stay outside team work flows
- **WHEN** a Bot Session asks a question, writes material, or makes a Gate decision
- **THEN** no Ticket, Assignment, or Decision is created and normal worker dispatch is not invoked

### Requirement: Restricted bot tools

Bot Sessions SHALL be given only the tools needed to read the bound issue and binding workspace, write Markdown material inside that workspace, and submit their structured actor comment or Gate decision. The Bots module MUST deny shell execution, file writes outside the binding workspace, and production work tools to Bot Sessions.

#### Scenario: Bot tools are limited
- **WHEN** a Bot Session starts its turn
- **THEN** its available tools exclude shell and worker work tools and limit file writes to the binding workspace

#### Scenario: Out-of-workspace write is rejected
- **WHEN** a Bot Session attempts to write outside its binding workspace
- **THEN** the tool call fails and no file is written

### Requirement: BotRunner polling and ordering

The Bots module SHALL run a BotRunner loop that polls actionable issue bindings only when the read-only SuperAgent intake advisory reports that the GitHub source is enabled, configured, and observing the comments bots post. On each cycle it MUST first reconcile unconfirmed posts and owed owner escalations, then handle bindings awaiting a Gate decision before bindings due for an actor action, and MUST skip bindings that are paused, stopped, closed, awaiting a human decision, or not due.

#### Scenario: Polls and acts on due binding
- **WHEN** the intake advisory reports that the GitHub source is configured and observing comments and a binding is reported due for an actor action
- **THEN** the BotRunner runs that binding's actor Bot Session and processes its structured comment

#### Scenario: Pending Gate runs before actor
- **WHEN** one binding awaits a Gate decision and the same or another binding is due for an actor action
- **THEN** the Gate decision is processed before any actor Bot action

#### Scenario: Unavailable GitHub source skips safely
- **WHEN** the intake advisory is absent or reports that the GitHub source is disabled, unconfigured, not observing comments, or unreachable
- **THEN** the BotRunner records the problem and creates no issue comments or binding changes

#### Scenario: A bound Bot the Policy cannot admit is reported
- **WHEN** a bound Bot's login is absent from the GitHub Source Policy bot list
- **THEN** the BotRunner records the problem in its own health rather than silently spending the binding's round budget

### Requirement: Actor asks and organizes material

An actor Bot Session SHALL read the issue and its comments together with its persona and binding workspace, then either post a question or follow-up mentioning the agent account or summarize gathered answers into a Markdown material file in the binding workspace and post a comment containing the summary and material file path. Actor comments MUST be posted under the actor Bot's GitHub App identity through the Bots module's bounded posting flow.

#### Scenario: Idle issue asks superagent
- **WHEN** a binding becomes due and the issue needs more information
- **THEN** the actor Bot Session posts a comment that mentions the agent account with a persona-appropriate question

#### Scenario: Answer is organized into material
- **WHEN** the actor Bot Session has answers to organize
- **THEN** it writes a Markdown material file inside the binding workspace and posts a comment naming the file path with a short summary

#### Scenario: Failed actor turn changes nothing
- **WHEN** the actor Bot Session fails to produce a valid action or its action is rejected as stale
- **THEN** no issue comment is posted and no round is consumed

### Requirement: Actor comments use bounded posting and marker idempotency

The Bots module MUST post actor Bot comments only through its reserve-post-confirm flow, embedding a deterministic idempotency marker for the binding's current round-budget epoch and round so GitHub's lack of an idempotency key cannot cause duplicate comments or double rounds, and so a resumed binding never deduplicates against a previous budget. It MUST NOT post bot comments directly outside this flow or retry a confirmed comment as a new round.

#### Scenario: Accepted actor action consumes one round
- **WHEN** the Bots module confirms the actor comment post
- **THEN** exactly one comment is recorded for that action and the binding advances by one round or pauses at its limit

#### Scenario: Ambiguous failure retries safely
- **WHEN** the comment post fails without a clear result and the BotRunner retries it
- **THEN** the embedded marker prevents a duplicate comment and the round is counted at most once

### Requirement: Gate evaluation after every actor comment

After each confirmed actor Bot comment below the maximum rounds, the Bots module SHALL run the Gate Bot Session to evaluate the issue and the owner's need to decide, submitting a structured `continue`, `escalate`, or `error` decision. When the binding pauses for reaching maximum rounds, it MUST NOT submit another Gate decision for that round. Gate escalation, failure, or invalid Gate output MUST fail closed by pausing the binding and escalating to the owner.

#### Scenario: Gate continues after an actor comment
- **WHEN** the Gate Bot judges the issue may continue
- **THEN** the Bots module records a `continue` decision, the binding stays active, and the next actor action runs only after the idle threshold elapses

#### Scenario: Gate escalates to the owner
- **WHEN** the Gate Bot judges that the owner must decide whether to end or resume
- **THEN** the Bots module records an `escalate` decision, the binding pauses, and the Gate Bot comment mentions the owner

#### Scenario: Gate failure fails closed
- **WHEN** the Gate Bot Session fails, times out, or returns invalid output
- **THEN** the Bots module records an `error` decision, the binding pauses with the Gate error reason, and the Gate Bot comment mentions the owner

#### Scenario: Max-round pause skips extra Gate decision
- **WHEN** an actor comment reaches the binding's maximum rounds and the binding pauses for `max_rounds`
- **THEN** the Bots module does not attempt to record a Gate decision for that paused binding

### Requirement: Explicit operator control over automation

The Bots module MUST NOT resume a paused binding automatically. A binding paused by the operator, Gate escalation, Gate error, round limit, or post failure SHALL stay paused or stopped until the operator explicitly resumes it, and any resume MUST start a fresh round budget and a new marker epoch without replaying a prior pending Gate decision.

#### Scenario: Paused binding waits for the operator
- **WHEN** a binding is paused and the operator has not resumed it
- **THEN** the BotRunner skips it and creates no actor or Gate comments on later cycles, while still delivering any owner escalation it owes

#### Scenario: Resume starts fresh cycle
- **WHEN** the operator resumes a paused binding
- **THEN** the BotRunner may run its actor Bot again only after the idle threshold has elapsed and does not reuse the prior round, Gate decision, or comment marker

### Requirement: Binding workspace for material

Each issue binding SHALL have an isolated workspace directory for its actor and Gate Bot Sessions. Actor material files MUST be written as Markdown files inside that binding workspace and referenced in the posted comment; files from different bindings MUST NOT overwrite each other.

#### Scenario: Each binding keeps its own material
- **WHEN** two bindings organize material on the same host
- **THEN** each writes its Markdown files inside its own binding workspace and its comment references only its binding's file path

### Requirement: Existing GitHub Policy authorization unchanged

Bot and Gate Bot comments SHALL enter superagent intake through the existing GitHub Source Policy without bypass. The Bots module MUST rely on the Policy bot list so listed bots' comments are admitted only as inferred candidates under the configured eval mode and rules, and unlisted bots MUST cause no superagent action, no explicit request, and no stop Ticket.

#### Scenario: Listed bot comment follows existing admission
- **WHEN** a bound Bot is in the GitHub Source Policy bot list and eval mode and rules admit its comment as an inferred candidate
- **THEN** superagent receives it as an inferred candidate comment with bot attribution and unchanged Policy behavior

#### Scenario: Unlisted or disallowed bot comment has no effect
- **WHEN** a Bot is not in the Policy bot list or the eval mode or rules do not admit its comment
- **THEN** superagent does not act on it and no Policy rule, Ticket, or stop behavior is added or changed

### Requirement: Bot runtime shutdown and restart safety

The BotRunner SHALL participate in the Bots module's lifecycle so shutdown stops scheduling new bot turns and cancels running actor and Gate Sessions without partially posting comments. After restart it MUST resume polling active bindings, retry any unconfirmed post using its idempotency marker, and deliver any owed owner escalation, without duplicating comments or rounds.

#### Scenario: Shutdown cancels without partial comment
- **WHEN** the Bots module shuts down while a bot turn is running
- **THEN** the Bot Session is cancelled, no partial comment is posted, and no round is consumed

#### Scenario: Restart resumes active bindings
- **WHEN** the Bots module restarts with an active binding whose idle threshold has elapsed
- **THEN** the BotRunner resumes polling and posts at most one comment per actor action after marker-based retry

#### Scenario: Restart delivers an owed escalation
- **WHEN** the Bots module restarts with a paused binding whose owner escalation was never posted
- **THEN** the BotRunner posts that escalation once and clears the owed state, without running an actor or Gate turn
