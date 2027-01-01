# CoWorker Runtime Plugin System

[中文](plugins.md) · English

[← Back to Development and Collaboration](README.en.md)

CoWorker manages outer capabilities across both server and browser through a **four-layer isomorphic business-autonomous architecture** built on native `cordis@4.0.0-rc.16` inside `@coworker/plugin-host` and a zero-dependency, domain-agnostic `@coworker/plugin-sdk` (API v2). The 13 built-in business plugins and external local plugins (`plugins.external`) use the same server-side manifest dispatch. Plugins with browser contributions also share Capability Path static serving, browser-native ESM `import()`, and W3C Import Map loading. `apps/web` holds zero static imports of concrete business plugins and zero hardcoded business plugin IDs.

## Four-Layer Architecture

> **Guiding rule**: Adding, changing, or removing any business capability must never require editing `@coworker/plugin-sdk` or `@coworker/plugin-host`.

1. **Layer 1 · Cordis Runtime (`cordis@4.0.0-rc.16`)**
   - Pinned exactly and encapsulated solely inside `packages/plugin-host`; no other workspace package or emitted `.d.ts` may depend on or leak Cordis types.
   - Natively drives component `Fiber` lifecycles, hard service-capability dependencies (`inject`), realm isolation (`isolate`), async config validation with concurrent supersede (`fiber.update` + Standard Schema), task draining and cancellation (`fiber.task` / `fiber.signal`), and reverse-dependency shutdown (`root.fiber.dispose`).
2. **Layer 2 · CoWorker Plugin SDK / Host (`@coworker/plugin-sdk` + `@coworker/plugin-host`)**
   - **`@coworker/plugin-sdk`** (`dependencies: {}`, `PLUGIN_API_VERSION = 2`, no v1 compat layer, runtime-agnostic with zero `node:*` imports): defines pure primitives—identity, logger, services (`provide` / `provideBound` / `inject`), declarative extension points (`extensionPoints`), typed events (`events`), nested sub-plugins (`plugins.mount`), live config (`config`), serial LIFO effects (`effect`), tasks (`task`), isolated scopes (`createScope`), optional runtime target declarations (`manifest.target?: 'node' | 'browser' | 'isomorphic'`), and the empty `BusinessContextExtensions` declaration-merging seam (with no Node filesystem path properties).
   - **`@coworker/plugin-host`**: built around an isomorphic core (`coreHost.ts`, zero `node:*` and zero `@coworker/logging`) exposing both `./node` (re-exported by the default `.` entry, wiring `@coworker/logging` and `loadExternalPlugins`, defaulting host `target` to `'node'`) and `./browser` (zero Node dependencies, lightweight console logger fallback, defaulting host `target` to `'browser'`). Owns manifest validation, pre-`apply()` rejection of API v1 manifests and `manifest.target` mismatches (including sub-plugin mounts), external load-failure diagnostics, `critical` provider disable protection, persisted `plugins.disabled` / `plugins.enabled` user intent, secret-redacted status snapshots, bounded startup/teardown diagnostics, `ExtensionPointBus` (deterministic ordering, per-item validation attribution, dangling warnings), and `PluginEventBus`.
3. **Layer 3 · Domain Capability Providers (owned by each domain package, `critical: true`)**
   - **`@coworker/core`** (`createCoreProvider` → `builtin:core-provider`): defines `core:prompt.instructions` (`requireKey: true`) and provides caller-bound `core:tools` (with live-synced `ToolRegistry.scoped()` and `ToolScopeRegistry`), `core:communicate`, `core:attention`, plus optional shortcuts `ctx.tools` / `ctx.communicate` / `ctx.attention`.
   - **`@coworker/channels`** (`createChannelProvider` → `builtin:channels-provider`): provides caller-bound `channels:registry` (awaiting `startOne` with rollback on hot registration) plus optional shortcut `ctx.channels`.
   - **`@coworker/i18n`** (`createI18nProvider` → `builtin:i18n-provider`): provides caller-bound `i18n:registry` plus optional shortcut `ctx.i18n`.
   - **`@coworker/server` + `@coworker/server-contracts`** (`createServerProvider` → `builtin:server-provider`): contracts live in implementation-free `@coworker/server-contracts`; defines `server:status.fields`, `server:network.endpoint_candidates`, `server:runtime.diagnostics`, and **`server:web.ui` (`WEB_UI_EXTENSION_POINT`, with the `resolvePluginWebBundle()` helper)**, and provides caller-bound `server:http`, `server:admin`, `server:upgrades` (supporting per-owner reserved route handover via `reservedOwners`), `server:host_env` (`NODE_HOST_ENV_SERVICE`, exposing global `dataDir`, per-caller sanitized `pluginDataDir`, and `workspaceRoot`), `server:runtime_info`, plus optional shortcuts `ctx.http` / `ctx.admin` / `ctx.upgrades` / `ctx.hostEnv` / `ctx.serverInfo`.
   - **`@coworker/web-contracts` + `builtin:web-provider`** (browser side, implemented in `apps/web/src/provider/webProvider.ts`): runs the same `@coworker/plugin-host/browser` across both `/` and `/admin`, defining all frontend service tokens, 10 core extension points, and 3 runtime event tokens (`WEB_CONTRACTS_API_VERSION = 1`).
