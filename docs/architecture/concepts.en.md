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
- **Bubble thinking** (optional): With `AGENT__BUBBLE_THINKING=true`, the model can proactively fork independent subtasks from the current context and run them concurrently, then merge their conclusions automatically. The main line and bubbles can communicate in both directions. When a bubble is bound to a `participant_id` (and optionally a `conversation_id`), subsequent matching, unambiguous communication is handed directly to that active bubble; it can reply only to its bound participant. A plain bubble does not touch the main thread's alarms or person records, and may wait on or cancel only its own descendants within the bounded bubble tree; an unbound bubble cannot call `call_client_tool`, and a bound one may dispatch client tools only for its bound participant and conversation. To reuse the prompt prefix cache, a bubble forked from the main thread keeps the main thread's full tool definitions and only intercepts those calls at runtime; a `fresh_start=true` bubble hides them from its tool definitions instead. When a bubble ends (done, timeout, error, or cancelled), the browser sessions it opened in `BrowserSessionStore` are closed automatically. A bubble has its own short-term memory with the main thread's inherited budget: when it crosses the token watermark during execution, it compresses internally and maintains its memory-tree spine, keeping the bubble identity and goal anchored and reinjecting them after compression. An oversized plain-text tool result is folded to disk as a head preview with its full path, and the model can page through it with `read_file` on demand. Bubble-internal compression never triggers or modifies the main thread's subconscious or its short-term memory. Use `AGENT__BUBBLE_HANDOFF_TRANSPARENCY_PARTICIPANT_MATCHES` to enable visible handoff for selected communication IDs with full-ID globs. Live WebSocket/SSE sessions also enable it by transport by default; use `AGENT__BUBBLE_HANDOFF_TRANSPARENCY_STREAM_TRANSPORTS` to narrow or disable that behavior. The default participant globs match WeCom, Weixin Claw, Telegram, and the Desktop `local` actor, but not Claude or Codex actors. Takeover is delayed until the first real exchange, direct replies are labeled as coming from the Bubble, and completion is sent only for an announced handoff. When the number of active conversations in a sliding window that no bubble has taken over rises above a threshold, the system also injects a parallel hint nudging the model to handle them with bubbles; the window length, threshold, and cooldown between hints are controlled by `AGENT__CONCURRENCY_HINT_WINDOW_SECONDS`, `AGENT__CONCURRENCY_HINT_THRESHOLD`, and `AGENT__CONCURRENCY_HINT_COOLDOWN_SECONDS` (defaults 180 seconds / 2 / 600 seconds). Conversations already owned by an active bubble are excluded, so the hint extinguishes itself once the conversations are delegated. Bubbles persist versioned snapshots under `bubbles/state` in the runtime log directory (written atomically on creation, after each cycle, on resume, and at the terminal state, keeping the newest 200 finished snapshots by default), so queryable and resumable bubble history is no longer capped by the 20 bubbles held in memory. On process restart, plain bubbles still marked `running` become `interrupted`, dangling unpaired `tool_calls` chains are cleaned up, and the main thread receives a localized interruption notice with each ID, goal, used/max cycles, bound participant, and last activity. The main thread can resume a done, timed-out, errored, or interrupted bubble at any time with `bubble_spawn(bubble_id=...)`, restoring its full context (including a compressed memory tree); if the original provider was removed, the resume falls back to the currently active provider/model. Silent subconscious bubbles write no resume snapshot and generate no restart interruption notice. The main line can converge a group of bubbles with `bubble_wait(bubble_ids, mode, timeout_seconds)` (`all` waits for every bubble, `any` for the first one), or wait synchronously for a new or resumed bubble with `bubble_spawn(..., wait=true)`; a timed-out wait reports the still-running IDs and their progress, and those bubbles keep merging asynchronously. Inside a bubble, `bubble_wait_input(reason, timeout_seconds)` enters a `waiting` suspension without spending a cycle, wakes instantly on a bound-participant inbound message or `bubble_send`, and resumes after the wait times out. `waiting` is not terminal: the bubble stays active for routing, cancellation, and listing, and a process restart turns leftover `running` and `waiting` snapshots into `interrupted`. `bubble_spawn` also accepts `timeout_seconds` for a wall-clock hard limit, `thinking_effort` for a fine-grained thinking level (restored from the snapshot on resume), and `max_input_tokens` as a cumulative input soft budget; a hard timeout or budget hit interrupts the in-flight call, ends as `timeout`, and summarizes on an independent short-timeout signal, while non-cancellation execution errors keep the original error, best-effort rescue existing progress, and remain resumable. Bubbles also support selective context assembly: `bubble_spawn(context_mode=...)` offers `full` (the default, inheriting the main-line context and preserving its prefix cache), `participant` (only message slices related to the bound participant and conversation, with dangling tool chains repaired), and `fresh` (pinned items only, with intercepted tools hidden); there is deliberately no turn-truncating `recent` mode. `context_files` injects workspace files as system messages at the end of the bubble context. Final delivery can declare `artifacts` through `bubble_done(artifacts=[...])` and a JSON Schema through `bubble_spawn(output_schema=...)`; an invalid result gets one detailed error feedback for self-correction, and a second failure ends as `error` while preserving the original result. The main line can page through the complete interaction trace with `bubble_inspect(bubble_id, offset, limit)`, beyond the 500-character preview of `bubble_check`. Contiguous read-only calls in one turn (such as `read_file`, `search_web`, `query_memory`, and `bubble_inspect`) run concurrently, while writes and bubble-control tools remain serial barriers, and every tool result is written back in the original call order. `bubble_spawn(workspace=...)` adds workspace isolation: `shared` (the default, inheriting the parent workspace), `worktree` (creates a `bubble/<id>` branch and a dedicated Git worktree in the repository; all file reads, writes, searches, and code jobs are bound to it, and the merge report records `git status --short`, `git diff --stat HEAD`, and any new commits for the parent to review; an empty worktree or a cancelled bubble is removed together with its empty branch, while real work is kept for review), and `tempdir` (a throwaway directory that is removed when cancelled or left empty, whose path is reported when it produces output). Bubbles also support a bounded nested tree: every bubble records `parent_id`, `root_id`, and `depth`, with a hard limit of `BUBBLE_MAX_DEPTH = 2`. A first-level bubble may spawn one more level; a child forks its parent's own short-term memory and workspace, and its merge message, checkpoints, and `bubble_send(target='main')` are delivered to the parent's inbox instead of the main line. A parent may wait on or cancel only its own descendants, and at the depth limit `bubble_spawn`/`bubble_wait`/`bubble_cancel` return a localized depth-limit notice (`fresh`/`participant` contexts hide them from the tool schema). Cancelling a parent cascades to every non-terminal descendant, and a parent that ends early reclaims its still-active children. The console's Thought / Bubbles panel follows an SSE stream at `GET /api/admin/bubbles/events` for `spawned`, `activity`, `checkpoint`, `waiting`, `resumed`, and terminal events; each snapshot carries cumulative token usage, the current activity step, and the `parent_id`/`root_id`/`depth` topology, so no polling refresh is needed.
- **Subconscious thinking** (optional): With `AGENT__SUBCONSCIOUS_THINKING=true`, the system triggers several types of background reflection: **self-audit**, **experience summarization** (extracting durable experience into long-term memory immediately before short-term compression), free association, skill-library review, palace gardening, and more. Periodic and pre-compression cadence both live in `.coworker/subconscious/*/MODE.md`. The built-in modes run `summarize` on the outgoing slice before every compression, run `audit` on the full main line before every compression, run `introspect` after every three compressions, and let `explore` send at most one three-point digest every six hours. `meta` and `garden` timing is unchanged. Environment variables retain only the global switch, the pre-compression summary switch, and a general `max_cycles` fallback. The process stays silent by default.
- **Skill system**: Loads `SKILL.md`-style natural-language operating guides from `.coworker/skills`.
- **Memory palaces (Memory Block Tree)**: Loads domain packages from `.coworker/palaces` through `PALACE.md`. Each palace is a domain composition layer: a thin orientation card plus pointers to skills (procedures) and long-term memories (facts). Only a compact registry—name plus attachment condition—stays in the system prompt. The full palace is injected on demand into the task's bubble: critical skills are loaded in full, related skill names are listed for optional loading, and long-term memories are recalled by `memory_tags`. When a bubble finishes successfully, its conclusions are written back to long-term memory under the palace tags, allowing the palace to keep growing through use.
- **Identity system**: Loads a name and personality from `data/identity`. On first startup, Coworker may begin in an unnamed newborn state.
- **Persistent sprite partners**: The main line or a human caretaker can promote a bubble with `bubble_promote` or create a sprite directly with `sprite_create`. Each sprite has its own directory, identity, model, short- and long-term memory domains, task board, alarms, logs, and bubbles. It is event-driven and sleeps by default, costing no model calls while idle. The admin console offers a list, direct chat, archive/wake, external authorization, memory/task/bubble/log views, and a bubble-promotion entry point.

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
memories, tasks, alarms, logs, and user assets are neither migrated nor translated. When restart
detects a locale change, it injects a language-transition system notice; new Coworker-owned API
errors, response notes, and cataloged operational warnings and notices use the new locale. For
mem0, Coworker localizes only
its own wrappers and custom instructions that require preserving source language; prompts owned
internally by mem0, model providers, or other third-party libraries are not copied or monkey-patched.

