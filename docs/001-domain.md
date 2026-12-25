# 001 Domain model

This document names the concepts of dsh-superagent and the rules each one keeps. The code, the tools the agents call, the panel and the other documents use these terms and no others. Following [000 Philosophy](000-philosophy.md), the model holds only concepts the work needs, and a business need becomes an attribute of one of them.

## Flow

Work moves from Trigger to Eval to execution. A Source produces Triggers. A Trigger fans out as context to the Tickets subscribed to its Threads. A person's message that reached a Ticket this way stays with that Ticket; every other Trigger enters Eval, which decides whether it asks for new work. When Eval accepts, it creates a Ticket with a Mandate. An Assignment hands the Ticket to an Executor, and results go back to the Source through a Channel.

```mermaid
flowchart LR
  S[Source] -->|Trigger| T[Thread]
  T -->|batch| E[Eval]
  T -->|Subscription fan-out| K[Ticket]
  E -->|accept with Mandate / stop| K
  E -->|ignore / unavailable| X[recorded]
  P[Policy change] -->|notice| K
  K -->|Assignment| W[Executor]
  K -->|Channel| S
```

## Concepts

Source, Thread, Eval, Mandate and Subscription form the core domain; the rest supports them.

| Concept | Definition | Rules it keeps | Why it exists |
| --- | --- | --- | --- |
| Source | A stream of events. A Source kind is a reusable implementation; a Source instance is one configuration of a kind: whether it runs and what it listens to | Holds its read position and its own bot identity. Defines what counts as an event, including conditions that only hold over time. Drops the bot's own messages and Triggers outside what it listens to before they enter the domain. Translates each Trigger into the Threads it belongs to and the Channel addresses to reply on | A restart must not replay events |
| Trigger | One immutable event with the Source's own metadata, such as its actor | Belongs to one or more Threads. Accepting a Trigger twice creates one Ticket | The unit of audit and of idempotence |
| Thread | Triggers in time order; the Source defines which Triggers form one Thread | At most one Eval runs on it at a time. It may have several Tickets. It holds its Subscriptions, the running Eval and its Decision history | Gives Eval a consistent view and its context |
| Correlation | The relation between Threads that one Trigger belongs to | Adds context; never routes | Lets Eval follow related evidence |
| Channel | The write side of a Thread; the Source defines its addresses | A Thread may have several Channels; a Ticket holds a set of them | Acknowledgements, replies, pull requests and resolved reviews are all writes |
| Policy | The versioned assessment rules and each Source's part: who may originate work through that Source, in that Source's own identities, how the list is synchronized, and which bots may make candidates | The Policy version covers the rules, the accept mode and the Source parts. A change that bears on a live Ticket, such as a change to a rule it was accepted under, is delivered to its Assignment; it does not revoke Mandates. Identities on different Sources are never mapped to each other | When the rules change, a running Eval must be discarded |
| Eval | The judgement on a batch of Triggers, in two layers: gate and assessment | Input: the Trigger batch, a Thread snapshot, every Ticket on the Thread including ended ones, and the current Policy. Output: a Decision. Holds no state | Decides whether new work starts, goes on or stops |
| Mandate | What an accept grants: the Policy version, the scope, the strength, the matched rules, the sender's identity on that Source and how the Source received the Trigger | Immutable; wider scope means a new Ticket. A Ticket's end does not end it: only a person's stop withdraws it, and a Policy that no longer holds it revokes it. Revalidated against the current Policy before an ended Ticket resumes | States why the work may be done, and how far it may go |
| Ticket | A unit of authorized work | Only Eval creates one. Refers to its Mandate; holds its Channels and Inputs. Goes open → ended, and back to open when a person's message on one of its Threads resumes it, unless a person stopped it. Defines its own state instead of following the Executor's | Owns the execution and its reports |
| Assignment | The binding of a Ticket to one Executor instance | A Ticket has several over time. Goes pending → running → ended independently of the Ticket. Only its final report may end the Ticket on the Executor's side | The Executor is outside the domain, but who executes must be inside it |
| Subscription | A many-to-many relation between Tickets and Threads, held by the Thread | A matching Trigger fans out to every live subscribed Ticket, with no check of who sent it; a person's message that reaches a Ticket this way takes no Eval. A Thread an Executor follows for context reaches its Ticket the same way, but lends it no authority and does not resume it. An ended Ticket keeps its Subscriptions, including that of a pull request that closed or merged: a person's message resumes it under the same Mandate, with no Eval or Decision; messages from bots and CI do not reach it, since its Executor reads its Threads again when it resumes. A Ticket a person stopped receives nothing. The main Session attaches a Thread to an existing Ticket only when its message points at that Ticket explicitly. A person can drop every Subscription on a Thread; an Executor can drop only its own Ticket's Subscription to a Thread it finds unrelated, except the Thread its Ticket started on and a Thread a Source made it follow, such as its pull request's | Later discussion reaches the Executor without anyone mentioning the agent again |

