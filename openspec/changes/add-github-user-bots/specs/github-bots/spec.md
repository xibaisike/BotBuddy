# Spec Delta

## Purpose

Lets the operator define persona bots backed by GitHub App identities, bind an actor bot and a required Gate bot to a GitHub issue, and control or enforce bounded automatic bot activity through the Bots module's own management API and panel entry.

## ADDED Requirements

### Requirement: Operator persona bot definitions

The Bots module SHALL let the operator create, read, and update persona Bot definitions through its own management API (`/bots/api/...`) and its own panel entry. A Bot MUST have a unique GitHub App bot login matching the GitHub Source Policy `bots` login pattern, persona text, and bounded idle seconds and maximum rounds, and MUST carry a GitHub App identity. The API has no caller identity, so these operations are operator-scoped and MUST NOT enforce a per-caller owner.

#### Scenario: Create a bot with defaults
- **WHEN** the operator creates a persona Bot with a GitHub App bot login and persona text
- **THEN** the Bots module returns a Bot definition owned by the operator with that App bot identity, `idle_seconds` of 180, and `max_rounds` of 6

#### Scenario: Reject duplicate login
- **WHEN** a Bot definition uses a GitHub App bot login already bound to another Bot
- **THEN** the request fails with a conflict error and no definition is created

#### Scenario: Reject a login the Policy cannot list
- **WHEN** a Bot definition uses a bot login that does not match the GitHub Source Policy `bots` login pattern
- **THEN** the request fails validation and no definition is created

#### Scenario: Update within bounds
- **WHEN** the operator updates persona, idle seconds, or maximum rounds within bounds
- **THEN** the definition is updated; a request that is not a same-origin request from the local operator is rejected and changes nothing

#### Scenario: Reject invalid definition fields
- **WHEN** a Bot definition has empty persona text, non-integer or out-of-range idle seconds, or out-of-range maximum rounds
- **THEN** the request fails validation without creating or changing the definition

### Requirement: GitHub App identity and credentials

Each persona Bot SHALL post issue comments under its own GitHub App installation identity, distinct from the agent account. The Bots module MUST store App credentials securely in its own state, MUST never expose private keys or tokens through its API or panel, and MUST mint installation tokens server-side for posting.

#### Scenario: Bot comments use the App identity
- **WHEN** a persona Bot posts an issue comment
- **THEN** the comment is authored by its GitHub App bot login (a non-human `name[bot]` identity) rather than the agent account

#### Scenario: Credentials stay hidden
- **WHEN** the operator reads or creates a Bot definition through the Bots API or panel
- **THEN** the response contains the App bot identity but no private key, installation token, or other secret

#### Scenario: Distinct identity reaches superagent
- **WHEN** a persona Bot comments on an issue mentioning the agent account
- **THEN** the GitHub Source receives it as a non-human bot comment rather than ignoring it as the agent's own message

### Requirement: Credential readiness before a Bot can act

A Bot SHALL be usable only after its App private key has been supplied once. Until then the Bots module MUST report the Bot as not ready, MUST refuse to create a binding that uses it, and MUST NOT post under its identity. Supplying the key MUST be write-only.

#### Scenario: A keyless Bot cannot be bound
- **WHEN** the operator creates a binding that uses a Bot without an App private key
- **THEN** the request fails validation, no binding is created, and the Bot is reported as missing its key

#### Scenario: Supplying the key makes the Bot usable
- **WHEN** the operator supplies the App private key for a Bot
- **THEN** the Bot becomes usable, and no response returns the key

### Requirement: Issue binding with required Gate

The Bots module SHALL let the operator bind one actor Bot and one required Gate Bot to an open GitHub issue, optionally overriding idle seconds and maximum rounds. The actor and Gate bots MUST be distinct and MUST both exist as Bot definitions, and an issue MUST NOT have more than one active or paused binding at a time.

#### Scenario: Bind actor and Gate bots
- **WHEN** the operator binds an actor Bot and a distinct Gate Bot to an open issue
- **THEN** the Bots module creates an active binding with round count zero, the actor Bot, the Gate Bot, and the resolved idle seconds and maximum rounds

