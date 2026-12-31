# Core Concepts and Capabilities

[中文](concepts.md) · English

[← Back to Architecture and Core Concepts](README.en.md)

## Current capabilities

- **Multiple LLM providers**: Supports Anthropic, OpenAI, DeepSeek, Qwen, Zhipu, MiniMax, OpenCode Go, and a generic OpenAI-compatible provider with declared capabilities, with hot model switching through the API or tools. `providers.json` can define multiple named instances of the same provider type—for example, several Zhipu keys—each with its own default model. Main, summary, and vision calls each support an independent thinking effort.
- **Layered memory**: Short-term context is compressed automatically. **mem0** manages long-term memory on top of ChromaDB and a local SentenceTransformer. mem0 extracts and semantically merges raw conversations, while explicit writes of already-distilled memories are stored directly with exact deduplication to avoid a second LLM call. When a new message arrives, the system retrieves relevant memories and injects them under the `[automatic recall]` marker; memories already recalled or written are not injected twice in the same session, even after a restart. Short-term memory is also restored automatically after a restart.
- **Participant isolation**: Each `participant_id` has an independent conversation thread, preventing context from different users from bleeding together.
- **Built-in interaction entries**: File inbox/outbox, REST API, and real-time SSE/WebSocket communication. External Channels connect WeCom, Weixin Claw, Telegram, and Desktop on top.
- **Tool system**: File access, code execution, web search, browser automation, memory operations, skill loading, task board operations, model switching, and more.
- **Visual analysis**: After configuring `LLM__VISION_PROVIDER/MODEL`, a text-only model such as DeepSeek can call `visual_analyze` and delegate image or video understanding to a vision model. Video is sent as native Base64 input and requires a vision model that declares video support. If encoded input reaches 10 MiB, Coworker first tries to compress it with FFmpeg.
- **Bubble thinking** (optional): With `AGENT__BUBBLE_THINKING=true`, the model can fork independent parallel subtasks from the current context, merge conclusions automatically, mount memory palaces, take over bound `participant_id`/`conversation_id` exchanges transparently, and act on multi-conversation concurrency hints. Bubbles provide cache-aware tool visibility and scope boundaries (`full` mode preserves the prompt prefix cache while `fresh`/`participant` modes hide blocked tools, and browser sessions close automatically on exit), internal short-term compression and large tool-output folding, versioned snapshot persistence with post-restart general `resume`, `bubble_wait`/`bubble_wait_input` orchestration and multi-dimensional budgets (`timeout_seconds`, `thinking_effort`, `max_input_tokens`), structured `artifacts`/`output_schema` handoff, paginated `bubble_inspect` drill-down, same-turn `concurrencySafe` read-only parallelism, `worktree`/`tempdir` workspace isolation, bounded nested trees (`depth <= 2` with cascade cancellation), and live `/api/admin/bubbles/events` SSE streaming. See [Bubbles and Sprites Runtime Model](bubbles-and-sprites.en.md).
- **Subconscious thinking** (optional): With `AGENT__SUBCONSCIOUS_THINKING=true`, the system triggers several types of background reflection: **self-audit**, **experience summarization** (extracting durable experience into long-term memory immediately before short-term compression), free association, skill-library review, palace gardening, and more. Periodic and pre-compression cadence both live in `.coworker/subconscious/*/MODE.md`. The built-in modes run `summarize` on the outgoing slice before every compression, run `audit` on the full main line before every compression, run `introspect` after every three compressions, and let `explore` send at most one three-point digest every six hours. `meta` and `garden` timing is unchanged. Environment variables retain only the global switch, the pre-compression summary switch, and a general `max_cycles` fallback. The process stays silent by default.
- **Skill system**: Loads `SKILL.md`-style natural-language operating guides from `.coworker/skills`.
- **Memory palaces (Memory Block Tree)**: Loads domain packages from `.coworker/palaces` through `PALACE.md`. Each palace is a domain composition layer: a thin orientation card plus pointers to skills (procedures) and long-term memories (facts). Only a compact registry—name plus attachment condition—stays in the system prompt. The full palace is injected on demand into the task's bubble: critical skills are loaded in full, related skill names are listed for optional loading, and long-term memories are recalled by `memory_tags`. When a bubble finishes successfully, its conclusions are written back to long-term memory under the palace tags, allowing the palace to keep growing through use.
- **Identity system**: Loads a name and personality from `data/identity`. On first startup, Coworker may begin in an unnamed newborn state.
- **Persistent sprite partners**: The main line or a human caretaker can promote a bubble with `sprite(action='promote')` or create a sprite directly with `sprite(action='create')`. Each sprite has its own directory, identity, model, short- and long-term memory domains, task board, unified triggers, logs, and bubbles. It is event-driven and sleeps by default, costing no model calls while idle. The admin console offers a list, direct chat, archive/wake, external authorization, memory/task/trigger/log views, and a bubble-promotion entry point.

## Runtime i18n and prompt localization

Coworker renders its own model-visible framework text using an instance-wide locale. The first
release supports `zh-CN` and `en`, defaulting to `zh-CN`. The locale lives in an async-safe context;
each `SystemPromptBuilder` captures it at construction, so temporary locale contexts cannot switch
an existing system prompt or cache. Background model tasks inherit and retain the locale present
when they are created. It also drives weekday names, message-source labels, IP geolocation request
language, and the browser's default locale, while time zones and ISO date formats remain unchanged.

