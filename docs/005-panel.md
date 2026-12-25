# 005 Panel

Open **Superagent** in the DeepSeek Harness Web sidebar to supervise the agent. The panel prioritizes work that needs a person, then system health and history. This document builds on [000 Philosophy](000-philosophy.md) through [004 Prompts](004-prompts.md).

## Three questions

Opening the panel answers three questions, in this order:

1. Does anything need me now?
2. Is the system healthy and doing the right things?
3. What is the history of one piece of work, from Trigger through Eval to Ticket?

## Tabs

The tabs follow the workflow: **Overview**, **Source**, **Trigger**, **Eval**, **Execution**, and **Settings**. Until repository and account setup succeeds, Overview shows what is missing and links to the relevant setting.

| Tab | Shows |
| --- | --- |
| Overview | Tickets needing action, system problems, activity counts for the last 24 hours, and Executor load. Each block links to its detailed page |
| Source | Source state, setup problems and non-zero counts. Filtered Triggers and dropped messages cover the same 24-hour window as Overview |
| Trigger | Threads filtered by Subscribed, Evaluating, New Triggers in 24 h, or All Threads. Each Thread shows its Triggers newest first, Decisions and Subscriptions |
| Eval | Decisions with their reason and matched rules |
| Execution | Executor state, Pause processing, and Tickets filtered by Open, Pending, Working, Waiting for a Trigger or Ended. Ticket details show actions, authorization, waiting Inputs, Subscriptions and Assignments |
| Settings | Sources, Eval, Execution, Prompts and Deployment. Each group includes its save history |

### Reading individual records

A dropped message links to its Ticket, or to its Thread when it has no Ticket. The Source page explains whether its conversation disappeared or the Source stopped listening to it.

A human follow-up still owned by an Executor is marked **Delivered to Ticket**, without an Eval. The Thread also shows hand-back reasons and context-only Subscriptions. **Evaluate again** can send that follow-up to Eval, or retry a Trigger with no effective judgement: one filtered by its Source, an unavailable Eval, or a delivered message with neither a non-stop Decision nor an Executor acknowledgement.

Ticket details show the originating Trigger, Decision and reason, scope and Policy version. Assignments and secondary details are folded below the immediate actions. **Retry** is available for failed Input delivery or a Ticket waiting for a person after a blocked or failed Report. Ended Tickets show outcomes such as **Pull request merged** or **Stopped by a person**.

## Settings groups

- **Sources:** one card per Source with its switch, fields and verified account facts. GitHub also offers receive-all switches for new Issues, pull requests, comments and default-branch CI. Polling and read limits are under Advanced.
- **Eval:** the Policy version and rules, followed by **On each Source** and the Eval settings. Each Source tab contains its allowed list, membership sync, admission table and bot list. Sync runs at startup and on **Sync now**. The admission table distinguishes receiving scope, sender membership and whether the message addresses the agent. Eval settings select the accept mode, timeout and assessment model.
- **Execution:** worker model, concurrency, directory root, prepare command and blocked commands. Clicking an available variable inserts it into the prepare command.
- **Prompts:** **Edit** changes team sections, built-in parts and skills. **Full prompt** shows the assembled text and compares it with saved text or defaults. **History** lists versions. Edited built-in parts are marked changed and can be reset; templates list their required placeholders.

  An upgrade that changes an overridden default marks it **Default updated** (默认内容已更新). The panel compares the old and new defaults above the team's text. If the old default was not recorded, it compares the team's text with the new default instead. Choose **Keep my text** or **Use the new default**. Overrides for removed parts are listed below the tab bar and dropped on the next save.
- **Deployment:** startup problems with **Check again**, the state directory and machine limits. Saved limits apply without restart. The DeepSeek Harness Plugin Manager exposes the same page.

## Bots panel

The Bots module is a peer of SuperAgent, not a tab of it: it registers its own sidebar entry and main panel, **Bots**, beside **Superagent**, with its own copy in its own `dshBots` namespace. Its client code shares no context, copy or state with SuperAgent's panel. It manages the persona bots that discuss GitHub issues and forum threads, described in [003 Execution](003-execution.md), and from top to bottom it shows:

