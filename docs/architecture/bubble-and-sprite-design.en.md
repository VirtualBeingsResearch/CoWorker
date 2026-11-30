# Bubble Evolution and Sprite Mechanism Design Proposal

[中文](bubble-and-sprite-design.md) · English

[← Back to Architecture and Core Concepts](README.en.md)

> Status: **Implemented (architecture design reference)**. This document records the design rationale, boundaries, and phased delivery record for bringing Coworker's Bubbles up to standard subagent capabilities and introducing the persistent **Sprite** partner mechanism. For user-facing current behavior, see [Core concepts and capabilities](concepts.en.md), [Virtual-Life Philosophy and Life Architecture](lifeform-philosophy.en.md), and the [API Reference](../channels/api-reference.en.md).

## 1. Context and Design Goals

Coworker's Bubble mechanism already provides context forking, isolated `Brain` clones, Memory Palace attachment and deterministic write-back, transparent `participant_id/conversation_id` handoff, checkpoint-driven budget extension, and subconscious `MODE.md` scheduling.

Compared with mature subagent runtimes, however, current Bubbles still have clear gaps:

- **Incomplete boundaries and resource cleanup**: Regular Bubbles do not intercept several tools that mutate main-line global state (`set_alarm`/`cancel_alarm`, `persona`, `bubble_cancel`), and `call_client_tool` lacks participant/conversation binding checks. Browser sessions opened in `BrowserSessionStore` by a Bubble are not closed when the Bubble exits. Calling `bubble_spawn` inside a Bubble currently closes over the main line's `shortTerm` and `inbox`.
- **Long-horizon stability and resume limits**: A Bubble's internal `ShortTermMemory` has no automatic compression or large-tool-output folding. There is no wall-clock timeout, fine-grained `thinking_effort`, or token budget. `BubbleStore` is purely in-memory (`MAX_HISTORY = 20`), so active Bubbles vanish across restarts, and `resume` only accepts `timeout` Bubbles within the in-memory grace window.
- **Missing orchestration primitives and workspace isolation**: Dispatch is strictly asynchronous with no `bubble_wait` fan-in primitive or zero-cycle `waiting` state. There is no workspace isolation (such as `git worktree`), structured handoff contract, on-demand log drill-down, or same-turn parallel execution for read-only tools.
- **No layer for long-lived partners**: Stuffing static subagent profiles and stripped-down system prompts onto Bubbles would break prompt prefix caching for forked Bubbles and runs counter to [Virtual-Life Philosophy and Life Architecture](lifeform-philosophy.en.md).

This proposal establishes four guiding principles:

1. **Cache-aware tool visibility**: Forked Bubbles (`fresh_start=false`) keep the exact main-line system prompt and tool definitions so they reuse the main line's prompt KV prefix cache, relying on runtime intercepts for boundaries. Only `fresh_start=true` Bubbles (which have no main-line prefix cache to reuse) hide blocked tools from their schemas.
2. **A two-tier "Bubble → Sprite" model instead of static profiles**: Bubbles remain lightweight, uniform, task-scoped parallel thought threads. When a line of work needs its own identity, tailored system prompt, and long-term continuity, the Bubble can be **promoted** into a fully persistent **Sprite**.
3. **Unified persistence, restart notification, and general resume**: Bubble state snapshots, restart interruption notices, and resuming any completed/timed-out/errored/interrupted Bubble form one cohesive lifecycle.
4. **Clear boundaries and focused PRs**: Harden the Bubble foundation first, add orchestration and isolation next, and deliver the Sprite system as a dedicated milestone afterward.

---

## 2. Three-Tier Cognitive Model: Main Line, Bubble, and Sprite

```mermaid
flowchart TB
    main["Main Line (Core Lifeform)"]
    bubble["Bubble (Transient Parallel Thought)"]
    sprite["Sprite (Persistent Partner)"]
    sbubble["Sprite Bubble (Sprite Parallel Thought)"]
    palace["Memory Palace (Static Domain Workbench)"]

    main -->|"bubble_spawn (fork / fresh)"| bubble
    bubble -->|"bubble_done / bubble_send"| main
    bubble -->|"bubble_promote"| sprite
    main -->|"Direct spawn / communicate"| sprite
    sprite -->|"communicate (sprite:id)"| main
    sprite -->|"bubble_spawn"| sbubble
    sbubble -->|"Merges back to owning Sprite"| sprite
    palace -.Attach and write back.-> bubble
    palace -.Claim as home domain.-> sprite
```

