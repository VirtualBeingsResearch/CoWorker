# CoWorker Runtime Plugin System

[中文](plugins.md) · English

[← Back to Development and Collaboration](README.en.md)

The CoWorker server manages outer capabilities through a **four-layer business-autonomous architecture** built on native `cordis@4.0.0-rc.16` inside `@coworker/plugin-host` and a zero-dependency, domain-agnostic `@coworker/plugin-sdk` (API v2).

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
   - **`@coworker/server` + `@coworker/server-contracts`** (`createServerProvider` → `builtin:server-provider`): contracts live in implementation-free `@coworker/server-contracts`; defines `server:status.fields`, `server:network.endpoint_candidates`, and `server:runtime.diagnostics`, and provides caller-bound `server:http`, `server:admin`, `server:upgrades` (supporting per-owner reserved route handover via `reservedOwners`), `server:host_env` (`NODE_HOST_ENV_SERVICE`, exposing global `dataDir`, per-caller sanitized `pluginDataDir`, and `workspaceRoot`), `server:runtime_info`, plus optional shortcuts `ctx.http` / `ctx.admin` / `ctx.upgrades` / `ctx.hostEnv` / `ctx.serverInfo`.
4. **Layer 4 · Business Plugins (mounted through the exact same plugin mechanism)**
   - Consume Layer 3 contracts and SDK primitives; registrations through `provideBound` are attributed to the calling plugin and revoked automatically on unload. Every augmented shortcut property is optional (`?:`) and shares the exact same runtime path as `ctx.services.require(...)`.

## Initial Built-in Business Plugins

| Plugin ID                       | Source                          | Responsibility                                                                                                                                                                                                                                        |
| :------------------------------ | :------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `builtin:im`                    | `plugins/im`                    | Owns `ImRuntime`, `ImProtoAttentionBridge`, `ImToolService`, `/a2a*` protocol routes, and `/api/admin/im/*` admin routes; contributes stable-keyed IM prompt guidance to `core:prompt.instructions` and provides `builtin:im.runtime`                 |
| `builtin:channel-weixin`        | `plugins/channel-weixin`        | Owns `WeixinChannelManager`, registers the channel adapter and management provider on `channels:registry`, and supports live enable/disable; the legacy `weixin.*` top-level section is bridged onto the plugin's SDK v2 config by the assembly layer |
| `builtin:channel-telegram`      | `plugins/channel-telegram`      | Owns `TelegramChannelManager` (grammy ships with this plugin); the legacy `telegram.*` section is bridged onto the plugin's SDK v2 config                                                                                                             |
| `builtin:channel-wecom`         | `plugins/channel-wecom`         | Owns `WeComChannelManager` (the `ws` adapter ships with this plugin); the legacy `wecom.*` section (incl. flat-key folding) is bridged onto the plugin's SDK v2 config                                                                                |
| `builtin:channel-openai-compat` | `plugins/channel-openai-compat` | Owns the reserved `/v1/*` prefix (granted via `reservedOwners` by the assembly) and the `call_client_tool` scoped tool across domains; `api.compat_timeout_seconds` and `api.compat_tool_result_fold_chars` hot patches flow through the plugin config bridge |
| `builtin:net-relay`             | `plugins/net-relay`             | Owns the outbound E2EE relay session and the `/api/admin/relay*` management routes; provides the read-only `server:relay_status` snapshot and contributes `server:runtime.diagnostics` runtime diagnostics                                                 |
| `builtin:net-tunnel`            | `plugins/net-tunnel`            | Owns the `cloudflared` supervisor and the `/api/admin/tunnel*` management routes (incl. the endpoint QR); provides `server:tunnel_status` and contributes `server:network.endpoint_candidates` and `server:runtime.diagnostics`                           |
| `builtin:net-tailscale`         | `plugins/net-tailscale`         | Periodically probes Tailscale HTTPS endpoints and publishes candidates on the `server:network.endpoint_candidates` extension point                                                                                                                    |
| `builtin:tool-browser`          | `plugins/tool-browser`          | Owns the shared `BrowserSessionStore` and every `browser_*` tool; Playwright (optional dependency) ships with this plugin, and disabling it removes the tools from all domains and closes all sessions                                                |
| `builtin:tool-code-exec`        | `plugins/tool-code-exec`        | Owns `CodeJobRunner` plus `execute_code` / `get_code_result` / `kill_code_job`; builds an independent job runner per `main` / `sprite` / `bubble` scope, and disabling it kills every running job                                                     |
| `builtin:tool-web-search`       | `plugins/tool-web-search`       | Owns `search_web` / `fetch_url` (Readability + linkedom + Turndown ship with this plugin), reading the live `web_search` config section; disabling it removes the tools from all domains                                                              |