#### Scenario: Gate bot is mandatory and distinct
- **WHEN** a binding omits the Gate Bot or uses the actor Bot as its own Gate Bot
- **THEN** the request fails validation and no binding is created

#### Scenario: Reject invalid or duplicate binding
- **WHEN** a referenced Bot does not exist, the issue is not open, or the issue already has an active or paused binding
- **THEN** the request is rejected (not found for a missing Bot, conflict for a duplicate live binding) and no binding is created

### Requirement: Operator binding controls

The operator SHALL pause, resume, or stop a binding through the Bots module's API or panel entry. Resuming MUST be allowed only from paused and MUST reset completed rounds to zero, start a new round-budget epoch, and start the binding active. Stopping MUST be terminal. When the issue is closed, its live binding MUST become stopped.

#### Scenario: Resume resets the round budget
- **WHEN** the operator resumes a paused binding
- **THEN** the binding becomes active with zero completed rounds, no pending Gate decision, and a round-budget epoch one greater than before

#### Scenario: Stop is terminal
- **WHEN** the operator stops a binding
- **THEN** the binding is stopped and any later resume or stop attempt is rejected

#### Scenario: Non-operator cannot control
- **WHEN** a request that is not a same-origin request from the local operator pauses, resumes, or stops a binding
- **THEN** the request is rejected and the binding is unchanged

#### Scenario: Closing the issue stops automation
- **WHEN** the bound issue is closed
- **THEN** its live binding becomes stopped and no further bot action is accepted

### Requirement: Idle eligibility

The Bots module SHALL consider a binding due for an actor Bot action only when it is active, its issue is open, no Gate decision is pending, no unconfirmed post and no owed owner escalation are outstanding, completed rounds are below the maximum, and at least the idle threshold has elapsed since the issue's last activity. Last activity MUST be the later of issue creation and the newest comment creation time, including the Bot's own comments; edits MUST NOT reset the timer.

#### Scenario: Idle threshold elapsed
- **WHEN** a binding is active with no pending Gate decision and the idle threshold has elapsed since the issue's last activity
- **THEN** the binding is reported as due for an actor Bot action

#### Scenario: Recent comment resets the timer
- **WHEN** a comment is created before the idle threshold elapses, or the issue or a comment is edited without a new comment
- **THEN** a new comment resets the idle window from its creation time, while an edit alone does not reset the timer

#### Scenario: Inactive states are never due
- **WHEN** the binding is paused or stopped, the issue is not open, a Gate decision is pending, an owner escalation is owed, or the round budget is exhausted
- **THEN** the binding is not due for an actor Bot action

### Requirement: Bounded actor comments

Actor Bot comments SHALL be produced only after the Bots module re-checks active state, open issue, no pending Gate decision, no owed owner escalation, idle eligibility, and remaining round budget, then reserves the round, posts with an epoch-scoped idempotency marker, and confirms it — leaving the binding able to reserve the next round. Ineligible or stale actions MUST be rejected without consuming a round, and a permanently failed post MUST pause the binding and notify the owner.

#### Scenario: Eligible actor comment is recorded
- **WHEN** the runner posts an actor Bot comment for a due binding below its round budget and the post is confirmed
- **THEN** the comment is stored on the issue authored by the actor Bot, the binding's completed rounds increase by one, and the binding awaits a Gate decision for that round

#### Scenario: A later round can still be reserved
- **WHEN** a round is confirmed and the Gate decision for it is recorded
- **THEN** the binding has no outstanding post, so the next round may be reserved once it is due again

#### Scenario: Stale or ineligible action is rejected
- **WHEN** an actor action is attempted after the binding was paused or stopped, a new comment made it not due, a Gate decision is pending, the issue closed, or the round budget is exhausted
- **THEN** the action is rejected and no comment is posted and no round is consumed

#### Scenario: Final allowed comment pauses and escalates
- **WHEN** an actor Bot comment raises completed rounds to the maximum
- **THEN** the binding pauses with reason `max_rounds` and a Gate Bot comment mentioning the owner is posted to decide whether to end or resume

#### Scenario: Retried post is idempotent
- **WHEN** the runner retries an actor comment whose post result was ambiguous
- **THEN** the embedded marker prevents a duplicate comment and the round is counted at most once