## Main tools

The following tools are registered by default at startup:

- File tools: `read_file`, `write_file`, `list_directory`, `find_files`, `grep_files`
- Web tools: `search_web` (DDGS, Bocha, Zhipu, Zhipu Coding Plan, Qianfan, DeepSeek, LinkAI, AnySearch, Serply, Tavily, SearXNG, and Keenable, switchable from the administration page), `fetch_url` (a call occupies the main line for at most one second; when it has not returned by then it continues in the background and its result arrives later as an asynchronous message, without repeating the same request; a bubble has no inbox to deliver to, so inside one both tools wait for the result instead)
- Browser tools: `browser_open`, `browser_screenshot`, `browser_action`, `browser_get_content`, `browser_close`, `browser_list_sessions` (a session belongs to the thread that opened it: a bubble cannot use a session of the main line or of another bubble, and `browser_list_sessions` lists only its own)
- Code tools: `execute_code`, `get_code_result`, `kill_code_job` (`execute_code` waits at most two seconds by default; `block=true` applies only in bubble context and is ignored on the main line. `get_code_result` returns only the current state and does not wait; a wait is done by calling `sleep` and retrying. On Windows, shell jobs run in PowerShell (PowerShell 7 when it is installed, otherwise Windows PowerShell 5.1, which does not support `&&` or `||`), and PowerShell writes UTF-8; use `cmd /c` when cmd syntax is needed. Python jobs start in UTF-8 mode, so their output is not garbled; batch files saved in the system code page (such as GBK) are then misread and need to be saved as UTF-8.)
- Memory tools: `query_memory` (unified search: `query` searches long-term memory; `start`/`end` recall or filter a time window; `query` can be combined with `start`/`end`), `manage_memory`, `clear_short_term_memory` (manually compress all primary memory without deleting it), `manage_pinned_context`
- System tools: `sleep`, `breathe`, `switch_model`, `get_context`, `restart_self`
- Alarm tools: `set_alarm`, `list_alarms`, `cancel_alarm`
- Communication tools: `communicate`, `list_connections`
- Person tools (optional sub-mechanism, disabled with `MEMORY__PERSONA_ENABLED=false`): `persona` (`bind` attaches a communication address to a known or new person and records address notes, `note` records person-level personalized notes, `card` reads the rendered card framework, `merge` merges duplicate people)
- Skills and tasks: `get_skill`, `task_create`, `task_get`, `task_list`, `task_update`

