# `builtin:im` (`plugins/im`)

[中文](README.md) · English

[← Back to CoWorker Runtime Plugin System](../../docs/development/plugins.en.md)

Owns the CoWorker peer-to-peer end-to-end encrypted IM runtime (`@coworker/im-runtime`), A2A HTTP/SSE routes, the attention bridge (`ImAttentionBridge`), and the admin network console.

## Basic Information

| Item | Value |
| :--- | :--- |
| Plugin ID | `builtin:im` |
| Workspace package | `@coworker/plugin-im` |
| Default status | Enabled by default |
| Frontend tier | Tier 2 dynamic ESM (bundles L2 components such as `@coworker/ui/node-admin` into its own `dist/web/`) |
| Required services (`requires`) | `server:runtime_info`, `server:http`, `server:admin`, `channels:registry` |
| Optional services (`optionalRequires`) | `core:attention`, `server:relay_status`, `server:tunnel_status`, `server:host_env` |
| Provided services (`providesServices`) | `builtin:im.runtime` (exported `IM_RUNTIME_SERVICE`, `ImRuntime` type) |
| Channel | `im` (participant prefixes `peer:`, `room:`, matched via `isImDestination`, `priority: 100`, `spriteAuthorization: 'channel_managed'`, `inboundMode: 'custom'`) |

## Capabilities

- **IM runtime**: `createImRuntime` loads or creates the node identity (`<dataRoot>/im/identity/im-identity.json`) and SQLite store (`<dataRoot>/im/im.sqlite`), with active sprite IDs and public endpoints. `dataRoot` resolves through `NODE_HOST_ENV_SERVICE`: legacy `<hostEnv.dataDir>/im` is kept when it already has data, while blank new instances use `hostEnv.pluginDataDir` (`options.imDataDir` remains a test override). The instance is published via `ctx.services.provide(IM_RUNTIME_SERVICE, im)`.
- **Unified channel integration**: registers `imAdapter` with `channels.register`. Outbound sends go through `ImToolService` (`main` and `sprite:<id>` actors send as themselves; other origins normalize to `main`). The model uses core `communicate` / `list_connections` and IM addresses such as `im:control`; no standalone `im_*` tools are registered. Contributes `prompt.channel.im` (`promptPriority: 100`) to `core:prompt.instructions`.
- **Attention bridge**: when optional service `core:attention` is present, creates `ImAttentionBridge` (`src/attentionBridge.ts`, routing inbound frames into attention router/mailbox and recording inbound traffic) and syncs read receipts via `attention.onRead`. Outbound traffic auditing is handled by host-wide `ChannelRegistry.dispatch`.
- **Public routes** (`PUBLIC_HTTP_SERVICE`, all `allowBeforeSetup: true`):
  - `POST /a2a`: inbound A2A / IM frames.
  - `GET /a2a/stream`: reverse SSE frame stream.
  - `POST /a2a/ack`: frame acknowledgments.
  - Prefix `/a2a` is pinned to `builtin:im` in host `publicReservedOwners` so no other plugin can claim it even while `builtin:im` is disabled.
- **Admin routes** (`ADMIN_HTTP_SERVICE` under `/api/admin`, reserved prefix `/im`):
  - Node and diagnostics: `GET /im/node`, `GET /im/pairing`, `POST /im/inspect`, `GET /im/diagnose`, `GET|PATCH /im/network`, `PATCH /im/settings`.
  - Peers and pairing: `GET|POST /im/peers`, `POST /im/peers/:node_id/resend-pairing`, `PATCH|DELETE /im/peers/:node_id`, `GET|POST /im/pair-invites`, `DELETE /im/pair-invites/:token_id`, `GET /im/pair-requests`, `POST /im/pair-requests/:request_id/respond`.
  - Rooms and relay: `GET /im/rooms`, `GET /im/rooms/:room_id/audit`, `PATCH /im/rooms/:room_id/quota`, `POST /im/rooms/:room_id/retire`, `POST /im/rooms/:room_id/purge`, `GET /im/relay`, `POST /im/relay/flush`, `POST /im/relay/drop-expired-chat`.
  - Attention policy: `GET /im/attention/:actor`, `GET /im/attention/:actor/invites`.
