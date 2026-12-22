# Bubbles and Sprites Runtime Model

[中文](bubbles-and-sprites.md) · English

[← Back to Architecture and Core Concepts](README.en.md)

Coworker organizes parallel work and long-lived collaborators in three layers—the **Main Line**, **Bubbles**, and **Sprites**: Bubbles handle task-scoped parallel thought branches, while Sprites serve as persistent partners with independent identities and durable memory.

---

## 1. Three-Tier Cognitive Model

```mermaid
flowchart TB
    main["Main Line (Core Lifeform)"]
    bubble["Bubble (Task-Scoped Parallel Thought)"]
    sprite["Sprite (Persistent Partner)"]
    sbubble["Sprite Bubble (Sprite Parallel Thought)"]
    palace["Memory Palace (Domain Package)"]

    main -->|"bubble_spawn (full / participant / fresh)"| bubble
    bubble -->|"bubble_done / communicate"| main
    main -->|"communicate (bubble:id)"| bubble
    bubble -->"sprite: promote" sprite
    main -->"sprite: create / communicate" sprite
    main -->"sprite: transfer / release" sprite
    sprite -->|"communicate (sprite:id)"| main
    sprite -->|"bubble_spawn"| sbubble
    sbubble -->|"Merges back to owning Sprite"| sprite
    palace -.Attach and write back.-> bubble
    palace -.Claim and recall.-> sprite
```

| Dimension | Main Line | Bubble | Sprite |
|---|---|---|---|
| **Role** | Sole core lifeform ("self") | Task-scoped parallel thought branch of the same self | Persistent partner promoted or created by the main line or caretaker |
| **Identity & prompt** | Core identity with proactive survival instinct and `<tick>` | Inherits parent identity and prompt (`full` mode preserves prefix cache) | Shared protocol base + independent name, role, prompt overlay, and `thinking.md` |
| **Persistence** | Permanent (`data/`) | Snapshot-persisted (`bubbles/state/`), resumable across restarts, bounded by task completion | Fully persistent (`data/sprites/<id>/`) with own memory tree, tasks, unified triggers, direct-chat participants, and logs |
| **Autonomy** | Proactive (receives `<tick>` and full subconscious suite) | Goal-driven within cycle/time/token budgets | Event- and trigger-driven by default; `sleep` uses zero model calls; no `<tick>` |
| **External messaging** | Default handler for all external channels | Bound `participant_id/conversation_id` only; reports inward through `communicate` | Web Chat may talk to it directly (`target: "sprite:<id>"`); backstage by default on external IM unless explicitly allow-listed and signed; may take over conversations the main line hands to it and answer them directly |
| **Child spawning** | Spawns Bubbles; promotes/creates Sprites | Bounded nested Bubbles (`depth <= 2`); cannot create Sprites | Spawns its own Bubbles; cannot create second-tier Sprites |

---

## 2. Bubble Runtime Model

### 2.1 Cache-Aware Tool Visibility and Tightened Boundaries