_(Since Phase 4, the heavy/high-privilege tool plugins live in top-level `plugins/<slug>` workspace packages and `@coworker/core` no longer depends on `playwright`, `linkedom`, `@mozilla/readability`, or `turndown`; every message channel (Weixin, Telegram, WeCom, the OpenAI-compatible endpoint), IM, and the network layer (Relay, Tunnel, Tailscale) now live in top-level `plugins/*` packages, `@coworker/channels` keeps only `shared/*` and `desktop/*` and no longer depends on `grammy`, and `@coworker/core` no longer depends on `@virtualbeings/im-proto` or `@coworker/im-runtime`.)_

## Three-Domain Tool Scopes and Heavy Tool Plugins

- **`TOOL_SERVICE.registerScopedFactory(factory)`** (backed by `@coworker/core`'s `ToolScopeRegistry`): plugins register tool factories per `main` / `sprite` / `bubble` domain. Opening a scope (the main line, each sprite, each bubble) invokes the factory immediately and attaches the tools to that domain's registry (same-name overrides of inherited tools preserve schema slot order); whichever side closes first — the business scope or the plugin — idempotently tears the bundle down once (killing jobs, closing browser sessions).
- **Scope context**: `ToolScopeContext` carries `workspaceRoot`, `dataDir`, `inbox` (late-completion notices for long-running tools), `imageMaxDimension`, `codeHardTimeoutMs`, `pythonCwd` (a worktree bubble still resolves the Python interpreter from the main project), and a `codeJobDone` callback.
- **The generic `code_job_done` contract**: `@coworker/core` exposes only the structural `CodeJobEventSource` / `CodeJobEventHub` (`triggers/codeJobEvents.ts`); the code-execution plugin publishes each scope's finished jobs into the owning runtime's hub, so `AgentRuntime` and `LifecycleTriggerSource` never reference the concrete runner type. Pure process primitives (`spawnShell` / `killProcessTree` / `UTF8_ENV`) stay in `@coworker/core` at `runtime/processExec.ts`, shared by the code-execution plugin and `CommandProbeTriggerSource` so probes and jobs agree on encoding and process behavior.
- **Web Hub binding**: the `web_search` settings panel and its sidebar entry are bound to `pluginId: 'builtin:tool-web-search'`; disabling the plugin degrades the panel and hides the entry. All three tool plugins are disablable business plugins (not `critical`); manage them under **Settings → Plugin Extensions → Plugins**.

## Dependency Declarations & API v2 Rules

- **`manifest.requires` expresses service capability token IDs** (such as `core:tools`, `server:http`, `channels:registry`), not plugin IDs; a plugin cannot both require and provide the same service.
- **No v1 compatibility layer**: plugins with `apiVersion !== 2` are rejected before `apply()` runs with `state: 'rejected'`.
- **Runtime target validation (`manifest.target`)**: optional `'node' | 'browser' | 'isomorphic'` (omitted defaults to isomorphic). When a plugin declares a concrete target that conflicts with the host target (`node` / `browser`), the host rejects it before `apply()` with `state: 'rejected'` (error code `target_mismatch`, blocking `enable()` / `reload()` / `updateConfig()`; `critical: true` registrations and mismatched sub-plugin mounts throw immediately).
- **`core:prompt.instructions`**: owned by `@coworker/core` with `requireKey: true`. Contributors must supply a non-empty stable `key`; ordering is strictly `options.priority` desc → `pluginId` asc → `key` code-point asc to preserve prompt-cache prefixes for both the main line and sprites.

## Admin API and Web Console

All admin endpoints require `Authorization: Bearer <ADMIN__TOKEN>`:

- `GET /api/admin/plugins`: returns registered plugin snapshots and failed external whitelist entries (redacting `secretConfigPaths`), including `failed` / `rejected` states, ownership tree, active scopes, `cascadeDependents`, and teardown timeout / residual task diagnostics;
- `POST /api/admin/plugins/:id/enable`: enables a plugin and wakes waiting downstream dependents; persists explicit enables of `defaultEnabled: false` plugins in `plugins.enabled`;
- `POST /api/admin/plugins/:id/disable`: stops downstream dependents and nested children in reverse order and persists `plugins.disabled`; attempting to disable a `critical: true` provider returns `409 Conflict`;
- `POST /api/admin/plugins/:id/reload`: reloads the plugin and safely recovers to the last committed config after a failed restart;
- `PATCH /api/admin/config`: applies `plugins.config.<id>` updates with `plugin_results` (returning `422` without writing disk on validation failure) and broadcasts sanitized `server:admin.config_patched` events after persisting.

In CoWorker Hub, plugin management lives under **Settings → Plugin Extensions → Plugins** (`?section=plugins`), displaying business plugins separately from protected core capability providers and updating navigation, command palette, and plugin-owned settings tabs live.

## Selection & Rollback (Phase 0 record)

After evaluating `@cordisjs/core@3.18.1` against `cordis@4.0.0-rc.16` under Node 24 / TypeScript 6, **`cordis@4.0.0-rc.16`** was selected, pinned to an exact version, and encapsulated solely inside `@coworker/plugin-host`; `@coworker/plugin-sdk` stays at `dependencies: {}` and emits zero Cordis types:

- **Native vs. adapter responsibilities**:
  - **Native Cordis 4**: component `Fiber` lifecycles, hard service-capability dependencies (`inject`), `isolate()` realm isolation, Standard Schema async config validation with concurrent supersede (`fiber.update`), managed tasks and cancellation (`fiber.task` / `fiber.signal`), and reverse-dependency shutdown (`root.fiber.dispose`).
  - **`@coworker/plugin-host` adapter**: serial LIFO async cleanup stack (compensating for Cordis 4 running sibling effects concurrently), per-execution `execAlive` guards (rejecting late registrations after timeout or restart), bounded startup/teardown timeouts with residual-task diagnostics, caller-bound service wrappers (`provideBound` + collision-guarded `BusinessContextExtensions` shortcuts), automatic Fiber restart on config update when no `onUpdate` handler is registered, and the generic `ExtensionPointBus` / `PluginEventBus`.
- **Pre-release risk & rollback boundary**: RC pre-release risk is explicitly accepted and mitigated by exact version pinning plus the behavioral suite in `packages/plugin-host/test/pluginHost.test.ts`. Rollback is bounded strictly to replacing the internal adapter inside `packages/plugin-host`, switching `packages/plugin-host/package.json` back from `cordis@4.0.0-rc.16` to `@cordisjs/core@3.18.1`, and refreshing `pnpm-lock.yaml` — with zero changes to plugin IDs, user data directories, persisted config keys, or any of the 11 business plugins.
- **Architecture & isomorphic guards**: `packages/plugin-host/test/architectureBoundaries.test.ts` continuously enforces SDK zero-dependency, zero Cordis leakage in both source and emitted `.d.ts` declarations, no concrete-plugin imports in non-assembly server or domain packages, an acyclic workspace dependency graph, and a business-autonomy canary test; `packages/plugin-host/test/browserHost.test.ts` continuously verifies `@coworker/plugin-host/browser` bundles cleanly under esbuild `platform: 'browser'` with zero `node:*` imports and enforces `manifest.target` rejection.

## Migrating from SDK v1 (v1 → v2)

v1 manifests are incompatible; the host rejects any plugin whose `apiVersion !== 2` before `apply()` runs (`state: 'rejected'`). Migration checklist:

1. **Bump `manifest.apiVersion: 2`** and rewrite `requires` / `optionalRequires` as **service capability token IDs** (e.g. `core:tools`, `server:http`, `channels:registry`, `server:tunnel_status`), never plugin IDs;
2. **Remove legacy `ctx.core` / `ctx.core.attention`, SDK filesystem path fields, and built-in SDK business adapters** (`ctx.dataDir`, `ctx.workspaceRoot`, `PluginCoreServices`, `PluginToolAdapter`, `PluginChannelAdapter`, `PluginCommunicateAdapter`, `PluginI18nAdapter`); import domain tokens from each owning package (`TOOL_SERVICE`, `CHANNEL_SERVICE`, `COMMUNICATE_SERVICE`, `ATTENTION_SERVICE`, `PUBLIC_HTTP_SERVICE`, `ADMIN_HTTP_SERVICE`, `NODE_HOST_ENV_SERVICE`, `I18N_SERVICE`) and access them via `ctx.services.require/optional/inject` or optional shortcuts (such as `ctx.hostEnv`);
3. **Remove legacy IM service tokens** (`IM_TOOLS_SERVICE`, `IM_BRIDGE_SERVICE`); IM now integrates through `builtin:im.runtime` (`IM_RUNTIME_SERVICE`), `COMMUNICATE_SERVICE` destination registration, and `ATTENTION_SERVICE.onRead`;
4. **Caller-bound side effects**: register routes, tools, channels, and listeners through `provideBound` or `ctx.effect(() => dispose, label)` so every resource tears down in LIFO order when the calling plugin unloads;
5. **Configuration & extension points**: attach `configSchema` on the `CoworkerPlugin` object with `ctx.config.get()/onUpdate` (`manifest.secretConfigPaths` supports wildcards such as `bots.*.field`); the legacy `prompt.instructions` token is renamed to `core:prompt.instructions` and requires a non-empty stable `key`;
6. **Assembly-level test isolation**: tests needing doubles inject them at the assembly layer (`CoworkerPluginHost` / `ServerPluginDispatchers` options); do not keep production fallbacks inside core routes or plugin packages.

## Model-Facing Prompt and Tool Changes

- **Deterministic `core:prompt.instructions` assembly**: `[CHANNELS]` instructions for both the main line and sprites sort by `priority` desc → `pluginId` asc → `key` code-point asc so prompt-cache prefixes stay stable across startup order changes and reloads.
- **Dynamic tool availability**: `browser_*`, `execute_code`/`get_code_result`/`kill_code_job`, `search_web`/`fetch_url`, `call_client_tool`, and IM tools attach and detach live across main, sprite, and bubble scopes as their owning plugins are enabled or disabled; disabling `builtin:tool-code-exec` preserves core OS process primitives for `CommandProbeTriggerSource`.
- **Bubble client-tool disable notice**: when `builtin:channel-openai-compat` is disabled while a bubble is active and its inherited `call_client_tool` becomes unavailable, the model receives the localized `bubble.client_tool_unavailable` message (`packages/i18n/catalogs/{en,zh-CN}/runtime.toml`).

## External Local Plugin Security Boundary

External local plugins execute inside the **same Node.js process** with full host-process trust. Loading is **disabled by default** and requires two explicit opt-ins:

1. Set `COWORKER_ALLOW_EXTERNAL_PLUGINS=1` (or `PLUGINS__ALLOW_EXTERNAL=true`);
2. Explicitly list absolute file paths or installed package specifiers in `PLUGINS__EXTERNAL` or `admin_config.json` (`plugins.external`); relative paths, wildcards, and directory scanning are rejected.

External plugins must declare `apiVersion: 2` and `trustTier: 'local'`, and cannot use the reserved `builtin:` ID prefix. Specifiers that fail loading or validation appear in `/api/admin/plugins` with `state: 'rejected'`.

## Verification Commands

```bash
pnpm test packages/plugin-host/test packages/core/test/toolRegistry.test.ts packages/server/test/pluginDispatchers.test.ts packages/server/test/pluginAdminRoutes.test.ts packages/server/test/builtinPlugins.test.ts packages/server/test/toolPlugins.test.ts packages/server/test/adminRoutesContract.test.ts plugins/
pnpm run build:clean
pnpm run verify:ci
pnpm run server:check
```

[← Back to Development and Collaboration](README.en.md)
