# `builtin:net-tunnel` (`plugins/net-tunnel`)

[中文](README.md) · English

[← Back to CoWorker Runtime Plugin System](../../docs/development/plugins.en.md)

Owns the `cloudflared` child-process supervisor, providing Cloudflare Quick Tunnel and Named Tunnel connect/reconnect/test actions, endpoint QR sharing, and a dedicated admin view.

## Basic Information

| Item | Value |
| :--- | :--- |
| Plugin ID | `builtin:net-tunnel` |
| Workspace package | `@coworker/plugin-net-tunnel` |
| Default status | Enabled by default (tunnel `mode` defaults to `off`, so `cloudflared` does not start until configured) |
| Frontend tier | Tier 2 dynamic ESM (`src/web/` + `locales/{zh-CN,en}.json`) |
| Required services (`requires`) | `server:admin` |
| Provided services (`providesServices`) | `server:tunnel_status` (`TUNNEL_STATUS_SERVICE`), `builtin:net-tunnel.manager` (`TUNNEL_MANAGER_SERVICE`, `TunnelManager` instance) |
| External binary dependency | `cloudflared` (must be installed on the host; `config.tunnel.binary` overrides the path, otherwise looked up on `PATH`) |

## Capabilities

- **Process supervisor**: `TunnelManager` (`src/tunnelManager.ts`) supervises the `cloudflared` child process in `quick`, `named`, or `off` mode. Base arguments are `['tunnel', '--no-autoupdate', '--protocol', protocol]`; `quick` appends `--url http://127.0.0.1:<port>` and `--allowed-mail <email>` per allowed email, while `named` appends `run` and passes the token via the child environment variable `TUNNEL_TOKEN` (never on the command line).
- **Admin routes** (`ADMIN_HTTP_SERVICE` under `/api/admin`, reserved prefix `/tunnel`):

