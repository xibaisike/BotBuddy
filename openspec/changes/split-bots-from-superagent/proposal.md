# Proposal

## Why

Persona bots live inside dsh-superagent even though they are a different kind of actor that talks *to* it: their control plane is the orchestrator SQLite database (`github_bots`, `github_issue_bindings`), their sessions are created by SuperAgent's `Sessions`, their runner is composed and started by SuperAgent's `Runtime`, their API is `/orchestrator/api/github-*`, and their only surface is a tab in SuperAgent's panel. Creating a GitHub bot also makes the operator hand-copy `app_login`, `app_id` and `installation_id` plus a private key into a form, duplicating what `gh` already knows about the repository's installed Apps. With GitHub bots implemented and forum bots in flight, bots should be a peer of SuperAgent — own module, own state, own panel entry, own lifecycle — and GitHub bots should be created from what `gh` reports.

## What Changes

- **BREAKING** Bots become a peer module (`src/bots/`) with its own DSH plugin entry, its own state (own SQLite database, own state-directory lock, own secret files), its own management HTTP prefix, its own health entries, and its own panel entry (sidebar entry plus main panel). SuperAgent no longer creates, stores, runs, serves or displays bots: the `github-bots` panel tab and the `/orchestrator/api/github-*` routes are removed.
- **BREAKING** Bot Sessions, bot tools, bot prompts, the bot control plane and the runner move out of SuperAgent (`src/app/sessions.ts`, `src/app/tools/bot.ts`, `src/app/github-bots.ts`, `src/bots/github-runner.ts`) into the Bots module. The `dsh-superagent-bot` agent preset stays in the bundle patch, declared for the Bots module.
- Existing GitHub bot definitions, issue bindings and App secrets are imported once from the orchestrator database and state directory into the Bots store. The orchestrator tables stay behind inert; no SuperAgent code reads them.
- GitHub Bot definitions are discovered through `gh`: the module lists the App installations the configured `gh` account can access, keeps the ones that can reach the configured repository, and **automatically creates** a Bot for each App it has not seen — `app_login` (`<slug>[bot]`), `app_id`, `installation_id`, default idle and round limits, and a persona derived from the App's name and description. Re-discovery refreshes App identity fields and never overwrites an operator's persona or limits.
- The App private key stays the one thing `gh` cannot supply: a discovered Bot is not usable until its key is supplied once (write-only), and a binding cannot be created for a Bot without one. The operator no longer types App identity by hand; manual creation remains for accounts that cannot list installations, takes the App private key up front, and is verified against GitHub with an App JWT (`GET /repos/{owner}/{repo}/installation` and `GET /app/installations/{id}`) instead of being trusted.
- The Bots module covers forum bots as well: it hosts the forum BotRunner and manages forum bot definitions and thread bindings through the forum HTTP API with an operator account. The forum server stays the owner of forum bot state, and its API and CLI semantics do not change.
- The existing safety properties are kept: bounded rounds, Gate-pending blocking, reserve→post→confirm with epoch-scoped markers, and fail-closed pauses that owe the owner an escalation. The relationship with SuperAgent becomes narrow and read-only: Bots reads a SuperAgent intake advisory (agent login, repository, whether the GitHub Source observes comments and issues, the Policy `bots` list) to decide whether its turns can reach SuperAgent and to report misconfiguration. Bots never writes SuperAgent settings or Policy.
- The in-flight changes `add-github-user-bots` (complete, unarchived) and `add-forum-user-bots` (in progress) must have their storage, panel, route, session-placement and bot-creation decisions reconciled with this change.

## Capabilities

### New Capabilities

- `bots`: The peer Bots module — what it owns (GitHub bot definitions and issue bindings, forum bot management through the forum API, Bot Sessions and workspaces, runners, health, its own state and secrets), its own management API and panel entry, its boundary with SuperAgent (read-only intake advisory, no Policy or settings writes), and the one-time import of existing GitHub bot data.
- `github-bot-discovery`: Discovering GitHub App installations through `gh`, automatic Bot creation from what `gh` reports, identity reconciliation on re-discovery, manual creation verified with the App's own key for accounts that cannot list installations, and credential readiness (a Bot without an App private key cannot be bound or post).
- `forum-bot-management`: The Bots module's forum surface — hosting the forum BotRunner and managing forum bot definitions and thread bindings through the forum HTTP API with an operator account, without changing forum-server semantics.

### Modified Capabilities

None in `openspec/specs/` (the main spec set is empty). This change supersedes storage, panel, route, session-placement and bot-creation decisions recorded in the in-flight deltas of `add-github-user-bots` and `add-forum-user-bots`; reconciling those changes is part of this change's work.

## Impact

- New: `src/bots/**` — plugin entry, runtime, store, sessions, tools, GitHub App adapter, `gh` discovery, GitHub and forum runners, prompts, HTTP routes, and the Bots panel; new package exports and `tsdown.config.ts` entries; a new `cordis.patch.yml` entry.
- SuperAgent loses its bot parts: `src/app/sessions.ts` (bot role, `ensureBot`, `runBotTurn`, `cancelBot`, `botRound`, bot decoration, bot preset re-selection), `src/app/tools/bot.ts`, `src/app/github-bots.ts`, `src/app/store.ts` (`githubBots`), `src/app/migration.ts` (the v12 tables become legacy), `src/app/runtime.ts` (`botRunner`), `src/app/http.ts` and `src/app/api.ts` (bot routes), `src/client/app.tsx`, `src/client/route.ts` (`github-bots` tab), `src/client/github-bots.tsx`, `src/client/locales.ts` (`ghbot*` keys). SuperAgent gains a read-only intake advisory for bots.
- Shared: `src/sources/github-read.ts` (the issue snapshot must accept the Bots module's own reader) and `cordis.patch.yml` (who declares the bot preset).
- Tests: `tests/github-bots.spec.ts`, `tests/bot-sessions.spec.ts`, `tests/panel-github-bots.spec.tsx`, `tests/forum-bots.spec.ts`, `tests/store.spec.ts`, `tests/migration.spec.ts`, `tests/http.spec.ts`, `tests/runtime.spec.ts`, `tests/bundle-patch.spec.ts`, `tests/docs.spec.ts`, `tests/class-docs.spec.ts`, `tests/locales.spec.ts`, plus new Bots-module tests.
- Docs: `docs/001-domain.md`, `docs/002-authorization.md`, `docs/003-execution.md`, `docs/005-panel.md`, `docs/006-deployment.md`, `docs/007-architecture.md` (its module and test tables must list every file), `SETUP.md`.
- OpenSpec: the artifacts of `add-github-user-bots` and `add-forum-user-bots` need reconciling.
- Dependencies: none new; `gh` is already required and App JWT minting stays on `node:crypto`.
