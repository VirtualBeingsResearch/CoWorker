# `builtin:channel-weixin` (`plugins/channel-weixin`)

[中文](README.md) · English

[← Back to CoWorker Runtime Plugin System](../../docs/development/plugins.en.md)

Owns the Weixin Claw (iLink) long-polling channel adapter, QR-code pairing, connection management, and its dedicated pairing management routes.

## Basic Information

| Item | Value |
| :--- | :--- |
| Plugin ID | `builtin:channel-weixin` |
| Workspace package | `@coworker/plugin-channel-weixin` |
| Default status | Enabled by default (the plugin itself is default-enabled; channel `enabled` controls connection activation) |
| Frontend tier | Tier 2 dynamic ESM (`src/web/` + `locales/{zh-CN,en}.json`) + Node `channelMeta` |
| Required services (`requires`) | `channels:registry`, `server:admin` |
| Runtime dependency | `qrcode` (renders pairing QR codes to PNG buffers in `src/weixin/weixinMedia.ts`) |
| Channel | `weixin` (participant prefix `weixin:`, control participant `weixin:control`, `requiresKnownParticipant: true`, `defaultHandoffTransparency: true`) |

## Capabilities

- **Channel manager**: `WeixinChannelManager` talks to the Weixin iLink service (default base URL `https://ilinkai.weixin.qq.com`, CDN `https://novac2c.cdn.weixin.qq.com/c2c`), running per-account `getupdates` long polls, `sendmessage` delivery, encrypted media upload/download over the CDN, and health reporting.
- **Admin routes** (mounted on `ADMIN_HTTP_SERVICE` under `/api/admin`; `/channels/weixin` is reserved for this plugin in host `adminReservedOwners`):
  - `GET /api/admin/channels/weixin/management`: returns a snapshot of connections, any active pairing session, and runtime state.
  - `POST /api/admin/channels/weixin/management/:command`: executes management commands used by the UI (`start_pairing`, `verify_pairing`, `update_connection`, `remove_connection`). Audits both success and failure (`channel.weixin.<command>`) and returns `400` on errors.
- **Control participant and tools**: registers no standalone tools. The model uses core `communicate` targeting `weixin:control` with control `extra.action` values (`connect`, `status`, `verify`, `remove`). The channel contributes `prompt.channel.weixin` to `core:prompt.instructions`.
- **Frontend slots** (browser manifest `target: 'browser'`, `requires: ['web:i18n', 'web:slots']`):
  - `web:admin.channels.item` (key `weixin`, `channelId: 'weixin'`, `order: 20`, `priority: -20`): connection management panel, QR code display, and summary card.
  - `web:admin.bootstrap.step` (key `weixin`, `order: 20`, `priority: -20`): first-run bootstrap step.

## Configuration and Defaults

Plugin runtime config validated by `weixinConfigSchema`:

| Plugin key | Top-level key (`weixin.*`) | Default | Accepted range / description |
| :--- | :--- | :--- | :--- |
| `enabled` | `enabled` | `true` | Boolean; whether channel account polling is enabled |
| `maxDownloadMb` | `max_download_mb` | `200` | Finite number ≥ 1; max download size per file (MB) |
| `maxUploadMb` | `max_upload_mb` | `200` | Finite number ≥ 1; max upload size per file (MB) |
| `uploadTimeoutSeconds` | `upload_timeout_seconds` | `300` | Finite number ≥ 1; upload timeout (seconds) |

- **Bridging and persistence**: `weixinConfigFromSection` maps snake_case keys from the top-level `weixin` section to camelCase plugin config. At boot, `packages/server/src/cli.ts` seeds from `weixinEnvRuntimeConfig()` (defined in the plugin's `src/config.ts`) and the `weixin` section, then overlays `plugins.config['builtin:channel-weixin']` (explicit fields win); runtime `PATCH /api/admin/config` changes to `weixin` flow through `createWeixinLegacyBridge()` in the plugin's `src/legacyBridge.ts` (aggregated by server `channelConfigBridges.ts`) into `pluginHost.updateConfig`.
- **Environment variables**: `WEIXIN__ENABLED` (default `true`), `WEIXIN__MAX_DOWNLOAD_MB` (default `200`, 1–10000), `WEIXIN__MAX_UPLOAD_MB` (default `200`, 1–10000), `WEIXIN__UPLOAD_TIMEOUT_SECONDS` (default `300`, 1–3600).
- **Hot reload**: `ctx.config.onUpdate` calls `manager.reconfigure(next)` in place to update the enable switch and transfer limits without restarting the plugin fiber. Pairing and connection commands go through `/management/:command` rather than config hot reload.

## Security and Runtime Boundaries

- **Credentials and state storage**: resolves through `NODE_HOST_ENV_SERVICE`; blank new instances write state under `<pluginDataDir>/memory` and attachments under `<pluginDataDir>/attachments`. Upgraded instances keep the legacy paths only when `weixin_connections.json` / `weixin_state.json` already exist under `<dataDir>/memory`, logging the choice; the shared `<dataDir>/attachments` folder is not used as a legacy signal. Pairing QR images are stored alongside the state file under the `weixin-pairing-` prefix; `workspaceRoot` defaults to `hostEnv.workspaceRoot`, and `options.dataDir` remains an explicit test override. Admin routes sit behind `/api/admin` Bearer auth and the reserved `/channels/weixin` owner prefix.
- **Polling and cancellation cleanup**: long polling is bound to the channel runtime context `AbortSignal` (`context.signal`), with per-account poll, pairing, and upload tasks tracked by their own `AbortController`s. The caller-bound `ctx.effect` from `channels.register` revokes channel registration and invokes `manager.stop()` on disable or reload: cancelling pairing sessions, aborting account `AbortController`s, cancelling the upload tracker, and awaiting in-flight poller/pairing promises. Re-enabling starts with fresh connection state.

## Related Documentation

- [Weixin Claw Setup Guide](../../docs/channels/weixin-claw.en.md)
- [API and Channels](../../docs/channels/api-and-channels.en.md)
- [Runtime Plugin System](../../docs/development/plugins.en.md)

## Verification Commands

```bash
pnpm test plugins/channel-weixin/
```
