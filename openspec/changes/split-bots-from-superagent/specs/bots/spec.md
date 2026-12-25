# Spec Delta

## Purpose

Defines persona bots as a peer of SuperAgent rather than a part of it: the Bots module owns bot definitions, bindings, Bot Sessions, runners, state, secrets, management API and panel entry for both GitHub and forum bots, and relates to SuperAgent only through a read-only intake advisory.

## ADDED Requirements

### Requirement: Bots are a peer of SuperAgent

Bots SHALL run as a peer of SuperAgent with their own plugin entry, state storage, secret storage, management API and panel entry. SuperAgent MUST NOT create, store, run, serve or display bots.

#### Scenario: Bots keep their own state
- **WHEN** the Bots module starts and SuperAgent is stopped, restarted, or reconfigured
- **THEN** bot definitions, bindings, round state and secrets remain readable and unchanged in the Bots module's own state

#### Scenario: SuperAgent no longer serves bots
- **WHEN** a client calls a bot or binding operation on SuperAgent's management API
- **THEN** SuperAgent answers that the operation is unknown and no bot state is read or written

### Requirement: Bots panel entry

Bots SHALL have their own panel entry at the same level as SuperAgent's panel, listing GitHub and forum bot definitions and bindings with create, update, pause, resume and stop controls. Opening the Bots panel MUST NOT require opening SuperAgent's panel.

#### Scenario: Operator opens the Bots panel
- **WHEN** the operator opens the Bots panel entry
- **THEN** the panel lists GitHub bots and issue bindings and forum bots and thread bindings, with their state and controls, without loading SuperAgent's panel

#### Scenario: A control acts on the owning module
- **WHEN** the operator pauses, resumes or stops a binding in the Bots panel
- **THEN** the change is applied by the Bots module and the panel shows the binding's new state

### Requirement: GitHub bot definitions and issue bindings

The Bots module SHALL let the operator create, read and update GitHub persona Bot definitions and bind one actor Bot and one distinct Gate Bot to an open issue, with optional idle and round overrides. A Bot MUST have a unique App bot login matching the GitHub Source Policy `bots` login pattern, non-empty persona text, idle seconds in 1..86400 (default 180) and maximum rounds in 1..20 (default 6). An issue MUST NOT hold more than one active or paused binding.

#### Scenario: Bind actor and Gate bots to an open issue
- **WHEN** the operator binds an actor Bot and a distinct Gate Bot to an open issue
- **THEN** the Bots module creates an active binding with round count zero, epoch one, no pending Gate decision, and the resolved idle seconds and maximum rounds

#### Scenario: Reject an invalid definition or binding
- **WHEN** a definition uses a duplicate or Policy-incompatible login, empty persona, or out-of-range limits, or a binding repeats the actor as Gate, targets a closed issue, or duplicates a live binding
- **THEN** the request fails with a validation or conflict error and nothing is created or changed

### Requirement: Actor rounds are reserved only when eligible

The Bots module SHALL reserve an actor round only when the binding is active, the issue is open, no Gate decision is pending, no post is unconfirmed, no escalation is owed, round budget remains, and the idle window has elapsed against a freshly read conversation.

#### Scenario: An ineligible binding consumes no round
- **WHEN** a binding is paused, has a pending Gate decision, has an unconfirmed post, owes an escalation, has exhausted its budget, or its idle window has not elapsed
- **THEN** no round is reserved, the round count is unchanged, and nothing is posted

### Requirement: One comment per round with generation-scoped dedup

Each reserved round SHALL post at most one comment, deduplicated by a marker scoped to the binding's budget generation, so a retry, a lost response or a restart cannot create a second comment or a second round.

#### Scenario: A retried or restarted round posts once
- **WHEN** a reserved round's post loses its response, or the process restarts before the post is confirmed
- **THEN** the marker scan finds the existing comment, the round is confirmed, and no duplicate comment is created

### Requirement: Pauses that owe the owner an escalation

Reaching the round budget, a Gate escalation, a Gate error, or a permanent post failure SHALL pause the binding and record an owner escalation that is delivered even after a crash. A Gate decision for a round that is not pending SHALL be rejected.