| Dimension | Main Line | Bubble | Sprite |
|---|---|---|---|
| **Role** | Sole core lifeform ("self") | Transient parallel thought branch of the same self | Persistent partner recruited or promoted by the main line |
| **Identity & prompt** | Core identity with proactive survival instinct and `<tick>` | Inherits parent identity and prompt (preserves prefix cache on fork) | Independent name, role, dedicated system prompt overlay, and `thinking.md` |
| **Persistence** | Permanent (`data/`) | Snapshot-persisted and resumable across restarts, but task-bounded | Fully persistent (`data/sprites/<id>/`) with own memory tree, tasks, alarms, and logs |
| **Autonomy** | Proactive (receives `<tick>` and full subconscious suite) | Goal-driven within cycle/time/token budgets | Event- and alarm-driven by default; `sleep` uses zero tokens; no `<tick>` |
| **External messaging** | Default handler for all external channels | Only bound `participant_id/conversation_id` | Direct chat in local Web/Desktop; backstage by default on external IM unless explicitly authorized and signed as itself |
| **Child spawning** | Spawns Bubbles; promotes/creates Sprites | Bounded nested Bubbles (`depth <= 2`); cannot create Sprites | Spawns its own Bubbles; cannot spawn second-tier Sprites |

---

## 3. Bubble Capability Upgrade Design

### 3.1 Cache-Aware Tool Visibility, Tightened Defaults, and Resource Cleanup

1. **Cache-aware hiding (`ToolRegistry.scoped()`)**:
   - Add an optional `hideIntercepted?: boolean` option.
   - When `fresh_start=false`, keep `hideIntercepted=false` so `systemPrompt` and `tools` definitions remain byte-identical to the main line for prompt prefix cache reuse, blocking disallowed tools via runtime intercepts.
   - When `fresh_start=true`, enable `hideIntercepted=true` to omit intercepted tools from `definitions()`, saving schema tokens and reducing misinvocations.
2. **Tightened default tool boundaries**:
   - Intercept `set_alarm`, `cancel_alarm`, `persona`, and `bubble_cancel` by default in regular Bubbles so a Bubble cannot mutate main-line alarms, global persona records, or cancel sibling Bubbles.
   - Apply the same `participant_id` / `conversation_id` binding validation to `call_client_tool` as `communicate`, and intercept it when unbound.
   - Intercept `bubble_spawn` in regular Bubbles until bounded nested Bubble trees are implemented, preventing accidental main-line forks and misrouted merge results.
3. **Deterministic browser session cleanup**:
   - Add `closeByOwner(owner: string): Promise<number>` to `BrowserSessionStore`.
   - Call `closeByOwner(bubble.id)` inside `BubbleMiniLoop.cleanupScope()` so browser processes are released whenever a Bubble finishes, times out, fails, or is cancelled.
4. **Per-Bubble usage and live activity**:
   - Accumulate per-Bubble `token_usage` (`input_tokens`, `output_tokens`, `cached_tokens`, `reasoning_tokens`) and live `activity` (such as `thinking`, `tool:<name>`, `waiting`) on `Bubble`.
   - Expose these fields in `bubble_check`, `buildMergeMessage`, log `__meta__`, and `/bubbles` admin endpoints.

### 3.2 Internal Context Auto-Compression for Bubbles

- Equip a Bubble's `ShortTermMemory` with the same token-budget checks, proportional compression, memory-tree spine, and large-tool-output folding (keeping a short preview plus a `read_file` path) used by the main line.
- Key invariants:
  - Keep `bubble.identity` and the goal anchored across compressions.
  - Trigger compression only when the Bubble itself reaches the context budget so initial forked prefix caching remains intact.
  - Bubble-internal compression does **not** trigger main-line subconscious `summarize` tasks or mutate the main-line snapshot.

