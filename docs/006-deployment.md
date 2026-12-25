# 006 Deployment

Use this guide to install, configure and operate dsh-superagent. It covers accounts, startup checks, upgrades and troubleshooting, building on [001 Domain model](001-domain.md) through [005 Panel](005-panel.md).

## What runs

- **A dedicated DeepSeek Harness profile**, called `superagent` in this guide. Create it from the Web profile template. It loads the bundle and serves its panel on `127.0.0.1`. Keep it separate from the profile you work in: the plugin changes process-wide `PATH` and git settings, and its process needs independent restarts and upgrades.
- **An agent GitHub account.** The agent comments, pushes branches and opens pull requests as this account, through a GitHub CLI signed in only as that account.
- **Optional:** a Feishu bot for chat requests.
- **Optional:** the peer Bots module (`dsh-bots`), which runs persona bots from a state directory of its own. It is a plugin entry next to `dsh-superagent` in the bundle and stays inactive until a profile gives it a `stateDir`.

Plugin configuration holds the state directory and machine limits. Use the panel for everything else: Sources for the repository and accounts, Policy for allowed lists, and Execution for worker directories and commands.

### Permissions and isolation

The bundle defines `dsh-superagent-worker` for Executors and `dsh-superagent-router` for the main Session. They appear in the DeepSeek Harness preset list but are intended only for dsh-superagent. Do not select them for personal Sessions or disable their configuration rows. The application needs them to create and resume its Sessions.

Opening a blank managed Session in the Web UI can select the profile's default preset. dsh-superagent restores its role-specific preset before the first turn.

Both presets run with `danger-full-access` as the operator's OS user and read messages from subscribed Threads. Account wrappers choose the agent's credentials by default; they do not isolate the process. A worker can execute programs by path and read the operator's home directory. For isolation, use a dedicated OS account containing only the agent's credentials.

## Prerequisites

- Node.js 22.19+ or 24+, pnpm, git 2.32+ and Python 3.8+
- GitHub CLI (`gh`) 2.48 or later. Source CLI fields must point to `gh` or `lark-cli` wrappers; the host relies on their subcommands and output formats.
- A repository on github.com; GitHub Enterprise Server is not supported. To create a checkout per Ticket, keep a local clone from which the prepare command can add worktrees. Install `git-lfs` if that repository uses Git LFS.
- A model provider configured for DeepSeek Harness. dsh-superagent uses the profile's default model unless the Eval or Execution settings name another.
- For Feishu: `lark-cli` (tested with 1.0.90) and a Feishu or Lark app with a bot

## Accounts

### Agent GitHub account

1. Create a GitHub user account for the agent and give it write access to the repository. A GitHub App cannot be the agent, because dsh-superagent reads the account's notifications.
2. Give it a GitHub CLI that uses only its own credentials:

   ```sh
   mkdir -p ~/.local/bin
   cat > ~/.local/bin/gh-agent <<'EOF'
   #!/bin/sh
   GH_CONFIG_DIR="$HOME/.config/gh-agent" exec gh "$@"
   EOF
   chmod +x ~/.local/bin/gh-agent
   gh-agent auth login
   gh-agent api user --jq .login
   ```

   Sign in as the agent account; the last command prints its login. dsh-superagent reads the login the same way.

### Feishu bot (optional)

1. Create a self-built app with the bot capability. Grant it the permissions to receive message events, read and send chat messages, and read chat members, then publish the app version.
2. Give the bot its own `lark-cli` configuration, restricted to the bot identity, and a wrapper:

   ```sh
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent" lark-cli config init --app-id <cli_…> --app-secret-stdin
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent" lark-cli config strict-mode bot --global
   cat > ~/.local/bin/lark-bot <<'EOF'
   #!/bin/sh
   export LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent"
   exec lark-cli "$@"
   EOF
   chmod +x ~/.local/bin/lark-bot
   ```

   The first command reads the app secret from standard input. Use a separate configuration directory: `lark-cli` allows one profile per app id, and your personal configuration may already contain a user login for that app.

   The host refuses a CLI that can act as a user. It reads the app id, Feishu/Lark brand and bot `open_id` from the bot configuration.

   Both configurations share the keychain entry for the app secret. To remove only the bot configuration, delete its directory; do not run `lark-cli config remove`, which would affect the shared secret.

### Persona bots (GitHub Apps)

