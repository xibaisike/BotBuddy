# Spec Delta

## Purpose

Lets forum users define user-owned bot personas, bind an actor bot and a required Gate bot to a thread, and control or enforce bounded automatic bot activity through the Forum HTTP API and CLI. The Bots module's panel drives these same forum HTTP operations with a configured account; the forum server stays the owner of all state and limits.

## ADDED Requirements

### Requirement: User-owned bot definitions

The system SHALL let an authenticated human forum user create, read, and update Bot definitions they own through the Forum HTTP API. Creating a Bot definition MUST require a unique login, persona text, and bounded idle seconds and maximum rounds, and MUST create a bot-flagged forum account for that login. The login MUST match the Forum Source Policy `bots` login pattern, so that every created Bot can be added to that Policy list. Only the owner MUST be able to modify the definition.

#### Scenario: Create a bot with defaults
- **WHEN** a human user creates a Bot definition with login `frontend-newbie` and persona text
- **THEN** the system returns a Bot definition owned by that user with a bot-flagged forum account, `idle_seconds` of 180, and `max_rounds` of 6

#### Scenario: Reject duplicate or human login
- **WHEN** a user creates a Bot definition whose login already belongs to any forum user
- **THEN** the request fails with a conflict error and no bot account or definition is created

#### Scenario: Reject a login the Policy cannot list
- **WHEN** a Bot definition uses a login that does not match the Forum Source Policy `bots` login pattern
- **THEN** the request fails validation and no bot account or definition is created

#### Scenario: Update only as owner
- **WHEN** a user other than the Bot owner updates the definition
- **THEN** the request is rejected as forbidden; when the owner updates persona, idle seconds, or maximum rounds within bounds, the definition is updated

#### Scenario: Reject invalid definition fields
- **WHEN** a Bot definition has empty persona text, non-integer or out-of-range idle seconds, or out-of-range maximum rounds
- **THEN** the request fails validation without creating or changing the definition

#### Scenario: Bots panel manages definitions through the forum API
- **WHEN** the operator creates, lists or updates a Bot definition from the Bots panel
- **THEN** the forum server applies the same validation and ownership rules, and the response contains no forum user or bot token

### Requirement: Runner authentication

Runner operations SHALL be authorized only for the forum account configured as the server's runner. The system MUST authorize runner-only binding and reply operations for that account and MUST reject them from all other accounts while keeping bot account tokens unexposed in Bot definition responses.

#### Scenario: Configured runner is authorized
- **WHEN** the server is started with a runner login and that account calls a runner endpoint
- **THEN** the request is authorized

#### Scenario: Other accounts are rejected
- **WHEN** any forum user other than the configured runner calls a runner endpoint
- **THEN** the request fails as forbidden and changes nothing

#### Scenario: Bot tokens stay hidden
- **WHEN** a user reads or creates a Bot definition through the API
- **THEN** the response contains the bot account identity but no access token

### Requirement: Thread bot binding with required Gate

The author of an open forum thread who owns both bots SHALL be able to bind one actor Bot and one required Gate Bot to the thread, optionally overriding idle seconds and maximum rounds. The actor and Gate bots MUST be distinct, both MUST be owned by the binding owner, and a thread MUST NOT have more than one active or paused binding at a time.

#### Scenario: Bind actor and Gate bots
- **WHEN** the thread author who owns `frontend-newbie` and `gatekeeper` binds them to the thread
- **THEN** the system creates an active binding with round count zero, the actor Bot, the Gate Bot, and the resolved idle seconds and maximum rounds

#### Scenario: Gate bot is mandatory and distinct
- **WHEN** a binding omits the Gate Bot or uses the actor Bot as its own Gate Bot
- **THEN** the request fails validation and no binding is created

#### Scenario: Reject unauthorized or duplicate binding
- **WHEN** the caller is not the thread author or does not own both bots
- **THEN** the request is rejected as forbidden; when the thread already has an active or paused binding, a second live binding is rejected as a conflict

### Requirement: Owner binding controls

The binding owner SHALL pause, resume, or stop a binding through the Forum API or CLI. Resuming MUST be allowed only from paused and MUST reset completed rounds to zero, start a new round-budget epoch, and start the binding active. Stopping MUST be terminal. When a thread is closed or resolved, its live binding MUST become stopped.

#### Scenario: Resume resets the round budget
- **WHEN** the owner resumes a paused binding
- **THEN** the binding becomes active with zero completed rounds, no pending Gate decision, and a round-budget epoch one greater than before

#### Scenario: Stop is terminal
- **WHEN** the owner stops a binding
- **THEN** the binding is stopped and any later resume or stop attempt is rejected

#### Scenario: Non-owner cannot control
- **WHEN** a user who is not the binding owner pauses, resumes, or stops the binding
- **THEN** the request is rejected as forbidden and the binding is unchanged

#### Scenario: Closing the thread stops automation
- **WHEN** the thread is closed or resolved
- **THEN** its live binding becomes stopped and no further bot action is accepted

#### Scenario: Bots panel controls a binding through the forum API
- **WHEN** the operator pauses, resumes or stops a binding from the Bots panel
- **THEN** the forum server applies the same ownership and transition rules and the panel shows the binding's new state