4. **Layer 4 · Business Plugins (server and browser mounted through the exact same plugin mechanism)**
   - Consume Layer 3 contracts and SDK primitives; registrations through `provideBound` are attributed to the calling plugin and revoked automatically in LIFO order on unload. Every augmented shortcut property is optional (`?:`) and shares the exact same runtime path as `ctx.services.require(...)`. Browser entries under `plugins/*/src/web/index.tsx` and server entries under `src/plugin.ts` are both standard `CoworkerPlugin` objects.

## Initial Built-in Business Plugins (Full-Stack Mapping)

| Plugin ID | Source | Frontend Tier | Responsibility |
| :--- | :--- | :--- | :--- |
| `builtin:tool-browser` | `plugins/tool-browser` | **Tier 1** declarative | Owns the shared `BrowserSessionStore` and every `browser_*` tool; Playwright (optional dependency) ships with this plugin, closing all sessions on disable |
| `builtin:tool-code-exec` | `plugins/tool-code-exec` | **Tier 1** declarative | Owns `CodeJobRunner` plus `execute_code` / `get_code_result` / `kill_code_job` with one runner per `main` / `sprite` / `bubble` scope |
| `builtin:tool-script` | `plugins/tool-script` | **Tier 1** declarative settings | Owns `tool_script`, its JS/Python bridge, quotas, output spill files, and per-scope cancellation |
| `builtin:net-tailscale` | `plugins/net-tailscale` | **Tier 1** declarative | Periodically probes Tailscale HTTPS endpoints and publishes candidates on `server:network.endpoint_candidates` |
| `builtin:channel-openai-compat` | `plugins/channel-openai-compat` | **Tier 1** declarative + `channelMeta` | Owns the reserved `/v1/*` prefix and the `call_client_tool` scoped tool; `api.compat_*` keys flow through the plugin config bridge |
| `builtin:tool-web-search` | `plugins/tool-web-search` | **Tier 2** dynamic ESM | Owns `search_web` / `fetch_url` (Readability + linkedom + Turndown ship with this plugin) plus its standalone settings UI in `src/web/` and `locales/` |
| `builtin:channel-weixin` | `plugins/channel-weixin` | **Tier 2** dynamic ESM | Owns `WeixinChannelManager`, QR login, and `ctx.effect`-scoped polling; mounts via `ADMIN_CHANNEL_ITEM_EP` and `ADMIN_BOOTSTRAP_STEP_EP` |
| `builtin:channel-telegram` | `plugins/channel-telegram` | **Tier 2** dynamic ESM | Owns `TelegramChannelManager` (grammy ships with this plugin) and multi-bot management UI mounted via channel and bootstrap slots |
| `builtin:channel-wecom` | `plugins/channel-wecom` | **Tier 2** dynamic ESM | Owns `WeComChannelManager` (`ws` adapter ships with this plugin) and multi-bot management UI mounted via channel and bootstrap slots |
| `builtin:net-relay` | `plugins/net-relay` | **Tier 2** dynamic ESM | Owns the outbound E2EE relay session, `/api/admin/relay*` routes, `server:relay_status`, and its standalone Relay management view |
| `builtin:net-tunnel` | `plugins/net-tunnel` | **Tier 2** dynamic ESM | Owns the `cloudflared` supervisor, `/api/admin/tunnel*` routes (incl. endpoint QR), `server:tunnel_status`, and its standalone Tunnel management view |
| `builtin:service-host` | `plugins/service-host` | **Tier 1** declarative + **Tier 2** dynamic ESM | Disabled by default, owns static sites, managed processes, HTTP/WebSocket proxies, a single `hosted_service` agent tool, and its admin view |
| `builtin:im` | `plugins/im` | **Tier 2** dynamic ESM (bundles `@coworker/ui/node-admin`) | Owns `ImRuntime`, `ImProtoAttentionBridge`, `ImToolService`, `/a2a*`, and `/api/admin/im/*`; bundles `@coworker/ui/node-admin` inside its own `dist/web/` output |

_(All 13 built-in business plugins live in top-level `plugins/<slug>` workspace packages; `@coworker/core` no longer depends on `playwright`, `linkedom`, `@mozilla/readability`, `turndown`, `@virtualbeings/im-proto`, or `@coworker/im-runtime`; `@coworker/channels` keeps only `shared/*` and `desktop/*` without `grammy`; and `apps/web` holds zero static imports of any concrete business plugin or `@coworker/ui/{im,node-admin}`.)_

## Isomorphic Frontend Extensions (Tier 1 / Tier 2 / Tier 3)

### Three Frontend Mounting Tiers

1. **Tier 1 · Declarative Config & Display Metadata (zero frontend code)**
   - The Node plugin contributes `declarativeConfig` and/or `channelMeta` plus `locales` to `server:web.ui`. The host renders the settings sidebar entry, cards, field search, `hotReload` badges, `SettingsOverrideStrip` environment override notices, redacted `secret` inputs, and `visibleWhen` conditional visibility via `SchemaForm` from `@coworker/ui/patterns`.
   - **New external plugins must use `binding: { mode: 'plugin_config', pluginId }`** (persisted at `plugins.config.<pluginId>`; field-level `clear_overrides` and the `SettingsOverrideStrip` notices apply here too); `legacy_group` is reserved for built-in plugins bridging legacy top-level sections.
   - **Zero-frontend-code channel workbench access**: a declarative config with `settingsGroup: 'channels'` (plus optional `channelMeta.channelId`) mounts straight into the admin "Channels" tab, with the host's `DefaultChannelSummaryCard` showing real runtime state from `GET /api/admin/channels` + SSE `channel.status_changed` (healthy/degraded/error/stopped + summary/metrics). Tier 2 plugins that omit `SummaryCard` on their `web:admin.channels.item` contribution get the same default card automatically.