### 3.3 Bubble Persistence, General Resume, and Natural Restart Recovery

1. **Extended lifecycle state machine**:
   ```mermaid
   stateDiagram-v2
       [*] --> running
       running --> waiting : bubble_wait_input
       waiting --> running : Message or wakeup
       running --> done : bubble_done
       running --> timeout : Cycle or wall-clock limit
       running --> error : Execution failure
       running --> cancelled : Manual or cascade cancel
       running --> interrupted : Process restart
       waiting --> interrupted : Process restart
       done --> running : resume (follow-up)
       timeout --> running : resume
       error --> running : resume
       interrupted --> running : resume (post-restart recovery)
       done --> promoted : bubble_promote
       running --> promoted : bubble_promote
   ```
2. **Snapshot persistence**:
   - Atomically persist each Bubble's state snapshot (for example under `data/logs/bubbles/<id>.state.json` or a dedicated snapshots directory) at key boundaries (creation, end of cycle, entering `waiting`, terminal transition), storing metadata, serialized `stm` (`primary`, `pinned_items`, `tree`), participant binding, mounted palaces, workspace metadata, and partial results.
   - Replace the in-memory `MAX_HISTORY = 20` cutoff with disk-backed indexing and retention policies.
3. **Restart detection and interruption notice**:
   - On startup, scan persisted Bubble snapshots, mark any leftover `running` or `waiting` Bubbles as `interrupted`, and clean up dangling trailing `tool_calls`.
   - Push a single system notice into the main line's `inbox` listing Bubbles interrupted by the restart (ID, goal, cycles used, bound participant, and resume hint) so the main line can naturally resume or discard them.
4. **General `resume`**:
   - Lift the restriction that `store.resume()` only works on `timeout` Bubbles within a 300-second memory window. Allow resuming `done`, `timeout`, `error`, and `interrupted` Bubbles by `bubble_id` with follow-up instructions, restoring full internal context from disk when needed.

### 3.4 Orchestration Primitives, Waiting State, and Multi-Dimensional Budgets

- **Synchronous wait and fan-in (`bubble_wait`)**:
  - Add `bubble_wait(bubble_ids: string[], mode?: 'all' | 'any', timeout_seconds?: number)`, plus an optional `wait?: boolean` shorthand on `bubble_spawn` for quick single-subtask calls.
  - Enables fan-out/fan-in workflows without waking the main line repeatedly for each partial completion.
- **Zero-cycle `waiting` state**:
  - Add an in-Bubble `bubble_wait_input(reason?: string, timeout_seconds?: number)` tool. The Bubble parks in `waiting` without burning cycles and wakes automatically upon receiving a bound `participant_id` message, a `bubble_send` message, or the wait timeout.
- **Multi-dimensional budgets and partial rescue**:
  - Add `timeout_seconds` (wall-clock hard timeout), `thinking_effort` (passed through to `cloneForBubble`), and an optional soft `max_input_tokens` budget to `bubble_spawn`.
  - On non-cancellation errors, preserve `partial_results`, attempt a low-cost fallback summary when meaningful progress exists, and allow later `resume`.

### 3.5 Selective Context Assembly, Structured Handoff, Drill-Down, and Read-Only Parallelism

- **Selective context assembly**:
  - Add `context_mode: 'full' | 'participant' | 'fresh'` to `bubble_spawn` (keeping backward compatibility with `fresh_start`):
    - `full` (default): full main-line short-term snapshot for maximum prefix cache reuse;
    - `participant`: only messages relevant to the bound `participant_id` (and optional `conversation_id`) plus pinned items;
    - `fresh`: clean start with pinned items only, automatically hiding blocked tools.
  - Intentionally omit a fuzzy `recent` turn-slice mode whose boundaries are ambiguous.
  - Support optional `context_files?: string[]` to attach specific file references at spawn time.
- **Structured handoff and on-demand drill-down**:
  - Extend `bubble_done` with optional `artifacts?: Array<{ path: string; kind?: string; description?: string }>` and optional `output_schema` validation (declared at `bubble_spawn`, feeding schema errors back once for self-correction).
  - Add a read-only `bubble_inspect(bubble_id, offset?, limit?)` tool for paginated inspection of a Bubble's interaction log, removing the 500-character preview ceiling of `bubble_check`.
