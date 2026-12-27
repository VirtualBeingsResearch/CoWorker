# CoWorker Runtime Plugin System

[中文](plugins.md) · English

[← Back to Development and Collaboration](README.en.md)

The CoWorker server manages outer capabilities through a **Cordis-inside (`@cordisjs/core`), thin SDK-outside (`@coworker/plugin-sdk`)** architecture that keeps the Agent core loop decoupled from pluggable subsystems.

## Architecture Layers

- **Stable kernel (non-pluggable)**: `Brain`, `AgentRuntime`, `Identity`, `MemoryEngine`, `BubbleManager`, `SpriteManager`, `SubconsciousScheduler`, `MailboxStore`, `AttentionRouter`, `ToolRegistry`, `ChannelRegistry`, `StreamHub`, and `RuntimeConfig`.
- **`@coworker/plugin-sdk` (`packages/plugin-sdk`)**: pure contract package with **zero Cordis, Hono, or server dependencies**. Defines `PluginManifest`, `CoworkerPlugin`, `ServiceToken`, `ExtensionPointToken`, `EventToken`, `PluginHostContext`, and `PluginStatusSnapshot`. Both built-in and external plugins depend only on this SDK.
- **`@coworker/plugin-host` (`packages/plugin-host`)**: the single workspace package wrapping `@cordisjs/core`, providing:
  - **Multi-level DAG chaining and nested sub-plugins**: topological activation along `requires`, diamond deduplication, static cycle detection, parent-scoped sub-plugins via `ctx.plugins.mount()` with independent enable/disable switches, and reverse-order cascading teardown.
  - **11 reversible capability surfaces**: cross-plugin services (`global` and parent-only `subtree` scopes), declarative extension points (`extensionPoints`), nested sub-plugin mounting (`plugins.mount`), Agent tools (`tools`), `communicate` destination routing (`communicate`), channel adapters and management providers (`channels`), dynamic HTTP and WebSocket upgrade dispatchers (`http`), Bearer-authenticated admin routes (`admin`), lifecycle-managed timers (`timers`), strongly-typed events and `bailAsync` short-circuit hooks (`events`), plus plugin config, scoped i18n (`ctx.i18n.t`), and `ctx.effect`.
  - **Failure isolation and bounded shutdown**: non-`critical` startup failures automatically roll back partial registrations and transition the plugin to `degraded` without halting server startup; every cleanup callback runs with a bounded timeout so a stuck plugin cannot stall reload or `restart_self`.

## Built-in Plugins

| Plugin ID | Source | Responsibility |
| :--- | :--- | :--- |
| `builtin:im` | `packages/server/src/plugins/imPlugin.ts` | Owns `ImRuntime`, `ImProtoAttentionBridge`, `ImToolService`, `/a2a*` protocol routes, and `/api/admin/im/*` admin routes; contributes IM prompt guidance to `prompt.instructions` and provides `IM_RUNTIME_SERVICE` for downstream plugins such as the collaboration platform |
| `builtin:channel-weixin` | `packages/server/src/plugins/weixinPlugin.ts` | Owns `WeixinChannelManager`, registers the channel adapter and management provider on `ChannelRegistry`, and supports live enable/disable |

## Built-in Skeletal Extension Points

- **`PROMPT_INSTRUCTIONS_EXTENSION_POINT` (`prompt.instructions`)**: Defined by `CoworkerPluginHost` at construction and exported from `@coworker/plugin-sdk`. Any plugin can call `ctx.extensionPoints.contribute(PROMPT_INSTRUCTIONS_EXTENSION_POINT, { id, priority?, resolve })` to contribute capability guidance to the `[CHANNELS]` system-prompt section for both the main line and sprites. Contributions are sorted deterministically by `priority` descending then `id` ascending (preserving prompt-cache prefix stability), faulty resolvers are isolated, and contributions are removed automatically on disable or unload.

## Admin API and Web Console

All admin endpoints require `Authorization: Bearer <ADMIN__TOKEN>`:

- `GET /api/admin/plugins`: returns registered plugin snapshots, ownership tree (`parentId` / `children`), dependencies, and `cascadeDependents` preview;
- `POST /api/admin/plugins/:id/enable`: enables a plugin and wakes any waiting downstream dependents;
- `POST /api/admin/plugins/:id/disable`: cascade-stops nested children and hard dependents in reverse order and persists `plugins.disabled` to `admin_config.json`;
- `POST /api/admin/plugins/:id/reload`: reloads the plugin and reconciles dependents.

In CoWorker Hub, plugin management lives under **Settings → Plugin Extensions → Plugins** (`?section=plugins`). The Hub keeps `/api/admin/plugins` live via `PluginRuntimeProvider`: navigation entries (`NAV.pluginId`), command palette items, and plugin-owned channel/settings panels (`SETTINGS_PANELS[group].pluginId`) appear and disappear immediately as plugins toggle, and direct links to disabled plugin pages render a clean fallback card without firing 404 API requests.

## External Local Plugin Security Boundary

External local plugins execute inside the **same Node.js process** with full host-process trust. Loading is **disabled by default** and requires two explicit opt-ins:

1. Set `COWORKER_ALLOW_EXTERNAL_PLUGINS=1` (or `PLUGINS__ALLOW_EXTERNAL=true`);
2. Explicitly list absolute file paths or installed package specifiers in `PLUGINS__EXTERNAL` or `admin_config.json` (`plugins.external`); relative paths, wildcards, and directory scanning are rejected.

External plugins must declare `trustTier: 'local'` and cannot use the reserved `builtin:` ID prefix.

## Verification Commands

```bash
pnpm test packages/plugin-host/test packages/server/test/pluginAdminRoutes.test.ts packages/server/test/builtinPlugins.test.ts packages/server/test/adminRoutesContract.test.ts
pnpm test packages/i18n/test/i18n.test.ts
pnpm run web:test
pnpm run verify:ci
```

[← Back to Development and Collaboration](README.en.md)
