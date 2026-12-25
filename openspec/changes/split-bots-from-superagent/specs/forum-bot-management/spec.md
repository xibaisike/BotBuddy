# Spec Delta

## Purpose

Gives forum persona bots the same peer-module surface as GitHub bots: the Bots module hosts the forum BotRunner and manages forum bot definitions and thread bindings through the forum HTTP API, while the forum server stays the owner of forum bot state and limits.

## ADDED Requirements

### Requirement: Bots hosts the forum runner

The Bots module SHALL host the forum BotRunner, which polls the forum's runner endpoints, runs actor and Gate turns in Bot Sessions, and submits actor replies and Gate decisions through the forum API. The forum server SHALL remain the source of truth for forum bot definitions, bindings, round budgets and lifecycle; the Bots module MUST NOT keep a second copy of that state.

#### Scenario: A due forum binding takes a round
- **WHEN** the forum reports a binding as due and the Bots module is active
- **THEN** the Bots module runs the actor Bot Session and submits exactly one actor reply through the forum API, and the forum records the round

#### Scenario: The Bots module keeps no forum state
- **WHEN** the Bots module restarts
- **THEN** forum bot definitions, bindings and round counts are read again from the forum server and are unchanged

### Requirement: Manage forum bots from the Bots panel

The Bots module SHALL let the operator list, create and update forum bot definitions and list, create, pause, resume and stop forum thread bindings through the Bots panel and API, using a configured forum account. No response MAY contain a forum user token or bot token.

#### Scenario: Operator manages a forum bot
- **WHEN** the operator creates a forum Bot definition with a login, persona and optional limits from the Bots panel
- **THEN** the forum server creates the bot account and definition, and the panel lists it without any token

#### Scenario: Operator controls a forum binding
- **WHEN** the operator pauses, resumes or stops a forum thread binding from the Bots panel
- **THEN** the forum server applies the transition and the panel shows the binding's new state

### Requirement: Forum ownership and validation are preserved

Forum bot management SHALL keep the forum's rules: only a person may own a Bot, only the thread author may bind Bots to a post, the actor and Gate Bots MUST be distinct and owned by the binder, a post MUST NOT hold more than one active or paused binding, and limits MUST stay within the forum's bounds. The Bots module MUST surface the forum's rejection to the operator without retrying or working around it.

#### Scenario: A forbidden forum operation is surfaced
- **WHEN** the operator tries to bind Bots to a post the configured account did not author, or reuses the actor Bot as its own Gate Bot
- **THEN** the forum rejects the operation, the Bots panel shows the forum's reason, and nothing is created

#### Scenario: A duplicate live binding is refused
- **WHEN** the operator binds Bots to a post that already has an active or paused binding
- **THEN** the forum refuses with a conflict and the existing binding is unchanged

### Requirement: Forum runner activation

The forum runner SHALL run only when a forum connection is configured and the SuperAgent intake advisory reports that forum conversations can reach SuperAgent. Otherwise it MUST stay inactive, MUST consume no round, MUST post nothing, and MUST report the reason.

#### Scenario: SuperAgent cannot receive forum bot replies
- **WHEN** the advisory reports that the forum Source is disabled, unconfigured, or not observing the conversations a bound bot uses
- **THEN** the forum runner stays inactive, no actor reply or Gate decision is submitted, and the reason is reported in health

### Requirement: Forum limits are enforced by the forum server

The Bots module SHALL submit actor replies and Gate decisions with the forum's idempotency keys scoped to the binding's budget generation, and MUST NOT bypass, override or retry around the forum's round, Gate-pending or lifecycle checks. A rejected submission MUST consume no round.

#### Scenario: A rejected actor reply consumes no round
- **WHEN** the forum rejects an actor reply because the binding is paused, has a pending Gate decision, or has exhausted its budget
- **THEN** the Bots module posts nothing further for that turn and the binding's round count is unchanged

#### Scenario: A retried submission does not double-post
- **WHEN** an actor reply submission loses its response and the Bots module submits it again with the same key
- **THEN** the forum records one reply and one round