- **Health** — the module's own board: the module itself, the GitHub runner, the forum runner and GitHub App discovery, each with its state and a detail that keeps the last problem it reported. A runner that is not running says why: SuperAgent reports no advisory, its Source does not observe the conversations a bound bot uses, or the Policy bot list cannot list a bound login.
- **GitHub App discovery** — **Discover now** reads the installed Apps through the configured `gh` and reports the signed-in account, the Bots it created, the identities it reconciled, the Apps it no longer found, the logins it skipped and any problem. It creates no binding, posts nothing and spends no round. **Dismissed Apps** lists the logins later discovery skips, each with **Restore**.
- **GitHub bots** — each Bot definition shows its App login (`name[bot]`), App ID, installation ID, the idle-seconds and max-round defaults, its persona, and whether its App private key is ready. A Bot without a key is marked **Key missing** and offers **Supply key**. The private key is write-only: paste it or load a `.pem` file, and the server stores it in a restricted secret file. No read ever returns it, so the form is the only place it appears, and a keyless Bot can neither be bound nor post. **New bot** creates a definition by hand for an account discovery cannot read, from the App login, App ID, installation ID, persona, the App private key and optional overrides. Bots verifies it with an App JWT against the watched repository before anything is created, so a definition GitHub does not confirm is refused with nothing created. **Dismiss App** asks for confirmation, deletes the Bot definition and its key, and keeps later discovery from recreating it; it is refused while a live binding still uses the App.
- **Issue bindings** — each binding shows its `repository#number`, state (Active, Paused, Stopped), the actor and Gate Bot logins, the round budget and epoch, and tags for a pending Gate judgement, an in-flight post, or an owed escalation. **New binding** opens a form for the repository (the watched one by default), issue number, actor Bot, Gate Bot, owner login, optional overrides, and whether the issue is open. The actor and Gate must be two distinct existing Bots that both have an App key, and an issue may carry only one live binding.
- **Forum bots** and **Thread bindings** — the bots of the configured forum account with their owner, limits and persona, which **New forum bot** and **Edit** write through the forum's own API, and the bindings of the post whose id is entered. Bots keeps no forum bot or binding state of its own, because the forum owns it: a refusal such as only the thread author may bind bots, or the post already has a live binding, is shown with the forum's own reason and nothing is created. No response carries a forum user or bot token.

A live binding on either surface offers **Pause** (active) and **Resume** (paused); **Stop** is always available and asks for confirmation because it is terminal. Resume starts a new epoch and clears the round budget. A paused binding shows its pause reason — operator, Gate escalation, Gate error, max rounds reached, or a failed post — and a stopped binding shows its stop reason. These controls call the same store transitions as the runner, so an operator pause is never auto-resumed.

The management routes behind the panel are under `/bots/api/…`: `GET state`, `POST discovery`, `POST apps/:login/dismiss|restore`, `GET/POST github-bots`, `GET/PATCH github-bots/:id`, `PUT github-bots/:id/credential`, `GET/POST github-issue-bindings`, `GET github-issue-bindings/:id`, `POST github-issue-bindings/:id/pause|resume|stop`, `GET/POST forum-bots`, `GET/PATCH forum-bots/:id`, `GET/POST forum-posts/:id/bindings`, `GET forum-bindings/:id`, and `POST forum-bindings/:id/pause|resume|stop`. They are operator-only: like SuperAgent's management API, they accept loopback, same-origin requests carrying the panel header and carry no caller identity, so there is no per-caller ownership check (see [002 Authorization](002-authorization.md)), and a request from anywhere else is refused before anything is read or changed. Duplicate logins and duplicate live bindings answer 409; invalid fields, a stale transition and an unconfigured surface answer 400; missing records answer 404; a manual definition GitHub does not confirm answers 400, 429 or 502 with a `verification_*` code; and a forum refusal answers with the forum's own status and code.

## Search

The header search finds Triggers by text, id, Feishu message id or a stored link, such as a GitHub comment URL. A Feishu link missing from the original message becomes searchable only after the host reads it during the current process lifetime.

Search also finds Threads by references such as `#12` or a GitHub URL, and Tickets by title or a matching Thread.

## Principles

1. **Focus on what matters.** Every element answers one of the three questions, or it is removed. A number appears only when it changes what the supervisor does.
2. **Precise definitions.** Categories have checkable definitions, are mutually exclusive and cover every case, as the Ticket stages do. A label says whom a row waits for and what it needs, not an internal status code.
3. **One place per concept.** Source state belongs in Source; Threads and Triggers in Trigger; Decisions in Eval; Tickets in Execution. Settings are grouped by the concept they configure. Overview summarizes these pages and links to them instead of becoming another detailed view.
4. **Domain structure.** The panel uses the domain terms. Internal identifiers appear only in folded details, and names replace identifiers where they can be resolved.
5. **Honest state.** A count equals the length of the list it links to, and no state contradicts another fact.
6. **Quiet by default.** Healthy states take no extra space. Problems must be actionable; a one-off network error is not enough. Rows needing a person offer their action directly. Keep page explanations to one sentence and put further detail in the (?) tooltip. Destructive actions require confirmation.
7. **Consistent controls.** Use DeepSeek Harness design tokens and control behavior. The same information should look the same throughout the panel. Each settings block has one save bar, visible only while changes exist, a save runs or a save fails.