A person is not a domain concept. A Trigger carries its actor's identifier as the Source gives it. An allowed list is a Source's part of the Policy, in that Source's identities. That one person has accounts on several Sources is prompt text that the agents read when they need it.

The Executor, with its Sessions and directories, is outside the domain and connects through Assignments.

Aggregates: a Source holds its read position. A Thread holds its Subscriptions, its running Eval, which runs serially and merges Triggers that arrive meanwhile into the next batch, and its Decision history. A Ticket holds its Assignments, Channels and Inputs, and refers to Decisions by id.

## Rejected concepts

| Rejected | Reason |
| --- | --- |
| Principal or Membership as an entity, or mapping identities across Sources | A person is Trigger metadata; an allowed list is a Source's part of the Policy; a cross-Source mapping is prompt text |
| Eval scheduling its own delayed Triggers | A condition that needs waiting is an ordinary Source, so Eval never depends back on Sources |
| Waiting or revoked Eval states | Waiting belongs to Sources; an Eval that runs out of time queues its Triggers again, or ends `unavailable` |
| At most one live Ticket per Thread | One Thread can carry several independent pieces of work; the assessment avoids duplicates from the Ticket list |
| An "append to Ticket" Decision | Appending is Subscription fan-out and needs no Eval |
| Admission checks on Subscriptions | A Subscription covers the whole Thread; the Mandate separates authorization from context |
| Correlation that routes | Subscriptions route; Correlation only adds context |
| Ticket state that follows the DSH Session | A Ticket can be handed off, resumed, or run by several Executors, so it defines its own state |
| An Executor declaring that a person asked it to stop | Only Eval decides the strength of an end |
| Cancelling running Tickets on a Policy change | A cancelled change leaves half-finished work; the change is recorded and delivered instead |
| Locking all of an Executor Session's tools when it fails or blocks | It would refuse a person working directly in the Session, and the report after recovery; pausing automatic input is enough |
| Inferring "waiting on a person" from a report's free text | The classification needs structured facts; the Executor asks through a structured field |

## What is reusable

The concepts above and their rules are reusable. The Source implementations, the Policy contents, the Executor and the Channel implementations belong to a deployment. Each Source keeps its own words internally, such as message, chat or notification, and translates them into Triggers.

| Part | In this repository |
| --- | --- |
| Source | Feishu: live events, history recovery, polling of subscribed topics. GitHub: notifications, subscribed Issues and pull requests, CI changes, pull requests merged or closed, and, where switched on, every new Issue, pull request and comment in the repository and the default branch's CI |
| Policy | Assessment rules, and each Source's allowed list, its sync, its bot list and its admission table |
| Executor | A DSH Executor Session and a directory per Ticket, in an execution environment whose variables the Executor and the Sources register |
| Channel | Feishu topic replies, GitHub comments and review thread replies |

## Persona bots on GitHub issues

A persona bot is an automated GitHub App identity that holds a bounded conversation on one issue, distinct from the agent account and from the Tickets the main Session dispatches. Its definitions, bindings, App keys and round state live in the peer Bots module's own store as a single control plane, never in superagent's; the bot never creates Triggers, Tickets, Assignments or Decisions. Superagent receives a bot's comment exactly like any other listed bot's: as an inferred candidate, never an explicit request or a stop.

