# `builtin:net-relay` (`plugins/net-relay`)

[中文](README.md) · English

[← Back to CoWorker Runtime Plugin System](../../docs/development/plugins.en.md)

Owns the outbound end-to-end encrypted Relay client session, forwarding remote HTTP requests over an encrypted tunnel to an allowlisted set of local routes, with `/api/admin/relay*` management APIs and a dedicated admin view.

## Basic Information

| Item | Value |
| :--- | :--- |
| Plugin ID | `builtin:net-relay` |
| Workspace package | `@coworker/plugin-net-relay` |
| Default status | Enabled by default (session connection is gated by `relay.enabled`, default `false`) |
| Frontend tier | Tier 2 dynamic ESM (`src/web/` + `locales/{zh-CN,en}.json`) |
| Required services (`requires`) | `server:admin` |
| Provided services (`providesServices`) | `server:relay_status` (`RELAY_STATUS_SERVICE`), `builtin:net-relay.client` (`RELAY_CLIENT_SERVICE`, `RelayClient` instance) |
| Runtime dependency | `ws` (outbound WebSocket transport) |

## Capabilities

- **Outbound Relay session**: `RelayClient` (`src/relay/client.ts`) opens an outbound `ws` connection to the configured relay. Over that WebSocket it establishes an end-to-end TLS channel per request (`RelayTlsSession` / `tls.TLSSocket`) and authenticates with the instance key pair and relay public key. Wire protocol and crypto helpers live in `src/relay/protocol.ts` and `src/relay/crypto.ts` (re-exporting `@coworker/im-runtime/relay/crypto`). Public URLs take the form `<relay_url>/i/<instance_id>`.
- **Admin routes** (`ADMIN_HTTP_SERVICE` under `/api/admin`, reserved prefix `/relay`):

| Method and path | Description |
| :--- | :--- |
| `GET /api/admin/relay` | Session snapshot (does not expose raw communication token) |
| `GET /api/admin/relay/token` | Returns `communication_token` (`cache-control: no-store`, audits `relay.token.read`) |
| `POST /api/admin/relay/connect` | Enrolls and connects with `{ relay_url, pairing_code }`; `422` when missing, `502` on enrollment failure |
| `POST /api/admin/relay/test` | Tests current relay reachability |
| `POST /api/admin/relay/reconnect` | Triggers reconnect, returning `202` `{ accepted: true, ... }` |
| `POST /api/admin/relay/rotate-token` | Rotates the instance communication token and promotes it to primary via `tokens.setPrimary(token, true)` |
| `DELETE /api/admin/relay` | Disconnects (`relayClient.disconnect()`), returning `204`; persisted enrollment credentials remain intact |

- **Extension-point contributions**:
  - `server:runtime.diagnostics`: `id: 'relay-e2ee-client'`, `category: 'relay'`, resolving `relayClient.snapshot(false)` (surfaced on `/api/debug/tasks`).
  - `server:web.ui` (key `settings`): declares `clientBundle` (`resolvePluginWebBundle`).
- **Frontend slots** (`src/web/index.tsx`, `target: 'browser'`):
  - `web:admin.settings.panel` (`registerKeyed`, key `relay`): `group: 'relay'`, `settingsGroup: 'network'`, `order: 10`, `priority: -10`.
  - `web:admin.route` (`registerKeyed`, key `net-relay`): `pathPattern: '/admin/p/net-relay/*'`.

## Configuration and Defaults

This plugin declares an SDK v2 `configSchema` (snake_case fields matching top-level `relay.*`) with `secretConfigPaths: ['instance_private_key']`. `src/legacyBridge.ts` exports `createLegacyBridge()` (including `RELAY__*` env folding, top-level section mapping, and secret paths), aggregated by server `channelConfigBridges.ts` through the generic `PluginSectionBridge` pipeline. `RelayClient` still reads the compatible `RuntimeConfig.relay` (plus `api.communicationToken` and `admin.configFile`) passed by assembly, while the plugin mirrors updates back through `ctx.config.onUpdate`.

| `RuntimeConfig.relay` field | Environment variable | Default | Description |
| :--- | :--- | :--- | :--- |
| `enabled` | `RELAY__ENABLED` | `false` | Whether the outbound relay session is enabled and auto-connects |
| `url` | `RELAY__URL` | `''` | Relay server URL (trailing slashes stripped) |
| `instanceId` | `RELAY__INSTANCE_ID` | `''` | Enrolled instance ID |
| `instancePrivateKey` | `RELAY__INSTANCE_PRIVATE_KEY` | `''` | Instance private key (secret; never commit to version control) |
| `relayPublicKey` | `RELAY__RELAY_PUBLIC_KEY` | `''` | Relay public key verified during handshake |
| `authEpoch` | `RELAY__AUTH_EPOCH` | `0` (integer ≥ 0) | Authentication epoch counter |

- **Persistence**: pairing, disconnect, and token rotation persist through `persist()` → `writeAdminOverrides` into `admin.configFile` (default `<dataDir>/admin_config.json`) under `relay` (`enabled`, `url`, `instance_id`, `instance_private_key`, `relay_public_key`, `auth_epoch`) and `api.communication_token`, while updating the in-memory `config`.
- **Activation behavior**: every activation (boot, re-enable, reload) schedules `ctx.task(() => relayClient.start(), 'net-relay:start')`. When `relay.enabled` is `false`, `start()` is a no-op; start failures log a warning and do not block plugin load. Connection-setting edits take effect via the management routes above or reconnect/re-enable.
- **Forwarding dispatch target**: when assembly supplies `dispatchRequest`, every activation calls `relayClient.setDispatchRequest(options.dispatchRequest)` so decrypted requests are dispatched into the local Hono app even after hot re-enable.

## Security and Runtime Boundaries

- **Strict route allowlist**: the tunnel does not expose arbitrary local routes. `relayRouteAllowed` in `src/relay/policy.ts` allows only fixed methods on allowlisted paths: `/status`, `/messages`, `/api/communicate/register` (`GET`/`POST`) and `DELETE /:registration_id`, `/sse/:participant_id`, `/v1/models`, `/v1/chat/completions`, `/profile`, `/api/chat/sprites`, `/api/mailbox/unread`, `/api/attention/snapshot`, `/.well-known/agent-card.json`, `/a2a`, `/a2a/stream`, and `/a2a/ack`. `/api/admin/*` is not allowlisted.
- **Target binding**: `resolveRelayRequestUrl` requires `path` and `target` to share the exact pathname, keeps the target under 16 KiB with no `#` fragment, restricts path parameters to safe characters (rejecting `.`, `..`, and encoded separators), and pins the local origin to `http://127.0.0.1`.
- **Secrets and tokens**: snapshots expose status flags without leaking the raw token. Only the explicit, audited, `no-store` `GET /api/admin/relay/token` route returns the communication token. Normal local authentication and access policy still apply to requests forwarded from the relay domain (such as `/v1/*`).
- **Disable cleanup**: `ctx.effect(..., 'net-relay:client')` runs `relayClient.stop()` on disable, closing WebSockets, destroying TLS sessions, and waking the supervisor loop to exit. Admin routes and `server:relay_status` are bound to plugin lifetime and withdrawn atomically, immediately cutting remote access through this relay while preserving persisted enrollment credentials.

## Related Documentation

- [Relay Operations Guide](../../docs/operations/relay.en.md)
- [Relay Protocol](../../docs/operations/relay-protocol.en.md)
- [Runtime Plugin System](../../docs/development/plugins.en.md)

## Verification Commands

```bash
pnpm test plugins/net-relay/
```