2. **Tier 2 · Embedded Dynamic ESM (shared Import Map singletons)**
   - `@coworker/plugin-build` (CLI: `coworker-plugin-build`) bundles `src/web/index.tsx` into `dist/web/` (`index.js`, `chunks/*`, deduplicated `index.css`, `manifest.json`, `THIRD_PARTY_NOTICES.md`), declared from Node via `resolvePluginWebBundle(import.meta.url)`.
   - The host shares only a minimal singleton set via W3C Import Map (single source of truth: `packages/web-contracts/src/sharedModules.ts`):
     - `react`, `react-dom`, `react-dom/client`, `react/jsx-runtime`
     - `@coworker/web-contracts`
     - `@coworker/ui/primitives`, `@coworker/ui/patterns`, `@coworker/ui/icons`, `@coworker/ui/portal`, `@coworker/ui/keyboard-composition`, `@coworker/ui/input-modality`, `@coworker/ui/i18n`
   - **L2 domain subpaths (`@coworker/ui/im`, `@coworker/ui/node-admin`, etc.) are strictly excluded from the host Import Map**; plugins using them bundle them into their own `dist/web/` while `@coworker/plugin-build` rewrites internal relative L1 imports back into external Import Map specifiers.
   - In dev mode (`COWORKER_WEB_DEV=1`), workspace built-in plugins load through `/__cw_dev_plugins/:slug` with native Vite HMR.
3. **Tier 3 · Standalone Full-Page Micro-App**
   - The Node plugin declares `standalonePage` (`slug`, `rootDir`, `principals`, optional `csp`, optional `entryLink`), served at `/p/<slug>/*`.
   - Ships its own `index.html` and arbitrary frontend framework/React version without coupling to the host React major, served with a strict default `Content-Security-Policy`.

### Frontend Contracts (`@coworker/web-contracts`) & API Stability Tiers

- **10 core service tokens** (caller-bound via `provideBound`, revoked automatically in LIFO order on disable): `web:slots` (`ctx.slots`), `web:router` (`ctx.router`, including auto-disposed `registerDirtyGuard`), `web:chrome` (`ctx.chrome`), `web:session` (`ctx.session`), `web:i18n` (`ctx.webI18n`, replacing module-level language singletons), `web:format` (`ctx.format`), `web:api` (`ctx.webApi`), `web:config` (`ctx.webConfig`), `web:style` (`ctx.styles`, tagging nodes with `data-cw-plugin-id`), and `web:events` (`ctx.webEvents`).
- **10 core extension points**:
  - Admin surface (6): `web:admin.nav`, `web:admin.route`, `web:admin.settings.panel`, `web:admin.channels.item`, `web:admin.bootstrap.step`, `web:admin.command`.
  - Public surface (4): `web:public.route`, `web:public.topbar.action`, `web:public.status.card`, `web:public.chat.toolbar`.
- **API stability tiers**:
  - **Stable (strict SemVer, at least one minor deprecation window)**: `@coworker/plugin-sdk`, `@coworker/web-contracts` core service tokens, the Manifest JSON protocol, the Tier 3 standalone page protocol, and `WEB_CONTRACTS_API_VERSION`.
  - **Experimental (may evolve with explicit CHANGELOG notes)**: the shared `@coworker/ui` L1 Import Map subset, `web:public.*` extension points, and newly added optional fields.

### Runtime Loading, Live Sync & Fault Isolation

- **Capability Path asset serving**: `GET /api/plugin-assets/:token/*` issues 192-bit high-entropy in-memory tokens per `(pluginId, surface, rev)`. Disabling, reloading, or leaving `active` revokes tokens immediately (returning `404`). Path resolution enforces both `path.resolve` and `realpathSync` confinement and a strict MIME allowlist that forbids `.html`.
- **Prefetch + atomic swap**: after fetching `ui-manifest`, the loader prefetches `import(entryUrl)` and CSS for added or updated `rev` entries; failures leave the previous version running and surface retry controls in Plugins; only successful prefetches replace the running Fiber.
- **Live sync & release guard**: the admin console subscribes to Bearer-authenticated `GET /api/admin/events` via `@microsoft/fetch-event-source` (`hello`, `plugin.graph_changed`, `config.patched`, and the throttled `channel.status_changed`). When the server's `release` fingerprint diverges from `initialRelease`, the host refuses to load cross-version ESM modules and renders a refresh banner.
- **Real channel status**: `webEvents.onChannelStatusChanged()` + `webApi.request('/api/admin/channels')` (or the contract-provided `useChannelHealth()` hook) drive the channel workbench cards with live health and metrics; audit/memory/chat display names resolve through `useChannelDisplayNameMap()` (descriptor `displayName` → `channelMeta` label), and neither the base nor the web app hard-codes channel names.
- **Render fault isolation**: plugin routes, settings panels, channel cards, and public cards are wrapped in `<PluginErrorBoundary>` so one plugin crash never brings down navigation or other core views.