#### Scenario: A crash cannot lose the owner notification
- **WHEN** a binding pauses for an owner-notifying reason and the process stops before the escalation comment is posted
- **THEN** the next start posts the owed escalation comment once and clears it

#### Scenario: A stale Gate decision changes nothing
- **WHEN** a Gate decision arrives for a round that is not the pending one
- **THEN** it is rejected and the binding's state, rounds and pending Gate round are unchanged

### Requirement: Only the operator resumes or stops a binding

Only the operator SHALL be able to resume a paused binding, which starts a fresh budget and a new generation, or to stop a binding, which is terminal. Closing the issue SHALL stop its live binding, and no automatic activity SHALL resume a paused or stopped binding.

#### Scenario: A resumed budget does not match earlier comments
- **WHEN** a paused binding is resumed and its first round is posted
- **THEN** the comment is created even though a comment from the previous budget's first round exists

#### Scenario: The runner never resumes a binding
- **WHEN** a binding is paused by the operator or by a Gate decision
- **THEN** no automatic activity resumes it; only an operator resume starts a new budget

### Requirement: Bot Sessions and workspaces

Bot Sessions SHALL be distinct from SuperAgent's main and worker Sessions, SHALL run under a dedicated agent preset with only their structured action or decision tools and workspace-scoped reads, and MUST NOT create Tickets, Assignments or Decisions. Each binding SHALL have its own workspace, and material writes MUST stay inside it.

#### Scenario: A bot cannot act outside its tools or workspace
- **WHEN** a Bot Session turn attempts a shell, filesystem, web or repository action, or writes material outside its binding workspace
- **THEN** the action is unavailable or rejected, and no Ticket, Assignment or Decision is created

### Requirement: Read-only SuperAgent intake advisory

Bots SHALL learn whether their turns can reach SuperAgent from a read-only advisory that reports the agent login, the watched repository, whether the Source observes the conversations bots use, and the Policy `bots` list. Bots MUST NOT write SuperAgent settings or Policy. When the advisory is absent or reports that bot comments cannot reach SuperAgent, Bots MUST NOT run actor or Gate turns and MUST report the reason.

#### Scenario: Bot comments cannot reach SuperAgent
- **WHEN** the advisory reports that the Source does not observe the conversations a bound bot uses, or that a bound bot's login is not in the Policy `bots` list
- **THEN** the Bots module runs no actor or Gate turn, consumes no round, posts nothing, and reports the reason in its health

#### Scenario: Bots never edits SuperAgent configuration
- **WHEN** the Bots module runs, discovers bots, or reports health
- **THEN** SuperAgent's settings and Policy are unchanged

### Requirement: One-time import of existing GitHub bot data

On first start with an import source configured, the Bots module SHALL copy existing GitHub bot definitions, issue bindings and App secrets into its own state exactly once. The import MUST be idempotent, MUST leave the Bots state unchanged when it fails, and afterwards the Bots module MUST NOT read the source's bot tables.

#### Scenario: Existing bots are imported once
- **WHEN** the Bots module starts with an import source that holds bot definitions, bindings and secrets, and its own state has no import marker
- **THEN** the definitions, bindings and secrets are copied, the marker is recorded, and a later start copies nothing again

#### Scenario: A failed import changes nothing
- **WHEN** the import cannot read the source or a record fails validation
- **THEN** the Bots state contains no partial import and the failure is reported

### Requirement: Bots health and management access

The Bots module SHALL report its own health entries for its runners and discovery, without reusing a name another component reports. Its management API MUST enforce the same loopback and same-origin restrictions as SuperAgent's management API, and MUST never return private keys, tokens or other secrets.

#### Scenario: A cross-origin or non-loopback management request
- **WHEN** a management request arrives that is not a same-origin request to the loopback host
- **THEN** it is rejected and no bot state is read or changed

#### Scenario: Secrets stay hidden
- **WHEN** the operator reads or creates a bot definition through the API or panel
- **THEN** the response contains no private key, installation token or forum token
