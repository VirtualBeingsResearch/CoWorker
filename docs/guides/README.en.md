# Web Management Console

[简体中文](README.md) · English

[← Back to the documentation index](../README.en.md)

The Web management console is available at
<http://127.0.0.1:8000/admin> by default. It manages Coworker's runtime,
memory, tasks, models, identity, people and relationships, capability content,
remote access, and diagnostics.

To start from an outcome instead of page structure, see [Common Use Cases](use-cases.en.md).
Use [Authoring Capability Content](capability-authoring.en.md) when creating a Skill, Palace, or
subconscious mode.

## Sign-in and security boundary

Sign in with the administrator token printed by the startup terminal. An
automatically generated token is stored in `data/admin_config.json`. It can read
and modify sensitive configuration and perform restart or recovery operations:

- a copy in Git, a screenshot, or a chat counts as leaked administrator access;
- untrusted browser extensions can read the token and configuration shown on the page;
- `/admin` and Coworker's port `8000` lose their loopback-binding protection when exposed
  directly to the internet;
- routine DSH plugin traffic usually uses a separate `API__COMMUNICATION_TOKEN`.

The confirmation name displayed by the page comes from the current identity.
Full restore, short-term-memory compression, restart, and other destructive or state-changing
operations require typing it. This prevents accidental clicks but does not
replace authorization or backups.

## First entry

Before initialization, the console shows only first-time setup. After the Provider,
model, API key, and startup-mode settings are saved, Coworker restarts. Runtime language,
output-token limits, and other full parameters are available under Advanced initialization.
See [First Run](../getting-started/README.en.md) for the complete path.

After initialization, the management pages are organized into five
responsibility groups: Observability, Operations, Configuration, Relationships,
and Extensions. On desktop, the left navigation lists all 13 feature
pages under those groups. Group labels aid scanning without adding another
click, so every page remains directly reachable. Phones use five bottom-bar
entries to return to the most recently visited page in each group and can
select any of the 13 pages from the top bar. Existing `?section=` deep links
remain valid.

![Coworker Web management console Life Overview](../assets/screenshots/admin-overview-en.png)

<p align="center"><sub>Life Overview · Review current state, model-token usage, and key runtime metrics in one view.</sub></p>

## Observability: start with state, usage, and key metrics

### Life Overview

Life Overview shows current state rather than full history:

- whether the Agent is active, resting, or waiting for an event;
- model tokens, input, output, cached-token share, and data confidence for
  today, the last 7 days, and all time;
- tool, skill, and autonomous-execution alerts plus a direct route into full
  runtime analytics;
- current tasks, alarms, short context, long-term memory, and context capacity;
- current model, wake policy, cycle count, and current start time;
- state shown on the public Web identity page.

Usage here is collected locally by the current Coworker process and is not a
Provider bill. If model calls exist but the Provider did not return token data,
the page says so instead of reporting those calls as zero usage.

### Runtime Analytics

Runtime Analytics is a dedicated left-navigation entry in the Observability
group. It continues from the summary and provides:

- Today, 7-day, 30-day, and all-time preset windows plus custom single-day or
  inclusive start/end date ranges;
- yesterday, the preceding 7 days, or the preceding 30 days as preset
  baselines, with every custom range compared against the immediately
  preceding equal-length period;
- a first-screen summary of tokens (input/output/thinking), model calls
  (including average thinking tokens per call), caching, tools, skill loads,
  autonomous runs, and memory compression next to data confidence and
  attention items;
- a 24-hour input/output increment chart and running daily-token line whenever
  Today or a custom single day is selected;
- per-hour token, model-call, and cache summaries, with a direct jump that
  carries the selected interval into Runtime Center logs;
- daily input- and output-token trends for multi-day windows covering the
  latest 30 days or the selected custom range;
- exact, estimated, and untracked token confidence breakdowns;
- Provider/model and main, summary, Bubble, and other responsibility-source
  drivers; each responsibility shows its cache rate, and either the top filter
  or a responsibility card switches metrics, trends, models, execution details,
  and exports to that scope;
- successful, errored, and unsettled tool outcomes plus explicit and Palace
  automatic skill loads;