- **Same-turn read-only tool concurrency**:
  - Add an optional `concurrencySafe?: boolean` flag on `Tool` definitions for read-only, side-effect-free tools (`read_file`, `list_directory`, `find_files`, `grep_files`, `search_web`, `fetch_url`, `query_memory`, `get_skill`).
  - Run contiguous `concurrencySafe` calls concurrently inside `BubbleMiniLoop.executeTools()` while appending `tool` result messages in original call order.

### 3.6 Workspace Isolation and Bounded Nested Bubble Trees

- **Workspace isolation**:
  - Add `workspace?: 'shared' | 'worktree' | 'tempdir'` (default `shared`) to `bubble_spawn`.
  - In `worktree` mode, create an isolated Git branch and worktree (for example under `.coworker/worktrees/<bubble_id>`), bind the Bubble's `fileTools` and `codeTools` root to that worktree, include the branch name and `git diff --stat` summary in the merge message for main-line review, and clean up the worktree on disposal.
  - In `tempdir` mode, allocate an isolated temporary directory for scratch scripts or intermediate artifacts.
- **Bounded nested Bubble trees**:
  - Add `parent_id: string | null`, `root_id: string`, and `depth: number` to `Bubble` with a hard ceiling of `depth <= 2` (main line is 0, first-level Bubble is 1, second-level child is 2; at max depth, `bubble_spawn` is blocked/hidden).
  - Scope `bubble_spawn`, `bubble_wait`, and `bubble_cancel` inside Bubbles so child Bubbles fork the parent Bubble's `stm`, merge back into the parent Bubble's `inbox`, and cascade-cancel whenever their parent is cancelled.

### 3.7 Real-Time Admin Event Stream

- Extend the admin SSE/WS stream to push real-time Bubble events (`spawned`, `activity`, `checkpoint`, `waiting`, `resumed`, terminal outcomes), cumulative token usage, and `parent_id` tree topology instead of relying only on polling.

---

## 4. Sprite Mechanism Design

### 4.1 Role and Creation Paths

A Sprite is not a rigid static template. It is a persistent partner recruited or cultivated by the main line—with main-line-grade runtime capabilities, its own identity and system prompt overlay, and a dedicated persisted state directory.

Two creation paths:

1. **Promotion from a Bubble (`bubble_promote`, primary path)**:
   - The main line (or human caretaker) promotes a running or finished Bubble by supplying `name`, `role` (one-line responsibility), `system_prompt_overlay` (persona, working style, and boundaries), and optional default `provider/model/thinking_effort`, claimed `palaces`, and default `workspace`.
   - The runtime creates `data/sprites/<sprite_id>/`, seeds the Sprite's initial short-term memory and `identity/` from the Bubble's context and findings, optionally transfers any bound `participant_id/conversation_id` or `worktree`, and marks the source Bubble `promoted` with a link to `sprite_id`.
2. **Direct creation (`sprite_create`, secondary path)**:
   - The main line or human caretaker creates a new Sprite directly without a trial Bubble.

**Authority boundary**: Only the **main line** and the **human caretaker** may create, promote, pause, archive, or disband Sprites. Sprites **cannot** create second-tier Sprites (preventing runaway self-replication), and active Sprites are bounded by a configurable concurrency cap.

### 4.2 Lifecycle and Autonomy Boundary (Anti-Idle Design)

- **State machine**: `active` ↔ `sleeping` (idle, zero token cost) ↔ `archived` (unloaded from memory, all state preserved on disk, re-activatable at any time).
- **Event- and alarm-driven by default**:
  - The main line retains proactive survival instincts and `<tick>` heartbeats.
  - Sprites do **not** receive `<tick>` by default; they wake only on explicit events: messages from the main line or peer Sprites, messages from explicitly authorized participants, direct chat from the human caretaker, or alarms the Sprite scheduled itself.
  - When done, a Sprite calls `sleep` for zero-cost idle waiting.
  - Default subconscious settings for a Sprite enable only pre-compression `summarize` (to avoid losing distilled experience), keeping periodic `explore` and `meta` disabled unless explicitly opted in per Sprite.