| Method and path | Description |
| :--- | :--- |
| `GET /api/admin/tunnel` | Refreshes binary detection and returns runtime snapshot plus `{ communication_token, setup_complete }` prerequisites |
| `POST /api/admin/tunnel/connect` | Connects with `{ mode: 'quick' \| 'named', token?, public_url?, allowed_emails? }`; `409` on failed prerequisites or `TunnelError`, `422` on invalid `mode`; persists settings and audits `tunnel.connect` on success |
| `POST /api/admin/tunnel/reconnect` | Reconnects (`202` `{ accepted: true, ... }`); checks prerequisites and audits `tunnel.reconnect` |
| `POST /api/admin/tunnel/test` | HTTP probe of the target URL (10s timeout) returning `{ url, reachable, status, latency_ms }`; audits `tunnel.test` |
| `DELETE /api/admin/tunnel` | Stops the tunnel, persists `mode: 'off'`, audits `tunnel.disconnect`, returns `204` |
| `GET /api/admin/tunnel/qr`, `GET /api/admin/tunnel/qr.png` | Renders the active tunnel URL (falling back to assembly's `getQrEndpoint` public A2A endpoint) as a PNG QR code; `404` when no URL is active. With `?format=json` or `Accept: application/json`, returns `{ data_url }` (all `cache-control: no-store`) |

- **Services and extension points**:
  - `server:tunnel_status` exposes `snapshot()` (`mode`, `configured`, `phase`, `url`, `public_url`, `token_configured`, `protocol`) for consumers such as `builtin:im`.
  - `server:runtime.diagnostics`: `id: 'cloudflare-tunnel'`, `category: 'tunnel'`.
  - `server:network.endpoint_candidates` (key `builtin:net-tunnel`): publishes `{ kind: 'tunnel', label: 'Cloudflare Tunnel', url }` only when `url` is non-empty and `phase` is `'running'` or `'starting'`.
- **Frontend slots** (`src/web/index.tsx`, `target: 'browser'`):
  - `web:admin.settings.panel` (key `tunnel`): `group: 'tunnel'`, `settingsGroup: 'network'`, `order: 20`, `priority: -10`.
  - `web:admin.route` (key `net-tunnel`): `pathPattern: '/admin/p/net-tunnel/*'`.

## Configuration and Defaults

This plugin declares an SDK v2 `configSchema` (snake_case fields matching top-level `tunnel.*`) with `secretConfigPaths: ['token']` and no `declarativeConfig`. `src/legacyBridge.ts` exports `createLegacyBridge()` (including `TUNNEL__*` env folding and top-level section mapping), aggregated by server `channelConfigBridges.ts`. It still reads and mutates the compatible `RuntimeConfig.tunnel` directly, mirroring config updates through `ctx.config.onUpdate`.

| `config.tunnel` field | Environment variable | Default | Description |
| :--- | :--- | :--- | :--- |
| `mode` | `TUNNEL__MODE` | `'off'` | `'off'` / `'quick'` / `'named'` |
| `token` | `TUNNEL__TOKEN` | `''` | Named Tunnel token (redacted as `tunnel.token` in top-level config snapshots) |
| `publicUrl` | `TUNNEL__PUBLIC_URL` | `''` | Public base URL for Named Tunnels (trailing slashes stripped) |
| `protocol` | `TUNNEL__PROTOCOL` | `'http2'` | `'auto'` / `'http2'` / `'quic'` |
| `binary` | `TUNNEL__BINARY` | `''` | Path to the `cloudflared` executable (empty falls back to `PATH` lookup) |
| `quickAllowedEmails` | `TUNNEL__QUICK_ALLOWED_EMAILS` | `[]` | Allowed emails for Quick Tunnels (mapped to `--allowed-mail`) |

- **Persistence**: `/tunnel/connect` and `DELETE /tunnel` call `persistTunnelSettings`, writing `mode` and `quick_allowed_emails` into `admin_config.json` under `tunnel` (plus `public_url` and `token` in `named` mode; non-`named` modes clear `public_url` and delete `token`), and update `options.config.tunnel` in place.
- **When settings apply**: every activation runs `ctx.task(..., 'net-tunnel:start')` → `tunnelManager.startFromConfig()` (no-op when `off`/unconfigured; failures log without blocking plugin startup). Fields such as `protocol` and `binary` are read when spawning the child process.
- **Supervision constants**: health probe every `60` seconds with `2` consecutive failures marking unhealthy; restart backoff from `5` seconds base up to `60` seconds max; stop sends `SIGTERM` and escalates to `SIGKILL` after `5` seconds; URL/ready wait timeout is `30` seconds.

## Security and Runtime Boundaries

- **Prerequisite gate**: `connect` and `reconnect` require completed first-run setup (`setup_complete`) and an explicitly configured communication token (`isCommunicationTokenExplicit()`), returning `409` otherwise. All admin routes sit behind `/api/admin` Bearer authentication.
- **TLS termination boundary**: Cloudflare's edge terminates HTTPS/TLS and can read plaintext traffic (see the Security Policy). A tunnel does not replace the end-to-end encrypted Relay session.
- **Token and child cleanup**: in `named` mode the token is passed via `TUNNEL_TOKEN` and redacted as `***` in captured stderr log tails; snapshots expose only `token_configured`. Child process records resolve through `NODE_HOST_ENV_SERVICE` to `<pluginDataDir>/tunnel_child.json` (explicit `options.dataDir` overrides for tests, and stop/cleanup also clears the legacy `<dataDir>/tunnel_child.json` path when present). `ctx.effect(..., 'net-tunnel:manager')` runs `tunnelManager.stop()` on disable, clearing health/restart timers and terminating the managed `cloudflared` process tree, and withdraws all admin routes and services.

## Related Documentation

- [Public Access (Cloudflare Tunnel) Operations Guide](../../docs/operations/tunnel.en.md)
- [Security Policy](../../SECURITY.en.md)
- [Runtime Plugin System](../../docs/development/plugins.en.md)

## Verification Commands

```bash
pnpm test plugins/net-tunnel/
```