- completed memory-compression counts, affected messages, summary-model calls
  and tokens (summary tokens split into content and thinking, with thinking
  average per compression), split by automatic, administrator, and tool
  triggers, with the metric linking directly to filtered compression-event logs;
- technical Bubble and subconscious outcomes such as completion, errors,
  timeouts, cycles, and resumes;
- the first eight ranked model, tool, and skill rows by default, with an
  in-place control to reveal every remaining record;
- administrator-report JSON and daily-aggregate CSV exports, including the
  selected interval and matching daily rows when a custom range is active.

![Coworker Web management console Runtime Analytics](../assets/screenshots/admin-usage-en.png)

<p align="center"><sub>Runtime Analytics · Review resource usage, data confidence, and technical outcomes by a single day or date range.</sub></p>

The public status avatar changes expression for standby, thinking, resting,
communicating, and exploring. On desktop, its eyes follow the mouse within the
portrait while it is awake. With reduced motion enabled, the avatar shows a still expression
for the current state.

The public status page continues to use a compact snapshot without daily
details; its average-thinking card shows both the average duration and the
average thinking tokens per call, with their share of output in the caption.
The 30-day and custom-range trends and exports are available only through the
authenticated administrator endpoint. Statistics come from local
logs, so a low coverage rate can understate totals; the console does not convert
them into Provider cost estimates.
The hourly chart reads privacy-safe aggregates only. Its log drill-through
still uses the existing administrator authorization, limits each time range to
24 hours, shows bounded previews in the list, and fetches expanded detail only
after an explicit click.

Memory compression is tracked precisely through a dedicated success event from
the time this version is installed. Attempts skipped for insufficient messages
or concurrency, and attempts aborted because context changed during summary,
do not increment the count. Older logs are not inferred from ordinary
`summary_llm_response` calls because the Summary model also serves Bubble,
backfill, memory-tree merging, and other responsibilities. The console displays
the date on which exact compression tracking began.
When a Provider reports thinking tokens separately, summary content tokens are total
output minus thinking, and both memory-tree node size and compression statistics use
the content count (Anthropic exposes it through `output_tokens_details.thinking_tokens`).
Providers that do not split thinking tokens can only be counted by total output.
Thinking averages include only calls whose Provider actually returned thinking tokens:
old logs and calls without that field stay out of the denominator, and the console
shows the covered-call ratio as thinking coverage.

A `pending` task often means it is waiting for a message or timer and does not
automatically mean the runtime is stuck. Diagnostics and Audit, logs, and the
last successful activity are the inputs for deciding whether there is a failure.

## Operations: care for work in progress

![Coworker Web management console Operations workbench](../assets/screenshots/admin-operations-en.png)

<p align="center"><sub>Operations · Switch directly among tasks, memory, and diagnostics from the grouped left navigation.</sub></p>

### Memory Center

Memory Center contains:

- **Memory spine**: short context compressed across time scales;
- **Current message tail**: recent messages directly visible to the next main
  turn;
- **Pinned context**: important information re-injected after compression;
- **Long-term memory**: searchable, editable, and removable mem0 memories;
- **Parallel-thinking records**: live and persisted Bubble and subconscious traces streamed over `/api/admin/bubbles/events`, showing live activity, cumulative tokens, workspace mode, parent-child indentation, and a direct promote-to-Sprite action for eligible plain Bubbles;
- **Memory maintenance**: full compression and background backfill from
  persistent logs.

Full compression calls a model and changes short-context structure, so it needs
an available model. Compression started by the `clear_short_term_memory` tool
runs as a background task; the tool returns immediately and the compressed
context applies from the next cycle, while console-initiated compression waits
for the pass to finish. Backfill also runs in the background; the offline
backfill command running at the same time contends for the snapshot files.
Removing long-term memory cannot be undone from the ordinary page, so verify
that it is no longer needed.

Pinned context carries a small amount of stable information that must remain
visible; pinned large source documents permanently consume context.

### Runtime Center

Runtime Center brings together:

- task board;
- alarms and waiting;
- lifetime interaction history filterable by sequence or a time range of up to
  24 hours;