### 4.3 Layered Identity and System Prompt

A Sprite's system prompt composes a shared base with a Sprite-specific layer instead of duplicating runtime protocols:

1. **Shared base**: tool-calling contract, `LANGUAGE_POLICY`, data and trust boundaries, and runtime environment metadata.
2. **Sprite-specific layer**:
   - Sprite identity (`data/sprites/<id>/identity/`: name, role, behavioral boundaries, and persona);
   - Partnership framing (who the Sprite is, who the main line is, and how they coordinate and report);
   - Sprite-maintained thinking framework (`data/sprites/<id>/thinking.md`);
   - Explicit authorization summary (bound workspace, authorized participants, claimed palaces).

### 4.4 Memory and Asset Boundaries

Each Sprite owns an isolated runtime directory under `data/sprites/<sprite_id>/`:

```text
data/sprites/<sprite_id>/
├── manifest.json              # Metadata: id, name, role, status, model, auth, workspace, promoted_from
├── identity/                  # Sprite identity and system prompt overlay
├── thinking.md                # Sprite-maintained thinking framework
├── short_term_snapshot.json   # Independent short-term memory, pinned items, and memory tree
├── tasks.json                 # Independent task board
├── alarms.json                # Independent alarms
└── logs/                      # Sprite interaction logs and its own Bubble logs
```

- **Short-term memory, memory tree, and `thinking.md`**: 100% isolated and restored across restarts.
- **Long-term memory (shared engine, namespaced by owner)**: Share the underlying `MemoryEngine` (file or mem0 + Chroma), adding an `owner` namespace (`main`, `sprite:<id>`, `shared`) to records:
  - A Sprite's auto-recall searches its own namespace plus shared records tagged by its claimed palaces;
  - Explicit writes default to the Sprite's own namespace, with opt-in writes to `shared` for cross-partner facts and palace learnings;
  - The main line can query any Sprite's namespace on demand.
- **Skills and Palaces**: Share `.coworker/skills` and `.coworker/palaces`; a Sprite may claim one or more Palaces as its home domain.

### 4.5 Communication and External Trust Boundaries

- **Internal coordination via `communicate`**:
  - Each Sprite has a canonical internal participant address `sprite:<sprite_id>` (with `main` for the main line).
  - Main-to-Sprite and Sprite-to-Sprite conversations reuse `communicate`, inheriting existing inbox routing, attachment handling, and interaction logging without adding redundant messaging tools.
- **Dual-track external communication**:
  - **Local Web / Desktop**: The human caretaker can view the partner list and chat directly with any Sprite.
  - **External IM channels (WeCom, Weixin Claw, Telegram, etc.)**: **Backstage by default**—Sprites cannot message external users directly and route through the main line instead. Only when explicitly granted a `participant_id` / conversation / group allowlist by the main line or human caretaker may a Sprite reply directly, and outbound messages **must clearly identify the Sprite** rather than impersonating the main line.

### 4.6 Tools, Models, Runtime Hosting, and UI Form

- **Independent models and nested Bubbles**: Each Sprite can configure its own default `provider`, `model`, and `thinking_effort`, and can call `bubble_spawn` to run its own parallel Bubbles (which merge back into that Sprite).
- **Host-level restrictions**: Sprites cannot call `restart_self`, cannot send commands to host control addresses (`openai:control`, `weixin:control`), and cannot edit global admin configuration.
- **In-process multi-runtime hosting**: A `SpriteManager` runs lightweight `AgentRuntime` instances inside the same Node.js process, sharing the provider pool, channel router, HTTP/WS server, browser store, and memory engine. Sleeping and archived Sprites hold minimal or zero memory footprint.
- **UI presentation**:
  - The Web and Desktop sidebar lists **Sprites (Partners)** below the main line (name, role summary, active/sleeping/archived indicator, unread count, daily token usage).
  - Selecting a Sprite opens its own chat thread, memory tree, task board, alarms, logs, and spawned Bubbles.
  - Bubbles remain nested beneath their respective parent (the main line or a specific Sprite) as transient execution records.

