# Design

## Context

See [proposal.md](proposal.md) for motivation and [specs](specs/) for required behavior.

- **Where bots live today.** GitHub persona bots are implemented end to end inside dsh-superagent: control plane in `src/app/github-bots.ts` over the orchestrator SQLite tables created by `migrateTo12` (`src/app/migration.ts:96-104`), secret files under `<stateDir>/github-bot-secrets/`, Bot Sessions inside `src/app/sessions.ts` (`botSessionId`, `ensureBot`, `runBotTurn`, `cancelBot`, `botRound`, the bot branch of `decorate`, bot preset re-selection), structured tools in `src/app/tools/bot.ts`, the App adapter and runner in `src/bots/github-app.ts` and `src/bots/github-runner.ts`, routes `github-bots` / `github-issue-bindings` in `src/app/http.ts` and `src/app/api.ts`, the runner composed and started by `Runtime` (`src/app/runtime.ts`), and the `github-bots` tab in `src/client/route.ts` / `src/client/app.tsx` / `src/client/github-bots.tsx` with `ghbot*` strings in `src/client/locales.ts`.
- **Forum bots are in flight.** `add-forum-user-bots` makes the forum server the owner of bot definitions, bindings and limits (`src/forum/store.ts`, `src/forum/server.ts`, `src/forum/cli.ts`, `src/sources/forum-api.ts`; store and API partly implemented, 5 of 26 tasks done) and plans a runner plus Bot Sessions inside dsh-superagent, with no panel. Its design explicitly excludes a panel, so the forum surface is new behavior here.
- **The two in-flight changes are not archived.** `add-github-user-bots` is complete (27/27) and unarchived; `openspec/specs/` is empty. Nothing is released, so storage and routes can move without a compatibility window, but the deltas of both changes must be reconciled with this one.
- **How bots reach SuperAgent.** A bot comment is an ordinary GitHub comment; the GitHub Source admits a listed bot only as an inferred candidate (`src/policy.ts`, Policy `bots` in `src/sources/github.ts:71-73`), and `observeComments` / `observeIssues` default to false. The forum Source admits listed bots on allowed boards (`src/sources/forum.ts:72-86`). So whether a bot's turn can reach SuperAgent is SuperAgent's configuration, which the runner currently reads directly from the orchestrator (`Runtime`'s `github()` closure).
- **The `gh` read path is repository-restricted.** `Commands.path()` (`src/infra/commands.ts`) rewrites every `api` call to `repos/{repository}/…` and rejects absolute paths, and `githubIssueSnapshot(commands, number)` (`src/sources/github-read.ts:187`) takes a `Commands`. App discovery needs absolute endpoints (`/user/installations`, `/apps/{slug}`), so it cannot go through `Commands`.
- **Panel and bundle shape.** The package has one client bundle (`src/client/index.tsx` → `lib/client.js`, loaded as module id `dsh-superagent`) that registers one main panel and one sidebar entry (`PANEL_ID = 'dsh-superagent'`); panel strings are `['zh','en']` pairs registered per namespace through `ctx.locale.register`. The bot agent preset `dsh-superagent-bot` is declared in `cordis.patch.yml` (order 92).
- **Repository test contracts.** `tests/docs.spec.ts` requires every `src/**` file and every `tests/**/*.spec.ts(x)` to appear in the `docs/007-architecture.md` Modules/Tests tables, `tests/class-docs.spec.ts` requires a JSDoc block before every class in `src`, and `tests/locales.spec.ts` requires zh/en key and placeholder parity.
- **Constraints.** No new external dependencies; SuperAgent Policy, eval and admission stay unchanged; the forum server keeps owning forum bot state; single-writer enforcement for GitHub posting stays a state-directory lock plus marker dedup.

## Goals / Non-Goals

**Goals:**
- A Bots module that owns its entry point, state, secrets, sessions, runners, management API and panel entry, with SuperAgent free of bot code.
- The existing safety invariants preserved unchanged: bounded rounds, Gate-pending blocking, reserve→post→confirm with epoch-scoped markers, fail-closed pauses with owed owner escalations, operator-only resume and stop.
- GitHub Bot definitions created from what `gh` reports, with explicit credential readiness for the one input `gh` cannot give.
- One management surface for GitHub and forum bots, with the forum server still enforcing forum rules.
- A reconciliation path for the two in-flight OpenSpec changes.

**Non-Goals:**
- A separate npm package or DSH bundle: Bots stays in this repository and this package, as a peer plugin entry and module.
- Changing forum-server semantics, or copying forum bot state into the Bots module.
- Changing SuperAgent Policy, eval, admission, or the agent account's identity.
- PR bindings, webhooks, per-caller ownership enforcement, model routing for bots, or bots acting on Tickets, Assignments or Decisions.
- Renaming the `dsh-superagent-bot` preset id (see Decision 5).

## Decisions

### 1. A peer module with its own plugin entry, inside this package

`src/bots/` becomes the Bots module, a sibling of `src/app/` rather than a part of it:

- `src/bots/index.ts` — the Cordis plugin entry (`name = 'dsh-bots'`), exported as `./bots` in `package.json` and built by a new `tsdown` entry; `cordis.patch.yml` inserts it next to `dsh-superagent`.
- `src/bots/runtime.ts` — the Bots composition root (store, sessions, discovery, runners, HTTP registration, health, shutdown), mirroring how `Runtime` composes SuperAgent but owning only bot concerns.
- `src/bots/store.ts` — Bots-owned persistence and the GitHub round state machine (moved from `src/app/github-bots.ts`, minus the orchestrator `Store` dependency).
- `src/bots/sessions.ts` and `src/bots/tools.ts` — Bot Sessions and structured bot tools (moved from `src/app/sessions.ts` and `src/app/tools/bot.ts`).
- `src/bots/github/` — `app.ts` (App adapter), `cli.ts` (the Bots `gh` runner), `discovery.ts`, `prompts.ts`, `runner.ts`.
- `src/bots/forum/` — the forum runner and prompts.
- `src/bots/http.ts` and `src/bots/api.ts` — the Bots management API and its type-only client contract.
- `src/client/bots/` — the Bots panel (`index.tsx` registering its own main panel and sidebar entry, its own locale namespace and pages).

Why a plugin entry rather than more code inside `dsh-superagent`: a peer needs its own lifecycle, its own `inject` list and its own configuration, so that stopping, restarting or misconfiguring SuperAgent does not take bots with it. Why not a separate package: the user's choice is a same-repository module; a second package would duplicate the build, the DSH client manifest and the shared infra for no behavior gain here.

Alternative considered: keep one plugin entry and mount Bots from `Runtime`. Rejected — it leaves bots owned by SuperAgent's lifecycle and configuration, which is the thing being removed.

### 2. Bots owns its state: its own database, lock and secrets

The Bots module opens its own SQLite database (`<botsStateDir>/bots.sqlite`, WAL, file mode 0600, as the orchestrator store does) under its own `proper-lockfile` lock on its state directory, with its own schema version and migration list. App secrets live under `<botsStateDir>/secrets/<botId>.pem` (directory 0700, file 0600). Nothing in the Bots module opens the orchestrator database, except the one-time import in Decision 3.

Why: sharing the orchestrator database would keep bots inside SuperAgent's schema ownership and state-directory lock, so SuperAgent could not be reconfigured or stopped independently, and two modules would own migrations for one file. The GitHub round state machine, table shapes, the partial unique live-binding index, the marker format and the secret handling move unchanged; only the database handle and file path change.

Alternative considered: keep the tables in the orchestrator database and pass a narrow handle to Bots. Rejected — it keeps the coupling the change exists to remove, and it makes "SuperAgent stopped" and "bots keep running" impossible to honor.

### 3. One-time import from the orchestrator state, then never again

Bots config takes an optional `importFrom` (an absolute SuperAgent state directory). On start, when `importFrom` is set, the Bots store has no import marker, and its bot table is empty, the module:

1. opens `<importFrom>/orchestrator.sqlite` read-only and reads `github_bots` and `github_issue_bindings` (both created by `migrateTo12`),
2. copies the definitions and bindings into its own tables and the `<importFrom>/github-bot-secrets/*.pem` files into its own secret directory, in one Bots transaction,
3. records an import marker in its own key-value table.

The import is idempotent (a second start sees the marker), leaves the Bots store unchanged when it fails (the copy is one transaction and the marker is written with it), and never writes to the source. After it, no Bots code reads the orchestrator tables. The orchestrator tables stay behind inert: `migrateTo12` keeps creating them so existing databases and the migration tests stay valid, and no SuperAgent code reads them.

`node:sqlite` read-only opening must be verified on the supported Node versions during implementation; if it is unavailable, the import reports that it cannot run and the operator recreates bots through discovery, which is the normal path for new deployments anyway.

### 4. Bots configuration, all optional, inactive when unset

The Bots entry is inserted enabled, with every config field optional, so an existing deployment keeps starting:

- `stateDir` — absolute path; without it the module stays inactive (no store, no runners), and its API and panel report that it is not configured.
- `github: { repository, cli }` — the repository bots act on and the `gh` command (name or absolute path) used for reads and discovery. Bots resolves its own account login with `gh api user`; it does not read SuperAgent's deployment.
- `forum: { url, token }` — the forum server and the account Bots uses for management and runner calls.
- `importFrom` — Decision 3.

Why its own configuration: a peer cannot depend on SuperAgent's settings being present or correct. The cost is duplication — an operator normally points `github.cli` and `github.repository` at the same values as SuperAgent's GitHub Source — which the deployment docs must state, and which Decision 5's advisory makes visible when the two disagree.

### 5. The boundary with SuperAgent: a read-only intake advisory

Bots never reads SuperAgent's store, settings or sources directly. SuperAgent exposes one read-only advisory on its existing `orchestrator` service, describing what a bot's turn needs in order to reach it:

- the agent account login and the repository SuperAgent watches,
- for GitHub: whether the Source is enabled and configured, whether it observes comments and issues, and the Policy `bots` logins,
- for the forum: whether the Source is enabled and configured, which boards it listens to, and the Policy `bots` logins.

Bots obtains it with an optional lookup of that service. The advisory is used for two things only: activation (Decision 8 and Decision 9) and health reporting (an unlisted bot login, a repository mismatch, a Source that does not observe the conversations a binding uses). Bots never writes SuperAgent settings or Policy; adding a bot login to the Policy `bots` list stays an operator action in SuperAgent's settings, and the Bots panel says so where the mismatch is reported.

When SuperAgent is not deployed at all, the advisory is absent, and Bots stays inactive with the reason "no SuperAgent intake". That is the correct fail-closed outcome: bots exist to question SuperAgent, and posting into a void would only burn round budgets.

Alternative considered: keep gating on SuperAgent's source flags by reading `orchestrator.sources` from Bots. Rejected — it reaches into SuperAgent internals and would break on any refactor of its source registry.

### 6. Bot Sessions move out; the preset id stays; SuperAgent must ignore bot sessions

`src/bots/sessions.ts` owns everything bot-related that `Sessions` does today: the `bot-<bindingId>-actor|gate` ids, `ensureBot`, `botRound`, `runBotTurn`, `cancelBot`, the bot branch of decoration (bot system-prompt section, `registerBotTools`, `tools.restrict({ allow: [] })`), and re-selecting the bot preset when DSH picks another one for a bot session. It injects only the DSH services it needs (`agents`, `sessionController`, `sessionPersistence`, `workspaceRegistry`, `permissionPresets`, `tools`, `systemPrompt`, `llm`, `agentPresets`). Per-binding workspaces move under `<botsStateDir>/workspaces/<bindingId>/materials/`.

The preset id stays `dsh-superagent-bot` and its declaration stays in `cordis.patch.yml`, re-commented as the Bots module's preset. Renaming it would strand existing Bot Sessions, which keep the preset they were created with and cannot be re-selected after their first turn. Renaming is a follow-up that must come with a session migration.

Removing the bot branch from `Sessions` means SuperAgent's `decorate` no longer recognizes bot agents and would fall through to its subagent limiter. SuperAgent MUST skip session ids it does not own — at minimum the `bot-` prefix — so a Bot Session is never decorated, limited or cancelled by SuperAgent. This is a required SuperAgent-side change, not an optional cleanup.

### 7. GitHub App discovery through `gh`

Discovery uses the Bots `gh` runner (Decision 10) with the account the configured CLI is signed in to, and needs no App credential:

1. list the App installations that account can access (`GET /user/installations`, paginated),
2. keep the installations that can reach the watched repository: the repository appears in `GET /user/installations/{id}/repositories`, or the installation selects all repositories of an account that owns the watched repository,
3. read App metadata (`GET /apps/{app_slug}`) for `name` and `description`, and derive the bot login as `<slug>[bot]`,
4. for each kept App whose login matches the Policy `bots` pattern (`/^[A-Za-z0-9-]+\[bot\]$/`) and is neither dismissed nor already defined, create a Bot with the App id, installation id, default idle seconds (180) and maximum rounds (6), and a persona derived from the App's name and description (a neutral default when both are empty),
5. for an App that already has a Bot, refresh `appId` and `installationId` when they changed, and leave persona, idle seconds and maximum rounds alone,
6. report, without deleting anything, a Bot whose App is no longer discovered.

**Verified against a real account (task 5.2).** With a plain `gh` login (an OAuth or personal token with `repo`, `read:org`, `gist` and `workflow`), `GET /apps/{app_slug}` works, but `GET /user/installations` answers 403 ("You must authenticate with an access token authorized to a GitHub App in order to list installations"), `GET /user/installations/{id}/repositories` answers 404 and asks for `read:user`, `GET /orgs/{org}/installations` asks for `admin:org`, and `GET /repos/{owner}/{repo}/installation` and `GET /app/installations` answer 401 ("A JSON web token could not be decoded"). GraphQL exposes no installed-apps field. Listing installations therefore needs a token that a GitHub App authorized; a plain login can read App metadata only.

Discovery keeps the endpoints and behavior above: an App-authorized account gets automatic creation, and any other account gets a health entry saying that installations cannot be listed, with nothing created and nothing changed.

**Manual creation is verified with the App key, not with `gh`.** Because a plain login cannot prove that an installation reaches the watched repository, manual creation takes the App private key together with the App id and installation id. Bots signs a short-lived App JWT with that key (`appJwt` in `src/bots/github-app.ts`) and calls, over the App REST client (`GithubApp`) and never through the `gh` CLI, `GET /repos/{owner}/{repo}/installation` — the App must be installed on the watched repository — and `GET /app/installations/{installation_id}` — the installation must belong to that App and its id must match. A definition that fails either check is rejected with nothing created; a verified one stores its key write-only and is ready. No response returns the key or a token. `GET /apps/{app_slug}` through the Bots `gh` runner may still supply the App's name and description for a derived persona.

Discovery runs when the Bots module activates and when the operator asks for it (`POST bots/github/discover`). It never creates a binding, never posts, and never touches a binding's round state. Dismissal is a Bots-side record of an App login the operator does not want; a dismissed App is skipped by every later discovery until restored.

**Credential readiness.** A Bot records whether an App private key has been supplied. A Bot without one is reported as not ready, cannot be used to create a binding, and never posts; supplying the key is write-only and never returned. This is what makes auto-creation safe: discovery can create definitions for every App that reaches the repository — including Dependabot or CI Apps — because none of them can act until an operator both supplies a key and creates a binding.

### 8. Management API and panel entry

The Bots module registers its own web-server prefix (`/bots/api/…`) with the same protections SuperAgent's management API uses: a specific, non-wildcard, loopback bind address, and a same-origin check on the request. The check moves to a shared helper under `src/infra/` so one implementation serves both modules rather than being copied. Routes cover bots, bindings, discovery, dismissal, credentials and state; secrets stay write-only.

The client bundle registers a second main panel and sidebar entry (`dsh-bots`) with its own locale namespace and its own pages, so Bots appears next to SuperAgent in the sidebar instead of as one of its tabs. The `github-bots` tab, its page, its routes and its `ghbot*` strings leave SuperAgent; the Bots panel reuses the existing control and widget components.

### 9. The forum surface

The Bots module hosts the forum runner and the forum management surface; the forum server stays the owner of state and rules. Bots keeps no forum bot or binding state: it calls the forum HTTP API (`src/sources/forum-api.ts`) with the configured account for management and runner operations, submits actor replies and Gate decisions with the forum's generation-scoped idempotency keys, and surfaces the forum's rejections instead of retrying around them. The runner activates only when the forum connection is configured and the advisory (Decision 5) reports that forum conversations can reach SuperAgent; otherwise it stays inactive, consumes no round, posts nothing, and reports why.

The forum account Bots uses must satisfy the forum's rules (a person who owns the bots and authors the threads for management; the configured runner login for runner endpoints), which the deployment docs must state. Where `add-forum-user-bots` planned a runner and Bot Sessions inside SuperAgent with no panel, this change takes that placement over.

### 10. The Bots `gh` runner and the shared issue snapshot

Bots owns a small `gh` wrapper (`src/bots/github/cli.ts`): `execFile` with the configured CLI, a timeout, an abort signal, JSON parsing, sanitized errors, and an allowlist of API paths — the watched repository's `repos/{owner}/{name}/…`, `/user`, `/user/installations…`, `/apps/{slug}`. It exists because `Commands` rewrites every call into the configured repository and rejects absolute paths, which discovery cannot use. App-JWT verification of manual creation does not go through this runner: it needs the App's own credentials and uses the App REST client.

`githubIssueSnapshot` in `src/sources/github-read.ts` narrows its parameter from `Commands` to the structural subset it uses (`api`, `pages`), so Bots can read issue state and conversations with its own runner while SuperAgent's callers keep working. Nothing else in `src/sources/` changes.

### 11. Health

The Bots module owns its own health board and entries (`bots`, `bots-github`, `bots-forum`, `bots-discovery`), so no name can collide with a SuperAgent entry. Each entry reports state, skipped reasons and the last problem; the Bots panel shows them.

### 12. Reconciling the in-flight changes

- `add-github-user-bots`: its storage, route, panel and manual-creation decisions are superseded here. Its deltas must be updated to point at the Bots module (or the change archived first, since it is complete), so the repository does not carry two contradictory descriptions of GitHub bots.
- `add-forum-user-bots`: its runner placement (inside SuperAgent), its "no panel" non-goal and its Bot Session placement are superseded here; its forum-server work (store, API, CLI) stands. Its artifacts must be updated accordingly, and its remaining tasks must not re-introduce a SuperAgent-hosted runner or panel.

Archiving order matters: `add-github-user-bots` should be archived or updated before this change is applied, so that main specs do not gain a `github-bots` capability that this change immediately contradicts.

### 13. Tests and documentation

New Bots tests cover the store and round state machine over the Bots database, the import (once, idempotent, failure changes nothing), discovery (filtering, auto-create, reconciliation, dismissal, credential readiness, failure handling, manual verification), Bot Sessions and workspaces, the runners' activation and cycle ordering, the management API's access control and secret non-exposure, and the panel flows. Existing tests that reach into `src/app/github-bots.ts`, `src/app/tools/bot.ts`, the bot parts of `src/app/sessions.ts`, the orchestrator bot routes or the `github-bots` tab are updated or replaced. `docs/007-architecture.md`'s module and test tables must list every new and moved file, every class needs its JSDoc block, and the Bots locale namespace needs zh/en parity.

## Risks / Trade-offs

- [Two modules, two configurations for GitHub] → Bots resolves its own repository and `gh` CLI; the advisory reports a mismatch with SuperAgent's repository or agent login in health, and the deployment docs state that both normally point at the same wrapper and repository.
- [Discovery sees Apps the operator never wanted] → auto-created Bots are inert until a key is supplied and a binding exists; dismissal keeps an unwanted App out of later discovery.
- [The discovery endpoints are unavailable for a plain login] → verified: only an App-authorized token can list installations, so discovery reports that installations cannot be listed without partial creation, and manual creation verified with an App JWT remains the fallback.
- [The import cannot read the orchestrator database safely] → read-only open is verified first; if it is unsupported the import reports that it cannot run and bots are recreated through discovery. No Bots code writes to the source.
- [A bot agent is decorated or limited by SuperAgent after the move] → SuperAgent explicitly skips session ids it does not own, with a test that a `bot-` session is untouched.
- [Bot Sessions created before the move keep the old preset and workspace paths] → the preset id is unchanged, and the import copies definitions and secrets; workspaces are recreated under the Bots state directory, and prior material files are not migrated (they are inputs to future rounds only, and a resumed binding starts a new budget anyway).
- [A second Bots runtime on a different state directory could double-post] → unchanged from today: single-writer enforcement is the Bots state-directory lock plus marker dedup, documented as a single-deployment assumption.
- [The forum account Bots uses must satisfy forum ownership rules] → documented in deployment docs; forum rejections are surfaced in the panel rather than worked around.
- [The two in-flight changes contradict this one until reconciled] → Decision 12 and its tasks; apply must not start before `add-github-user-bots` is archived or updated.
- [Docs and class-doc tests fail on any unmoved file] → the module and test tables and JSDoc blocks are part of the tasks, not follow-ups.

## Migration Plan

1. Land the shared pieces first: the same-origin helper under `src/infra/`, the narrowed issue-snapshot reader, and SuperAgent's read-only intake advisory plus its skip of non-owned session ids.
2. Land the Bots module (entry, store, sessions, tools, `gh` runner, discovery, runners, HTTP, panel) with the orchestrator bot code, routes, tab and strings removed in the same change, so no state has two owners.
3. Import: enable the Bots entry with `stateDir`, `github` and `importFrom` pointing at the existing SuperAgent state directory; the first start copies definitions, bindings and secrets and records the marker. Later starts ignore `importFrom`.
4. For GitHub bots, discovery recreates App identity from `gh` when the account can list installations; otherwise each Bot is created manually with its App private key and verified with an App JWT. Supplying each App private key once is required before a binding can be created.
5. Forum: configure `forum.url` and `forum.token` once `add-forum-user-bots`'s server-side work is in place; forum bots appear in the Bots panel.
6. Rollback: disable the Bots entry. Bot state stays in the Bots state directory; SuperAgent has no bot routes or tab to fall back to, so rollback means re-enabling Bots, not reverting to the old surface. The orchestrator's inert tables and secret files are left in place and can be deleted by hand.

## Open Questions

- Whether the Bots preset id should be renamed to a `dsh-bots` name in a later change, together with a migration for existing Bot Sessions.
- Whether Bots should later get its own model configuration instead of the default DSH model.
