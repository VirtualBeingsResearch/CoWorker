# CoWorker Runtime Plugin System

[中文](plugins.md) · English

[← Back to Development and Collaboration](README.en.md)

CoWorker manages outer capabilities across both server and browser through a **four-layer isomorphic business-autonomous architecture** built on native `cordis@4.0.0-rc.16` inside `@coworker/plugin-host` and a zero-dependency, domain-agnostic `@coworker/plugin-sdk` (API v2). All built-in business plugins (`plugins/*`) and external local plugins (`plugins.external`) use the same server-side manifest dispatch. Plugins with browser contributions also share Capability Path static serving, browser-native ESM `import()`, and W3C Import Map loading. `apps/web` holds zero static imports of concrete business plugins and zero hardcoded business plugin IDs.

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

## Built-in Business Plugin Index

| Plugin ID | Source & Docs | Frontend Tier | Responsibility |
| :--- | :--- | :--- | :--- |
| `builtin:channel-openai-compat` | [`plugins/channel-openai-compat`](../../plugins/channel-openai-compat/README.en.md) | **Tier 1** declarative + `channelMeta` | Serves `/v1/*` OpenAI-compatible endpoints, `call_client_tool` bridging, and `api.compat_*` config bridging |
| `builtin:channel-telegram` | [`plugins/channel-telegram`](../../plugins/channel-telegram/README.en.md) | **Tier 2** dynamic ESM | Owns the multi-bot `TelegramChannelManager` long-polling channel and management UI |
| `builtin:channel-wecom` | [`plugins/channel-wecom`](../../plugins/channel-wecom/README.en.md) | **Tier 2** dynamic ESM | Owns the multi-bot `WeComChannelManager` WebSocket channel and management UI |
| `builtin:channel-weixin` | [`plugins/channel-weixin`](../../plugins/channel-weixin/README.en.md) | **Tier 2** dynamic ESM | Owns the `WeixinChannelManager` Weixin Claw long-polling channel, QR pairing, and management UI |
| `builtin:im` | [`plugins/im`](../../plugins/im/README.en.md) | **Tier 2** dynamic ESM | Owns the E2EE IM network runtime, A2A routes, attention bridge, and admin console |
| `builtin:net-relay` | [`plugins/net-relay`](../../plugins/net-relay/README.en.md) | **Tier 2** dynamic ESM | Owns the outbound E2EE relay session, `/api/admin/relay*` routes, and admin view |
| `builtin:net-tailscale` | [`plugins/net-tailscale`](../../plugins/net-tailscale/README.en.md) | **Tier 1** declarative | Periodically probes local Tailscale HTTPS endpoints and publishes remote-access candidates |
| `builtin:net-tunnel` | [`plugins/net-tunnel`](../../plugins/net-tunnel/README.en.md) | **Tier 2** dynamic ESM | Owns the `cloudflared` supervisor, `/api/admin/tunnel*` routes, and tunnel management UI |
| `builtin:service-host` | [`plugins/service-host`](../../plugins/service-host/README.en.md) | **Tier 1** declarative + **Tier 2** dynamic ESM | Hosts static sites, managed processes, and external HTTP proxies with the `hosted_service` tool |
| `builtin:tool-browser` | [`plugins/tool-browser`](../../plugins/tool-browser/README.en.md) | **Tier 1** declarative | Owns the shared `BrowserSessionStore` and `browser_*` tools per scope |
| `builtin:tool-code-exec` | [`plugins/tool-code-exec`](../../plugins/tool-code-exec/README.en.md) | **Tier 1** declarative | Owns per-scope isolated `CodeJobRunner` instances and code-execution tools |
| `builtin:tool-script` | [`plugins/tool-script`](../../plugins/tool-script/README.en.md) | **Tier 1** declarative | Provides `tool_script` JS/Python tool orchestration, budgets, and native block forwarding |
| `builtin:tool-web-search` | [`plugins/tool-web-search`](../../plugins/tool-web-search/README.en.md) | **Tier 2** dynamic ESM | Owns the `search_web` / `fetch_url` tools and search provider settings panel |