- **Status fields and endpoint candidates**: contributes `key: 'node_id'` on `server:status.fields` across `public_unauthenticated`, `public_authenticated`, and `no_token`. The network view aggregates `server:network.endpoint_candidates` contributions (e.g. from `net-tailscale`, `net-tunnel`) and resolves `server:relay_status` and `server:tunnel_status` lazily per request.
- **Frontend slots** (`src/web/index.tsx`, `target: 'browser'`):
  - `web:admin.nav` (`registerList`): `id: 'im-network'`, `workspace: 'primary'`, `path: '/admin/p/im'`, `order: 60`, icon `Network`.
  - `web:admin.route` (`registerKeyed`): key `im`, `pathPattern: '/admin/p/im/*'`. The console switches between network, hosted rooms/storage, relay health/queues, and attention/room policy views (`src/web/ImConsolePage.tsx`).
  - Build boundary: `package.json` `build` runs `@coworker/plugin-build`. Because `src/web/` imports L2 package `@coworker/ui/node-admin` (excluded from the host Import Map), it is bundled into the plugin's own `dist/web/` while internal relative imports to L1 entry points are rewritten back to external Import Map specifiers. Loads `locales/{zh-CN,en}.json`.

## Configuration and Defaults

- **Explicit SDK `configSchema`, no declarative form**: this plugin declares an explicit `configSchema` (accepts an empty object only and rejects unknown fields) and stores no runtime options under `plugins.config`. Its `server:web.ui` contribution declares only `clientBundle` (no `declarativeConfig`).
- **IM settings**: runtime settings are persisted through `PATCH /api/admin/im/settings` → `im.configure(...)`. Allowed keys are `capabilities`, `exposed_sprites`, `allow_auto_join_rooms`, `allow_relay`, `relay_locked`, `max_auto_hops`, and `wait_timeout_ms` (validated by `validImSettingsPatch`; unknown keys or invalid values return `400`).
- **Network endpoints**: `PATCH /api/admin/im/network` updates published endpoints (interacting with `setImPublicEndpoint` / `getImPublicEndpoint` supplied by assembly).
- **Storage locations**: identity keys and SQLite database live under `<dataRoot>/im/` (`identity/im-identity.json` and `im.sqlite`). Blank new instances use `hostEnv.pluginDataDir` (i.e. `<dataDir>/plugins/builtin_im/im/...`), while upgraded instances with existing data keep the legacy `<dataDir>/im` path and log the choice; `options.imDataDir` remains available as an explicit test/embedder override.

## Security and Runtime Boundaries

- **Protocol authorization**: the IM channel uses `spriteAuthorization: 'channel_managed'` (peer/room membership enforces authorization) and `inboundMode: 'custom'` (inbound frames enter attention via `ImAttentionBridge` rather than the generic inbox gate). Handshake and encryption checks on public `/a2a` routes are enforced by the `@coworker/im-runtime` protocol layer.
- **Prefix reservation**: even while `builtin:im` is disabled, `/a2a` remains reserved for it so no external plugin can take over node A2A traffic. Admin routes (`/api/admin/im/*`) are withdrawn on disable through caller-bound `ADMIN_HTTP_SERVICE` effects.
- **Disable cleanup**: on disable or reload, LIFO cleanup disposes admin/public routes, prompt instructions, status fields, and UI contributions, and runs `im:attention-bridge`, `im:read-receipts`, and `im:runtime` teardown (closing bridges and the IM runtime and releasing network/SQLite handles). Because relay/tunnel status services are optional and resolved lazily, toggling `net-relay` or `net-tunnel` does not restart IM.

## Related Documentation

- [Frontend UI and Component Tiers](../../docs/development/ui.en.md)
- [Relay Operations Guide](../../docs/operations/relay.en.md)
- [Runtime Plugin System](../../docs/development/plugins.en.md)

## Verification Commands

```bash
pnpm test plugins/im/
```