| Concept | Definition | Rules it keeps | Why it exists |
| --- | --- | --- | --- |
| Persona Bot | A GitHub App identity (`name[bot]`) with a persona, an idle window and a round budget | Its `app_login` matches the GitHub Policy `bots` pattern, so it can be listed and reach superagent. Its App private key is a restricted secret, never returned by the API or panel. Operator-scoped: one operator owns every Bot | Gives a bot a clean non-human identity the Policy already admits |
| App Discovery | The run that asks the configured `gh` CLI which App installations reach the watched repository, and creates or reconciles one definition per App from the App's own identity | Every read happens before the first write and the writes share one transaction, so a failure leaves no partial definition. It creates no binding, posts nothing and consumes no round, and it reconciles identity only: an operator's persona and limits are never overwritten. An App that is no longer discovered is reported and kept, never deleted, and an account that cannot list installations is reported and changes nothing | So App identity is never hand-copied, and discovery can never act as a bot |
| Dismissed App | An App bot login the operator dismissed | No definition and no App key of it remain, every later discovery skips it until it is restored, and it survives restarts. A Bot a binding still uses cannot be dismissed | Removes a discovered App without anyone deleting rows by hand |
| Credential readiness | Whether a Bot holds an App private key | A keyless Bot cannot be bound and never posts; supplying a key makes it ready without exposing it. A manually created Bot carries its key in the creation request, which Bots verifies with a short-lived App JWT before anything is created | Keeps a Bot that cannot authenticate from ever holding a binding |
| Issue Binding | The pairing of an actor Bot and a distinct Gate Bot with one open issue | One live binding per issue. Starts active with round 0 and epoch 1. Goes active → paused → active (resume) or → stopped (terminal); a closed issue stops it. Resolved idle/budget come from the actor Bot unless overridden | Bounds one bot conversation to one issue and one owner |
| Actor Bot | The Bot that writes the issue comments | Acts only when the binding is active, the issue open, no Gate pending, nothing posting, no escalation owed, budget remains and the idle window has elapsed | Produces the conversation |
| Gate Bot | The distinct Bot that judges each actor round | Records `continue`, `escalate` or `error` for the pending round; a decision for any other round is stale. `escalate`/`error` pause the binding and owe the owner an escalation | Keeps a second identity watching the actor, fail-closed |
| Round | One reserved actor comment, counted once against the budget | Reserve increments the round and marks the binding posting; confirm returns it to idle and records the posted round, then sets the pending Gate or, at the budget limit, pauses. A retry or crash confirms the same comment without a second round | Bounds actor activity across retries and crashes |
| Epoch | The round-budget generation of a binding | Starts at 1 and increments on every resume. It is part of the comment marker, so a resumed binding's round 1 cannot match a previous budget's comment | Lets a resumed budget post fresh comments instead of silently confirming old ones |
| Owner Escalation | The comment a pause owes the owner | Every pause except a deliberate operator pause records a pending escalation in the same transaction as the pause; the runner posts it under the Gate Bot's identity, even for a paused binding, and clears it once posted | A crash between the pause and the post cannot lose the only signal the owner gets |

Posting is external and non-transactional, so a round is a reserve→post→confirm flow bridged by the posting state and a deterministic epoch-scoped marker, not the forum's single transactional write. The Bots module's single runtime locks its own state directory, so these operations are the single-writer control plane; its runner and its management API call the same operations. Reading issue state and comments goes through the Bots module's own `gh` runner; no bot credential is needed for reads.

The boundary is one of ownership. Superagent keeps no persona-bot state: it holds no Bot definition, no binding, no App key and no Bot Session, and it never creates, changes or cancels one. The peer Bots module owns all of it — the definitions, the bindings, the round state, the App keys, the Bot Sessions, the runner, its management API and its panel — in a state directory and database of its own, and it never writes superagent's settings or Policy. Superagent offers two things and nothing more: the Policy `bots` list, which still decides which inbound bot comments become candidates, and a read-only intake advisory that reports what its Sources admit. A turn runs only while that advisory is present and reports that a bot's comment can reach superagent — its GitHub Source enabled and observing issues and comments, and the bound Bot logins listable by the Policy — and a binding whose repository superagent does not watch, or whose actor or Gate login the Policy cannot list, is skipped whole, with no turn, no round and no post.