_(All built-in business plugins live in top-level `plugins/<slug>` workspace packages; `@coworker/core` no longer depends on `playwright`, `linkedom`, `@mozilla/readability`, `turndown`, `@virtualbeings/im-proto`, or `@coworker/im-runtime`; `@coworker/channels` keeps only `shared/*` and `desktop/*` without `grammy`; and `apps/web` holds zero static imports of any concrete business plugin or `@coworker/ui/{im,node-admin}`.)_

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

### Scaffolding a Built-in Plugin

Run the generator from the repository root to create a compliant `plugins/<slug>` workspace (supporting Tier 1 declarative forms and Tier 2 dynamic ESM frontends):

```bash
pnpm plugin:new --slug <name> --tier <1|2> --category <category>
```

- `--category` sets `manifest.category`, which drives grouping in the Admin **Plugins** view. It must match `/^[a-z][a-z0-9_-]*$/` (lowercase identifier starting with a letter):
  - **Built-in categories** (rendered in this order with localized headings): `channels` (Messaging channels), `network` (Network access), `im` (Messaging & collaboration), `tools` (Domain tools), `other` (Other extensions).
  - **Custom categories**: any other valid lowercase identifier (such as `integrations`) is accepted; the console places custom groups alphabetically after the built-in groups using the raw identifier as the heading.
  - **Reserved convention**: `core` is reserved for protected `critical: true` system providers and system channels; regular business plugins should not use it.

The skeleton includes `package.json` (`build` / `typecheck` / `test`), `tsconfig`, `src/plugin.ts` with `target: 'node'` and bilingual metadata (plus `src/web/index.tsx` for Tier 2), `src/i18n.ts`, paired `locales/{zh-CN,en}.json` and `locales/runtime.{zh-CN,en}.json`, a unit test, and bilingual READMEs; the generated Node entry registers its runtime strings with `I18N_SERVICE`. After generating it, run `pnpm install` at the repository root to link the new workspace package and update `pnpm-lock.yaml`, then follow the printed assembly checklist to register the plugin in `packages/server/src/plugins/builtinAssembly.ts` and add sorted rows to the index tables in this document and its Chinese companion.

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

### Per-Plugin i18n and Locale Layout

- **Core vs. plugin text ownership**: cross-plugin core domain copy stays in the TOML catalogs under `packages/i18n/catalogs/<locale>/` and is read with `tr("catalog.key", ...)`. Plugin-owned copy lives inside the plugin package and never enters the central catalogs or the frontend bundle.
- **File layout**: `plugins/<slug>/locales/{zh-CN,en}.json` holds UI strings only (Tier 1 declarative settings and Tier 2 browser UI); `plugins/<slug>/locales/runtime.{zh-CN,en}.json` holds Node runtime strings only (API errors, diagnostics/notices, model-facing tool schemas and tool results). Every plugin ships both pairs, with identical `zh-CN` / `en` key sets and identical `{{placeholder}}` sets per key; `plugins/*/src/web/**` must never import `runtime.*.json`.
- **Node lookup and lifecycle**: plugins build a translator with `createPluginTranslator(namespace, fallbackDictionaries)` (following `currentLocale()` / `withLocale()`) and register their dictionaries through `ctx.i18n?.register(namespace, dictionaries)` in `apply()`, declaring `I18N_SERVICE.id` in `manifest.optionalRequires`; the host effect revokes the registration on disable or reload. Pure unit tests without a mounted host fall back to the bundled dictionaries.
- **Declarative settings and browser UI**: `src/plugin.ts` loads `locales` statically from `locales/{zh-CN,en}.json` instead of inline literal blocks; `src/web/` imports the same UI locale pair.

## Three-Domain Tool Scopes and Heavy Tool Plugins