- emergency backups;
- safe restart.

Tasks and alarms share the same data with Coworker's model tools. A change made
on the page is visible the next time the Agent reads them.

The interaction log records thinking text returned by the model
(`reasoning_content`) for main and Bubble calls as well as summary, vision, and
long-term-memory calls whenever the Provider returns it; the field is omitted
otherwise.

Emergency backups recover short-term context after repeated Agent errors:

- **Summary restore** compresses a backup and sends it to the inbox at lower
  token cost without replacing the current context;
- **Full restore** replaces the current short-term context and requires explicit
  confirmation.

These are not disaster backups for all of `data/`, `.coworker/`, or Docker
volumes. Record the current state before a full restore; when summary restore
can recover enough context, it is the usual first choice.

### Diagnostics & Audit

Event-loop diagnostics shows background-task state and recent failures.
Administrator Operation Timeline records management-operation metadata without
tokens, secrets, or complete message bodies.

The Message Traffic tab displays the latest 500 channel-traffic metadata
records and refreshes every five seconds only while that tab is open. Filter by
inbound or outbound direction, partner actor (main line, a specific sprite, or
bubbles), result status, or text from the channel, counterpart address, partner,
and source fields. Each record contains time, direction, partner actor (sender
for outbound, recipient for inbound), channel, canonical counterpart address,
result, source, and a short reason—including in-process coordination and foreground
direct chat, and never message bodies, attachment contents, or credentials. A
rejected inbound message normally produces both an inbound-denied record and a
rejection-notice sent/failed record, separating the policy decision from notice
delivery.