A persona bot holds a bounded conversation on one issue under its own GitHub App identity, separate from the agent account. The peer Bots module (`dsh-bots`) owns every Bot definition, binding, App key and Bot Session, as described in [Bots module](#bots-module) below; SuperAgent holds none of it. Each bot needs a GitHub App installed on the repository:

1. Create a GitHub App (one per persona bot). Grant it repository permission **Issues: Read and write** so it can read and comment on issues; no other permissions are needed. Install it on the target repository.
2. Let the Bots module discover it, or collect the fields a manual definition needs:
   - **App login** — the App's `name[bot]` login (for example `reviewer[bot]`). It must match `/^[A-Za-z0-9-]+\[bot\]$/`: no dots or underscores, because the GitHub Source Policy `bots` list admits only that shape and an incompatible login could never reach superagent.
   - **App ID** — the App's numeric id, shown on its settings page.
   - **Installation ID** — the id of the App's installation on the repository, from `GET /repos/{owner}/{repo}/installation` or the installation's settings URL.
   - **Private key** — generate a private key on the App's settings page and download the PEM file.
3. Create the Bot in the **Bots** panel, under **GitHub bots**. With an account a GitHub App authorized, **Discover now** creates the definition from the App's own identity; supply the PEM once with **Supply key**. Otherwise **New bot** takes the four fields above, and Bots verifies them with a short-lived App JWT before anything is created. The key is write-only: it is stored as a restricted file (mode `0600`) under the Bots state directory's `secrets/` and is never returned by the API or panel. The bot row keeps only the App login, App id, installation id, persona and limits.
4. Add the bot's `app_login` to the GitHub Source Policy `bots` list, and enable the source's `observeComments` and `observeIssues` flags (both default off). A bot comment reaches superagent only as an inferred candidate, and only when the source observes it; the runner reports a bound bot whose login is missing from the Policy list in health.
5. Create an issue binding pairing an actor Bot with a distinct Gate Bot. The runner belongs to the Bots module, so it starts with that module: give the `dsh-bots` entry a `stateDir`, `github.repository` and `github.cli`, and restart the profile if you changed them.

The Bots module mints credentials server-side: it signs a short-lived RS256 JWT with the App private key (`node:crypto`, no extra dependency), exchanges it at `POST /app/installations/{installation_id}/access/token` for an installation token, and caches that token until near expiry. Comments post under the App identity with an embedded marker so retries and crashes never duplicate a round. Reading issue state and comments goes through the Bots module's own `gh` runner; no bot credential is used for reads. Treat the private key as a privileged credential and back up the Bots state directory's secret files with its database.

### Persona bots (forum threads)

A persona bot holds a bounded conversation on one forum thread under its own bot-flagged forum account, separate from the agent account. The forum server still owns the Bot definitions, the thread bindings and every limit — active state, open thread, pending Gate, idle threshold and round budget. That ownership did not change when bots left SuperAgent: the peer Bots module (`dsh-bots`) only runs the turns and writes through the forum's runner endpoints, and it keeps no forum bot or binding state of its own.

1. **Serve the forum with a runner account.** Name the agent's own forum account, the one whose token the Forum Source uses:

   ```sh
   dsh-superagent-forum serve --db <path> --runner <agent forum login>
   ```

   Runner endpoints accept only that account; without `--runner` every runner call is refused with `403`.

2. **Give the Bots module that account.** Set `forum.url` and `forum.token` on the `dsh-bots` entry to the same server and to the runner account's access token. This one account plays every role: the forum authorizes it as the runner; it is a person, because the forum lets only a human own bots and only a thread's author bind them, so that person owns the bots and authored the threads they are bound to; and it is the agent's own forum account, whose login a bot mentions to reach SuperAgent.

3. **Create the Bots and bind a thread** through the Bots panel, the Bots management API or the forum CLI, as that person; `SETUP.md` lists the commands. A thread needs two distinct Bots, an actor and a Gate, and a post has one live binding at a time. The forum decides each request: a binding from someone who did not author the thread, or a second live binding on a post, is refused with the forum's own reason, and the Bots panel shows that reason without creating anything or retrying.

4. **List the Bots in the Policy.** Add each Bot login to the Forum Source Policy `bots` list. No rule, admission cell or accept mode changes for them: a Bot's messages reach superagent only as inferred candidates, and a login missing from the list causes no action, no explicit request and no Ticket. The runner skips a binding whose actor or Gate login is missing from the list and reports it on the `bots-forum` health entry.

5. **Enable and start.** The Forum Source must be on with its URL and token, and the Bots module needs its `stateDir` and forum keys. The forum runner then polls every 60 seconds — its own interval, not the Source's `pollSeconds` — and it runs a turn only while SuperAgent's read-only intake advisory reports that a bot's reply can reach SuperAgent.

Each actor reply is submitted under the forum's generation-scoped idempotency key (`actor:<binding>:epoch:<epoch>:round:<round>`), so a retried submission posts once: the forum re-checks state, idle and budget when it writes the reply, a rejected submission consumes no round and is not retried, and the forum pauses the binding at the budget and posts its own owner escalation.

The `bots-forum` entry on the Bots module's own health board reports the loop: `paused` with the reason while the forum surface is unconfigured, while SuperAgent's intake advisory is absent or reports that its Forum Source is disabled, unconfigured or waiting for setup, and while every actionable binding was skipped because SuperAgent does not listen to its board or cannot list one of its Bot logins; `error` when the forum is unreachable, the runner account is not authorized, the runner API failed, a turn failed or timed out, or an actor reply or Gate decision was not recorded; and `ready` with how many bindings await a Gate decision and how many are due for an actor action. An error on this entry never stops the rest of the application, and the loop writes nothing while it reports a problem.

**Rollback.** Pause or stop the bindings, remove the Bot logins from the Policy `bots` list, remove the forum keys from the `dsh-bots` entry, or restart the forum without `--runner`, which refuses every runner call and leaves definitions and bindings inert. No data migration is needed to roll back: the forum's bot tables are additive and can stay unused, and an older dsh-superagent never calls the runner endpoints. Nothing the runner wrote is undone, and a stopped binding stays stopped.

## Install

Run this block once, on a machine that has no `superagent` profile yet:

```sh
npm install -g @deepseek-ai/dsh@0.2.1-rc.3
git clone <this repository> dsh-superagent && cd dsh-superagent
pnpm install && pnpm build
dsh superagent --from-default-profile web --dump-config > /dev/null
dsh plugin --profile superagent add "link:$PWD"
```

The pinned version above is public; other versions must satisfy `engines.dsh` in `package.json`.

The fourth command creates `~/.dsh/profiles/superagent` from the DeepSeek Harness Web template. The fifth installs this bundle. Set `DSH_HOME` to relocate the default `~/.dsh` directory.

Run the profile-creation command only for a new installation. If the profile already exists, that command replaces it and deletes its `cordis.patch.yml`, including machine configuration. Do not use it for upgrades.

## Machine configuration

Copy [examples/profile.cordis.patch.yml](../examples/profile.cordis.patch.yml) to `~/.dsh/profiles/superagent/cordis.patch.yml`, replacing that file, and replace every `<placeholder>`. For Feishu, also enable the `dsh-superagent-feishu` entry there. The `webserver` entry sets the panel's port.

| Key | Required | Meaning |
| --- | --- | --- |
| `stateDir` | yes | Absolute path: the database, the lock, the command shims in `worker-bin`, the agent's git configuration and, by default, the Ticket directories in `work`. Back it up before upgrades |
| `promptMaxChars`, `admissionContextMaxPages`, `admissionContextTimeoutMs` | no | The largest saved prompt configuration, and how many Thread pages one assessment reads within what time |

After the first start, edit machine limits in **Settings → Deployment** or the DeepSeek Harness Plugin Manager. Changes apply without restart. `stateDir` cannot be changed there. Invalid values or unknown configuration keys prevent startup; the log identifies the key.

### Bots module

`dsh-bots` is the entry of the peer Bots module, `dsh-superagent/bots` in the bundle. Persona-bot definitions, issue bindings, App keys, Bot Sessions, runners, the management API and the panel entry belong to it; SuperAgent keeps intake only and holds no bot state. Every key is optional, so without `stateDir` the module starts inactive: it creates no store, no route and no runner, and logs that it is not configured. A key it does not use prevents startup, so a misspelled key cannot silently leave a surface or the import off.

| Key | Meaning |
| --- | --- |
| `stateDir` | Absolute path of the Bots state: `bots.sqlite` (WAL, mode `0600`), its lock, the App keys under `secrets/` (directory `0700`, files `0600`) and the per-binding workspaces. Back it up with the SuperAgent state directory |
| `github.repository` | The repository persona bots act on, `owner/name` |
| `github.cli` | The `gh` command, by name or absolute path, that Bots reads issues and discovers Apps with |
| `forum.url`, `forum.token` | The forum server URL and the access token of the forum account Bots manages and runs bots with |
| `importFrom` | Absolute path of a SuperAgent state directory to import existing GitHub bot definitions, bindings and App keys from, once |

One runtime owns a state directory at a time: it locks `<stateDir>` before opening the database, so a second runtime cannot post the same round twice. A lost lock is logged.

#### App discovery through `gh`

Bots creates a GitHub Bot definition from what the configured `gh` CLI reports about the Apps installed on `github.repository`, so App identity is never hand-copied. Discovery runs at activation and on request, and calls only allowlisted API paths through its own `gh` runner:

| Endpoint | Used for |
| --- | --- |
| `GET /user` | the login the CLI is signed in to |
| `GET /user/installations`, paginated | the App installations that account can access |
| `GET /user/installations/{id}/repositories` | whether an installation reaches `github.repository` |
| `GET /apps/{app_slug}` | the App's name and description, and the `<slug>[bot]` login |

What an account can actually call was verified against a real `gh` login (`gh` 2.108.0, an OAuth token with `repo`, `read:org`, `gist` and `workflow`):

- `GET /apps/{app_slug}` works.
- `GET /user/installations` answers `403`: "You must authenticate with an access token authorized to a GitHub App in order to list installations".
- `GET /user/installations/{id}/repositories` answers `404` and asks for the `read:user` scope; `GET /orgs/{org}/installations` asks for `admin:org`.
- `GET /repos/{owner}/{repo}/installation` and `GET /app/installations` answer `401`: "A JSON web token could not be decoded". They need an App JWT, not a user token.
- GraphQL exposes no installed-apps field on `Repository` or `Organization`.

Only a token that a GitHub App authorized can therefore list installations. With any other login discovery reports on the `bots-discovery` health entry that installations cannot be listed, creates no definition and changes none; existing Bot definitions and bindings stay as they are. A discovered Bot is inert until its App private key is supplied once, because it can neither be bound nor post without one.

**Manual creation is verified with the App key.** For an account that cannot list installations, create the Bot by hand with the App id, the installation id and the App private key. Bots signs a short-lived App JWT with that key and checks, without the `gh` CLI:

- `GET /repos/{owner}/{repo}/installation` — the App is installed on `github.repository`;
- `GET /app/installations/{installation_id}` — the installation belongs to that App and its id matches.

A definition that fails either check is rejected and nothing is created; a verified one stores its key write-only and is ready to be bound. No response returns the private key or an installation token. A request without a key is refused before any call is made.

**Readiness and dismissal.** A discovered Bot has no App private key, so it is inert: it is reported as not credential-ready, and it can neither be bound nor post until the key is supplied once. A manually created Bot carries its key in the creation request, so it is ready as soon as verification succeeds. Dismissing an App login removes that Bot's definition and its App key, and every later discovery skips it until it is restored; the dismissal is part of the Bots state, so it survives restarts. A Bot that a binding still uses cannot be dismissed, so a dismissal can never strand a binding — stop its bindings first.

**The `bots-discovery` health entry** reports each run on the Bots module's own health board: `ready` with how many Bots were created and reconciled, and which were skipped or no longer found; `error` with the reason when the account cannot be read, cannot list installations or an installation's repositories, or when an App's metadata could not be read; and `paused` when `github.repository` or `github.cli` is not configured. A failed run creates no definition and changes none, and it never throws: existing Bots and bindings stay exactly as they were.

#### Importing an existing SuperAgent installation

`importFrom` copies an existing installation's `github_bots`, `github_issue_bindings` and `github-bot-secrets/*.pem` into the Bots module. The import runs at activation and only once:

- **When it runs.** Only while the Bots store has no import marker and no Bot definition of its own. Once the marker is set the source is never opened again, so deleting or changing it afterwards changes nothing.
- **How it reads the source.** It opens `<importFrom>/orchestrator.sqlite` read-only, after probing that this Node version's SQLite refuses writes on a read-only open. It reports `unavailable` in the log and imports nothing when that probe fails, when the source database is missing or unreadable, when a Bot id is not a plain name (it becomes a secret file name) or when a Bot login is not a GitHub App bot login.
- **How it writes.** One transaction copies the definitions and bindings and writes the marker. A copy that fails part-way rolls back the rows and the marker and removes the App key files it wrote, so the Bots state stays as it was and the next start retries the same source.
- **What it never does.** It writes no row and no key file of the source. SQLite itself may create its own `-wal` and `-shm` sidecar files next to the source database when SuperAgent is not running; the database content and the key files stay unchanged.

The log line names the outcome: `dsh-bots import from <path>: imported|skipped|unavailable (<detail>)`.

**Rollback.** The import copies; it never moves. To undo it, remove `stateDir` from the `dsh-bots` entry or point it at another directory and delete the old one. SuperAgent's own state directory is unchanged, so nothing in it has to be restored.

## Start and stop

```sh
scripts/dsh-superagent start
scripts/dsh-superagent status
```

`start` runs `dsh --profile superagent` as a background process, or `dsh-<profile>` for another profile. It waits up to one minute for the runtime to become ready or report a setup requirement. On a first run it prints the missing setup information. It refuses duplicate instances, including ones started outside this script.

`stop` and `restart` request graceful shutdown and wait up to five minutes for Executors. They never force-kill the process.

`status` prints process ids, health and setup problems. For a different profile or port, use `--profile` and `--url`, or set `DSH_SUPERAGENT_PROFILE` and `DSH_SUPERAGENT_URL`.

`status`, `start` and `restart` exit with one of four codes:

| Code | Meaning |
| --- | --- |
| 0 | The service runs normally |
| 1 | It does not run, runs twice, does not answer, or its runtime reports an error; a restart may fix it |
| 2 | It runs, but a part other than the runtime, such as a Source or a Policy sync (`sync:<source id>`), reports an error; a restart does not fix it |
| 3 | It runs and waits for setup; a restart does not fix it |

A Source that is still starting counts as normal operation. So does a Feishu bot that setup could not check.

`status` returns failed parts and their details under `errors`, and setup requirements under `setup`. `start` and `restart` print those problems as lines; they exit 1 if the service never comes up. Only an intentional `stop` pauses automatic recovery.

Each profile stores control files under `.artifacts/`:

- Control files: `control/profiles/<profile>/`, containing the stop marker, lock and process id.

Open the URL DSH printed, then choose **Superagent** in the sidebar.

### Hourly check

Create the hourly check in the DeepSeek Harness profile you normally use, not in `superagent`. It must keep running when the agent service is down. Ask an agent in that profile to create an hourly schedule using this prompt, with the checkout path filled in:

```text
Check dsh-superagent: run `scripts/dsh-superagent --profile superagent status` in <checkout>. Exit 0: do nothing and say nothing. Exit 2: do not restart; tell me each part under `errors` with its detail, unless you already told me about the same ones. Exit 3: do not restart; tell me what `setup` says setup needs, unless you already told me. If it reports manually_stopped: true, leave it stopped. Otherwise (exit 1) run `scripts/dsh-superagent --profile superagent --respect-stop restart`, which exits the same way: 0 means it recovered, so say nothing; 2 and 3 are reported as above; if it exits 1 or fails otherwise, read the Troubleshooting section of docs/006-deployment.md, fix what you can, and tell me what was wrong and what you did.
```

`--respect-stop` preserves an intentional stop. Only `stop` writes the marker; `start` clears it. `restart` writes no marker, so the check can recover a restart whose shutdown timed out.

## Settings

Setup must succeed before polling or work starts. Overview lists missing requirements and links to their settings. A settings change runs setup again. If you fix something outside the application, such as CLI authentication, choose **Check again**.

1. **Sources.** Set the GitHub repository (`owner/name`) and agent CLI, for example `/home/me/.local/bin/gh-agent`. Requests normally arrive through the agent account's notifications. A new Issue or comment mentioning the account arrives on the next poll; adding a mention by editing an existing Issue body does not. Post a new comment instead. For Feishu, set the bot CLI, chats, each chat's receive-all or mentions-only mode, and whether to receive direct messages.
2. **Policy.** The two example rules can be edited or removed. Under **On each Source**, add the GitHub accounts and Feishu users who may ask for work; until a list has someone, no request can become a Ticket. With Feishu, a chat can be chosen to sync the list from, at startup and on **Sync now**.
3. **Execution.** The directory root and a prepare command. To give each Ticket a checkout of the repository:

   ```sh
   git -C /home/me/src/widgets fetch --no-tags "https://github.com/$DSH_SUPERAGENT_GITHUB_REPOSITORY.git" "${DSH_SUPERAGENT_GITHUB_PR_HEAD:-HEAD}:refs/dsh-superagent/$DSH_SUPERAGENT_TICKET" &&
   git -C /home/me/src/widgets worktree add -b "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" "refs/dsh-superagent/$DSH_SUPERAGENT_TICKET"
   ```

   List personal CLIs, such as one signed in to your own account, as blocked commands. Tickets from the Forum Source do not use these settings: their directories are created under `<stateDir>/forum` without a prepare command.
4. **Prompts.** Set the team sections: the GitHub disclosure line, review bots, the commit author and the auto-merge condition.

### Management API

The panel uses a local HTTP API that agents can also call. `SETUP.md` uses it to save settings, and the service script reads `GET state`.

Send requests to `http://<panel-host>:<port>/orchestrator/api/` with `x-orchestrator-request: 1`. The `Host` header must name the panel's bind address (`<panel-host>:<port>`; `localhost:<port>` is also accepted when the panel binds loopback). Missing headers or an `Origin` from another site receive 403.

API saves have the panel's permissions. They can change execution environment and setup account fields, unlike saves made through the main Session's tools.

Agents may rely on these routes and fields. The other routes in `src/app/api.ts` serve the panel and change with it.

| Request | Answer |
| --- | --- |
| `GET state` | What every page reads: `setup`, with `problem` and `feishuProblem`, each `null` or a setup problem with `place`, `code`, `values` and `detail`, and `accounts` once setup resolved them; `health`, an entry per part, below, with `state` (`starting`, `ready`, `paused` or `error`), `detail` and `at`; `load`, the Executor Sessions `running`, the Tickets `queued` and `maxWorkers`; `paused`; and `masterId` |
| `GET settings` | `blocks`: `policy`, `eval` and `executor`, each with its `value` and its `revision`; `sources`: the Source instances, each with `id`, `kind`, `installed`, its block's `value`, `{"enabled": …, "config": {…}}`, and `revision`, its kind's form, and its setup `problem` when it has one; `policyVersion`; and `environment`, the execution environment's `root` and `variables` |
| `GET sources` | Each Source's status: `state` (`missing`, `off`, `error`, `setup`, `starting`, `paused` or `ready`), the `health` of its parts, its setup `problem`, the last day's `stats`, the Triggers it `filtered` in that day, and the messages it `dropped` in that day, newest drop first, each with its `channel`, `preview`, `ticket` (`id` and `title`) when it was for one, its `thread` when the store has it, and `dropped.at` and `dropped.reason`, `channelGone` or `channelIgnored` |
| `PUT settings/<block>` with `{"value": …, "revision": n}` | Saves one block: `saved`, the block's new `revision`, `policy_changed` and `restarting`. `value` is the whole block, as `GET settings` holds it; a missing key takes its default |
| `POST executor/pause` with `{"paused": true}` or `false` | Pauses or resumes processing: `paused` |
| `POST setup/check` | Runs setup again by restarting dsh-superagent: `restarting: true`. Refused when setup has nothing to fix |
| `POST policy-sync/<source id>` | Syncs that Source's allowed list now: `policy`, the Source's part as saved |
| `GET prompts`, `PUT prompts` with `{"config", "baseRevision"}` | Reads the prompt configuration: `current`, with its `revision` and `config`, `defaults`, `sections`, the team sections in the order Sessions read them, `skillName`, the pattern of a team skill's name, `builtin`, the names a team skill cannot take, and `skillPrefix`, which Sessions load a skill's name under. Or saves it: the new `revision` |
| `POST tickets/<id>/retry`, `POST tickets/<id>/stop` | Retries or stops a Ticket, as the panel does |

Health entries are grouped by responsibility:

| Entry | Reports |
| --- | --- |
| `runtime` | The application itself |
| `models` | Sessions waiting on a model-budget retry |
| `evals` | Unavailable Evals from the last hour with no later judgement or dismissal |
| `assessment`, `launch`, `delivery`, `relay`, `notice`, `reply` | Stored work described in [003 Execution](003-execution.md); delivery counts waiting work, while reply covers Channel messages |
| `worker` | Executor Session event handling; appears after its first failure |
| `github`, `feishu`, `history` | Source polling, events and history recovery |
| `sync:<source id>` | Allowed-list synchronization |

The peer Bots module reports a health board of its own — `bots`, `bots-github`, `bots-forum` and `bots-discovery` — through `GET /bots/api/state` and the Bots panel; SuperAgent's `GET state` carries none of them.

A refusal has a status and `error`, its English text:

- 400: an invalid value (`issues`, each with its `path`), a failed account check (`setup`), a fixed refusal (`code` and `values`), or a body that is not JSON or is too large.
- 404: something that does not exist.
- 409: a stale revision.
- 500: anything else.

The blocks:

- `source:github`, `source:feishu`: `{"enabled": true, "config": {…}}`. GitHub's config has `repository` and `cli`, and the switches `observeIssues`, `observePulls`, `observeComments` and `observeCi`, off by default, which receive every new Issue, new pull request and comment in the repository and the default branch's CI; Feishu's has `cli`, `chats` as `[{"chatId": "oc_…", "name": "…", "listen": "mentions"}]` (or `"all"`), `directMessages`, and `otherChats` as `"none"` or `"mentions"`.
- `policy`: `{"rules": […], "sources": {"github": {"allowed": [{"id": "<login>"}], "bots": [{"id": "dependabot[bot]"}]}, "feishu": {"allowed": [{"id": "ou_…", "name": "…"}], "syncChat": "oc_…", "admission": {"oc_…": {"unlistedAddressed": "explicit"}}}}}`. `bots` lists the bots whose messages may become inferred candidates. An `admission` row is keyed by chat id, `other` or `direct` for Feishu, and by `issues`, `pulls`, `comments` or `ci` for GitHub; an unset cell takes its default (see [002 Authorization](002-authorization.md)).
- `eval`: `mode`, `timeoutSeconds` and `model`.
- `executor`: `model`, `maxWorkers`, `directory`, `prepare` and `blockedCommands`. The processing pause is a setting of its own, `paused`, which `POST executor/pause` sets.

Changing a repository or CLI runs the corresponding setup check first. A failed check returns 400 with details in `setup`. A successful account change, or any save while setup is pending, returns `restarting: true`. The API is temporarily unavailable while the application restarts.

```sh
api=http://127.0.0.1:3082/orchestrator/api
rev=$(curl -s -H 'x-orchestrator-request: 1' $api/settings | jq '.sources[] | select(.id == "github") | .revision')
curl -s -X PUT -H 'x-orchestrator-request: 1' -H 'content-type: application/json' $api/settings/source:github \
  -d "{\"value\": {\"enabled\": true, \"config\": {\"repository\": \"acme/widgets\", \"cli\": \"$HOME/.local/bin/gh-agent\"}}, \"revision\": $rev}"
```

## Setup checks

Setup uses the DeepSeek Harness subprocess service, as worker shells do. It removes environment variables whose names contain KEY, PASSWORD, SECRET or TOKEN.

Setup verifies the GitHub repository and the agent's push access, writes the worker environment, and checks that git uses only the agent credentials for github.com. A Feishu setup failure disables only the Feishu Source.

The process environment that setup writes:

- **Command shims** in `<stateDir>/worker-bin`, first on `PATH`: `gh` runs the agent's CLI; `lark-cli` runs the bot's CLI; blocked commands fail. A shim removes its own directory from `PATH` before it runs its target.
- **git configuration** in `<stateDir>/worker-gitconfig`: replaces the operator's global and system git configuration. It selects the agent CLI as the github.com credential helper, rewrites GitHub SSH addresses to HTTPS and defines Git LFS filters. Personal git settings such as an HTTP proxy do not apply. No commit identity is set here, git never prompts for credentials, and `GH_TOKEN` and `GITHUB_TOKEN` are removed.

A file in `worker-bin` or `worker-gitconfig` that dsh-superagent did not write stops setup. A Ticket directory inside a git repository whose own configuration adds credentials fails the Ticket.

## Try it

From an allowed GitHub account, open an Issue or post a comment containing `@<agent login> <request>`. Within a polling interval (one minute by default), Overview should show a Ticket. The agent acknowledges the request, works in its own Session and directory, and delivers in the original conversation. For Feishu, mention the bot in a configured chat.

## Upgrade

1. Wait until no Executor is in the middle of a turn.
2. Back up `<stateDir>/orchestrator.sqlite`.
3. Run `git pull && pnpm install && pnpm build`.
4. Run `scripts/dsh-superagent restart` and inspect its status.

A restart ends running Assignments and starts replacements with recovery notes. Team text and overridden prompt parts are retained; parts without overrides follow the new defaults. Review parts marked **Default updated** after upgrading.

A database migrated by a newer version cannot be opened by an older one. Rollback therefore requires the pre-upgrade backup. After upgrading DeepSeek Harness itself, restart the running instance so the panel loads matching artifacts.

### Agent presets

The worker and router presets move shell commands to the background after 5 seconds. A Session cannot load without its preset. Keep the `dsh-superagent-worker` and `dsh-superagent-router` rows in `cordis.patch.yml` while their Sessions are in use; otherwise resume fails with `agent-preset/not-found`.

## Troubleshooting

Setup problems appear on the overview with a link to the fix, in the panel's language; the log and the API show the English text below.

| Symptom | Cause and fix |
| --- | --- |
| `The agent GitHub CLI is not set.` | Set the agent's CLI on the GitHub card |
| `The agent GitHub CLI was not found.` | Set the wrapper's absolute path, or a command name on `PATH` |
| `The agent GitHub CLI cannot read its account` | Sign the wrapper in with `auth login` |
| `@… cannot read …` or `@… cannot push to …` | Give the agent account write access to the repository |
| `The GitHub Source names no repository.` | Set the repository, `owner/name`, on the GitHub card |
| A Ticket fails with `The prepare command failed: …` | The output names the cause, such as a wrong clone path; fix the command, then retry the Ticket |
| `git does not read the github.com credential configuration dsh-superagent writes` | Install git 2.32 or later |
| A Ticket fails with `The git configuration of the repository in … sets …` | Remove the named credential or `http.*.extraheader` settings from the clone's `.git/config` |
| `… was not written by dsh-superagent` | Move the named file out of `<stateDir>/worker-bin` or `<stateDir>/worker-gitconfig`, or choose another `stateDir` |
| `The bot lark-cli allows user identities` | Point the Feishu Source at a bot-only configuration, as in Feishu bot above |
| `The bot lark-cli does not work.` or `The bot identity of app … is …` | Check the configuration's app id and secret |
| `The Feishu bot is not a member of the chat.` | Add the bot to the chat in the chat's settings; the next attempt succeeds |
| `status` exits 2 | A part reports an error, which a restart does not fix: `errors` names each part, as listed under Management API, with its detail; each part clears its own entry once it works again |
| `bots-forum` reports `The forum runner account is not authorized (…)` | The `forum.token` of the `dsh-bots` entry does not belong to the account named by `serve --runner <login>`; put that account's token in the Bots configuration and start the forum with the runner login |
| `bots-forum` reports `<board>#<n>: Bot … is not in the Forum Policy bots list` | Add that login to the Forum Source Policy `bots` list; until then the binding is skipped and superagent takes no action on the bot's messages |
| `bots-forum` reports `The forum is unreachable` | The forum service does not answer at the `forum.url` of the `dsh-bots` entry; the loop writes nothing and tries again on the next cycle |
| `status` exits 3 | Setup waits: `setup` says what is missing, and the overview links to the setting that fixes it |
| `status` exits 1 | The service does not run, runs twice, does not answer, or its runtime reports an error; the output and the newest log say which |
| `… timed out after 90 s`, `… was stopped by …`, `… exited with code …` or `… could not run: …` | A CLI failed without printing why; run the named program by hand as the operator's user to see its own message |
| The panel says dsh-superagent is not answering | It is restarting, or did not start because of its configuration; the DeepSeek Harness log names the cause |
| `dsh-superagent configuration has keys it does not use` (log) | Remove the named keys; the message says where each value lives now |
| The log says the plugin is incompatible with the running dsh | Install a DeepSeek Harness version within the `engines.dsh` range |
| The panel shows "Failed to load plugins" after a DeepSeek Harness upgrade | Restart the running instance |
| Nothing happens after a mention | Check that the author is on the Source's allowed list, the Source is on, and processing is not paused. On GitHub, a mention added by editing an Issue's body is not received; mention the agent in a comment |