### Building & Testing External Full-Stack Plugins

See the copyable reference template at [`examples/fullstack-plugin/`](../../examples/fullstack-plugin/README.en.md), which demonstrates Tier 1 declarative config, Tier 2 dual-surface ESM, and a Tier 3 standalone page:

```bash
# 1. Build workspace dependencies at the repo root first
pnpm run build

# 2. Install, typecheck, build, and test the external template standalone
cd examples/fullstack-plugin
pnpm install --ignore-workspace
pnpm run typecheck
pnpm run build
pnpm run test
```

- Conventions: plugin stylesheets must use `.module.css` with `--cw-*` semantic tokens (no `:global(`, no color literals); locale dictionaries live at `locales/{zh-CN,en}.json` with 100% aligned keys; `coworker-plugin-build` fails immediately if `react`, `react-dom`, or `@coworker/ui` L1 modules leak into the bundle and writes `dist/web/THIRD_PARTY_NOTICES.md` from the actual metafile.
- Isolated unit tests: use `createMockWebHost()` from `@coworker/web-testing` to exercise slot registration, locale switching, config patches, dirty guards, and unload cleanup under `vitest` with zero `apps/web` dependency.
- Mounting: enable `COWORKER_ALLOW_EXTERNAL_PLUGINS=1` and list `dist/index.js` in `PLUGINS__EXTERNAL` (see [External Local Plugin Security Boundary](#external-local-plugin-security-boundary)) to run on `/`, `/admin`, and `/p/fullstack-example` without editing `apps/web`.

## Three-Domain Tool Scopes and Heavy Tool Plugins

- **`TOOL_SERVICE.registerScopedFactory(factory)`** (backed by `@coworker/core`'s `ToolScopeRegistry`): plugins register tool factories per `main` / `sprite` / `bubble` domain. Opening a scope (the main line, each sprite, each bubble) invokes the factory immediately and attaches the tools to that domain's registry (same-name overrides of inherited tools preserve schema slot order); whichever side closes first — the business scope or the plugin — idempotently tears the bundle down once (killing jobs, closing browser sessions).
- **Scope context**: `ToolScopeContext` carries `workspaceRoot`, `dataDir`, `inbox` (late-completion notices for long-running tools), `imageMaxDimension`, `codeHardTimeoutMs`, `pythonCwd` (a worktree bubble still resolves the Python interpreter from the main project), and a `codeJobDone` callback.
- **The generic `code_job_done` contract**: `@coworker/core` exposes only the structural `CodeJobEventSource` / `CodeJobEventHub` (`triggers/codeJobEvents.ts`); the code-execution plugin publishes each scope's finished jobs into the owning runtime's hub, so `AgentRuntime` and `LifecycleTriggerSource` never reference the concrete runner type. Pure process primitives (`spawnShell` / `killProcessTree` / `UTF8_ENV`) stay in `@coworker/core` at `runtime/processExec.ts`, shared by the code-execution plugin and `CommandProbeTriggerSource` so probes and jobs agree on encoding and process behavior.
- **Web Hub binding**: `web_search`'s settings UI (`plugins/tool-web-search/src/web/`) mounts dynamically via `server:web.ui` and `ADMIN_SETTINGS_PANEL_EP`, while `tool-browser` and `tool-code-exec` attach via Tier 1 `declarativeConfig`. All four tool plugins are disablable business plugins (not `critical`); manage them under **Settings → Plugin Extensions → Plugins**.

### Nested tool orchestration

`builtin:tool-script` is default-enabled and contributes one `tool_script` instance to each main, sprite, and bubble scope. It has no separate browser bundle. The shared Plugins console controls enablement and declarative settings control budgets. Disabling code execution leaves script orchestration available, and disabling script orchestration leaves code execution available.

`ToolScopeRegistry` injects a read-only `scope.tools` invoker into each factory. `names()` and `isAvailable()` inspect the current registry dynamically, including inherited plugin tools and interception rules. `invoke()` dispatches through that same registry and combines the call signal with the factory and scope cancellation signals. It preserves the caller owner, inline mode, derived tool-call IDs, errors, and recalled memory IDs. Main, sprite, and bubble assembly supply `toolObserver` through `createToolInvocationObserver` so nested calls and explicit skill loads reach the owning runtime's interaction log and usage statistics. The generic SDK and host have no script-specific contracts.

Unloading a factory first removes its tools and then aborts its cancellation domain. Scope closure also aborts that domain. The script bundle cancels active runs, kills script subprocess trees, aborts queued calls, signals active child tools, and waits for script execution promises before disposal completes. Child tools must cooperate with their abort signal to stop work already dispatched. Captured invokers cannot dispatch further calls after cancellation, and re-enabling creates fresh bundles. Script subprocesses retain the operating-system permissions documented in the security model.

The tool schema order follows scoped plugin attachment. Disabling removes `tool_script` from every active scope and re-enabling restores it. The bilingual descriptions list the current restrictions and budget defaults. Changes to these descriptions alter prompt-cache prefixes.

### Listing script tools

`tools.list()` returns an array of callable tool names in the current scope. JavaScript returns a Promise, so await it. Scripts output values through explicit return or printing. A standalone expression or assignment to a local variable produces no output.

```js
return await tools.list()
```

```python
result = tools.list()
```

For diagnostic output, use `console.log(JSON.stringify(await tools.list()))` in JavaScript or `print(tools.list())` in Python. An actual `[]` means no tools remain after current scope visibility, interception, and forbidden-tool filtering. `tools.list()` queries the live scope. `tools.names` and `tools.has(name)` use the script-start snapshot. Discovery does not invoke a child tool or consume the call quota.

### Script budgets and nested results

The declarative Tool Script settings page uses plugin configuration and requires no separate browser bundle. Save configuration through the shared plugin API or the settings page. Changes apply to the next invocation in existing main, sprite, and bubble scopes. Active scripts keep their initial budgets.

| Configuration | Default | Accepted values |
| --- | --- | --- |
| `maxCalls` | 200 | Nonnegative safe integer, 0 disables the count limit |
| `maxConcurrency` | 6 | Integer from 1 to 256 |
| `maxContentBlocks` | 8 | Integer from 0 to 256, 0 disables native block forwarding |
| `maxContentBytes` | 8388608 (8 MiB) | Integer from 0 to 67108864 (64 MiB), 0 disables native block forwarding |
| `defaultTimeoutSeconds` | 60 | Integer from 1 to 86400, at most `maxTimeoutSeconds` |
| `maxTimeoutSeconds` | 300 | Integer from 1 to 86400 |
| `maxRefusedCalls` | 100 | Positive safe integer |

Reads and writes share the same call budget. There is no separate write-tool name list or write quota. Concurrency, deadlines, refused-call protection, cancellation, spill retention, scope interception, and nested-call accounting remain active when `maxCalls=0`. The removed `maxWriteCalls` embedder option and `TOOL_SCRIPT_WRITE_TOOLS` export are no longer supported.

Only `tool_script`, `restart_self`, `sleep`, `breathe`, `switch_model`, `clear_short_term_memory`, `bubble_done`, and `bubble_wait_input` remain blocked. Other tools still require visibility and permission in the current scope. Code tasks retain their native runner ownership and background lifetime. Script completion, timeout, or cancellation does not implicitly terminate jobs already handed to the code runner. Use `kill_code_job` or dispose the owning code scope to terminate them.

`call_client_tool` returns a dispatch acknowledgment and call ID. It does not await client execution. The native dispatch completes the current HTTP turn unless a batch was prepared by the native caller. Script `Promise.all` and Python `tools.parallel` do not prepare a client batch. Subsequent dispatches to the same conversation require another active HTTP turn. The channel continues validating participant and conversation, native-name restrictions, and bubble pinning.

Child replies include `content_blocks` for script inspection when supplied by the native tool. A script explicitly forwards selected blocks using `await tools.emit(reply, [0])` in JS or `tools.emit(reply, [0])` in Python. Indices are zero-based. Omitting indices selects all blocks in that reply. Returning a reply object does not implicitly forward its native blocks, and printing or returning that object can serialize its base64 data as text. Return a concise summary when native data is unnecessary.

Emitted blocks are returned to the owning model after a leading text block containing script output and the execution summary. Defaults allow 8 native blocks and 8 MiB of aggregate UTF-8 JSON data per invocation, including base64 strings and metadata. The generated summary text block is excluded from these native-block budgets. These byte counts do not measure model tokens or image-processing costs. A budget overflow rejects that entire emission and follows `on_error`, with the refusal recorded in the summary. Re-emitting the same reply block is deduplicated. Earlier selections survive later script failures. Setting either forwarding budget to 0 disables forwarding. The budgets apply to selected native blocks and do not constrain child execution or the size of replies inspected inside the script. Script text is still governed by `output_limit`.

Full output spills use timestamped run-bundle directories named `YYMMDD-HHMMSS-<6-hex>` (such as `261231-213034-4b4b37/`), created exclusively to avoid concurrent collisions. Each directory splits output by stream: `meta.json` is always written (recording execution status, duration, call counts, errors, and the file index), alongside non-empty payload files `stdout.log`, `result.json` (structured return values) or `result.txt` (string return values), `stderr.log`, and `error.txt`. Structured return values therefore remain valid JSON in `result.json` even when the script also writes stdout or stderr, with script-supplied fields and escaped strings preserved as returned. The truncation notice lists the directory path together with each file's character count, line count, and JSON shape outline; inline previews also reserve tail budget for errors, stderr tails, and return values pushed past `output_limit` by verbose stdout. Legacy single-file `.log` spills remain readable and participate in normal retention cleanup (newest 50 entries for seven days by default) alongside bundle directories. Workspace-wide `find_files` and `grep_files` walks skip `.coworker/tool_script` by default while still searching it when targeted explicitly. Scripts retain host OS permissions and resource budgets do not provide an OS sandbox. The bilingual tool descriptions have been updated and alter prompt-cache prefixes.

## Dependency Declarations & API v2 Rules

- **`manifest.requires` expresses service capability token IDs** (such as `core:tools`, `server:http`, `channels:registry`), not plugin IDs; a plugin cannot both require and provide the same service.
- **No v1 compatibility layer**: plugins with `apiVersion !== 2` are rejected before `apply()` runs with `state: 'rejected'`.
- **Runtime target validation (`manifest.target`)**: optional `'node' | 'browser' | 'isomorphic'` (omitted defaults to isomorphic). When a plugin declares a concrete target that conflicts with the host target (`node` / `browser`), the host rejects it before `apply()` with `state: 'rejected'` (error code `target_mismatch`, blocking `enable()` / `reload()` / `updateConfig()`; `critical: true` registrations and mismatched sub-plugin mounts throw immediately).
- **`core:prompt.instructions`**: owned by `@coworker/core` with `requireKey: true`. Contributors must supply a non-empty stable `key`; ordering is strictly `options.priority` desc → `pluginId` asc → `key` code-point asc to preserve prompt-cache prefixes for both the main line and sprites.

## Admin API and Web Console

All admin endpoints require `Authorization: Bearer <ADMIN__TOKEN>`:

- `GET /api/admin/plugins`: returns registered plugin snapshots and failed external whitelist entries (redacting `secretConfigPaths`), including `failed` / `rejected` states, ownership tree, active scopes, `cascadeDependents`, and teardown timeout / residual task diagnostics;
- `GET /api/admin/plugins/ui-manifest`: returns the current `release` and admin-visible Tier 1/2/3 plugin UI manifest with Capability Path asset URLs;
- `GET /api/admin/events`: Bearer-authenticated SSE stream emitting `hello` (with `release`), `plugin.graph_changed`, and `config.patched`;
- `POST /api/admin/plugins/:id/enable`: enables a plugin and wakes waiting downstream dependents; persists explicit enables of `defaultEnabled: false` plugins in `plugins.enabled`;
- `POST /api/admin/plugins/:id/disable`: stops downstream dependents and nested children in reverse order and persists `plugins.disabled`; attempting to disable a `critical: true` provider returns `409 Conflict`;
- `POST /api/admin/plugins/:id/reload`: reloads the plugin and safely recovers to the last committed config after a failed restart;
- `PATCH /api/admin/config`: applies `plugins.config.<id>` updates with `plugin_results` (returning `422` without writing disk on validation failure) and broadcasts sanitized `server:admin.config_patched` events after persisting.

Public and asset-serving endpoints:

- `GET /api/public/plugins/ui-manifest`: resolves `anonymous` / `authenticated` from the optional communication token and returns only active contributions whose `surface` is `public` or `both` and whose `principals` match — leaking zero admin metadata;
- `GET /api/plugin-assets/:token/*`: serves Tier 2 dynamic ESM bundles, split chunks, and CSS via high-entropy Capability Tokens (returning `404` immediately after disable or reload);
- `GET /p/:slug` and `GET /p/:slug/*`: serves Tier 3 standalone HTML documents and static assets with `Content-Security-Policy`.

In CoWorker Hub, plugin management lives under **Settings → Plugin Extensions → Plugins** (`?section=plugins`), grouping business plugins by capability/manifest metadata (zero hardcoded plugin IDs), displaying protected core providers separately, surfacing Tier 1/2/3 mount badges, surface tags (`admin` / `public`), load failure diagnostics with retry actions, and updating navigation, command palette, and plugin-owned settings tabs live.

## Selection & Rollback (Phase 0 record)

After evaluating `@cordisjs/core@3.18.1` against `cordis@4.0.0-rc.16` under Node 24 / TypeScript 6, **`cordis@4.0.0-rc.16`** was selected, pinned to an exact version, and encapsulated solely inside `@coworker/plugin-host`; `@coworker/plugin-sdk` stays at `dependencies: {}` and emits zero Cordis types:

- **Native vs. adapter responsibilities**:
  - **Native Cordis 4**: component `Fiber` lifecycles, hard service-capability dependencies (`inject`), `isolate()` realm isolation, Standard Schema async config validation with concurrent supersede (`fiber.update`), managed tasks and cancellation (`fiber.task` / `fiber.signal`), and reverse-dependency shutdown (`root.fiber.dispose`).
  - **`@coworker/plugin-host` adapter**: serial LIFO async cleanup stack (compensating for Cordis 4 running sibling effects concurrently), per-execution `execAlive` guards (rejecting late registrations after timeout or restart), bounded startup/teardown timeouts with residual-task diagnostics, caller-bound service wrappers (`provideBound` + collision-guarded `BusinessContextExtensions` shortcuts), automatic Fiber restart on config update when no `onUpdate` handler is registered, and the generic `ExtensionPointBus` / `PluginEventBus`.
- **Pre-release risk & rollback boundary**: RC pre-release risk is explicitly accepted and mitigated by exact version pinning plus the behavioral suite in `packages/plugin-host/test/pluginHost.test.ts`. Rollback is bounded strictly to replacing the internal adapter inside `packages/plugin-host`, switching `packages/plugin-host/package.json` back from `cordis@4.0.0-rc.16` to `@cordisjs/core@3.18.1`, and refreshing `pnpm-lock.yaml` — with zero changes to plugin IDs, user data directories, persisted config keys, or any of the 13 business plugins.
- **Architecture, style & isomorphic guards**: `packages/plugin-host/test/architectureBoundaries.test.ts` continuously enforces SDK zero-dependency, zero Cordis leakage in both source and emitted `.d.ts` declarations, no concrete-plugin imports in non-assembly server or domain packages, an acyclic workspace dependency graph, a business-autonomy canary test, zero concrete plugin imports or hardcoded `builtin:(tool|channel|net|im)` IDs in `apps/web/src`, `plugins/*/src/web` isolation (no host/backend/peer-plugin imports, `.module.css` only, 100% aligned `locales/{zh-CN,en}.json` keys), `packages/server/public/index.html` Import Map completeness, and built `dist/web/` exclusion of shared singletons plus `THIRD_PARTY_NOTICES.md`; `packages/ui/test/invariants.test.ts` audits every `plugins/*/src/web/**/*.module.css`; and `packages/plugin-host/test/browserHost.test.ts` continuously verifies `@coworker/plugin-host/browser` bundles cleanly under esbuild `platform: 'browser'` with zero `node:*` imports and enforces `manifest.target` rejection.

## Migrating from SDK v1 (v1 → v2)

v1 manifests are incompatible; the host rejects any plugin whose `apiVersion !== 2` before `apply()` runs (`state: 'rejected'`). Migration checklist:

1. **Bump `manifest.apiVersion: 2`** and rewrite `requires` / `optionalRequires` as **service capability token IDs** (e.g. `core:tools`, `server:http`, `channels:registry`, `server:tunnel_status`), never plugin IDs;
2. **Remove legacy `ctx.core` / `ctx.core.attention`, SDK filesystem path fields, and built-in SDK business adapters** (`ctx.dataDir`, `ctx.workspaceRoot`, `PluginCoreServices`, `PluginToolAdapter`, `PluginChannelAdapter`, `PluginCommunicateAdapter`, `PluginI18nAdapter`); import domain tokens from each owning package (`TOOL_SERVICE`, `CHANNEL_SERVICE`, `ATTENTION_SERVICE`, `PUBLIC_HTTP_SERVICE`, `ADMIN_HTTP_SERVICE`, `NODE_HOST_ENV_SERVICE`, `I18N_SERVICE`) and access them via `ctx.services.require/optional/inject` or optional shortcuts (such as `ctx.hostEnv`);
3. **Remove legacy IM service tokens** (`IM_TOOLS_SERVICE`, `IM_BRIDGE_SERVICE`); IM now integrates through `builtin:im.runtime` (`IM_RUNTIME_SERVICE`), the unified `CHANNEL_SERVICE` dispatch bus (`ChannelRegistry.dispatch`), and `ATTENTION_SERVICE.onRead`;
4. **Caller-bound side effects**: register routes, tools, channels, and listeners through `provideBound` or `ctx.effect(() => dispose, label)` so every resource tears down in LIFO order when the calling plugin unloads;
5. **Configuration & extension points**: attach `configSchema` on the `CoworkerPlugin` object with `ctx.config.get()/onUpdate` (`manifest.secretConfigPaths` supports wildcards such as `bots.*.field`); the legacy `prompt.instructions` token is renamed to `core:prompt.instructions` and requires a non-empty stable `key`;
6. **Assembly-level test isolation**: tests needing doubles inject them at the assembly layer (`CoworkerPluginHost` / `ServerPluginDispatchers` options); do not keep production fallbacks inside core routes or plugin packages.

## Model-Facing Prompt and Tool Changes

- **Deterministic `core:prompt.instructions` assembly**: `[CHANNELS]` instructions for both the main line and sprites sort by `priority` desc → `pluginId` asc → `key` code-point asc so prompt-cache prefixes stay stable across startup order changes and reloads.
- **Dynamic tool availability**: `browser_*`, `execute_code`/`get_code_result`/`kill_code_job`, `search_web`/`fetch_url`, `call_client_tool`, `tool_script`, and IM tools attach and detach live across main, sprite, and bubble scopes as their owning plugins are enabled or disabled; disabling `builtin:tool-code-exec` preserves core OS process primitives for `CommandProbeTriggerSource`.
- **Bubble client-tool disable notice**: when `builtin:channel-openai-compat` is disabled while a bubble is active and its inherited `call_client_tool` becomes unavailable, the model receives the localized `bubble.client_tool_unavailable` message (`packages/i18n/catalogs/{en,zh-CN}/runtime.toml`).

## Optional Service-Hosting Plugin

`builtin:service-host` is an optional Node built-in plugin that is disabled by default. Once enabled, the agent uses the `hosted_service` tool (routed by `action`) to manage static sites, supervised local processes, and approved HTTP upstreams. It uses the generic Host HTTP and Upgrade dispatch capabilities and supports `<slug>.localhost:<port>`, configured service subdomains, and `/apps/<slug>/` path fallback. The admin view can inspect service status and logs, start, stop, or restart managed processes, change access levels, create static or external services, and delete service records.

The security boundary must remain explicit. Managed processes run as the same operating-system user as Coworker. Their working directories are restricted to the workspace or plugin sites directory, and inherited environment variables are filtered through an allowlist. Hosted code retains the full process permissions of that operating-system user. Do not give the agent production credentials. External proxy targets are limited to loopback by default, and additional upstream hosts require explicit administrator approval. Anonymous public access is disabled by default. The agent may request `public` access, but an administrator must first enable the global gate. Path-fallback responses use a CSP sandbox without `allow-same-origin` by default. The proxy removes the service-session cookie and CoWorker authentication credentials from requests. Subpath proxies remove upstream Set-Cookie headers. Isolated subdomains retain application cookies with Domain attributes removed. Administrators can set `subpathOriginPolicy` to `"trusted"` to remove subpath isolation. Hosted code can then access same-origin administration resources, so this setting requires fully trusted code. Applications that need browser storage should prefer a dedicated service subdomain.

Plugin settings hot-reload through declarative configuration. Service records live in the plugin data directory's `services.json`, and deleting a service does not remove workspace source files. Disabling the plugin revokes its routes and stops managed processes.

The Hosted Services admin page provides open and copy actions for service addresses, access controls, process actions, and a log drawer. Settings expose `appsDomain`, `subdomainPrefix`, `enableLocalhostSubdomains`, `allowSubpathFallback`, `defaultAccess`, `allowPublicExposure`, `subpathOriginPolicy`, `allowedUpstreamHosts`, service and process limits, and the port range. Defaults allow 20 records and 5 managed processes, with ports 19100–19999. Deployment infrastructure supplies DNS, wildcard TLS, and tunnel routing for service subdomains. The plugin does not change Cloudflare settings. Quick Tunnels can use `/apps/<slug>/` fallback.

After enabling the plugin, call `hosted_service` with `action="deploy"` and the following arguments. `root_dir` and `cwd` accept workspace-relative paths. Static roots and managed working directories must already exist.

```json
{"action":"deploy","slug":"demo","name":"Demo","mode":"static","root_dir":"public/demo","access":"authenticated","ttl_seconds":3600}
```

Managed mode accepts `mode: "managed"`, `command`, and `cwd`, with optional `env`, `preferred_port`, `health_path`, `startup_timeout_ms`, `restart_policy`, and `auto_start`. Commands read runtime information from `PORT`, `HOST`, `COWORKER_BASE_PATH`, `COWORKER_PUBLIC_URL`, and `COWORKER_SERVICE_SLUG`. Explicit `env` entries reach the child process, so keep production credentials out of these entries. `auto_start` controls startup when the plugin is enabled again. Initial deployment still starts and probes the service. External mode accepts `mode: "external"` and `target_url`, limited to an HTTP origin without credentials or a subpath.

`hosted_service` routes by `action`: `start`, `stop`, `restart`, `delete`, and `set_access` control an existing service, with `set_access` requiring `access`. Stop persists the disabled state, and delete removes only the service record. `action="list"` supports `mode` and `status` filters; `action="logs"` supports `tail` and `stream` and returns an error when the service does not exist. Optional `ttl_seconds` blocks new HTTP and WebSocket connections at expiry, followed by background process shutdown, connection teardown, and persisted disabling.

The supervisor connects to a dedicated launcher over IPC. On disconnect, the launcher reclaims its own process tree. This replaces cleanup based on historical PID files and avoids terminating unrelated programs after PID reuse. Unexpected exits trigger restart backoff, with automatic retries stopping after five failures within 60 seconds. Logs retain the latest 500 lines in memory.

Through `core:prompt.instructions`, the plugin contributes the `service-host:guide` instructions with aligned English and Chinese semantics, plus a single `hosted_service` tool description. Instructions follow the existing extension-point ordering while the plugin is enabled and are removed on disable. They guide model choices of hosting mode, allocated loopback ports, returned hosting URLs, and startup-log handling. Hosted code and logs remain untrusted input, and these instructions grant no additional operating-system permissions.

## External Local Plugin Security Boundary

External local plugins execute inside the **same Node.js process** with full host-process trust. Loading is **disabled by default** and requires two explicit opt-ins:

1. Set `COWORKER_ALLOW_EXTERNAL_PLUGINS=1` (or `PLUGINS__ALLOW_EXTERNAL=true`);
2. Explicitly list absolute file paths or installed package specifiers in `PLUGINS__EXTERNAL` or `admin_config.json` (`plugins.external`); relative paths, wildcards, and directory scanning are rejected.

External plugins must declare `apiVersion: 2` and `trustTier: 'local'`, and cannot use the reserved `builtin:` ID prefix. Specifiers that fail loading or validation appear in `/api/admin/plugins` with `state: 'rejected'`. See the [Security Policy](../../SECURITY.en.md) for browser Tier 2 same-origin trust, public-bundle non-secret rules, Capability Path protections, and Tier 3 CSP requirements.

## Verification Commands

```bash
pnpm test packages/plugin-host/test packages/plugin-build/test packages/web-contracts packages/core/test/toolRegistry.test.ts packages/server/test/pluginDispatchers.test.ts packages/server/test/pluginAdminRoutes.test.ts packages/server/test/webUiRuntime.test.ts packages/server/test/builtinPlugins.test.ts packages/server/test/toolPlugins.test.ts packages/server/test/adminRoutesContract.test.ts packages/ui/test/invariants.test.ts plugins/
pnpm run build:clean
pnpm run verify:ci
pnpm run server:check
pnpm run dsh:build
```

[← Back to Development and Collaboration](README.en.md)
