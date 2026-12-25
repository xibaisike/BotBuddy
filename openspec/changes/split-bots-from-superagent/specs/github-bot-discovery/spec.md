# Spec Delta

## Purpose

Creates GitHub persona Bot definitions from what the configured `gh` CLI reports about the App installations that can reach the watched repository, so the operator never hand-copies App identity, keeps credential readiness explicit because `gh` cannot supply an App private key, and verifies a manually created Bot with the App's own credentials when the account cannot list installations.

## ADDED Requirements

### Requirement: Discover App installations through gh

The Bots module SHALL discover GitHub App installations through the configured `gh` CLI, using only the account that CLI is signed in to. Discovery MUST list the installations that account can access, MUST keep only the installations that can reach the watched repository, and MUST NOT require any App credential. Listing installations needs an account whose token a GitHub App authorized; an account that cannot list them is reported and never worked around with an App credential.

#### Scenario: Only Apps that reach the repository are kept
- **WHEN** discovery lists installations that can access the watched repository and installations that cannot
- **THEN** only the installations that can reach the watched repository are kept as candidates

#### Scenario: Discovery needs no App credential
- **WHEN** discovery runs while no Bot has an App private key
- **THEN** it still lists the candidate App installations

### Requirement: Automatic Bot creation from discovery

For every discovered App installation that has no Bot definition yet, the Bots module SHALL create one automatically. The new Bot MUST take its App bot login from the App slug (`<slug>[bot]`), its App id and installation id from the installation, the default idle seconds and maximum rounds, and a persona derived from the App's name and description.

#### Scenario: A new App becomes a Bot
- **WHEN** discovery finds an App installation that can reach the watched repository and no Bot exists for its login
- **THEN** a Bot definition is created with that App bot login, App id, installation id, default limits, and a persona derived from the App, without the operator entering any App identity

#### Scenario: Re-discovery creates no duplicate
- **WHEN** discovery runs again and finds the same App installation
- **THEN** no second Bot is created for that login

### Requirement: Identity reconciliation on re-discovery

Re-discovery SHALL refresh a Bot's App id and installation id when GitHub reports different values, and MUST NOT overwrite an operator's persona text, idle seconds or maximum rounds. A Bot whose App is no longer discovered MUST be kept and reported, never deleted.

#### Scenario: A reinstalled App updates identity only
- **WHEN** re-discovery reports a new installation id for a Bot whose persona and limits the operator has edited
- **THEN** the Bot's installation id is updated and its persona, idle seconds and maximum rounds are unchanged

#### Scenario: A vanished App is reported, not removed
- **WHEN** discovery no longer finds an App for an existing Bot
- **THEN** the Bot definition and its bindings remain, and the Bots module reports that the App was not found

### Requirement: Credential readiness

A Bot SHALL be usable only after its App private key has been supplied once. Until then the Bots module MUST report the Bot as not ready, MUST refuse to create a binding that uses it, and MUST NOT post under its identity. Supplying the key MUST be write-only: no API or panel response may return a private key or installation token. A manually created Bot supplies its key in the creation request, so it is ready once verification succeeds.

#### Scenario: A discovered Bot cannot be bound yet
- **WHEN** the operator creates a binding that uses a Bot without an App private key
- **THEN** the request fails validation, no binding is created, and the Bot is reported as missing its key

#### Scenario: Supplying the key makes the Bot usable
- **WHEN** the operator supplies the App private key for a discovered Bot
- **THEN** the Bot becomes usable, and no response returns the key

### Requirement: Manual creation verified with the App key

Manual Bot creation SHALL remain available for accounts that cannot list installations, and MUST take the App private key together with the App id and installation id. The Bots module MUST verify that identity with a short-lived App JWT signed by the supplied key, MUST NOT return the key or any token, and MUST reject a definition that fails verification with nothing created.

#### Scenario: Manual creation with a wrong installation
- **WHEN** the operator creates a Bot manually with an App id or installation id that GitHub reports as absent, that belongs to another App, or that does not reach the watched repository
- **THEN** the request fails validation and no Bot is created

#### Scenario: Verification uses the App's own credentials
- **WHEN** manual creation is verified
- **THEN** Bots checks `GET /repos/{owner}/{repo}/installation` and `GET /app/installations/{installation_id}` with an App JWT, and creates nothing before both pass

#### Scenario: Manual creation without a key
- **WHEN** manual creation is requested without an App private key
- **THEN** the request fails validation, nothing is verified and no Bot is created

#### Scenario: A verified manual Bot is usable
- **WHEN** manual creation is verified against the watched repository
- **THEN** the Bot is created with its key stored write-only and is reported as ready, and no response returns the key or a token

### Requirement: Discovery never acts on a conversation

Discovery SHALL only create and reconcile Bot definitions. It MUST NOT create bindings, MUST NOT post comments, and MUST NOT consume any binding's round budget.

#### Scenario: Discovery leaves bindings alone
- **WHEN** discovery creates or reconciles Bot definitions
- **THEN** no binding is created or changed, no comment is posted, and every binding's round count is unchanged

### Requirement: Discovery failures are reported and bounded

When `gh` is unavailable, signed out, lacks permission to list installations, or is signed in with a token no GitHub App authorized, the Bots module SHALL report the failure in its health — including that installations cannot be listed — SHALL keep every existing Bot definition and binding unchanged, and SHALL NOT create a partial definition. Discovery SHALL run when the Bots module activates and when the operator asks for it.

#### Scenario: gh cannot list installations
- **WHEN** discovery runs while `gh` is signed out, lacks permission, or is signed in with a plain token that no GitHub App authorized
- **THEN** the failure is reported as installations that cannot be listed, existing Bots and bindings are unchanged, and no partial Bot definition exists

#### Scenario: The operator asks for discovery
- **WHEN** the operator requests discovery from the Bots panel or API
- **THEN** discovery runs immediately and the panel shows the resulting Bot definitions and any failure

### Requirement: Dismissing a discovered App

The operator SHALL be able to dismiss a discovered App so that discovery stops creating or reconciling a Bot for it. A dismissed App MUST keep no Bot definition, MUST NOT be bound, and MUST stay dismissed across restarts until the operator restores it.

#### Scenario: A dismissed App is not recreated
- **WHEN** the operator dismisses a discovered App and discovery runs again
- **THEN** no Bot definition is created for that App and no existing binding references it

#### Scenario: Dismissing does not touch other Bots
- **WHEN** the operator dismisses one discovered App
- **THEN** every other Bot definition, binding and round count is unchanged