- **Prompt prefix cache preservation**: A Bubble launched in `context_mode='full'` (the default, `fresh_start=false`) keeps the main thread's exact `systemPrompt` and tool definitions byte-identical so its first request reuses the parent's KV prompt prefix cache, blocking disallowed tools at runtime. Bubbles launched in `fresh` or `participant` mode have no main-line prefix to reuse and hide intercepted tools from their schemas via `ToolRegistry.scoped({ hideIntercepted: true })`.
- **Default scope boundaries**:
  - Plain Bubbles intercept `set_alarm`, `cancel_alarm`, `persona`, and the `sprite` tool (creating, promoting, changing, archiving, waking, and authorizing Sprites).
  - Inside a Bubble `communicate` is scoped, not intercepted: it reaches only the owning runtime (`main`, `sprite:<id>`, or `bubble:<parent>` for a nested Bubble), any Sprite (`sprite:<id>`, with the Bubble's address as provenance so the Sprite can answer it), and Bubbles the Bubble spawned itself (`bubble:<id>`); a Bubble bound to a `participant_id` may also reply to that participant (and optional `conversation_id`). Unbound Bubbles intercept `call_client_tool`; bound Bubbles pin it to the participant and filter refused calls during `prepareBatch`.
  - Subconscious mode Bubbles (driven by a `MODE.md`) have `communicate` intercepted by default and end with `bubble_done`, whose result is archived rather than delivered to the main thread; a mode that needs mid-run reporting declares `allow_communicate:` in its frontmatter to open trusted targets (currently only `main`, reporting to its owning runtime like a plain Bubble) — even then only those targets are reachable, every other internal address, the user, and external channels stay refused, and invalid entries are dropped with a warning at load time.
  - When a Bubble ends (`done`, `timeout`, `error`, `cancelled`, or `promoted`), `BrowserSessionStore.closeByOwner(bubble.id)` automatically closes browser sessions opened by that Bubble without disturbing the main thread or sibling Bubbles.
- **One internal address scheme**: the main line, Sprites, and Bubbles share one set of `communicate` addresses: `main` (the main line), `sprite:<id>` (a Sprite), and `bubble:<id>` (a Bubble inside the runtime that owns it; a bare `bbl_...` id is accepted too). The main line messages a Bubble with `communicate(participant_id='bubble:<id>', ...)`; the message is injected on the Bubble's next cycle as ordinary communication (see 2.2). A Bubble's reports and merge messages arrive with `bubble:<id>` as the `participant_id`, which the recipient copies to answer. A Sprite messages a Bubble through `bubble:<id>` as well, without limiting itself to its own bubble store — when a Bubble opens a conversation across runtimes, the Sprite answers it in place, and the message always arrives as ordinary communication; an unresolvable id fails loudly instead of leaking into a channel. `bubble_check` without a `bubble_id` lists the active Bubbles with their addresses.
- **Per-Bubble usage and activity**: Each Bubble tracks cumulative `token_usage` (`input_tokens`, `output_tokens`, `cached_tokens`, `reasoning_tokens`), live `activity`, and preserved terminal `last_activity`, surfaced in `bubble_check`, merge messages, log `__meta__`, v3 `bubble_index.json` (with in-place migration from v2), and `/api/admin/bubbles`.

### 2.2 Internal Context Auto-Compression and Tool Output Folding

- Each Bubble runs its own `ShortTermMemory` inheriting the main line's token budget, compression ratio, and memory-tree parameters (`maxTokens`, `compressRatio`, `treeEnabled`, and related settings).
- **No premature first-turn compression**: A `full`-mode Bubble never compresses before its first model call. Once observed input tokens cross the budget after a turn's tool execution, the Bubble compresses internally, maintains its own memory-tree spine, and logs `memory_compression` to its own log without notifying the main line's subconscious or altering main-line short-term memory.
- **Anchored identity**: The initial identity message carries a system-managed `bubble_identity` pin so it is automatically reinjected if compression pushes the original message into the tree. When a checkpoint or a structured self-correction raises the cycle budget, the pin and the identity message in context are updated to the current budget. Failed summary calls leave memory intact and back off.
- **Anchored instructions**: Only the spawn-time instruction is anchored — the goal travels with the identity in a system-managed `bubble_identity` pin, reinjected after a compression or a resume. Later messages from the owning runtime (the main line, a parent Bubble, or the hosting Sprite) are ordinary communication that ages out with normal compression; they are not pinned separately.
- **Oversized tool output folding**: Plain-text tool outputs exceeding the inline threshold (default 16,000 characters) are written atomically to `<logsDir>/bubbles/tool-results/<bubble_id>/<call_id>.txt` and replaced by a localized head preview with the file path for on-demand `read_file` paging. `read_file`, `bubble_done`, `bubble_wait`, `bubble_wait_input`, `bubble_inspect`, and `bubble_control` are never folded.

### 2.3 Lifecycle, Persisted Snapshots, and Natural Restart Recovery

```mermaid
stateDiagram-v2
    [*] --> running
    running --> waiting : bubble_wait_input
    waiting --> running : Message or wait timeout
    running --> done : bubble_done
    running --> timeout : Cycle / wall-clock / token budget
    running --> error : Execution failure
    running --> cancelled : Manual or cascade cancel
    running --> interrupted : Process restart
    waiting --> interrupted : Process restart
    done --> running : resume
    timeout --> running : resume
    error --> running : resume
    interrupted --> running : resume
    done --> promoted : sprite(promote)
    running --> promoted : sprite(promote)
    waiting --> promoted : sprite(promote)
```

- **Versioned snapshots**: Plain Bubbles atomically persist `<logsDir>/bubbles/state/<id>.state.json` on creation, after each cycle, on entering `waiting`, on `resume`, and at terminal transitions (retaining the newest 200 terminal snapshots by default) and hydrate on demand by ID. Silent subconscious Bubbles do not write resume snapshots.
- **Startup recovery and interruption notice**: On startup, leftover `running` and `waiting` snapshots become `interrupted`, dangling unpaired trailing `assistant[tool_calls]` chains are cleaned up, and one localized notice listing interrupted Bubbles is pushed to the main line (honoring `passive_mode` and `setup_mode`). A Bubble whose participant was told it took over (`handoff_notice_active`, kept in the snapshot) is marked as "still waiting for a reply", and a resumed run still owes the participant its end notice.
- **Placeholder on handoff**: With handoff transparency on and the person looking at the channel's "thinking" placeholder, the takeover rewords that placeholder in place to "handed to the bubble; the bubble is thinking…" instead of sending a separate takeover notice; it stays open until the Bubble's reply overwrites it (see the [channel notes](../channels/api-and-channels.en.md)).
- **General `resume`**: `bubble_spawn(bubble_id=...)` resumes `done`, `timeout`, `error`, and `interrupted` Bubbles (refusing `running`, `cancelled`, and `promoted` Bubbles), restoring full context including compressed memory trees and rebuilding `Brain` across restarts with fallback to the currently active provider/model if the original provider was removed.

### 2.4 Orchestration Primitives, Waiting State, and Multi-Dimensional Budgets

- **Synchronous wait and fan-in**:
  - `bubble_wait(bubble_ids, mode='all' | 'any', timeout_seconds)` waits event-driven for a group of Bubbles, reporting still-running IDs and progress on timeout.
  - `bubble_spawn(..., wait=true, wait_timeout_seconds?)` waits synchronously for a single newly created or resumed Bubble.
- **Zero-cycle `waiting` state**: Inside a Bubble, `bubble_wait_input(reason?, timeout_seconds?)` parks without spending a cycle; every inbound route delivers through `enqueueInbox()` for immediate wakeup on bound-participant messages, instructions the owner sends through `communicate`, or wait timeout.
- **Multi-dimensional budgets and partial error rescue**:
  - `timeout_seconds`: wall-clock hard limit that aborts in-flight calls and runs `autoSummarize()` on an independent short-timeout signal (`status='timeout'`, distinct from manual `cancelled`). Before it expires the Bubble is reminded twice, planned on its average cycle duration (its own history, then the model's statistics in the bubble scope, then 60 seconds): once when about two cycles are left, to start wrapping up, and once when only one is left, to call `bubble_done` now. A `bubble_wait_input` wait never consumes those last two cycles, and the wall clock is frozen while an admin pause parks the Bubble. The main line can reset the time budget (`0` removes it) and the cycle limit of a running Bubble with `bubble_control(bubble_id, timeout_seconds?, max_cycles?)`; after an extension both reminders are planned again;
  - `thinking_effort`: fine-grained effort level forwarded to `cloneForBubble` and persisted in snapshots;
  - `max_input_tokens`: soft cumulative input-token budget that gracefully ends the loop as `timeout` and summarizes;
  - Non-cancellation errors preserve the original `bubble.error` while best-effort rescuing existing progress via a short fallback summary or `partial_results`, leaving the Bubble resumable.

### 2.5 Context Assembly, Structured Handoff, Drill-Down, and Read-Only Concurrency

- **Selective context assembly**: `bubble_spawn(context_mode=...)` supports `full` (default), `participant` (messages relevant to the bound participant/conversation with repaired tool chains), and `fresh` (pinned items only), intentionally omitting ambiguous turn-truncating `recent` slices. `context_files` attaches workspace-confined files at the end of the Bubble context.
- **Structured handoff**: `bubble_done(artifacts=[...])` records output paths, kinds, and descriptions; `bubble_spawn(output_schema=...)` enforces a JSON Schema contract with one detailed self-correction turn before ending as `error` on a second failure while preserving the raw result.
- **Paginated drill-down**: `bubble_inspect(bubble_id, offset?, limit?)` pages through the full Bubble interaction log (falling back to live in-memory messages), going beyond the 500-character preview of `bubble_check`.
- **Same-turn read-only concurrency**: Contiguous `concurrencySafe: true` tool calls (`read_file`, `list_directory`, `find_files`, `grep_files`, `search_web`, `fetch_url`, `query_memory`, `get_skill`, `bubble_inspect`, `bubble_check`) execute concurrently inside one turn while writes and Bubble-control tools remain serial barriers and results are recorded strictly in original call order.

### 2.6 Workspace Isolation, Bounded Nested Trees, and Real-Time Events

- **Workspace isolation (`bubble_spawn(workspace=...)`)**:
  - `shared` (default): shares the parent workspace;
  - `worktree`: runs argument-vector-only `git worktree add` to create branch `bubble/<id>` and a worktree under `<logsDir>/bubbles/worktrees/<id>`, binding `fileTools` and `codeTools` to that worktree; finalization reports `git status --short`, `git diff --stat HEAD`, and new commits; empty or cancelled worktrees are removed automatically while meaningful changes are kept for review, with orphan cleanup on startup and snapshot pruning;
  - `tempdir`: allocates an isolated directory under `<logsDir>/bubbles/tmp/<id>`, removed automatically when empty or cancelled.
- **Bounded nested Bubble trees**: Every Bubble records `parent_id`, `root_id`, and `depth` with a hard ceiling of `BUBBLE_MAX_DEPTH = 2`. Depth-1 Bubbles receive parent-scoped `bubble_spawn`/`bubble_wait`/`bubble_cancel`/`bubble_control` wrappers with byte-identical schemas, forking their own `stm` and workspace; a child Bubble reports through `communicate(participant_id='bubble:<parent>')` and its merge message routes to the parent Bubble's inbox; parents may only wait on or cancel their own descendants; cancelling or ending a parent cascades to active descendants; depth-2 Bubbles block further spawning.
- **Real-time admin SSE stream**: `BubbleStore` emits `spawned`, `activity`, `checkpoint`, `waiting`, `resumed`, `promoted`, and terminal events; `GET /api/admin/bubbles/events` serves an initial active snapshot followed by live `bubble` SSE frames (filterable by `scope` and `bubble_id`), driving live badges, token totals, `workspace_mode`, and nested indentation in the Web console.

---

## 3. Sprite Runtime Model

### 3.1 Creation Paths and Authority Boundaries

- **Promote a Bubble** (`sprite(action='promote')` or `POST /api/admin/bubbles/:bubble_id/promote`): promotes a plain Bubble in `running`, `waiting`, `done`, `timeout`, `error`, or `interrupted` state into a persistent Sprite, seeding initial short-term memory from the Bubble's context and results (the Bubble's own `[BUBBLE MODE]` identity is left out), merging palaces, and optionally transferring its isolated workspace. With `transfer_participant=true` the participant conversation the Bubble was handling is handed to the Sprite for real (see 3.4). The source Bubble becomes `promoted` with `promoted_sprite_id` (preserving its worktree and refusing later `resume`). Subconscious and `cancelled` Bubbles cannot be promoted.
- **Direct creation** (`sprite(action='create')` or `POST /api/admin/sprites`): creates a Sprite directly without a trial Bubble.
- **Authority boundary**: Only the main line and human caretakers may create, promote, change, archive, unarchive, or authorize Sprites. A Sprite runtime filters the fixed denylist `restart_self`, `sprite`, and the legacy names `sprite_delete` / `sprite_spawn` / `sprite_sleep` / `sprite_wake`; every other host-enabled tool is installed: code tools including `execute_code`, web, vision, browser and persona tools, and the host-injected `call_client_tool`. Tools that need runtime context are built in the Sprite's own scope: code jobs use the Sprite's workspace, browser sessions use its session owner, and web tools read the host's live search configuration. This prevents second-tier reproduction; archiving closes its browser sessions and terminates its code jobs. Active Sprites are capped by `AGENT__MAX_ACTIVE_SPRITES` (default `5`).
- **One `sprite` tool**: `list` / `create` / `promote` / `update` / `archive` / `unarchive` / `authorize` / `transfer` / `release` are actions of the same tool, whose description says when each applies. It is registered only in the main runtime: a Sprite's tool table does not contain it, and even a direct call is intercepted. A `full`-mode Bubble keeps its schema only so its prompt prefix matches the main line's, but the call is refused; `fresh` and `participant` modes hide intercepted tools.
- **Naming rules**: A display name is treated the way a name for a living being deserves. It never repeats an existing Sprite's name (ignoring case and whitespace), never equals the main line's own name, and is never an address or reserved word (`main`, `*:control`, `sprite:*`, `bubble:*`); it is at most 32 characters. An optional `name_meaning` records what the name means and is told to the Sprite as part of its identity. The main line talks to a Sprite only through `communicate` at `sprite:<id>`.

### 3.2 Lifecycle, Event-Driven Anti-Idle Design, and Layered Prompts

- **State machine**: `active` ↔ `sleeping` (idle, zero model calls) ↔ `archived` (loop stopped, sprite Bubbles cancelled, snapshot saved, runtime unloaded from memory; re-activatable via `unarchive`). Archiving hands every conversation the Sprite had taken over back to the main line; waking it does not take them back.
- **Anti-idle defaults**: Sprites start with `allow_tick=false` and `passiveMode=true`. They do not receive main-line `<tick>` heartbeats and wake only on messages from the main line, peer Sprites, local caretaker chat, external messages of conversations handed to them, one of their own triggers, a change to their own task board, or the caretaker's "Continue" control on the sprite detail page, which supplies a single heartbeat for that round. Subconscious work defaults to pre-compression `summarize` only.
- **Layered system prompt**: `SpriteSystemPromptBuilder` composes the shared protocol base (tool contract, `LANGUAGE_POLICY`, environment, the channels' `[CHANNELS]` instructions, Skills/Palaces registry) with a Sprite-specific layer (name and what it means, "named by its host", role, temperament, `system_prompt_overlay`, partnership framing, authorization summary, its own file paths, and independent `thinking.md`) without injecting proactive `<tick>` survival instincts by default. The identity ends with an anchor line that no template removes (its own address `sprite:<id>` and the host's), and the guidelines carry the main line's disciplines that apply equally (act the moment thinking is done, check the focus before replying, know people rather than addresses, task tools). A Sprite works under the main line's tool protocol, so a text-only reply gets the same "call a tool" correction (rest after 5 in a row) instead of losing the answer silently.
- **Prompt template**: Every Sprite may carry its own template (manifest field `prompt_template`; empty means the default layout). A template lists one `{{VARIABLE}}` per line, from `OVERLAY`, `IDENTITY`, `PARTNERSHIP`, `GUIDELINES`, `AUTHORIZATION`, `THINKING`, `ENVIRONMENT`, `LANGUAGE_POLICY`, `SKILLS`, `PALACES` (a `{{VARIABLE_CONTENT}}` form takes only the body), under the main line's rules: each variable stands alone on its line and appears once; in addition `IDENTITY`, `GUIDELINES`, and `LANGUAGE_POLICY` are required. The default layout opens with `OVERLAY`, the positioning the main line wrote for the Sprite; a custom template that leaves no room for `OVERLAY` folds that text into the identity instead of dropping it. Change it with `sprite(action='update', prompt_template=...)`, `PATCH /api/admin/sprites/:id`, or `PUT /api/admin/sprites/:id/system-prompt`; it applies from the Sprite's next turn on.

### 3.3 Isolated Directory Layout and Namespaced Long-Term Memory

```text
data/sprites/<sprite_id>/
├── manifest.json              # Versioned metadata (v2: identity and name meaning, status, model, palaces, workspace, allow-list, prompt template, source bubble)
├── identity/                  # Sprite-specific identity files
├── thinking.md                # Sprite-maintained living reasoning framework
├── short_term_snapshot.json   # Independent short-term memory, pinned items, and memory tree
├── tasks.json                 # Independent task board
├── alarms.json                # Independent unified triggers (v2, legacy arrays accepted)
├── web_chat_participants.json # Remembered foreground direct-chat participants
└── logs/                      # Sprite interaction logs and its own Bubble logs/state
```

- **Short-term memory, memory tree, `thinking.md`, tasks, triggers, and Bubbles**: 100% isolated and persisted across restarts. A Sprite's `workspace_path` is only a suggested working directory, the base for relative paths, and the working starting point in its system prompt, not a hard file-operation boundary: file tools such as `read_file` and `write_file` can reach any path permitted to the running process. The prompt advises a Sprite to prefer its own `thinking.md` and identity directory and leave the host's identity, memory, tasks, and alarms and other Sprites' directories untouched unless needed, but writes are no longer refused on those grounds. This is behavioural guidance, not a security boundary; isolation relies on a least-privilege account or container for the process.
- **Namespaced long-term memory**: Shares the underlying `MemoryEngine` (file, SQLite, or Chroma) with `owner` namespaces (`AGENT_USER_ID` for main, `shared` for cross-partner facts, `sprite:<id>` for each Sprite):
  - Each Sprite's `createScopedView` reads/writes its own namespace by default, supports explicit writes to `shared`, and recalls across its own namespace plus shared records matching its claimed palaces;
  - The main line can query any Sprite's namespace or write `shared` memories via optional `owner` / `scope` arguments on `query_memory` and `manage_memory`.

### 3.4 Communication and External Trust Boundaries

- **Internal collaboration via `communicate`**: The main line uses address `main` and each Sprite uses `sprite:<id>`. Main↔Sprite and Sprite↔Sprite messaging routes in-process through `spriteMessaging.ts`, wakes sleeping targets immediately, marks main-line inbound events with `source='sprite'`, and exposes active/sleeping Sprites in the main line's `list_connections`. Each Sprite's own `list_connections` shows only what it can actually reach: `main`, other non-archived Sprites, and external connections matched by its communication allow-list, handed-over conversations, or remembered direct Web Chat contacts. It hides itself, archived Sprites, unauthorized contacts, and host control addresses.
- **Web Chat foreground direct chat**: The browser lists every non-archived Sprite through `GET /api/chat/sprites` and talks to it through the shared `POST /messages` (`target: "sprite:<id>"`) and `GET /sse/:participant_id` transport. It is a first-party foreground channel governed by the same communication-token rules as `/profile`, `/messages`, and `/sse` (open on an unconfigured local instance), and it neither uses nor pollutes `authorized_participants` / `bound_participants`. Direct-chat participants are recorded in the Sprite directory's `web_chat_participants.json` (up to the 200 most recent ids) so replies keep working after a restart.
- **Outbound attribution protocol**: Top-level `actor` / `actor_name` name who spoke (`main`, `sprite:<id>`, `bubble:<id>`, plus a display name), and top-level `conversation_id` names which conversation a message belongs to (`null` for the main line, `sprite:<id>` for a Sprite's direct Web Chat). `extra` carries only channel-level events or metadata (`handoff`, `connection_status`, Desktop `request_id`); `extra.sprite` is no longer injected. The Web Chat frontend routes only by top-level `conversation_id` and reads top-level `actor` / `actor_name` for speaker identity.
- **External IM backstage default + signed authorization**:
  - Host control addresses (`*:control`, such as `openai:control` and `weixin:control`) are permanently rejected for Sprites.
  - External participants that are neither matched by `authorized_participants`, part of a conversation handed to the Sprite, nor a remembered Web Chat contact are refused (directing the Sprite to coordinate through `main`).
  - Authorized external replies automatically carry a localized Sprite identity signature. Only a real direct Web Chat reply uses the dedicated thread and omits that signature; it is attributed by top-level `actor` / `actor_name` and never impersonates the main line.
- **Handed-over conversations**: With `sprite(action='transfer', sprite_id, participant_id, conversation_id?, handover_note?)` (or `POST /api/admin/sprites/:id/transfer`) the main line hands a participant's conversation to a Sprite; it is recorded in the manifest's `bound_participants`:
  - From then on the conversation's inbound messages are claimed by the Sprite router ahead of the bubble router in the main line's inbox: they reach the Sprite directly and wake it, keeping the channel `source`. The Sprite answers the participant without any allow-list entry. A `conversation_id` hands over one conversation; without it every conversation of the participant is handed over (and a whole-participant binding subsumes the single-conversation ones it already had).
  - The same `w:<clientId>` may be both handed over by the main line and chatting directly with the Sprite. The Sprite keeps the latest inbound mode per `(spriteId, participantId)` in memory (`direct` / `handover`) so an omitted `conversation_id` on a reply still lands in the right thread.
  - Host control channels and internal addresses cannot be handed over. A conversation an active Bubble is handling, or that another Sprite already holds, is refused with the owner named; nor can the main line bind a Bubble to a handed-over conversation.
  - A `handover_note` tells the Sprite, at once, what the participant is asking and wakes it.
  - What the participant sees: while they are looking at the channel's "thinking" placeholder it is reworded in place to "handed to X; X is thinking…"; otherwise a participant covered by the handoff rules gets a short start notice.
  - `sprite(action='release', ...)` (or `POST /api/admin/sprites/:id/release`) takes the conversation back and tells the participant the Sprite is done; archiving a Sprite hands back every conversation it held.

### 3.5 Sprite Model Switching

- Each Sprite may configure `provider` / `model` / `thinking_effort` in its manifest; empty fields inherit the main line's current model and thinking effort.
- `SpriteManager.updateModel()` validates the provider, computes the effective inherited model, hot-switches a loaded Sprite's brain, updates `runtime.state`, and writes the result to `manifest.json`; an in-flight interruptible call on a loaded Sprite is aborted by the switch.
- The main line may change a Sprite's model through `switch_model(sprite_id=...)` (bare `spr_...` or `sprite:spr_...`; `provider=""` restores inheritance), `POST /switch_model` with `sprite_id`, `POST /api/admin/model/switch?sprite=<id>`, `PATCH /api/admin/model?sprite=<id>`, `PATCH /api/admin/sprites/:id`, and `sprite(action='update', provider=..., model=..., thinking_effort=...)`. A Sprite's own `switch_model` cannot name a `sprite_id`, and its own switch is persisted back to the manifest.
- The console's **Model settings** page uses the shared subject switcher (`?subject=<spriteId>`) to move between the main line and Sprites. A Sprite panel covers only its primary model and thinking effort; summaries, vision, the memory LLM, and the fallback chain continue to inherit the main line.

### 3.6 In-Process Hosting and Admin Surface

- `SpriteManager` hosts lightweight `AgentRuntime` instances inside the same Node.js process, sharing the provider pool, channel router, HTTP/WS server, `MemoryEngine`, `BrowserSessionStore`, and Skills/Palaces loaders, participating in startup recovery, admin pause/resume, and graceful shutdown.
- The HTTP surface under `/api/admin/sprites` and `POST /api/admin/bubbles/:bubble_id/promote` is documented in the [API Reference](../channels/api-reference.en.md), and the Web console's **Relationships → Sprites** page is covered in the [Web Management Console](../guides/README.en.md) guide. The Sprite page is a management, observability, and authorization workbench; conversations open in Web Chat at `/?chat=sprite:<id>`, and the console no longer embeds a chat panel.

### 3.7 Independent Unified Triggers

- **Independent store and engine**: Each Sprite keeps its own unified triggers in `data/sprites/<id>/alarms.json` (v2 format, with legacy top-level arrays accepted at startup). Loading a Sprite creates a dedicated `TriggerStore` and `TriggerEngine`; the main line's and every Sprite's `set_alarm`, `list_alarms`, `cancel_alarm`, and `/api/admin/alarms?sprite=<id>` touch only that subject and never overwrite one another.
- **Message observation stays isolated on handed-over conversations**: Message, no-reply, and idle triggers observe inbound events read-only through their own runtime's `InboxWatcher`. A conversation handed to a Sprite is delivered to that Sprite, so only its own triggers wake; the main line and other Sprites never see the message and cannot disarm their own `no_reply` trigger by mistake.
- **Workspace and path guidance**: A `file` trigger resolves relative paths against the Sprite's suggested working directory and also accepts absolute or `..` paths outside it; host and peer Sprite directories are no longer hard-blocked. The self-trigger protection for runtime state, logs, and dependency directories remains. Nothing stays watched after archiving.
- **Webhook routing and teardown on archive**: The receive route matches a webhook digest to the engine of the runtime that owns it, and only active Sprites participate. Archiving a Sprite stops its loop, cancels its Bubbles, closes watchers and webhook sources, and releases the runtime, so the old callback URL immediately returns `404`; waking it remounts everything from `alarms.json`.
- **Policy and wake-up**: Sprite triggers share the main line's policy gate (`max_fires`, `expires_at`/`on_expire`, `cooldown_seconds`, `debounce_ms`, `active_window`) and localized wake-up format. A match enters the Sprite's inbox and wakes a sleeping Sprite, using that Sprite's own context, memory domain, and model.

[← Back to project home](../../README.en.md)
