# `builtin:channel-wecom` (`plugins/channel-wecom`)

[中文](README.md) · English

[← Back to CoWorker Runtime Plugin System](../../docs/development/plugins.en.md)

Owns the WeCom smart-bot WebSocket long-connection channel adapter (built on `ws`) with multi-bot management, reconnect supervision, and hot reload.

## Basic Information

| Item | Value |
| :--- | :--- |
| Plugin ID | `builtin:channel-wecom` |
| Workspace package | `@coworker/plugin-channel-wecom` |
| Default status | Enabled by default |
| Frontend tier | Tier 2 dynamic ESM (`src/web/` + `locales/{zh-CN,en}.json`) + Node `channelMeta` |
| Required services (`requires`) | `channels:registry` |
| Runtime dependency | `ws` (adapted via `src/wsAdapter.ts` to the channel WebSocket interface) |
| Secret config paths (`secretConfigPaths`) | `bots.*.secret` |
| Atomic config paths (`atomicConfigPaths`) | `bots` |
| Channel | `wecom` (participant prefix `wecom:`, `requiresKnownParticipant: true`, `defaultHandoffTransparency: true`) |

## Capabilities

- **Channel manager**: `WeComChannelManager` (a `ChannelAdapter`) uses `createWebSocketAdapter` (a `ws` wrapper) to maintain a long-lived connection per enabled bot instance to the WeCom open WebSocket gateway (default `wss://openws.work.weixin.qq.com`), handling heartbeats, reconnects, and message exchange.
- **Services and tools**: provides no service tokens and registers no standalone tools. The model uses core `communicate` / `list_connections`; channel registration contributes `prompt.channel.wecom` to `core:prompt.instructions`.
- **Frontend slots** (browser manifest `target: 'browser'`, `requires: ['web:i18n', 'web:slots']`):
  - `web:admin.channels.item` (`registerList`, key `wecom`): `channelId: 'wecom'`, `order: 10`, options `priority: -10`, mounting the multi-bot settings panel and summary card.
  - `web:admin.bootstrap.step` (`registerList`, key `wecom`): first-run bootstrap step `wecom` (`order: 10`).
  - Node side contributes `clientBundle` and `channelMeta` (label `企业微信` / `WeCom`, icon `Building2`) on `server:web.ui`, and registers `locales/{zh-CN,en}.json`.

## Configuration and Defaults

Plugin runtime config is `{ bots: Record<string, WeComBotEntry> }` (`bots` defaults to `{}`), keyed by bot instance ID and replaced atomically (`atomicConfigPaths: ['bots']`).

`WeComBotEntry` fields (`src/wecom/wecomManager.ts`):

| Field | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `enabled` | boolean | `true` (`isBotConfigured` disables only when `enabled === false`) | Whether this bot instance is enabled; connection starts only when `bot_id` and `secret` are both non-empty |
| `bot_id` | string | `''` | WeCom smart-bot Bot ID |
| `secret` | string | `''` | Connection secret, redacted as `bots.*.secret` |
| `ws_url` | string | `wss://openws.work.weixin.qq.com` | WebSocket gateway URL (empty string falls back to default) |
| `upload_timeout_seconds` | number | `60` | File upload timeout (seconds) |

- **Legacy flatten fold and bridging**: `wecomConfigFromSection` maps top-level `wecom.*` onto plugin config. When `bots` is empty and any legacy flat field (`enabled`, `bot_id`, `secret`, `ws_url`) is non-empty, it folds them into `bots.default` (with `upload_timeout_seconds: 60`). Top-level `wecom` remains the persisted surface; `WECOM__*` env folding and `reconcileWecomLayers` live in the plugin's `src/config.ts`, and `createWeComLegacyBridge()` lives in `src/legacyBridge.ts` (`secretRelPaths` cover `wecom.secret` and `wecom.bots.*.secret`, aggregated by server `channelConfigBridges.ts`).
- **Environment variables**: `WECOM__ENABLED`, `WECOM__BOT_ID`, `WECOM__SECRET`, `WECOM__WS_URL` (folded into `bots.default`), and `WECOM__BOTS` (JSON object). At boot, explicit fields in persisted `plugins.config['builtin:channel-wecom']` override seeds from the `wecom` section.
- **Hot reload**: the Tier 2 settings panel saves via `PATCH /api/admin/config`. Plugin `ctx.config.onUpdate` runs `await manager.reconfigure(next.bots)`, and the host reports applied only after reconfigure finishes (`apply_failed` on failure).

## Security and Runtime Boundaries

- **Credential protection**: `secret` and legacy `wecom.secret` are redacted in admin snapshots. Web panels call the admin Bearer–gated `/api/admin/config` through `WEB_API_SERVICE`.
- **Transport**: the default gateway is WeCom's official encrypted WebSocket endpoint. When overriding `ws_url`, transport security depends on that endpoint's TLS/network deployment.
- **Disable cleanup**: `channels.register` registers the adapter as a caller-bound effect. Disabling or unloading revokes prompt instructions, unregisters the channel, and calls `manager.stop()`, stopping every bot instance, clearing heartbeat/reconnect timers, closing WebSockets, and cancelling pending request timers, while withdrawing `clientBundle` and frontend slots.

## Related Documentation

- [WeCom Setup Guide](../../docs/channels/wecom.en.md)
- [API and Channels (including WeCom)](../../docs/channels/api-and-channels.en.md)
- [Runtime Plugin System](../../docs/development/plugins.en.md)

## Verification Commands

```bash
pnpm test plugins/channel-wecom/
```