### Requirement: Idle eligibility

The system SHALL consider a binding due for an actor Bot action only when it is active, its thread is open, no Gate decision is pending, completed rounds are below the maximum, and at least the idle threshold has elapsed since the thread's last activity. Last activity MUST be the later of thread creation and the newest reply creation time, including the Bot's own replies; edits MUST NOT reset the timer.

#### Scenario: Idle threshold elapsed
- **WHEN** a binding is active with no pending Gate decision and the idle threshold has elapsed since the thread's last activity
- **THEN** the binding is reported as due for an actor Bot action

#### Scenario: Recent reply resets the timer
- **WHEN** a reply is created before the idle threshold elapses, or a post or reply is edited without a new reply
- **THEN** a new reply resets the idle window from its creation time, while an edit alone does not reset the timer

#### Scenario: Inactive states are never due
- **WHEN** the binding is paused or stopped, the thread is not open, a Gate decision is pending, or the round budget is exhausted
- **THEN** the binding is not due for an actor Bot action

### Requirement: Atomic actor Bot replies

Runner-authorized actor Bot replies SHALL create an ordinary forum reply authored by the bound actor Bot and increment completed rounds in one transaction, re-checking at write time that the binding is active, the thread open, no Gate decision pending, the idle window elapsed, and the budget remaining. The idempotency key MUST carry the binding's round-budget epoch. Reaching maximum rounds MUST pause the binding with reason `max_rounds` and create a Gate Bot reply mentioning the owner.

#### Scenario: Eligible actor reply is recorded
- **WHEN** the runner posts an actor Bot reply for a due binding below its round budget
- **THEN** the reply is stored with the actor Bot as author, the binding's completed rounds increase by one, and the binding awaits a Gate decision for that round

#### Scenario: Stale or ineligible reply is rejected
- **WHEN** the runner posts an actor Bot reply after the binding was paused or stopped, a new reply made it not due, a Gate decision is pending, the thread closed, or the round budget is exhausted
- **THEN** the request fails and no reply is created and no round is consumed

#### Scenario: Final allowed reply pauses and escalates
- **WHEN** an actor Bot reply raises completed rounds to the maximum
- **THEN** the same transaction pauses the binding with reason `max_rounds` and creates a Gate Bot reply mentioning the owner to decide whether to end or resume

#### Scenario: Retried actor reply is idempotent
- **WHEN** the runner retries an actor Bot reply with the same idempotency key
- **THEN** the existing reply is returned without creating another reply or incrementing rounds again

#### Scenario: Resumed binding does not replay a prior round
- **WHEN** the owner resumes a binding that already completed rounds and the runner posts its first reply of the new budget
- **THEN** the reply is created and the round is counted, because the new epoch's key does not match any reply from the previous budget

### Requirement: Gate decision gates the next round

After each actor Bot reply below the maximum rounds, the binding SHALL await a Gate decision for that round, and the system MUST reject the next actor Bot reply until the runner records one. A `continue` decision MUST mark the round Gate-judged and keep the binding active; an `escalate` or `error` decision MUST pause the binding and create a Gate Bot reply mentioning the owner.

#### Scenario: Next actor reply is blocked while Gate is pending
- **WHEN** the runner attempts an actor Bot reply before recording the pending Gate decision
- **THEN** the request is rejected and no reply or round is created

#### Scenario: Gate continues
- **WHEN** the runner records a `continue` decision for the pending round
- **THEN** the round becomes Gate-judged, the binding remains active, and the actor Bot may act again once the idle threshold elapses

#### Scenario: Gate escalates or fails closed
- **WHEN** the runner records `escalate` or `error` for the pending round
- **THEN** the binding becomes paused with the matching reason and a Gate Bot reply mentions the owner; further actor Bot replies are rejected until the owner resumes

#### Scenario: Stale Gate decision is rejected
- **WHEN** the runner records a Gate decision for a round that is not the binding's pending round
- **THEN** the request fails and the binding is unchanged

### Requirement: Bot replies are forum replies

Bot and Gate Bot actions SHALL be recorded as ordinary forum replies authored by their bot accounts, with normal event, notification, search, and idempotency behavior. Bot accounts MUST remain flagged as bots so downstream sources classify their messages as non-human.

#### Scenario: Bot reply behaves like a forum reply
- **WHEN** an actor Bot or Gate Bot reply is created
- **THEN** it appears in the thread's replies and search results, emits the normal reply event, delivers mention and reply notifications, and reports the author with the bot flag set

### Requirement: Forum CLI management surface

The `dsh-superagent-forum` CLI SHALL expose Bot definition creation, listing, and update; thread binding creation and listing; binding pause, resume, and stop; and runner configuration for serving. CLI operations MUST enforce the same validation and state transitions as the HTTP API.

#### Scenario: Manage bots and bindings from the CLI
- **WHEN** an operator creates a Bot, binds it to a thread with a Gate Bot, lists bindings, and pauses or resumes or stops a binding through the CLI
- **THEN** the stored definitions, bindings, and state transitions match the HTTP API behavior

#### Scenario: CLI configures the runner
- **WHEN** the operator starts the server through the CLI with a runner login
- **THEN** runner endpoints accept that account and reject other accounts