---

## 5. Phased Implementation Plan (PR Breakdown)

Following the one-logical-change-per-PR contribution rule, execution is split into 4 milestones across 10 focused PRs:

| Milestone | PR | Topic | Core Scope and Acceptance Criteria |
|---|---|---|---|
| **Milestone A**<br/>Boundaries & Cleanup | **PR 1** | Bubble tool scoping, cache-aware hiding, and cleanup | `ToolRegistry.scoped({ hideIntercepted })` (`fresh_start` hides, `fork` preserves prefix cache); tighten default intercepts and `call_client_tool` binding checks; `BrowserSessionStore.closeByOwner` cleanup; per-Bubble `token_usage` and live `activity` |
| **Milestone B**<br/>Stability & Natural Resume | **PR 2** | Bubble internal context auto-compression | Token-budget checks, automatic compression, and large-tool-output folding inside `BubbleMiniLoop`; anchor `bubble.identity`; never trigger main-line subconscious tasks |
| | **PR 3** | Bubble persistence, general resume, and restart notices | Persist Bubble snapshots and disk index; add `interrupted` state and startup notice to main line; generalize `resume` to `done`/`timeout`/`error`/`interrupted` |
| **Milestone C**<br/>Standard Subagent Orchestration | **PR 4** | Orchestration primitives, waiting state, and budgets | `bubble_wait` (`all`/`any`); zero-cycle `waiting` state (`bubble_wait_input`); `timeout_seconds`, `thinking_effort`, and token budgets; fallback summary on error |
| | **PR 5** | Context assembly, structured handoff, drill-down, and read-only parallelism | `context_mode: full \| participant \| fresh` + `context_files`; `artifacts` and `output_schema`; `bubble_inspect` paginated drill-down; concurrent execution for `concurrencySafe` tools |
| | **PR 6** | Workspace isolation and bounded nested Bubble trees | `workspace: shared \| worktree \| tempdir` with cleanup; `parent_id`/`depth <= 2`, parent-scoped child `stm`/`inbox`, and cascade cancellation |
| | **PR 7** | Real-time admin Bubble event stream | SSE/WS streaming for Bubble lifecycle, live activity, token usage, and parent-child topology; Web admin UI integration |
| **Milestone D**<br/>Sprite System | **PR 8** | Sprite runtime host and namespaced long-term memory | `data/sprites/<id>/` persistence, in-process `SpriteManager` hosting multiple `AgentRuntime` instances, event-driven sleeping, and `owner` namespaces in `MemoryEngine` |
| | **PR 9** | Bubble promotion, internal messaging, and external auth | `bubble_promote` / `sprite_create` / `sprite_archive`; `sprite:<id>` routing through `communicate`; external IM allowlist and explicit Sprite attribution; host-level tool restrictions |
| | **PR 10** | Sprite admin API and partner UI | `/sprites` management and chat endpoints; Web and Desktop partner sidebar, direct chat, and memory/task/Bubble views; promote implemented behavior into [Virtual-Life Philosophy and Life Architecture](lifeform-philosophy.en.md) and [Core concepts and capabilities](concepts.en.md) |

---

## 6. Risks and Verification Focus

- **Prefix cache regression tests**: PR 1 and PR 2 must include tests confirming that a `fresh_start=false` Bubble sends the exact same `systemPrompt` and `tools` definitions as the main line on its first turn.
- **Concurrency and cleanup safety**: PR 6 must handle orphan Git worktree cleanup after crashes; PR 8 must verify isolation when multiple in-process runtimes share `MemoryEngine` and `BrowserSessionStore`.
- **Cost guardrails**: Sprites disable `<tick>` and periodic `explore` by default and enforce a configurable cap on active Sprites plus per-Bubble and per-Sprite usage visibility.
- **Localization and bilingual parity**: Every PR that adds user- or model-visible strings must update both `packages/i18n/catalogs/zh-CN/` and `packages/i18n/catalogs/en/` together, and move stabilized behavior from this proposal into [Core concepts and capabilities](concepts.en.md) and the [Glossary](../glossary.en.md).

[← Back to project home](../../README.en.md)
