# SETUP

Instructions for an agent that sets up dsh-superagent with its operator. If you are a person, ask your coding agent to read this file and follow it.

## How to run the setup

The setup follows [docs/000-philosophy.md](docs/000-philosophy.md): it takes as little of the operator's attention as possible.

- **Before the first question,** read only this file and `docs/000-philosophy.md`, and run the probe below once. Read nothing else until every answer is collected.
- **Ask one question per message,** about one thing. Wait for the answer before the next one. Skip a question the probe already answers.
- **Keep each message under 300 words,** unless the operator asks for more. Give each question a recommended answer the operator can accept with one word, and one sentence on why it matters.
- **Do not execute while asking.** Collect every answer, then send one message with the full plan, and execute only after the operator confirms it.
- **Never ask for a secret in the chat.** Steps that need the operator's hands, such as creating an account, signing a CLI in or entering an app secret, go into one message with the exact commands to run in their own terminal.
- **Teach the philosophy through the questions,** one sentence at a time, not as a lecture.

## 1. Probe

Run from this checkout, once, and keep the result to yourself:

```sh
node -v; pnpm -v; git --version; python3 --version; gh --version | head -1; dsh --version
gh api user --jq .login
command -v lark-cli
grep -l -E 'id: dsh-superagent\b' "${DSH_HOME:-$HOME/.dsh}"/profiles/*/cordis.patch.yml 2>/dev/null
```

- **Prerequisites:** Node.js 22.19+ or 24+, pnpm, git 2.32+, Python 3.8+, GitHub CLI 2.48+, and DSH within the `engines.dsh` range of `package.json`. A missing one becomes an item of the plan, not a question. DSH also needs a model provider; if the operator has never run DSH with a model, configuring one is an operator step.
- **Operator login:** the `gh api user` result is the operator's own GitHub login, used as the recommendation in question 5.
- **Existing profile:** a profile with a `dsh-superagent` entry is an earlier setup: ask whether to continue it, keep its configuration, and read Upgrade in `docs/006-deployment.md`.

## 2. Questions

Ask in this order, one per message, following the flow of work in [docs/001-domain.md](docs/001-domain.md): first where Triggers come from, then who may ask for work there, then what the Executor does with a Ticket. Recommendations are in brackets.

**Sources: where requests come from.**