## User bots on forum threads

A forum user bot is a non-person forum actor: a bot-flagged forum account that a person owns, gives a persona to, and binds to a thread under a bounded budget. It writes ordinary forum replies and nothing else. The forum owns the whole control plane — the definitions, the bindings, the round state and the replies — while the peer Bots module only runs the turns that produce the reply text and manages definitions and bindings through the forum's own API.

| Concept | Definition | Rules it keeps | Why it exists |
| --- | --- | --- | --- |
| Forum Bot | A bot-flagged forum account with a persona, an idle window and a round budget, owned by a human forum user | Its login matches the Forum Policy `bots` pattern, so it can be listed and reach superagent. Only its owner may change it. Its account token is never part of a definition | Gives a bot a clean non-human identity the Policy already admits |
| Thread Binding | The pairing of an actor Bot and a required distinct Gate Bot with one open forum post | One live binding per post; only the thread's author, who owns both Bots, may create it. Starts active with round 0 and epoch 1. Goes active → paused → active (resume) or → stopped (terminal); closing or resolving the post stops it | Bounds one bot conversation to one thread and one owner |
| Actor Bot | The Bot that writes the thread's replies | Acts only when the binding is active, the post open, no Gate decision pending, the budget remains and the idle window has elapsed since the thread's last activity | Produces the conversation |
| Gate Bot | The distinct Bot that judges each actor round | Records `continue`, `escalate` or `error` for the pending round; a decision for any other round is stale. `escalate` and `error` pause the binding and post a reply mentioning the owner | Keeps a second identity watching the actor, fail-closed |
| Round | One actor reply, counted once against the budget | The reply and the round are written in one transaction, so a retry replays the reply under its key instead of consuming a second round | Bounds actor activity across retries and crashes |
| Epoch | The round-budget generation of a binding | Starts at 1 and increments on every resume. The actor and Gate reply keys carry it, so a resumed binding's round 1 cannot match a previous budget's reply | Lets a resumed budget post fresh replies instead of silently replaying old ones |
| Owner Escalation | The Gate Bot reply a pause owes the owner | Reaching the budget, a Gate escalation and a Gate error each pause the binding and mention the owner in the same transaction; a deliberate owner pause owes nothing | A crash cannot lose the only signal the owner gets |

Automation is owner-controlled from end to end: only the owner binds, pauses, resumes or stops a binding, a resume starts a fresh budget rather than continuing the old one, and nothing resumes a paused or stopped binding on its own. The forum decides eligibility by its own clock, using post and reply creation times only, so an edit never resets the idle window and a bot's own reply does.

The boundary is one of ownership, and the split moved no part of it. The forum holds every definition, binding, budget, epoch and reply, and only the account the server names as its runner may read runner snapshots or record an actor reply or a Gate decision. The Bots module's forum runner reads those snapshots, runs the Bot Sessions that produce the reply text, and submits each result under the forum's generation-scoped idempotency key; it keeps no forum bot or binding state of its own and writes nothing when the forum is unreachable or refuses it. Its management API and panel drive the same forum HTTP API with the configured account, so a refusal — only the thread's author may bind bots, the post already has a live binding — reaches the operator as the forum's own reason, with nothing created and no workaround attempted.

One forum account plays every role. It is the runner login the forum was started with, because the runner endpoints accept no other account and the token the Bots module configures must belong to it. It is a person, because the forum lets only a human own bots and only a thread's author bind them, so that person owns the bots and authored the threads they are bound to. And it is the agent's own forum account, the one SuperAgent's Forum Source reads as itself, because a bot reaches SuperAgent by mentioning that login, which the runner reads from the forum with the configured account.

