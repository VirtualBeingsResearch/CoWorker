# DeepSeek Harness (DSH) Plugin

[中文](dsh-plugin.md) · English

[← Back to Channels and Clients](README.en.md)

`@virtualbeings/dsh-plugin-coworker` is the official dual-side (Host + Client UI) plugin for **DeepSeek Harness (DSH Desktop and DSH Web)**. It brings Coworker (main line, Sprites, and Bubbles), proactive messaging and notifications, group Rooms, the self-evolving attention panel, and local multi-agent orchestration into one DSH workbench.

## Core capabilities

- **Remote Coworker connections (Direct HTTPS and E2EE Relay)**: Supports direct HTTPS connections and `coworker-relay` end-to-end encrypted tunnels (`http(s)://<relay>/i/{instance_id}` with pinned-key TLS 1.3 and Ed25519 client proof; verification failures never downgrade to plaintext).
- **Local Coworker subprocess + DSH LLM bridge**: Optionally launches an isolated local `@coworker/server` child process (`$DSH_HOME/coworker/<id>`) and bridges DSH's `ctx.llm` providers and accounts over a loopback-only (`127.0.0.1`) ephemeral-token OpenAI-compatible proxy so local Coworkers work without re-entering API keys while still allowing independent provider overrides.
- **Proactive dialogue and non-blocking chat**: The Host maintains persistent SSE connections to every enabled Coworker. When a Coworker or Sprite initiates a message (alarms, completed background work, subconscious updates, or Bubble handoffs/replies), the plugin updates the sidebar unread badge and raises a `shell.overlay` toast (plus optional browser/desktop notifications) that jumps directly to the conversation. The composer remains non-blocking while Coworker is thinking or handed off to a Bubble.
- **Local multi-agent and subagent orchestration**: Discovers DSH Agent Presets (`standard`, `ptc`, `minimal`, `cordis`, etc.) and installed Subagent Providers (such as Codex or Claude Code plugins), surfaces the dynamic `coworker-dsh:` actor in a teammate's `list_connections()`, answers workbench commands on demand via `communicate(..., extra={"operation": ...})` (project/conversation queries, capabilities and status, local session start/resume/cancel), and supports two-way local-session dialogue with `conversation_id=<session_id>`. It injects `list_coworkers` / `send_to_coworker` tools for local agents and bridges `approval/request` and `user-questions/request` with `permissions_mode` × `approvals_reviewer` (fail-closed on timeout).
- **Equal-node multi-hop E2EE IM (`@virtualbeings/im-proto`) and self-evolving attention**: The DSH Host runs an isolated `HumanImNode` (its own Ed25519 + X25519 `im_<12>` identity) as an equal peer alongside Coworker nodes, pairing automatically with local/owned Coworkers. It natively supports `group` chats, `channel` broadcasts, `voice` stages (with corner auto-fading text overlay), `space` workspaces (Tag dictionaries, child-room `access_tags` synced with E2EE key distribution), 10 MB encrypted chunked attachments, decoupled Owner/Host migration, a 7-day invite System Inbox, and viewport read receipts. On the Coworker side, this integrates with the unified monotonic `Mailbox`, `max_auto_hops` (default `0`, unlimited), 4-level attention routing (`immediate` / `digest` / `badge` / `mention_or_badge`), the `[Unread Tray]` pinned context, and compression-aware `attention:control` feedback.

## Installation

### Option A: Install from npm (recommended for automatic DSH update detection)

```bash
dsh plugin --profile web add @virtualbeings/dsh-plugin-coworker
```

Packages published to npm include semantic versions and `engines.dsh` compatibility constraints so DSH plugin managers and updaters can check for updates automatically.

### Option B: Install directly from the prebuilt GitHub branch

Release automation builds a standalone bundle with no `workspace:*` dependencies and publishes it to the repository's `dsh-plugin` branch:

```bash
dsh plugin --profile web add github:VirtualBeingsResearch/CoWorker#dsh-plugin
```

### Option C: Local development linking

Build the workspace and standalone distribution tree, then link the absolute path into your target DSH profile:

```bash
pnpm install --frozen-lockfile
pnpm run build
pnpm --filter @virtualbeings/dsh-plugin-coworker run build:dist
dsh plugin --profile web add link:/absolute/path/to/CoWorker/packages/dsh-plugin/dist-pkg
```

> [!NOTE]
> DSH Desktop's `desktop` profile is managed directly by the Electron application (CLI mutations to `desktop` are rejected). Install the same npm package or prebuilt bundle from DSH Desktop's **Settings → Plugins** view.

## Group Rooms and self-evolving attention

- **Unified Mailbox and cursors**: Room and channel messages are persisted in built-in `node:sqlite` with strictly monotonic `seq` numbers, while the main line and each Sprite maintain independent `last_read_seq` cursors and attention modes.
- **4-level attention delivery**:
  - `immediate`: pushes message content into context and wakes the runtime immediately;
  - `digest`: batches messages over a time/count window into a compact summary;
  - `badge`: stores messages without interrupting active work, silently refreshing the system-managed `unread_notifications` pin;
  - `mention_or_badge` (default for Sprites in Rooms): stays quietly on `badge` while sleeping at zero token cost, escalating to `immediate` when `@mentioned`.
- **Room wake boundaries**: an `@all` broadcast and an unmentioned thread reply (comment) only refresh the unread tray and never wake a member; the `default_unmentioned_policy=main_only` immediate-main rule applies only to new posts on the room's main timeline.
- **`attention:control` negative feedback loop**: Without adding extra tool schemas, the main line and Sprites use `communicate(participant_id="attention:control", ...)` for `list_unread`, `read_unread`, `set_attention`, `feedback`, `inspect`, and `rollback`. Follow-up checks are bound to short-term `compressGeneration` so items whose context has already been compressed are discarded automatically; human-locked L0 rules can never be overridden by self-evolution.

## Security and credential boundaries

- Coworker bearer tokens and the Human IM node identity keys are stored in DSH `ctx.credentials` (`coworker/dsh-tokens` and the Human IM identity credential) and are never written in plaintext to `cordis.patch.yml`.
- `packages/core/src/relay/policy.ts` only permits communication-token-authenticated routes and equal-node IM endpoints through the E2EE Relay (`/status`, `/profile`, `/messages`, `/sse/*`, `/api/communicate/register*`, `/api/chat/sprites`, `/api/mailbox/unread`, `/api/attention/snapshot`, `/.well-known/agent-card.json`, `/a2a`, etc.); `/api/admin/*` remains inaccessible over Relay.
- The local LLM bridge binds strictly to `127.0.0.1` on an ephemeral port with a per-launch random 32-byte token. Heavy optional dependencies (`playwright`, `sharp`) in `packages/core` are declared under `optionalDependencies` and degrade gracefully when omitted.

For build, packaging, and verification details, see [`packages/dsh-plugin/README.md`](../../packages/dsh-plugin/README.md) and [Desktop/Workbench protocol](../development/desktop.en.md).