1. **Sources.** Should the agent take requests from GitHub only, or also from Feishu chats? [GitHub only, unless the team works in Feishu.]
2. **Repository.** Which github.com repository should the agent work on, as `owner/name`?
3. **Agent account.** Which GitHub user account will the agent act as? [A dedicated account, never the operator's own: everything the agent writes appears under this name.] It may not exist yet; creating it is an operator step.
4. With Feishu: **which chats,** by name? The agent looks up their ids after the bot is configured.

**Policy: who may ask for work.**

5. **On GitHub.** Which GitHub logins may ask the agent for work? [Only `<operator login>`: the agent acts only for people on this list, and a short list keeps the team's noise low while the operator learns how the agent behaves.]
6. With Feishu: **who may ask in Feishu?** [Everyone in the first chat, kept in sync with its members.]

**Execution: what the agent does with a Ticket.**

7. **Checkout.** Which local clone of the repository should each Ticket check out from? [A new clone under `~/src/<name>`.]
8. **Commit identity.** Who should the agent's commits name as author? [The agent account, so its work is visibly its own.] Another identity, such as the operator's, goes into the Delivery requirements prompt section.
9. **Auto-merge.** Should the agent enable auto-merge on its own pull requests once they are ready and approved? [No: people merge until the agent's pull requests have been right for a while.] The agent never enables it as the agent account, so with yes it needs the GitHub CLI of another account that may merge: ask the operator to sign one in among the operator steps, and name it in Delivery requirements. With no, remove the auto-merge paragraph from Delivery requirements.

Do not ask about values with a good default; list them in the plan instead:

- profile `superagent`, a copy of DSH's Web profile kept apart from the profile the operator works in, so it restarts without closing their Sessions; port `3082`; state directory `<home>/.dsh/state/superagent` as an absolute path;
- an hourly check from the operator's own profile, which repairs dsh-superagent when it is not running;
- branch prefix `agent/`;
- accept mode `observe`, which records proactive work without doing it, and the default rules and prompt sections;
- with Feishu: the bot reads only mentions, and direct messages are on.

## 3. Plan

Send one message, under 300 words: what will be installed, the accounts and CLIs, the settings to save, the operator steps, and the defaults. Ask for one confirmation.

## 4. Execute

1. **Operator steps first.** Read the Accounts section of `docs/006-deployment.md`, write the CLI wrappers yourself, then send one message with what only the operator can do: create the agent account and, with auto-merge, sign a CLI in as the account that enables it, accept the repository invitation as the agent account, run `auth login` for each wrapper, and for Feishu create and publish the bot app and run the `config init` command with its secret. Wait until the operator says it is done, then check each login with `<wrapper> api user --jq .login`.
2. **Install and start.** Follow the Install, Machine configuration, and Start and stop sections of `docs/006-deployment.md`. Skip the `git clone` of this repository: you are in its checkout. Clone the repository of question 2 if question 7 asked for a new clone. With an existing profile, skip the `dsh superagent --from-default-profile` command, which would replace the profile and delete its `cordis.patch.yml`, and edit that file instead of replacing it.
3. **Settings.** Save them through the Management API of `docs/006-deployment.md`, in this order: the `github` Source, the `feishu` Source if used, the `policy` block with the allowed lists (for Feishu, look up the chat ids with the bot's CLI first), and the `executor` block with a prepare command from the answer to question 7. Then save the prompts with the commit identity of question 8 and the auto-merge answer of question 9 in Delivery requirements. A save that returns `restarting: true` restarts dsh-superagent: wait until `scripts/dsh-superagent status` no longer exits 1 before the next request, and read the revisions again from `GET settings`.
4. **Failures.** A refused save names the setup problem in its response body. Find it in the Troubleshooting table of `docs/006-deployment.md`, fix it, and continue. Ask the operator only for what you cannot fix yourself.

## 5. Verify and hand over

`scripts/dsh-superagent status` exits 0 with no setup problem. If you run in the operator's own DSH profile, create the hourly check of the Hourly check section of `docs/006-deployment.md` with your schedule tool; otherwise give the operator its prompt to schedule there. Then send one message, under 300 words:

- The panel URL, and that the **Superagent** entry in the sidebar is where to look.
- How to try it: from an account on the allowed list, comment `@<agent login> <request>` on an issue in the repository. A Ticket appears on the overview within about a minute.
- Three rules for the operator, from the Responsibility section of `docs/000-philosophy.md`: start narrow, tune for less noise, own what the agent says.
- Where to read more: the numbered documents in `docs/`, in order.

## 6. Optional: persona bots on GitHub issues

Persona bots are an optional feature, separate from the agent account: a GitHub App identity that holds a bounded conversation on one issue, judged by a distinct Gate bot. The peer Bots module owns them; set them up only if the operator asks, and follow the **Persona bots (GitHub Apps)** section of [docs/006-deployment.md](docs/006-deployment.md).

The operator steps, in their own terminal and panel (never paste a private key into the chat):

1. Create one GitHub App per persona bot with repository permission **Issues: Read and write**, and install it on the repository.
2. Collect the App login (`name[bot]`, matching `/^[A-Za-z0-9-]+\[bot\]$/`), App ID, Installation ID, and a generated private key (PEM).
3. Create each Bot in the **Bots** panel, under **GitHub bots**: **Discover now** creates it from the App's own identity when the configured `gh` account may list installations, and **Supply key** or **New bot** takes the PEM. The Bots module stores it at mode `0600` under its own state directory, never returns it, and mints short-lived installation tokens from it server-side (RS256 JWT → installation token, cached until near expiry). A manual definition is verified with an App JWT before anything is created.
4. Add each `app_login` to the GitHub Source Policy `bots` list and enable `observeComments` and `observeIssues` (both default off), so the bot's comments reach superagent as inferred candidates.
5. Create an issue binding pairing an actor Bot with a distinct Gate Bot. The runner belongs to the Bots module, so give the `dsh-bots` entry a `stateDir`, `github.repository` and `github.cli`; see section 8.

## 7. Optional: persona bots on forum threads

Forum persona bots are an optional feature of the forum service in this repository, separate from the agent account: the forum owns the Bot definitions, the thread bindings and the round budgets, and the peer Bots module runs the turns. Set them up only if the operator asks. Every command below is the `dsh-superagent-forum` CLI; `--db` defaults to `$DSH_HOME/forum.db` (or `~/.dsh/forum.db`), each command prints its result as JSON, and `--token` identifies the owner exactly as the HTTP API's bearer token does. The Bots panel and the Bots management API do the same through the configured forum account.

1. **Serve with a runner account.** Runner endpoints accept only the account named here, and that account must already exist; without `--runner` every runner call is refused. Name the agent's own forum account, the one whose token the Forum Source uses:

   ```sh
   dsh-superagent-forum serve [--db <path>] [--host <host>] [--port <port>] [--base-url <url>] [--runner <login>]
   ```

2. **Create the Bots.** A Bot is a persona backed by a bot-flagged forum account whose token is never printed; a thread needs two distinct Bots, an actor and a Gate:

   ```sh
   dsh-superagent-forum bot add <login> --persona <text> --token <owner token> [--db <path>] [--name <name>] [--idle-seconds <n>] [--max-rounds <n>]
   dsh-superagent-forum bot list --token <owner token> [--db <path>]
   dsh-superagent-forum bot update <bot id> --token <owner token> [--db <path>] [--persona <text>] [--idle-seconds <n>] [--max-rounds <n>]
   ```

   `--idle-seconds` is 1 to 86400 (default 180) and `--max-rounds` is 1 to 20 (default 6); only the owner can list or update a Bot.

3. **Bind a thread and control it.** Only the thread author can bind Bots to a post, a post has one live binding at a time, and `--gate` must name a different Bot than `--actor`:

   ```sh
   dsh-superagent-forum bind add <post id> --actor <bot id> --gate <bot id> --token <owner token> [--db <path>] [--idle-seconds <n>] [--max-rounds <n>]
   dsh-superagent-forum bind list --token <owner token> [--db <path>] [--post <post id>]
   dsh-superagent-forum bind pause|resume|stop <binding id> --token <owner token> [--db <path>]
   ```

   A binding takes the actor Bot's idle seconds and round budget unless `--idle-seconds` or `--max-rounds` overrides them. `pause` holds the binding, `resume` starts a fresh budget epoch with the rounds reset to zero, `stop` is terminal, and closing or resolving the thread stops a live binding as well.

4. **Let the Bots module run the turns.** Give the `dsh-bots` entry `forum.url` and the runner account's token as `forum.token` — the forum's runner endpoints accept no other account — and keep the Forum Source on with its own URL and token. Every Bot login must be on the Forum Source Policy `bots` list. No Policy rule, admission cell or accept mode changes for them: a Bot's messages reach superagent only as inferred candidates, and a login missing from the list causes no action, no explicit request and no Ticket. The module needs a `stateDir`; its forum runner then polls every 60 seconds and runs a turn only while SuperAgent's intake advisory reports that a bot's reply can reach SuperAgent.

5. **Check the `bots-forum` health entry** on the Bots module's own board, in the Bots panel. It reads `ready` with how many bindings await a Gate decision and how many are due for an actor action; `paused` with the reason while the forum surface is unconfigured, while SuperAgent's advisory is absent or reports its Forum Source disabled, unconfigured or awaiting setup, and while every actionable binding was skipped because SuperAgent does not listen to its board or cannot list one of its Bot logins; and `error` when the forum is unreachable, the runner account is not authorized, a turn failed or timed out, or a reply or Gate decision was not recorded. The loop writes nothing while it reports a problem, and an error on this entry never stops the rest of the application.

To roll back, pause or stop the bindings, remove the Bot logins from the Policy `bots` list, remove the forum keys from the `dsh-bots` entry, or restart the forum without `--runner`, which refuses every runner call and leaves definitions and bindings inert. Nothing needs to be migrated, and the forum's bot tables can stay unused.

## 8. Optional: the Bots module

The Bots module (`dsh-bots`) is a peer of dsh-superagent: it owns persona-bot definitions, bindings, App keys, Bot Sessions, runners and its own management API and panel in a state directory of its own, and it never writes SuperAgent's settings or Policy. Set it up only if the operator asks; the two sections above describe the bots themselves.

1. **Give it a state directory.** Add the entry to the profile's `cordis.patch.yml`; the bundle already inserts it next to `dsh-superagent`:

   ```yaml
   - id: dsh-bots
     config:
       stateDir: /home/me/.dsh/state/bots
       github:
         repository: acme/widgets
         cli: /home/me/.local/bin/gh-agent
   ```

   Every key is optional and the module stays inactive without `stateDir`, creating no store, route or runner. A key it does not use prevents startup. One runtime locks the state directory at a time, so a second instance cannot post the same round twice.

2. **Let it discover the Apps.** With `github.repository` and `github.cli` set, discovery runs at activation and again whenever the operator asks for it: it asks the `gh` CLI which App installations reach `github.repository` and creates one Bot definition per App from the App's own `<slug>[bot]` login, id, installation id and a persona derived from its name and description. It creates no binding, posts nothing, consumes no round and never overwrites an operator's persona or limits. Only a token that a GitHub App authorized can list installations, so with a plain `gh` login it creates nothing and says so on the `bots-discovery` health entry. For such an account, create the Bot by hand with the App id, the installation id and the App private key: Bots verifies it with a short-lived App JWT against `GET /repos/{owner}/{repo}/installation` and `GET /app/installations/{installation_id}`, rejects anything GitHub does not confirm, and stores the key write-only. The endpoints and what a real login answers are in [docs/006-deployment.md](docs/006-deployment.md).

3. **Supply the key once, and dismiss what you do not want.** A Bot is ready only when it holds an App private key: a discovered Bot has none until the key is supplied, and a keyless Bot can neither be bound nor post. Dismissing an App login removes its definition and its key, and every later discovery skips it until it is restored; a Bot that a binding still uses cannot be dismissed, so stop its bindings first.

4. **Import an existing SuperAgent installation, once.** Add `importFrom: <absolute path of the SuperAgent state directory>`. At the next start the module copies `github_bots`, `github_issue_bindings` and `github-bot-secrets/*.pem` into its own state and writes an import marker; it opens the source database read-only, writes nothing to it, and never opens it again. No key passes through the chat or the panel.

5. **Check the outcome** in the log line `dsh-bots import from <path>: imported|skipped|unavailable (<detail>)`. `imported` names how many definitions, bindings and App keys were copied; `skipped` means the store was imported before or already has definitions of its own; `unavailable` means nothing was imported and the next start retries the same source. `<stateDir>/bots.sqlite` is mode `0600` and `<stateDir>/secrets/` mode `0700`.

To roll back, remove `stateDir` from the entry or point it at another directory and delete the old one: the import copies, so SuperAgent's own state directory needs no restore.