Built-in text lives under `packages/i18n/catalogs/<locale>/` in domain-specific TOML catalogs,
using semantic keys and `{{variable}}` placeholders. Startup and tests strictly require identical
keys, non-empty values, and placeholder sets across locales. An unknown locale or incomplete
built-in catalog fails closed, so a missing key never leaks to a model. Tool names, parameter names,
enum values, IDs, tags, actual data, and original third-party exception text remain unchanged.

User-maintained Markdown assets may provide localized companion files. Lookup order is exact locale,
base language, then the original file:

- `SKILL.en.md` overrides only `description` and the body;
- `PALACE.en.md` overrides only `when_to_attach` and the body;
- `MODE.en.md` overrides only `goal`, `purpose`, `retire_after`, and the body;
- Model-authored Identity prose and `data/thinking.md` always read the original files and never
  resolve companions.

Names, stable IDs, tags, scheduling fields, and other operational metadata always come from the
original file. A missing companion falls back silently; malformed content or mismatched placeholders
emit a load warning and fall back without invalidating the original asset. Existing snapshots,
memories, tasks, triggers, logs, and user assets are neither migrated nor translated. When restart
detects a locale change, it injects a language-transition system notice; new Coworker-owned API
errors, response notes, and cataloged operational warnings and notices use the new locale. For
mem0, Coworker localizes only
its own wrappers and custom instructions that require preserving source language; prompts owned
internally by mem0, model providers, or other third-party libraries are not copied or monkey-patched.

## Main tools

The following tools are registered by default at startup (Web, Browser, and Code tools are managed by default-enabled built-in plugins and can be toggled live in Plugin Management):