#### Scenario: Resumed binding does not match a prior comment
- **WHEN** the operator resumes a binding that already posted comments and the runner posts its first comment of the new budget
- **THEN** the comment is posted and the round is counted, because the new epoch's marker does not match any comment from the previous budget

#### Scenario: Permanent post failure fails closed
- **WHEN** an actor comment cannot be posted after retries
- **THEN** the binding pauses with a post-failure reason and the owner is notified, and no further actor action runs until the operator resumes

### Requirement: Owner escalation delivery

Every pause that owes the owner a notification — reaching maximum rounds, Gate escalation, Gate error, or post failure — SHALL record the owed escalation comment in the same Bots store transaction as the pause, and the Bots module SHALL deliver it under the Gate Bot's identity with its own idempotency marker. It MUST keep trying to deliver a recorded escalation across restarts, including for paused bindings it otherwise skips, and MUST report an undelivered escalation in health.

#### Scenario: Escalation survives a crash
- **WHEN** the Bots module stops after recording a pause but before the escalation comment is posted
- **THEN** the next cycle posts the escalation comment once, without a duplicate, and clears the owed state

#### Scenario: Undelivered escalation is visible
- **WHEN** an escalation comment cannot be posted
- **THEN** the owed state remains recorded and the Bots module's health reports the undelivered escalation

### Requirement: Gate decision gates the next round

After each actor Bot comment below the maximum rounds, the binding SHALL await a Gate decision for that round, and the Bots module MUST reject the next actor Bot comment until one is recorded. A `continue` decision MUST mark the round Gate-judged and keep the binding active; an `escalate` or `error` decision MUST pause the binding and record a Gate Bot escalation comment mentioning the owner.

#### Scenario: Next actor comment is blocked while Gate is pending
- **WHEN** an actor Bot comment is attempted before recording the pending Gate decision
- **THEN** the action is rejected and no comment or round is created

#### Scenario: Gate continues
- **WHEN** a `continue` decision is recorded for the pending round
- **THEN** the round becomes Gate-judged, the binding remains active, and the actor Bot may act again once the idle threshold elapses

#### Scenario: Gate escalates or fails closed
- **WHEN** an `escalate` or `error` decision is recorded for the pending round
- **THEN** the binding becomes paused with the matching reason and a Gate Bot comment mentions the owner; further actor comments are rejected until the owner resumes

#### Scenario: Stale Gate decision is rejected
- **WHEN** a Gate decision is recorded for a round that is not the binding's pending round
- **THEN** the request fails and the binding is unchanged

### Requirement: Bot comments are GitHub comments

Bot and Gate Bot actions SHALL be recorded as ordinary GitHub issue comments authored by their App bot accounts, with normal trigger intake. Bot accounts MUST be non-human GitHub App identities so the GitHub Source classifies their comments as bot messages.

#### Scenario: Bot comment behaves like a GitHub comment
- **WHEN** an actor Bot or Gate Bot comment is created
- **THEN** it appears in the issue conversation and is ingested as a normal comment trigger whose author is the non-human App bot login

### Requirement: Management surface

The Bots module's own management HTTP API (`/bots/api/...`) and its own panel entry SHALL expose persona Bot creation, listing, and update; issue binding creation and listing; and binding pause, resume, and stop, enforcing the same validation and state transitions. The surface MUST be loopback and same-origin only and MUST NOT expose App credentials. It carries no caller identity, so these routes are operator-scoped.

#### Scenario: Manage bots and bindings from the panel or API
- **WHEN** the operator creates a Bot, binds it to an issue with a Gate Bot, lists bindings, and pauses or resumes or stops a binding through the Bots panel entry or API
- **THEN** the stored definitions, bindings, and state transitions match across both surfaces

#### Scenario: Remote or cross-origin access is rejected
- **WHEN** a non-loopback, cross-origin, or non-same-origin request calls a bot management route
- **THEN** the request is rejected and nothing is changed

#### Scenario: Loopback enforcement is active
- **WHEN** the Bots management server is started on a non-loopback address, or a request arrives with a non-loopback host header
- **THEN** the server refuses to serve management routes and the request is rejected