A turn runs only while a bot's reply can reach SuperAgent: its read-only intake advisory must be present and report that the Forum Source is enabled and configured, and a binding is skipped whole — no turn and no submission — when SuperAgent does not listen to its board or its Policy `bots` list cannot list its actor or Gate login. A forum Bot's reply reaches superagent exactly like any other listed bot's message: as an inferred candidate, never an explicit request or a stop, and it creates no Trigger, Ticket, Assignment or Decision of its own.

## Glossary

A reference list of the terms this and the later documents use, with their Chinese names; the later documents explain the terms not introduced above. The panel shows one language at a time; its (?) button opens this glossary with both languages. The messages agents send to people on GitHub and Feishu use plain language, not these terms.

| Term | 中文 | Meaning |
| --- | --- | --- |
| Agent | 智能体 | The automated team member dsh-superagent runs, acting on Sources through identities such as a GitHub account and a Feishu bot |
| Main Session | 主 Session | The DSH Session that evaluates Triggers, accepts and dispatches Tickets, and replies; `orchestrator` in code and prompts |
| Executor Session | 执行器 Session | The DSH Session an Executor runs for one Ticket; `worker` in code and prompts |
| Source | 来源 | A stream of events: a kind that a plugin provides, plus one instance configuration |
| Trigger | 触发 | One immutable event from a Source |
| Thread | 线程 | Triggers in time order; the unit within which Evals run one at a time |
| Correlation | 关联 | The relation between Threads that share a Trigger; it adds context only |
| Channel | 渠道 | The write side of a Thread |
| Policy | 策略 | The versioned rules for accepting work, and each Source's part of it, such as who may ask for work there |
| Policy version | 策略版本 | The identifier of one combination of rules, Source parts and accept mode; every Mandate records it |
| Eval | 评估 | The process that turns a batch of Triggers into a Decision |
| Gate | 准入 | The deterministic first layer of Eval: who may originate work, and with what strength |
| Assessment | 研判 | The model's judgement during Eval |
| Decision | 决定 | The result of Eval |
| Mandate | 授权 | What an accept grants: strength, scope and the Policy version it relied on |
| Ticket | 工单 | A unit of authorized work |
| Assignment | 派工 | The binding of a Ticket to one Executor instance |
| Subscription | 订阅 | The relation between a Ticket and a Thread |
| Fan-out | 扇出 | Delivering Triggers of a subscribed Thread to a Ticket as context |
| Executor | 执行器 | The port that runs Assignments: one Executor Session and one directory per Ticket |
| Execution environment | 执行环境 | Where Executor Sessions and the prepare command run: variables that the Executor and the Sources register, each with a key, a value and a description |
| Report | 报告 | The state an Assignment reports to its Ticket |
| Attention | 待人工决定 | A question on a Ticket that waits for a person's answer |
| Disposition | 去向 | The record of a Trigger being filtered, evaluated or fanned out |
| Input | 输入 | Context delivered to a Ticket: fanned-out Triggers, Policy changes, resumes and text |
| Scope | 范围 | The work a Mandate allows |
| Strength | 强度 | How strong the basis of a Mandate or an Eval is |
| Persona Bot | 人格机器人 | A GitHub App identity (`name[bot]`) with a persona and a round budget that holds a bounded issue conversation |
| Issue Binding | 议题绑定 | The pairing of an actor Bot and a distinct Gate Bot with one open issue |
| Actor Bot | 行动机器人 | The Bot that writes the issue comments of a binding |
| Gate Bot | 把关机器人 | The distinct Bot that judges each actor round and may escalate to the owner |
| Round | 回合 | One reserved actor comment, counted once against the binding's budget |
| Epoch | 预算世代 | The round-budget generation of a binding, incremented on resume and carried in the comment marker |
| Owner Escalation | 业主升级 | The comment a pause owes the owner, posted under the Gate Bot's identity |

| Group | Values |
| --- | --- |
| Decision | accept 接单 · stop 停止 · ignore 忽略 · unavailable 未完成 |
| Strength | explicit 明确 · inferred 推断 |
| Assignment | pending 待启动 · running 执行中 · ended 已结束 |
| Report | progress 进展 · waiting 等待 · ready 就绪 · blocked 受阻 · failed 失败 · dropped 无需处理 |