- File tools: `read_file`, `write_file`, `list_directory`, `find_files`, `grep_files`
- Web tools: `search_web` (DDGS, Bocha, Zhipu, Zhipu Coding Plan, Qianfan, DeepSeek, LinkAI, AnySearch, Serply, Tavily, SearXNG, and Keenable, switchable from the administration page), `fetch_url` (a call occupies the main line for at most one second; when it has not returned by then it continues in the background and its result arrives later as an asynchronous message, without repeating the same request; a bubble has no inbox to deliver to, so inside one both tools wait for the result instead)
- Browser tools: `browser_open`, `browser_screenshot`, `browser_action`, `browser_get_content`, `browser_close`, `browser_list_sessions` (a session belongs to the thread that opened it: a bubble cannot use a session of the main line or of another bubble, and `browser_list_sessions` lists only its own)
- Code tools: `execute_code`, `get_code_result`, `kill_code_job` (`execute_code` waits at most two seconds by default; `block=true` applies only in bubble context and is ignored on the main line. `get_code_result` returns only the current state and does not wait; a wait is done by calling `sleep(state="waiting")` and retrying. On Windows, shell jobs run in PowerShell (PowerShell 7 when it is installed, otherwise Windows PowerShell 5.1, which does not support `&&` or `||`), and PowerShell writes UTF-8; use `cmd /c` when cmd syntax is needed. Python jobs start in UTF-8 mode, so their output is not garbled; batch files saved in the system code page (such as GBK) are then misread and need to be saved as UTF-8.)
- Programmatic orchestration tool provided by the default-enabled `builtin:tool-script` plugin, `tool_script` (calls other tools in bulk inside a JS or Python subprocess, with loops, dependency ordering, `Promise.all`/`tools.parallel` fan-out, and filtering or aggregation of large intermediate results before returning a conclusion. It supports scoped code jobs, client dispatch, communication, bubble orchestration, and structured image results explicitly selected with `tools.emit(reply, [0])`. Native block forwarding defaults to 8 blocks and 8 MiB of UTF-8 JSON per invocation, with administrator-configurable budgets. Self-recursion and runtime lifecycle controls remain blocked. Defaults are 200 calls shared by reads and writes, concurrency 6, and 60 seconds with a 300-second maximum in all scopes. Administrator plugin settings apply to the next invocation and `maxCalls=0` disables the call-count limit. A failed child call aborts the script by default; set `on_error='return'` to receive `{ok:false,is_error:true}` and keep going. `tools.require` always throws. Quota, allowlist, and unknown-tool refusals are counted under `blocked=` and listed in `[script_errors]`. When the returned body exceeds `output_limit`, the full output is written to a timestamped run directory (`YYMMDD-HHMMSS-<6-hex>/`) under the workspace `.coworker/tool_script/` directory, split by stream (`meta.json` plus non-empty `result.json`/`result.txt`, `stdout.log`, `stderr.log`, and `error.txt`; best-effort cleanup by count and age, keeping the newest 50 entries for seven days by default), and the truncation notice lists the directory path, file sizes/lines, and JSON shape outline; workspace-wide `find_files`/`grep_files` skip `.coworker/tool_script` unless targeted directly, and a file with one very long line can be paged with `read_file`'s `char_offset`/`char_limit`. Script stdout/stderr use the real fd 1/fd 2 while the tool protocol runs on fd 3, so direct fd 1 writes or child processes that inherit stdout cannot corrupt the protocol. For very long batch work on the main line, prefer a bubble.)
- Memory tools: `query_memory` (unified search: `query` searches long-term memory; `start`/`end` recall or filter a time window; `query` can be combined with `start`/`end`; on the `file` backend, which has no search engine, it returns the readable directories and the Markdown layout instead), `manage_memory`, `clear_short_term_memory` (manually compress all primary memory without deleting it), `manage_pinned_context`
- System tools: `sleep` (requires `state` to distinguish `idle` standby from `waiting` for async tools or replies, unified with attention gating and append-only tray updates), `breathe`, `switch_model`, `get_context`, `restart_self`
- Trigger tools: `set_alarm`, `list_alarms`, `cancel_alarm` (unified triggers; `list_alarms` filters by `status` and `kind`, and `cancel_alarm` accepts `action` `cancel`, `pause`, or `resume`)
- Communication tools: `communicate`, `list_connections`
- Person tools (optional sub-mechanism, disabled with `MEMORY__PERSONA_ENABLED=false`): `persona` (`bind` attaches a communication address to a known or new person and records address notes, `note` records person-level personalized notes, `card` reads the rendered card framework, `merge` merges duplicate people)
- Skills and tasks: `get_skill`, `task_create`, `task_get`, `task_list`, `task_update`
- Bubble tools (registered when `AGENT__BUBBLE_THINKING=true`): `bubble_spawn`, `bubble_wait`, `bubble_wait_input`, `bubble_inspect`, `bubble_check`, `bubble_cancel`, `bubble_control`, `bubble_done`; messages between the main line and a Bubble go through `communicate` (address `bubble:<id>`)
- Sprite tools (main line only): one `sprite` tool whose `action` is `list` / `create` / `promote` / `update` / `archive` / `unarchive` / `authorize`

`visual_analyze` is registered by default and is visible only to main models without vision capability; vision-capable main models inspect images directly with `view_image` instead. It becomes available after `LLM__VISION_PROVIDER` and `LLM__VISION_MODEL` are configured:

- `visual_analyze`: Performs visual analysis and reasoning over images or videos from local paths or HTTP(S) URLs. Video requires native video support from the vision model, and the Base64 data URL must remain below 10 MiB; Coworker tries FFmpeg compression when it exceeds the limit.

The following tools are visible only to models with vision capability:

- `view_image`: Loads an image from a local path or URL for direct inspection and supports `full_resolution`.
- `browser_view`: Captures and inspects the current browser page and supports `full_resolution`.

## Unified triggers

What used to be an alarm is now a unified trigger system. The main line and every sprite own an
independent `TriggerStore` and `TriggerEngine`; each record combines a fixed trigger condition
(`trigger`), governance policy (`policy`), and runtime state (`state`), and passes the same policy
gate and wake-up path into that runtime's inbox.

| `trigger.kind`  | Condition                                                                                                   |
| --------------- | ----------------------------------------------------------------------------------------------------------- |
| `time`          | An absolute time, with an optional fixed `repeat_seconds` interval                                          |
| `cron`          | A cron expression plus an optional IANA timezone                                                            |
| `message`       | Participant, conversation, source, or text/regex matching on inbound messages                               |
| `no_reply`      | No reply from the named participant by a deadline; a reply disarms it                                       |
| `idle`          | A silence period globally or for one participant                                                            |
| `lifecycle`     | `startup`, task status, bubble terminal state, or code-job completion                                       |
| `file`          | File creation, modification, or deletion under workspace paths, with optional content matching              |
| `webhook`       | An external HTTP callback authenticated by a one-time token                                                 |
| `http_poll`     | A scheduled HTTP probe with `GET`/`HEAD`/`POST`, headers, response extraction, and `diff`/`match` decisions |
| `command_probe` | A controlled subprocess command probe judged by exit code or stdout                                         |

Every source shares the same policy fields: `max_fires`, `expires_at` with `on_expire`,
`cooldown_seconds`, `debounce_ms`, and an optional `active_window`
(`start`/`end`/`timezone`/`days`/`outside_policy`). High-privilege sources are enabled by default and
can be turned off with `TRIGGER__ENABLE_WEBHOOK`, `TRIGGER__ENABLE_HTTP_POLL`, and
`TRIGGER__ENABLE_COMMAND_PROBE`. `TRIGGER__*` also caps active triggers per runtime, the minimum poll
interval, probe timeout and consecutive-error circuit breaking, context truncation, and request-body
limits. A webhook token is returned only once at creation and only its `sha256` digest is stored;
`http_poll` headers keep `${ENV_VAR}` placeholders visible while static sensitive values read back as
`***`; `file` triggers may watch only their own workspace and refuse self-written high-churn paths
such as `alarms.json` and runtime logs.

Main-line records persist in `data/memory/alarms.json`, and sprite records persist in
`data/sprites/<id>/alarms.json`. The file format is v2
`{ "schema_version": 2, "triggers": [...] }`; startup losslessly hydrates an older top-level array and
treats each old record as `trigger.kind = "time"`. At every real startup the main file and every sprite
file (archived sprites included) is migrated to v2 before any store opens it; a file that cannot be
parsed is quarantined to `alarms.json.corrupt.<timestamp>` instead of being overwritten, so the original
bytes are never lost. The legacy `trigger_at`, `fire_at`,
`repeat_seconds`, and `fired` fields remain as read-only projections, so older clients and tests do
not have to upgrade at the same time. After a restart, overdue time triggers fire immediately with
their lateness recorded; cron skips the ticks missed while stopped; `no_reply` keeps waiting until its
deadline; message, idle, file, and webhook listeners reattach; and probes restore their persisted
baseline so a restart does not create a false edge.

Models keep the same three tool names. `set_alarm` accepts the legacy `trigger_at`/`repeat_seconds`
shortcuts as well as `trigger`, `policy`, and `tags`; `list_alarms` filters by `status`
(`active`/`paused`/`all`) and `kind`; `cancel_alarm` gains
`action: "cancel" | "pause" | "resume"` and still defaults to cancel. The
`/api/admin/alarms` endpoints offer the same listing, creation, pause/resume, manual test, and delete
operations and accept `?sprite=<id>` to target either the main line or a sprite.

## Directory structure

```text
coworker/
├── .coworker/skills/        # Skill knowledge base
├── .coworker/palaces/       # Memory palaces (domain orientation cards)
├── examples/                # API and WebSocket examples
├── scripts/                 # TypeScript maintenance and release scripts
├── pnpm-workspace.yaml      # pnpm workspace definition: packages/*, plugins/*, and apps/*
├── packages/
│   ├── plugin-sdk/          # Zero-dependency, runtime-agnostic plugin SDK contracts (@coworker/plugin-sdk, API v2)
│   ├── plugin-host/         # Isomorphic Cordis 4 runtime adapter (./node & ./browser), lifecycles, extension points, and event bus
│   ├── server-contracts/    # Server cross-package contracts (routes, host env paths, status, candidates, diagnostics)
│   ├── contracts/           # Shared types and Zod schemas
│   ├── i18n/                # Domain TOML catalogs (en / zh-CN) and translator
│   ├── logging/             # Shared logger (@coworker/logging)
│   ├── memory/              # Short-term memory, file/Chroma long-term backends, SQLite, indexes
│   ├── core/                # Agent loop, multi-provider LLM, tool scopes, identity, subconscious
│   ├── migrate/             # Legacy persistence migration utilities
│   ├── channels/            # Shared channel layer (shared/* state and access policy, desktop/*)
│   ├── conformance/         # TypeScript API/interop conformance harness
│   └── server/              # Hono HTTP/WS API, admin routes, SPA static bundle, and CLI
├── plugins/                 # Business plugins (builtin:*, layer 4 of the plugin architecture)
│   ├── channel-weixin/      # Weixin Claw channel plugin
│   ├── channel-telegram/    # Telegram channel plugin
│   ├── channel-wecom/       # WeCom channel plugin
│   ├── channel-openai-compat/ # OpenAI-compatible /v1 endpoint and call_client_tool
│   ├── im/                  # IM protocol, rooms, and the Attention bridge
│   ├── net-relay/           # Outbound E2EE relay client
│   ├── net-tunnel/          # Cloudflare tunnel supervision
│   ├── net-tailscale/       # Tailscale endpoint discovery
│   └── tool-*/              # Browser, code-exec, and web-search tool plugins
├── apps/
│   ├── web/                 # Web admin frontend source, pnpm workspace project @coworker/web (built into packages/server/public/)
│   └── coworker-relay/      # Relay (Go)
└── data/                    # Runtime data, created or written after startup
    ├── inbox/               # Incoming file messages
    ├── outbox/              # Outgoing file messages
    ├── memory/              # long_term Markdown / entities Obsidian cards / ChromaDB persistence + short_term_snapshot.json + persons.json
    ├── identity/            # name.txt, personality.md, and related files
    ├── logs/                # Logs and interactions*.jsonl shards
    ├── sprites/             # Per-sprite directory: manifest, identity, memory, tasks, triggers, direct chat, and bubble logs
    └── tasks.json           # File used by the task tools
```

## Persistent sprite partners

A sprite is neither a new model vendor nor a copy of the main line. It is a persistent partner the
main line cultivates through long collaboration. A bubble usually serves one parallel task and then
becomes history; a sprite has its own directory, identity, and memory that persist across tasks and
can grow over many wake-ups.

### Creation paths and capability boundaries

- **Promote a bubble** (`sprite(action='promote')`, or `POST /api/admin/bubbles/:bubble_id/promote` in the
  console): the sprite inherits the bubble's context and results as initial short-term memory, may
  merge the bubble's palaces, and can take over its isolated workspace. The source bubble becomes
  `promoted` and links its `sprite_id`.
- **Create directly** (`sprite(action='create')`, or `POST /api/admin/sprites`): skip the trial period and
  provide the name, responsibility, prompt overlay, model, palaces, workspace, and external
  allow-list up front.
- Only the main line and a human caretaker may create, promote, archive, wake, or authorize a
  sprite. A sprite may not create second-level sprites and may not use `restart_self`, host control
  channels (`openai:control`, `weixin:control`, and similar), or global administrator configuration.
  The number of active sprites is capped by `AGENT__MAX_ACTIVE_SPRITES`.

### Independent directory and memory domains

```text
data/sprites/<sprite_id>/
├── manifest.json              # Identity, status, model, authorization, workspace, and promotion source
├── identity/                  # Sprite-specific name and persona fragments
├── thinking.md                # The sprite's own living reasoning framework
├── short_term_snapshot.json   # Independent short-term memory, pinned items, and memory tree
├── tasks.json                 # Independent task board
├── alarms.json                # Independent unified triggers (v2, legacy arrays accepted)
├── web_chat_participants.json # Remembered foreground direct-chat participants
└── logs/                      # Interaction logs and bubbles spawned by the sprite
```

Short-term memory, the memory tree, tasks, triggers, logs, and `thinking.md` are fully independent and
restore from their own directory after a restart, without overwriting the main line. Long-term memory
shares one underlying `MemoryEngine`, but every memory carries an `owner` namespace: `main` for the
main line, `sprite:<sprite_id>` for a sprite, and `shared` for cross-partner facts. A sprite's
automatic recall reads its own domain plus the shared tags of palaces it claims; the main line can
still recall a sprite's domain on demand for transparent collaboration. The `file` backend maps these
namespaces to separate directories (`long_term/main/`, `long_term/shared/`, `long_term/sprite_<id>/`,
and a safe `user_<safe>/` for other owners) and disables search-driven automatic recall; a sprite
view is only given its own directory and `shared`. Skills and Palaces share the `.coworker/skills`
and `.coworker/palaces` bases.

### Event-driven by default with zero idle burn

A sprite does not receive the main line's `<tick>` by default and does not enable periodic
`explore`, `meta`, or other free-form subconscious modes. It wakes only for a message from the main
line, a peer sprite, an authorized external participant, or a human caretaker; when one of its own
triggers fires; or when its own task board changes. After the transaction it calls `sleep` and
returns to dormancy, making no model calls while idle. The only subconscious capability kept by
default is pre-compression `summarize`, which
distills experience before short-term memory is compressed. An individual sprite can enable
`enable_periodic_subconscious` explicitly from the console when periodic reflection is wanted.

### Communication, direct chat, and external signatures

- **Internal collaboration** reuses `communicate`: the main-line address is `main`, and each sprite's
  canonical address is `sprite:<id>`. Main↔sprite and sprite↔sprite messages reuse the existing
  inboxes, attachments, and interaction logs instead of adding duplicate communication tools.
- **Foreground direct chat**: the Web console talks to any sprite through
  `POST /messages` with `target: "sprite:<id>"`. A caretaker message wakes a sleeping sprite and is
  delivered to its inbox; participants are recorded in `web_chat_participants.json`, so replies keep
  working after a restart. This is a first-party foreground channel and is not limited by the
  external IM allow-list.
- **External IM**: the default is backstage mode, where a sprite cannot speak externally and must ask
  the main line to relay. Only after the main line or a human caretaker explicitly grants a
  `participant_id` / conversation / group allow-list entry may the sprite reply directly. Outbound
  messages always carry the sprite identity signature and include structured `sprite` metadata when
  the channel supports it; a sprite never impersonates the main line.
- **Permanent rejection**: any host control address ending in `:control` is rejected before sending,
  even if it appears in the allow-list or manifest.

### Management API and partner interface

`/api/admin/sprites` provides sprite listing, creation, details, archive/wake, external
authorization, and recent-log queries.
`POST /api/admin/bubbles/:bubble_id/promote` provides the console promotion entry point. Every
endpoint uses the administrator token. Malformed ids return `400`, unknown sprites or bubbles return
`404`, and state conflicts such as messaging an archived sprite or archiving twice return `409`. The
Web console's Sprites page reuses the address book's directory-and-detail workbench: the left column
holds the search, the sprite list, and the create button, while the right switches between
overview (authorization and handed-over conversations), memory, tasks and triggers, bubbles, and
logs; identity and prompt are edited per subject on the Identity page. The Bubbles
panel also offers a promotion form for ordinary bubbles that can become sprites.

## Memory system

Short-term memory is divided into the agent's own thought stream and participant-isolated conversation threads. When the latest complete model input reaches the `MEMORY__SHORT_TERM_MAX_TOKENS` budget, the system compresses the oldest share selected by `MEMORY__COMPRESS_RATIO` through the **multiresolution memory tree** described below and dispatches any due pre-compression MODE work. `summarize` receives only the slice leaving the raw tail, while full-context modes such as `audit` and `introspect` receive the complete main line before compression. The budget is a compression trigger and allows temporary overshoot. Compression runs as a separate background task while the main loop keeps receiving and handling new messages; only one pass runs at a time, and the next cycle renders the new short-term context once the summary lands. Memory-tree nodes are sized by summary **content**: when a Provider reports thinking tokens separately, they are removed from its output so node budgets are not inflated by thinking; Providers that do not split them are still counted by total output.

### Multiresolution memory tree (short-term memory LOD)

> This is different from the “Memory palace (Memory Block Tree)” below. Both names contain “block tree,” but this structure is a temporal-scale spine **inside short-term memory**, while a palace is a domain **composition layer**.

The design maps game-style LOD/mipmaps—full detail nearby and progressively coarser detail farther away—onto time. Instead of collapsing the oldest short-term history into a **single** summary, compression promotes it into a **tree leaf**. Binary level merging combines two nodes at the same level into one coarser node, forming a multiresolution spine: recent history remains as full-detail raw messages, while older history is represented by increasingly coarse summaries. Model context becomes `one time-labelled summary at each time scale + the raw tail`, keeping its size at O(log N) while preserving awareness of larger time scales such as “what happened last week?” or “what was the main thread today?” Whenever possible, merging re-summarizes the relevant time range from raw logs instead of summarizing summaries, limiting progressive degradation.

- **Time-window recall / unified search**: `query_memory(start=..., end=...)` first uses short-term memory-tree summaries to recall a period; if no summary exists, it falls back to raw logs and generates one. `query_memory(query=...)` searches long-term memory and returns five results by default. `query_memory(query=..., start=..., end=...)` performs semantic search focused on the specified time window. The `file` backend has no search engine, so it returns the readable directories and the Markdown layout instead of long-term hits (still keeping the focused time-window summary when `start`/`end` are also given). Inline query output is limited to 3,000 characters. The complete frozen result is written to a temporary Markdown file with a `read_file` path and section line numbers for stable paging and expansion. A call without arguments fails; `query` or both `start` and `end` must be provided.
- **Manual full compression**: `clear_short_term_memory` compresses every remaining live message in the current `primary` stream into the memory tree. It releases context space without deleting memory and first dispatches any due pre-compression MODE work, including `summarize` for long-term-memory extraction. If a tool is currently running, the final `tool_use` is retained to preserve message structure. The pass runs in a background task while the tool returns immediately; the compressed context applies from the next cycle, and an in-flight pass replies with a retry-later notice instead of starting a duplicate. On success the system pushes a completion notice into the inbox (message count and elapsed time), so the model learns on its next turn that the new context is active.
- **History backfill** (upgrade migration): Upgrades do not backfill by default; the memory tree starts growing from new compression events. To build a multiscale tree from **existing history**, Coworker reads every `interactions*.jsonl` shard, divides the history by time, summarizes each block into a leaf, and rebuilds the spine through cascading merges. `MEMORY__TREE_BACKFILL_MAX_LEAVES` caps the number of generated leaves. Two methods are available:
  - **Offline** (while the process is stopped): `node packages/server/dist/cli.js --backfill-tree` (or `pnpm start -- --backfill-tree`) rebuilds the tree, writes the snapshot, and exits.
  - **Online** (while running): `POST /backfill_tree`, optionally with `{"max_leaves": 64}`. This operator-triggered operation has no model-token cost. It rebuilds asynchronously in the background, logs progress for each block, and exposes progress through `GET /backfill_tree` as `{running, done, total}`. On completion it logs the result and pushes a system message to the inbox; duplicate triggers return 409. A temporary-tree build followed by atomic replacement under the compression lock keeps the live tree untouched during construction and preserves nodes compressed while the backfill was running. Running the offline CLI while the process is active makes both contend for the snapshot file.
- **Fallback**: Set `MEMORY__TREE_ENABLED=false` to restore the legacy single compressed-summary anchor.

**Soft archiving, supersession, and restore**: Long-term records carry a `status` (`active` / `superseded` / `archived`; absent means `active`). `delete` is a **soft archive** by default: the `file` backend moves the Markdown file into `<owner>/archive/` and records the status in its frontmatter, Chroma updates metadata without touching embeddings, and the in-memory backend changes the status in place. Only `hard: true` physically removes a record. `search`, `list`, and `findByHash` see active records only unless `include_archived: true` is passed (the admin endpoint accepts `?include_archived=true`). `restore` returns an archived or superseded record to active and clears `superseded_by`; a write with `supersedes: [old-id]` marks the older record as replaced by the new one. Scoped sprite views still enforce their writable namespaces and cannot archive or supersede main-line memories.

**Chroma filter pushdown and exact cosine scoring**: The Chroma backend writes `created_at_ms`, `updated_at_ms`, `status`, and up to 20 deterministic boolean `tag__*` keys on every record (while keeping the `tags` JSON for lossless readback), and pushes `status`, time-window, and tag clauses into Chroma's `where`, leaving only non-pushable fields for in-process checks. Each collection's `hnsw:space` is read from the `ensureCollection` response (defaulting to `l2`); every stored and query vector is normalized to unit length, and distances are converted back to the true cosine similarity: `1-d` for `cosine`, `1-d` for `ip`, and `1-d/2` for squared L2, clamped to `[0,1]`. Index repair also runs a lossless pass that calls no embedding model: it fills missing scalar metadata and normalizes old vectors in place. Until that backfill completes, a client-filtered fallback query keeps unmigrated legacy records recallable.

**Temporal entity-relation graph**: `manage_memory` takes `relations` as a standard object array, each item `{ subject, predicate, object, op }`: `op` defaults to `add` (add or confirm an active relation), while `invalidate` closes the matching active relation into history. Relations may accompany a memory write or update, or be maintained on their own with `manage_memory(action='relate', relations=[...])`, optionally with `memory_id` linking the source memory. The field is a static part of the schema, identical for the main line and `full` bubbles, so prefix caching is unchanged. The `file` backend stores it as Obsidian bidirectional links in `entities/<owner>/<entity>.md` (beside `long_term/` by default, overridable through `FileMemoryStoreOptions.entitiesDirectory`): frontmatter holds `id`, `name`, `owner`, `aliases`, and `updated_at`, while the body has `## Current Relations` and `## Historical Relations` sections. Active lines use `[[<objectSlug>|<objectName>]]` plus a `source:` relative path to the memory file that recorded the relation. A write touches only the subject card it changes and replaces it atomically with `.tmp` + `renameSync`; no edge graph is held in Node memory. Validity is expressed by `valid_from` / `valid_to`: by default only active relations match, and a supplied time window matches overlapping intervals. The Chroma backend uses a separate `graph_edges` collection (a new collection requests `cosine` space) whose metadata stores `subject_id` / `object_id`, `valid_from_ms` / `valid_to_ms`, and `source_memory_id`. A query first matches entity names from the lightweight entity alias dictionary (longest name first), then expands with a vector-guided two-hop beam search (five candidates per hop, at most three newly discovered entities on the second hop), recovers exact cosine similarity from the collection's distance space, deduplicates, and sorts. Node keeps only each owner's entity alias dictionary, never edge documents or vectors. On searchable backends `query_memory` returns `[entity relations]` evidence together with up to three hydrated memories referenced by `source_memory_id` that are still `active`; `[automatic recall]` appends one active-only hop at the tail of its message so the prompt prefix stays cacheable. Sprite-scoped views can query only their own and `shared` entity directories and relations.

**Incremental dedup pre-screening**: Before involving a model, the background gardener runs `findDuplicateClusters`, a millisecond-scale deterministic screen. Searchable backends (Chroma/in-memory) rank recent records with their own similarity search and group connected pairs; the `file` backend uses CJK/Latin token Jaccard and shared tags. The `last_global_garden_wall` clock is persisted with the subconscious scheduler state, and only a real candidate cluster spawns a `fresh_start` garden bubble whose compact context lists each record's id, category, tags, and content and instructs it to merge/rewrite and soft-archive redundant or conflicting entries with `delete` or `supersedes`, keeping anything uncertain. No candidates means no model call at all.

**Pinned messages**: The `manage_pinned_context` tool lets the model pin important text or file content. A pin exists as a real message in the conversation stream. After short-term compression removes it, the next cycle detects that it is missing and appends it to the end of `primary` as the newest input, preserving cache hits while periodically emphasizing it. File pins reread their files every time they are reinjected, so they always contain current content. Pin state is persisted in snapshots and restored after a restart.

**Context budget reminder**: The memory spine has a structural cap (`MEMORY__TREE_SPINE_CAP_FRACTION`) and pins have 5k/15k write gates, but the model-authored `data/thinking.md` has no cap and nothing tells the model how much of the window it is using. After **every context rebuild** (the first cycle after startup, and the first cycle after each compression), Coworker measures **only the part the model controls**—model pins + `thinking.md`—as a fraction of `MEMORY__SHORT_TERM_MAX_TOKENS` and compares it with `MEMORY__CONTEXT_BUDGET_WARN_THRESHOLD` (default `0.19`, about 22.8k on a 120k window). That limit leaves 15k for pins and roughly 7.8k for `thinking.md`; pins alone cannot cross it. The spine, system pins, and tool definitions are not model-controlled, so they are not measured here at all. When over the limit it sends the model an inbound system message with the concrete numbers, the actions it can take (trim pins, merge and trim thinking.md), and the location of the internal token-estimate function; one reminder per context. It **only warns and never blocks**: the hard limits remain the spine's Fibonacci carries and the pins' 5k/15k caps. The latest sample is readable through `get_context` and the `context_budget` field of the admin `/memory/short-term` endpoint.

The long-term memory backend is selected via `MEMORY__BACKEND`: bare-metal source runs default to the lightweight **`file`** backend under `data/memory/long_term/`, with one directory per owner namespace (`main/`, `shared/`, `sprite_<id>/`, and a safe `user_<safe>/` for other custom owners). Its Obsidian entity cards live in the sibling `data/memory/entities/<owner>/` tree by default (see the temporal entity-relation graph above). Each memory is one Obsidian-style Markdown file named `<YYYY-MM-DD>_<category>_<shortId>.md`: YAML frontmatter fenced by `---` holds `id`, `user_id`, `category`, `tags`, `hash`, `created_at`, `updated_at`, and `metadata`, followed by a blank line and the raw unescaped Markdown body. Writes go through a temporary file and an atomic rename. The backend keeps no inverted index and reports `supportsSearch=false`; `query_memory(query=...)` therefore points the model at its readable memory and entity directories and the file layout instead of returning long-term hits. On startup, legacy Python/TypeScript JSON records in the root (supporting `timestamp`, `created_at`/`updated_at`, and the `coworker` alias) are migrated losslessly into that layout: the new Markdown file is written and parsed back before the source JSON is moved into `_legacy_json_backup/`, so the migration is repeatable and never silently discards a backup. Standard container images (`WITH_MEM0=true`) set `MEMORY_DEFAULT_BACKEND=mem0` with bundled Chroma (`MEMORY__DB_PATH`, or an external `COWORKER_CHROMA_URL`). Local hosts that want offline vector semantic retrieval install Chroma themselves (e.g., `uv sync --extra chroma` or an external Chroma service). Explicit writes such as `manage_memory(write)` already contain model-distilled final memories, so Coworker skips the second LLM extraction and saves them directly. Before an explicit write, Coworker searches for and skips an existing memory with exactly the same body. Semantically similar text with a different body remains a separate memory until a later maintenance flow merges it explicitly.

**Automatic recall**: Whenever a user message arrives, the system semantically searches long-term memory and injects results above the relevance threshold under the `[automatic recall]` marker; on searchable backends it also runs one active-only relation hop and appends a compact entity-relation block at the tail of that same message (so the context prefix and its cache stay unchanged). The `file` backend has no search engine (`supportsSearch=false`), so automatic recall is skipped there; when needed, the model calls `query_memory(query=...)` for the readable memory and entity directories and the file layout, then inspects them with the file tools. IDs of memories already recalled or written through `manage_memory(action="write")` are stored in `Message.recalled_memory_ids` and persisted in snapshots, preventing duplicate injection in the same session, including after a restart.

**Data migration**: Before the first upgrade to a mem0-based version, the old ChromaDB format is incompatible with mem0 and must be cleared:

```bash
rm -rf data/memory/
# Alternatively, set MEMORY__DB_PATH=data/memory_v2 in .env
```

### Restart state inheritance

At the end of each cycle, short-term memory is snapshotted automatically to `data/memory/short_term_snapshot.json`; shutdown performs one final defensive save. If the snapshot exists at the next startup, Coworker restores conversation history and removes incomplete trailing tool-call chains. It then injects a system restart notice containing the current time and the number of restored triggers.

The agent can trigger a safe restart through `restart_self`, for example after updating its own code. The restart flow first validates the code environment with `--check`, then saves a snapshot and replaces the process in place. The new process restores short-term memory, and the `restart_self` tool result is replaced with a real success message containing the number of restored messages and triggers.

The environment change names the running code version (the commit recorded in the build stamp) and the workspace code version (`git HEAD`) separately: new code is in effect only when the running code version changed, and the environment section of the system prompt carries a build status line whenever the two differ.

Trigger state persists per runtime in `data/memory/alarms.json` and
`data/sprites/<id>/alarms.json` (v2 format; an older top-level array is migrated at startup), and
scheduling resumes after a restart. An overdue time trigger fires immediately with its lateness in the
message; a repeating time trigger catches up only once and then continues on its original interval.
Cron skips the historical ticks missed while the process was stopped; `no_reply` fires when its
deadline passed without a reply; message, idle, file, and webhook listeners reattach; and probes
restore their last persisted baseline, so only a real state change fires them again.

For a clean start, delete the snapshot files:

```bash
rm data/memory/short_term_snapshot.json
rm data/memory/alarms.json  # Also clear trigger state (optional)
```

## Memory palaces (Memory Block Tree)

Memory palaces isolate domain context for **specialized task execution** from the continuously running conversation stream so the two do not contaminate each other. A palace is not a new storage system; it is a **composition layer** that assembles a domain orientation card, critical skills, and relevant long-term memories into one attachable unit.

Palaces live at `.coworker/palaces/<name>/PALACE.md` and use a structure similar to a skill:

```markdown
---
name: product-bug
when_to_attach: A user reports a defect or unexpected behavior in the example product and it must be verified and filed as a bug
critical_skills: [bug-create] # Load the complete body when spawning a bubble
related_skills: [issue-tracker, product-config] # List names on the card; load on demand with get_skill
memory_tags: [product, bug] # Recall matching long-term memories by tag
---

# Domain orientation card (thin, ≤ ~800 tokens)

# Keep only orientation: domain mental model, common mistakes, pointers, and when to ask questions.

# Put procedures in skills and facts in mem0—the card only tells the model what it is doing and where to find the rest.
```

**How it works**:

- Only the `[PALACES]` registry—name plus `when_to_attach`—stays in the system prompt, preserving a stable prompt prefix for caching.
- When the main line encounters a specialized task matching a palace, it spawns a bubble with `bubble_spawn(palaces=[...])`. A specialized execution usually sets `fresh_start=true` for clean domain context, and one bubble can attach multiple palaces.
- Bubble startup injects the complete bodies of critical skills, the palace orientation card, and long-term memories recalled through `memory_tags`.
- When the bubble finishes successfully, its conclusions are written back to mem0 under the palace's `memory_tags` by a deterministic hook. The next attachment recalls them by tag, so the palace keeps growing through task execution.
- The subconscious system includes a **palace gardener** (`garden` mode). It inspects one palace's domain memories, removes stale, contradictory, or redundant material, and consolidates missing facts. Its cadence is controlled by `use_threshold`, `every_seconds`, and `min_interval_seconds` in `garden/MODE.md`. The gardener runs serially and treats the orientation card as read-only; proposed card edits are sent to the main line.

Configure the palace directory with `AGENT__PALACES_DIR`; the default is `.coworker/palaces`.

> `.coworker/palaces/` is currently excluded from version control because model-maintained cards are still being evaluated. The repository does not ship an example palace; the sample above documents only the format.