- **`TOOL_SERVICE.registerScopedFactory(factory)`** (backed by `@coworker/core`'s `ToolScopeRegistry`): plugins register tool factories per `main` / `sprite` / `bubble` domain. Opening a scope (the main line, each sprite, each bubble) invokes the factory immediately and attaches the tools to that domain's registry (same-name overrides of inherited tools preserve schema slot order); whichever side closes first — the business scope or the plugin — idempotently tears the bundle down once (killing jobs, closing browser sessions).
- **Scope context**: `ToolScopeContext` carries `workspaceRoot`, `dataDir`, `inbox` (late-completion notices for long-running tools), `imageMaxDimension`, `codeHardTimeoutMs`, `pythonCwd` (a worktree bubble still resolves the Python interpreter from the main project), and a `codeJobDone` callback.
- **The generic `code_job_done` contract**: `@coworker/core` exposes only the structural `CodeJobEventSource` / `CodeJobEventHub` (`triggers/codeJobEvents.ts`); the code-execution plugin publishes each scope's finished jobs into the owning runtime's hub, so `AgentRuntime` and `LifecycleTriggerSource` never reference the concrete runner type. Pure process primitives (`spawnShell` / `killProcessTree` / `UTF8_ENV`) stay in `@coworker/core` at `runtime/processExec.ts`, shared by the code-execution plugin and `CommandProbeTriggerSource` so probes and jobs agree on encoding and process behavior.
- **Web Hub binding**: `web_search`'s settings UI (`plugins/tool-web-search/src/web/`) mounts dynamically via `server:web.ui` and `ADMIN_SETTINGS_PANEL_EP`, while `tool-browser`, `tool-code-exec`, and `tool-script` attach via Tier 1 `declarativeConfig`. All built-in tool plugins are disablable business plugins (not `critical`); manage them under **Settings → Plugin Extensions → Plugins**.
- **Scoped tool invoker**: `ToolScopeRegistry` injects a read-only `scope.tools` invoker into each factory. `names()` and `isAvailable()` inspect the current registry dynamically, including inherited plugin tools and interception rules. `invoke()` dispatches through that same registry and combines the call signal with the factory and scope cancellation signals. It preserves the caller owner, inline mode, derived tool-call IDs, errors, and recalled memory IDs. Main, sprite, and bubble assembly supply `toolObserver` through `createToolInvocationObserver` so nested calls and explicit skill loads reach the owning runtime's interaction log and usage statistics. See [`builtin:tool-script`](../../plugins/tool-script/README.en.md) for the script orchestration built on this invoker.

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
- **Pre-release risk & rollback boundary**: RC pre-release risk is explicitly accepted and mitigated by exact version pinning plus the behavioral suite in `packages/plugin-host/test/pluginHost.test.ts`. Rollback is bounded strictly to replacing the internal adapter inside `packages/plugin-host`, switching `packages/plugin-host/package.json` back from `cordis@4.0.0-rc.16` to `@cordisjs/core@3.18.1`, and refreshing `pnpm-lock.yaml` — with zero changes to plugin IDs, user data directories, persisted config keys, or any built-in business plugin.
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

- **Tiered deterministic tool sorting & `core:prompt.instructions` ordering**: `ToolRegistry` emits tool declarations in deterministic `(tier, ownerId, name)` code-point order (Core built-ins `tier=0` → built-in plugins `tier=1` → external local plugins `tier=2`), with `scoped()` replacements inheriting their parent slot; `[CHANNELS]` instructions sort by `priority` desc → `pluginId` asc → `key` code-point asc. Async startup races, sprite boot-time restore vs. runtime creation, and plugin toggle/reload cycles all produce byte-identical ordering.
- **Unified prefix session (`PrefixSession`) & pure-JSON persistent epochs**: the main line, sprites, bubbles, and nested bubbles all share `PrefixSession`, owning a pure-JSON serializable `PrefixEpoch` persisted inside `short_term_snapshot.json` with a `static_prompt_hash` and hash-integrity checks (allowing graceful restarts on the same model/locale/static prompt to preserve warm KV caches, while offline edits to identity/template/skills/palaces/build info, `refreshSystemPrompt()` before restart, or corrupted snapshots cleanly rotate to a fresh epoch; external refresh requests queue and apply only at turn boundaries, never clearing an active in-flight epoch). Within an active UUID epoch (`prefix_epoch_id`), `(systemPrompt, tools[])` stays byte-frozen across `enable`, `disable`, `reload`, and hot config updates (0% cache invalidation), rotating only at explicit cache-break boundaries (compression, tree backfill/rebalance, clear/recovery, explicit manual `switch_model`, or manual refresh) while logging `(epoch, toolsHash, promptHash)`. Mid-epoch deltas are stored as pure semantic `CapabilityDelta` records on a single `source: 'capability_change'` tail message after awaiting `CoworkerPluginHost.waitForSettled()`, and calls to tools unregistered mid-epoch are safely intercepted with a localized disabled error.
- **Static tool schemas + `[TOOL_STATE]` runtime-state separation**: `Tool.definition` stays strictly static (`switch_model`, `search_web`, and `tool_script` omit dynamic `enum`s and mutable config `default`s so hot config updates never mutate schemas). Tools declare the lightweight `Tool.runtimeState()` hook, rendered as a `[TOOL_STATE]` tail section at the end of the frozen system prompt (immediately before `tools[]`) at epoch lock and diffed mid-epoch alongside `core:prompt.instructions` (including cleared-state notices via `prefix.tool_state_cleared`); `PromptInstructionContribution.label` supplies localized titles for delta notices (wired automatically for channel providers and `service-host`).
- **Three-tier stateless `@earendil-works/pi-ai` wire compilation**: `PiAIProvider` statelessly projects active-epoch semantic `capability_delta` records into the three native tiers supported by `@earendil-works/pi-ai`: `changes` (Anthropic Claude 4.8/5.x native `tool_addition`/`tool_removal` plus definition re-emission on re-enable; OpenAI Responses `additional_tools`), `additions` (Kimi K3 / OpenAI `tool_search` additive-only loading that avoids prefix-folding cache breaks), and `text_fallback` (zero-invalidation compact JSON tail notices for all remaining models and empty initial tool sets). Because compilation is stateless, heterogeneous automatic fallback round-trips back to the primary model reproduce byte-identical wire history and keep the primary cache warm.
- **Dynamic tool scopes & synchronous CoW bubble inheritance**: `browser_*`, `execute_code`/`get_code_result`/`kill_code_job`, `search_web`/`fetch_url`, `call_client_tool`, `tool_script`, `hosted_service`, and IM tools attach and tear down live across scopes as plugins toggle; newly spawned same-model `full`-mode bubbles (including non-`fresh_start` subconscious bubbles) synchronously CoW-inherit their immediate parent's (main, sprite, or parent bubble) frozen `PrefixEpoch` at the exact instant context is forked to hit parent's KV cache, while resumed, `participant`/`fresh`, cross-model, `fresh_start` subconscious, and post-compression/manual-switch bubbles mint isolated fresh UUID epochs. Disabling `builtin:channel-openai-compat` mid-bubble continues to return the localized `bubble.client_tool_unavailable` message (`packages/i18n/catalogs/{en,zh-CN}/runtime.toml`).

## External Local Plugin Security Boundary

External local plugins execute inside the **same Node.js process** with full host-process trust. Loading is **disabled by default** and requires two explicit opt-ins:

1. Set `COWORKER_ALLOW_EXTERNAL_PLUGINS=1` (or `PLUGINS__ALLOW_EXTERNAL=true`);
2. Explicitly list absolute file paths or installed package specifiers in `PLUGINS__EXTERNAL` or `admin_config.json` (`plugins.external`); relative paths, wildcards, and directory scanning are rejected.

External plugins must declare `apiVersion: 2` and `trustTier: 'local'`, and cannot use the reserved `builtin:` ID prefix. Specifiers that fail loading or validation appear in `/api/admin/plugins` with `state: 'rejected'`. See the [Security Policy](../../SECURITY.en.md) for browser Tier 2 same-origin trust, public-bundle non-secret rules, Capability Path protections, and Tier 3 CSP requirements.

## Verification Commands

```bash
pnpm test packages/plugin-host/test packages/plugin-build/test packages/web-contracts packages/core/test/toolRegistry.test.ts packages/server/test/pluginDispatchers.test.ts packages/server/test/pluginAdminRoutes.test.ts packages/server/test/webUiRuntime.test.ts packages/server/test/builtinPlugins.test.ts packages/server/test/toolPlugins.test.ts packages/server/test/adminRoutesContract.test.ts packages/ui/test/invariants.test.ts plugins/ scripts/test/pluginDocs.test.ts scripts/test/pluginI18n.test.ts
pnpm run build:clean
pnpm run verify:ci
pnpm run server:check
pnpm run dsh:build
```

[← Back to Development and Collaboration](README.en.md)