`visual_analyze` is registered by default and is visible only to main models without vision capability; vision-capable main models inspect images directly with `view_image` instead. It becomes available after `LLM__VISION_PROVIDER` and `LLM__VISION_MODEL` are configured:

- `visual_analyze`: Performs visual analysis and reasoning over images or videos from local paths or HTTP(S) URLs. Video requires native video support from the vision model, and the Base64 data URL must remain below 10 MiB; Coworker tries FFmpeg compression when it exceeds the limit.

The following tools are visible only to models with vision capability:

- `view_image`: Loads an image from a local path or URL for direct inspection and supports `full_resolution`.
- `browser_view`: Captures and inspects the current browser page and supports `full_resolution`.

## Directory structure

```text
coworker/
├── .coworker/skills/        # Skill knowledge base
├── .coworker/palaces/       # Memory palaces (domain orientation cards)
├── examples/                # API and WebSocket examples
├── scripts/                 # TypeScript maintenance and release scripts
├── packages/
│   ├── contracts/           # Shared types and Zod schemas
│   ├── i18n/                # Domain TOML catalogs (en / zh-CN) and translator
│   ├── memory/              # Short-term memory, file/Chroma long-term backends, SQLite, indexes
│   ├── core/                # Agent loop, multi-provider LLM, tools, identity, subconscious
│   ├── migrate/             # Legacy persistence migration utilities
│   ├── channels/            # Telegram, WeCom, Weixin, OpenAI, and Desktop Bridge adapters
│   ├── conformance/         # TypeScript API/interop conformance harness
│   └── server/              # Hono HTTP/WS API, admin routes, static SPA bundle, CLI
├── web/                     # Web admin frontend source (built into packages/server/public/)
├── apps/                    # Coworker Desktop and Relay (Rust / Go)
└── data/                    # Runtime data, created or written after startup
    ├── inbox/               # Incoming file messages
    ├── outbox/              # Outgoing file messages
    ├── memory/              # long_term JSON / ChromaDB persistence + short_term_snapshot.json + persons.json
    ├── identity/            # name.txt, personality.md, and related files
    ├── logs/                # Logs and interactions*.jsonl shards
    ├── sprites/             # Per-sprite directory: manifest, identity, memory, tasks, alarms, direct chat, and bubble logs
    └── tasks.json           # File used by the task tools
```