Message Traffic is not a full conversation audit, and participant IDs can
still be sensitive metadata. See [Observability and Routine Operations](../operations/observability.en.md)
for persistence, rotation, and diagnostic use, and [Channel access lists](../channels/api-and-channels.en.md#channel-access-lists)
for when each status is produced.

When diagnosing a problem:

1. record when it happened;
2. check whether a background task is failing repeatedly;
3. compare lifetime interaction history and process logs;
4. check whether a recent administrator action changed configuration;
5. restart or restore only after identifying the likely cause.

See [Troubleshooting](../operations/troubleshooting.en.md) for the common
diagnostic order and recovery paths.

## Configuration: adjust models and runtime parameters

### Model Orchestration

This area manages:

- main model;
- summary and compression model;
- vision model;
- fallback chain.

A main-model switch applies to later calls and immediately aborts a main-model call still in
progress, so the Agent stops waiting on a request the previous model never answers; the interrupted
turn (and summary calls that follow the main model) retries on the new model. Summary and vision
calls with their own Provider are unaffected. The fallback chain is evaluated from
first to last; the usual practice is to keep that order
and remove Providers that are no longer valid. After a fallback, a background probe replays the real
request input with a tiny output budget and switches back automatically once the main model recovers;
`LLM__FALLBACK_RECOVERY_SECONDS` sets the probe cadence, and `switch_model` still switches back
immediately.

The **Subject** switcher at the top of **Model settings** is the same one used by Identity, Runtime,
and Memory Center (URL parameter `subject`). With the main line selected, the page shows the
orchestration above; with a sprite selected, it edits only that sprite's primary model and thinking
effort, either explicitly (provider/model) or by choosing **Follow the main line** to inherit again.
Summaries, vision, the memory LLM, and the fallback chain always follow the main line. The main line
may also pass `sprite_id` to `switch_model` (bare `spr_...` or `sprite:spr_...`) to switch a sprite
directly; `provider: ""` restores inheritance.

The first real call may incur cost or expose an incompatible model or gateway.
The common practice is to confirm the Provider's data boundary, tool-calling
support, and cost before changing it.

OpenAI Responses calls preserve historical `system` messages, including Bubble
identity and goals, as `user` input in their original order, with the main System
Prompt passed separately. Returned reasoning summaries remain in the interaction
log; later calls use ordinary conversation and tool history. Native reasoning-state
replay is not implemented.

### Runtime Settings

Runtime Settings groups model connections, memory, Agent, API, Channel, and
other runtime parameters. The page:

- redacts existing secrets and shows only whether they are configured;
- marks validation errors;
- distinguishes hot updates from restart-required changes;
- provides dedicated management panels for some Channels;
- offers Generate and Copy token buttons beside `API__COMMUNICATION_TOKEN` to
  create a Relay-compatible high-entropy communication token or copy the
  currently effective token; saving applies it immediately without a restart.

#### Channel Access

Open **Configuration → Runtime Settings → Channel Access** to configure
inbound and outbound allow/deny rules by canonical participant address.
`stream`, `desktop`, `wecom`, `weixin`, and `telegram` always appear in the channel
selector; extension Channels can be added by registered name.

Every channel uses the same default semantics: empty `inbound_allow`,
`inbound_deny`, `outbound_allow`, and `outbound_deny` lists mean unrestricted
access for that channel. Switching channels neither inserts examples such as
`wecom:single:...` nor inherits values from another channel. Deny lists take
precedence; when an allow list is non-empty, only complete participant IDs that
match it are admitted. Saving hot-applies the rules immediately.

This controls communication addresses. It neither identifies real people nor
decides who may wake the Agent. See [Channel access lists](../channels/api-and-channels.en.md#channel-access-lists)
for full matching, rejection-response, and logging behavior.

Local HTTP debugging is only for same-machine verification; transport security
for remote connections comes from HTTPS or Relay configuration. See
[Configuration and Models](../operations/configuration.en.md) for complete
environment-variable semantics.

## Relationships: maintain the companion identity and people

### Identity Profile

Identity Profile manages name, current location, and personality. Saving writes
the identity files and refreshes the System Prompt cache, so later reasoning
uses the new identity immediately.

The **Subject** switcher at the top moves between the main line and each sprite
(URL parameter `subject`); the same switcher sits at the top of **Runtime**
(tasks, alarms, runtime logs) and **Memory Center** (short-term memory,
long-term memory, parallel thinking records). Selecting a sprite on Identity
Profile edits its name, responsibility, overlay (`system_prompt_overlay`), and
full System Prompt template. A custom template must contain `IDENTITY`,
`GUIDELINES`, and `LANGUAGE_POLICY`; left empty, the default layout applies
(the overlay first). A sprite's template lives in its manifest, takes effect
from its next turn after saving, and needs no restart; an archived sprite picks
it up once it is woken.

The System Prompt template editor on the same page can reorder or omit read-only
built-in section variables, add arbitrary custom text, and switch between
**Edit template** and **Preview final prompt** to inspect the rendered result
and validation checks for the live draft before saving. Presets restore the
standard template, append an editable `[CUSTOM]` example section, or fully replace
the built-in prompt. `[CUSTOM]` is ordinary text and may be renamed, split, or
removed. Variables must occupy their own line and may appear at most once. A saved
variable card previews both the full section and body rendered by the running instance,
and can insert either the full variable or its `_CONTENT` form. The two forms of one
section cannot be used together. Synchronized line numbers, blank-line markers, and a
blank-line count make unintended separators visible. A saved administration override
is not hot-applied: the status area distinguishes the
currently running prompt from the desired template awaiting a safe restart.
**Restore inherited value** returns to startup configuration such as `.env`, while
saving the standard empty value explicitly selects the product-standard template.

**Current System Prompt** remains the exact read-only cached version. It excludes
tool schemas, short-term context, and the current message. It is for verifying that
identity and system settings entered the prompt, not a full request audit. A
complete replacement removes any Identity, language-policy, Skill, Palace, or
Channel guidance that the template does not reference.

Other line-oriented and source editors in the administration interface use the
same line numbers, blank-line markers, and counts. This includes model fallback
chains, JSON configuration, per-person line notes, bulk channel rules, and
Skill, Palace, or subconscious-pattern source. Ordinary prose such as
personality, task details, and release notes keeps the standard text editor.

### Sprites

The Sprites page reuses the address book's directory-and-detail workbench as a
management, observability, and authorization workbench; conversations live in Web Chat:

- **Directory on the left**: a search box, the list of sprites (status dot, name, responsibility), and the create button. The form asks for a name and a responsibility—the main line and the caretaker name a sprite as seriously as a real living being, with a name that is unique, is not the host's, and is not an address. **More settings** provide structured selectors and comboboxes for the overlay, provider, model, claimed palaces, working directory, and external communication allow-list;
- **Detail header**: a status pill (active, sleeping, archived), the name, responsibility, and current model, plus **Chat with it** (`/?chat=sprite:<id>`, opening that sprite's one-to-one Web Chat), **Identity and prompt**, and archive/wake for non-archived sprites; while it sleeps, the strip below offers **Continue**, which wakes it for one more round with a single heartbeat instead of a chat message;
- **Overview and authorization**: quick-jump cards open the sprite's **Identity and prompt**, **Runtime** (tasks, alarms, logs), **Memory Center** (short-term/long-term memory and bubbles), and **Model settings**. Below sit profile facts, external communication authorization (backed by a combobox over Contacts and recent traffic, with a two-step revoke; host control addresses are always rejected), and **Handed-over conversations** (where handing over also suggests contacts and fills in known conversation IDs, and conversations can be returned to the main line).

Web Chat opens from the floating launcher or the `/?chat=sprite:<id>` deep link. Full-page mode
lists the main line and every non-archived sprite on the left, with active/sleeping status and
per-conversation unread counts; each object's history is kept separately in this browser's
`localStorage`. If a selected sprite is archived or disappears, the thread explains why and lets you
switch back to the main line. The `GET/POST /api/admin/sprites/:id/messages` endpoints remain for
API compatibility, but the console no longer embeds a chat panel.

The selected sprite lives in the URL (`sprite`), and switching sprites keeps the detail. Sprite API
errors are worded in the console's language from their stable `code`, whatever language the server
runs in.

See [Bubbles and Sprites Runtime Model](../architecture/bubbles-and-sprites.en.md) for full details.

### People

People binds one real person’s addresses across channels into a single
relationship. You can create, rename, or merge people, inspect the profile
framework, and maintain personalized notes. Both sets of addresses are usually
verified before a merge. Deleting a person removes the relationship record and cannot be
undone from the ordinary page.

## Extensions: manage capabilities, remote access, and releases

### Capability Content

Capability Content manages:

- **Skills**: callable working methods and procedures;
- **Palaces**: contextual entry points into domain knowledge;
- **Subconscious modes**: background observation and thinking modes.

The editor manages each asset's main Markdown document and supporting files.
Chinese and English prose use companion files; stable metadata and tool names
always come from the original file. Before deleting an asset, check whether
prompts, other assets, or routine workflows still reference it.

Skills and Palaces enter model context; Web, message, or third-party content
written into them without review can turn malicious instructions into persistent
prompt injection.

### Remote Access

Remote Access pairs the current Coworker with a self-hosted Relay. The page can
configure Relay, test the connection, reconnect, and rotate the token. Ordinary
disconnects retry automatically and do not require repeated manual reconnects.

Relay provides a secure DSH plugin entry point; it is not a general reverse proxy.
See [Self-hosted Relay](../operations/relay.en.md) for deployment, backup,
blocking, and trust boundaries.

### Collaboration Platform

Open **Settings → Connections → Collaboration Platform** to view runtime status,
toggle the built-in collaboration platform, configure its Public URL and Host
Domain, and choose SQLite or PostgreSQL storage. Infrastructure changes require a
safe restart of Coworker. Before the first administrator account exists, click
**Initialize first admin** to launch setup via a one-time handoff link without
copying a bootstrap token manually. Passwords, member invitations, and Spaces are
managed inside `/platform-ui/`; see
[Collaboration platform (Partner Spaces)](../operations/collaboration-platform.en.md).

## Suggested routine checks

- Confirm runtime state matches your expectation.
- Check for background tasks that fail continuously.
- Review current model, fallback, and unexpected usage.
- After tightening channel rules, check Message Traffic for unexpected denials
  or rejection-notice delivery failures.
- Review tasks, alarms, and recent interactions, and remove any that are no longer needed.
- Test that backups restore instead of only checking that backup files exist.
- Record the current configuration and version before upgrading or changing a
  Provider, memory model, or Relay.

[← Back to the project home](../../README.en.md)