## Persistent sprite partners

A sprite is neither a new model vendor nor a copy of the main line. It is a persistent partner the
main line cultivates through long collaboration. A bubble usually serves one parallel task and then
becomes history; a sprite has its own directory, identity, and memory that persist across tasks and
can grow over many wake-ups.

### Creation paths and capability boundaries

- **Promote a bubble** (`bubble_promote`, or `POST /api/admin/bubbles/:bubble_id/promote` in the
  console): the sprite inherits the bubble's context and results as initial short-term memory, may
  merge the bubble's palaces, and can take over its isolated workspace. The source bubble becomes
  `promoted` and links its `sprite_id`.
- **Create directly** (`sprite_create`, or `POST /api/admin/sprites`): skip the trial period and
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
├── alarms.json                # Independent alarms
├── direct_chat.jsonl          # Local caretaker direct-chat history, readable after restart
└── logs/                      # Interaction logs and bubbles spawned by the sprite
```

Short-term memory, the memory tree, tasks, alarms, logs, and `thinking.md` are fully independent and
restore from their own directory after a restart, without overwriting the main line. Long-term memory
shares one underlying `MemoryEngine`, but every memory carries an `owner` namespace: `main` for the
main line, `sprite:<sprite_id>` for a sprite, and `shared` for cross-partner facts. A sprite's
automatic recall reads its own domain plus the shared tags of palaces it claims; the main line can
still search a sprite's domain on demand for transparent collaboration. Skills and Palaces share the
`.coworker/skills` and `.coworker/palaces` bases.

### Event-driven by default with zero idle burn

A sprite does not receive the main line's `<tick>` by default and does not enable periodic
`explore`, `meta`, or other free-form subconscious modes. It wakes only for a message from the main
line, a peer sprite, an authorized external participant, or a human caretaker, or when one of its own
alarms fires. After the transaction it calls `sleep` and returns to dormancy, making no model calls
while idle. The only subconscious capability kept by default is pre-compression `summarize`, which
distills experience before short-term memory is compressed. An individual sprite can enable
`enable_periodic_subconscious` explicitly from the console when periodic reflection is wanted.

### Communication, direct chat, and external signatures

- **Internal collaboration** reuses `communicate`: the main-line address is `main`, and each sprite's
  canonical address is `sprite:<id>`. Main↔sprite and sprite↔sprite messages reuse the existing
  inboxes, attachments, and interaction logs instead of adding duplicate communication tools.
- **Local foreground direct chat**: a Web/Desktop caretaker talks to any sprite through
  `admin:direct`. A caretaker message wakes a sleeping sprite and is delivered to its inbox, and both
  sides are appended to `direct_chat.jsonl`, so the history survives a restart. This channel exists
  only in the local administration console and is not limited by the external IM allow-list.
- **External IM**: the default is backstage mode, where a sprite cannot speak externally and must ask
  the main line to relay. Only after the main line or a human caretaker explicitly grants a
  `participant_id` / conversation / group allow-list entry may the sprite reply directly. Outbound
  messages always carry the sprite identity signature and include structured `sprite` metadata when
  the channel supports it; a sprite never impersonates the main line.
- **Permanent rejection**: any host control address ending in `:control` is rejected before sending,
  even if it appears in the allow-list or manifest.

### Management API and partner interface

`/api/admin/sprites` provides sprite listing, creation, details, archive/wake, external
authorization, direct-chat history and sending, and recent-log queries.
`POST /api/admin/bubbles/:bubble_id/promote` provides the console promotion entry point. Every
endpoint uses the administrator token. Malformed ids return `400`, unknown sprites or bubbles return
`404`, and state conflicts such as messaging an archived sprite or archiving twice return `409`. The
Web console's Sprites page shows the sprite list and a create form on the left, with direct chat,
overview and authorization, memory, tasks and alarms, bubbles, and logs on the right. The Bubbles
panel also offers a promotion form for ordinary bubbles that can become sprites.

## Memory system

Short-term memory is divided into the agent's own thought stream and participant-isolated conversation threads. When the latest complete model input reaches the `MEMORY__SHORT_TERM_MAX_TOKENS` budget, the system compresses the oldest share selected by `MEMORY__COMPRESS_RATIO` through the **multiresolution memory tree** described below and dispatches any due pre-compression MODE work. `summarize` receives only the slice leaving the raw tail, while full-context modes such as `audit` and `introspect` receive the complete main line before compression. The budget is a compression trigger and allows temporary overshoot. Compression runs as a separate background task while the main loop keeps receiving and handling new messages; only one pass runs at a time, and the next cycle renders the new short-term context once the summary lands. Memory-tree nodes are sized by summary **content**: when a Provider reports thinking tokens separately, they are removed from its output so node budgets are not inflated by thinking; Providers that do not split them are still counted by total output.

### Multiresolution memory tree (short-term memory LOD)

> This is different from the “Memory palace (Memory Block Tree)” below. Both names contain “block tree,” but this structure is a temporal-scale spine **inside short-term memory**, while a palace is a domain **composition layer**.

The design maps game-style LOD/mipmaps—full detail nearby and progressively coarser detail farther away—onto time. Instead of collapsing the oldest short-term history into a **single** summary, compression promotes it into a **tree leaf**. Binary level merging combines two nodes at the same level into one coarser node, forming a multiresolution spine: recent history remains as full-detail raw messages, while older history is represented by increasingly coarse summaries. Model context becomes `one time-labelled summary at each time scale + the raw tail`, keeping its size at O(log N) while preserving awareness of larger time scales such as “what happened last week?” or “what was the main thread today?” Whenever possible, merging re-summarizes the relevant time range from raw logs instead of summarizing summaries, limiting progressive degradation.

- **Time-window recall / unified search**: `query_memory(start=..., end=...)` first uses short-term memory-tree summaries to recall a period; if no summary exists, it falls back to raw logs and generates one. `query_memory(query=...)` searches mem0 long-term memory and returns five results by default. `query_memory(query=..., start=..., end=...)` performs semantic search focused on the specified time window. Inline query output is limited to 3,000 characters. The complete frozen result is written to a temporary Markdown file with a `read_file` path and section line numbers for stable paging and expansion. A call without arguments fails; `query` or both `start` and `end` must be provided.
- **Manual full compression**: `clear_short_term_memory` compresses every remaining live message in the current `primary` stream into the memory tree. It releases context space without deleting memory and first dispatches any due pre-compression MODE work, including `summarize` for long-term-memory extraction. If a tool is currently running, the final `tool_use` is retained to preserve message structure. The pass runs in a background task while the tool returns immediately; the compressed context applies from the next cycle, and an in-flight pass replies with a retry-later notice instead of starting a duplicate. On success the system pushes a completion notice into the inbox (message count and elapsed time), so the model learns on its next turn that the new context is active.
- **History backfill** (upgrade migration): Upgrades do not backfill by default; the memory tree starts growing from new compression events. To build a multiscale tree from **existing history**, Coworker reads every `interactions*.jsonl` shard, divides the history by time, summarizes each block into a leaf, and rebuilds the spine through cascading merges. `MEMORY__TREE_BACKFILL_MAX_LEAVES` caps the number of generated leaves. Two methods are available:
  - **Offline** (while the process is stopped): `node packages/server/dist/cli.js --backfill-tree` (or `pnpm start -- --backfill-tree`) rebuilds the tree, writes the snapshot, and exits.
  - **Online** (while running): `POST /backfill_tree`, optionally with `{"max_leaves": 64}`. This operator-triggered operation has no model-token cost. It rebuilds asynchronously in the background, logs progress for each block, and exposes progress through `GET /backfill_tree` as `{running, done, total}`. On completion it logs the result and pushes a system message to the inbox; duplicate triggers return 409. A temporary-tree build followed by atomic replacement under the compression lock keeps the live tree untouched during construction and preserves nodes compressed while the backfill was running. Running the offline CLI while the process is active makes both contend for the snapshot file.
- **Fallback**: Set `MEMORY__TREE_ENABLED=false` to restore the legacy single compressed-summary anchor.

**Pinned messages**: The `manage_pinned_context` tool lets the model pin important text or file content. A pin exists as a real message in the conversation stream. After short-term compression removes it, the next cycle detects that it is missing and appends it to the end of `primary` as the newest input, preserving cache hits while periodically emphasizing it. File pins reread their files every time they are reinjected, so they always contain current content. Pin state is persisted in snapshots and restored after a restart.

**Context budget reminder**: The memory spine has a structural cap (`MEMORY__TREE_SPINE_CAP_FRACTION`) and pins have 5k/15k write gates, but the model-authored `data/thinking.md` has no cap and nothing tells the model how much of the window it is using. After **every context rebuild** (the first cycle after startup, and the first cycle after each compression), Coworker measures **only the part the model controls**—model pins + `thinking.md`—as a fraction of `MEMORY__SHORT_TERM_MAX_TOKENS` and compares it with `MEMORY__CONTEXT_BUDGET_WARN_THRESHOLD` (default `0.19`, about 22.8k on a 120k window). That limit leaves 15k for pins and roughly 7.8k for `thinking.md`; pins alone cannot cross it. The spine, system pins, and tool definitions are not model-controlled, so they are not measured here at all. When over the limit it sends the model an inbound system message with the concrete numbers, the actions it can take (trim pins, merge and trim thinking.md), and the location of the internal token-estimate function; one reminder per context. It **only warns and never blocks**: the hard limits remain the spine's Fibonacci carries and the pins' 5k/15k caps. The latest sample is readable through `get_context` and the `context_budget` field of the admin `/memory/short-term` endpoint.

The long-term memory backend is selected via `MEMORY__BACKEND`: bare-metal source runs default to the lightweight **`file`** backend (one readable JSON file per memory under `data/memory/long_term/`, queried via a token inverted index), while standard container images (`WITH_MEM0=true`) set `MEMORY_DEFAULT_BACKEND=mem0` with bundled Chroma (`MEMORY__DB_PATH`, or an external `COWORKER_CHROMA_URL`). Local hosts that want offline vector semantic retrieval install Chroma themselves (e.g., `uv sync --extra chroma` or an external Chroma service). Explicit writes such as `manage_memory(write)` already contain model-distilled final memories, so Coworker skips the second LLM extraction and saves them directly. Before an explicit write, Coworker searches for and skips an existing memory with exactly the same body. Semantically similar text with a different body remains a separate memory until a later maintenance flow merges it explicitly.

**Automatic recall**: Whenever a user message arrives, the system semantically searches long-term memory and injects results above the relevance threshold under the `[automatic recall]` marker. IDs of memories already recalled or written through `manage_memory(action="write")` are stored in `Message.recalled_memory_ids` and persisted in snapshots, preventing duplicate injection in the same session, including after a restart.

**Data migration**: Before the first upgrade to a mem0-based version, the old ChromaDB format is incompatible with mem0 and must be cleared:

```bash
rm -rf data/memory/
# Alternatively, set MEMORY__DB_PATH=data/memory_v2 in .env
```

### Restart state inheritance

At the end of each cycle, short-term memory is snapshotted automatically to `data/memory/short_term_snapshot.json`; shutdown performs one final defensive save. If the snapshot exists at the next startup, Coworker restores conversation history and removes incomplete trailing tool-call chains. It then injects a system restart notice containing the current time and the number of restored alarms.

The agent can trigger a safe restart through `restart_self`, for example after updating its own code. The restart flow first validates the code environment with `--check`, then saves a snapshot and replaces the process in place. The new process restores short-term memory, and the `restart_self` tool result is replaced with a real success message containing the number of restored messages and alarms.

The environment change names the running code version (the commit recorded in the build stamp) and the workspace code version (`git HEAD`) separately: new code is in effect only when the running code version changed, and the environment section of the system prompt carries a build status line whenever the two differ.

Alarm state is persisted to `data/memory/alarms.json` and rescheduled after restart. Missed alarms fire immediately with their lateness included in the message. Repeating alarms fire only once to catch up, then continue on their original interval.

For a clean start, delete the snapshot files:

```bash
rm data/memory/short_term_snapshot.json
rm data/memory/alarms.json  # Also clear alarm state (optional)
```

## Memory palaces (Memory Block Tree)

Memory palaces isolate domain context for **specialized task execution** from the continuously running conversation stream so the two do not contaminate each other. A palace is not a new storage system; it is a **composition layer** that assembles a domain orientation card, critical skills, and relevant long-term memories into one attachable unit.

Palaces live at `.coworker/palaces/<name>/PALACE.md` and use a structure similar to a skill:

```markdown
---
name: product-bug
when_to_attach: A user reports a defect or unexpected behavior in the example product and it must be verified and filed as a bug
critical_skills: [bug-create]             # Load the complete body when spawning a bubble
related_skills: [issue-tracker, product-config]  # List names on the card; load on demand with get_skill
memory_tags: [product, bug]                # Recall matching long-term memories by tag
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
