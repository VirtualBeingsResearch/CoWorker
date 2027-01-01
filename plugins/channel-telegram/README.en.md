# `builtin:channel-telegram` (`plugins/channel-telegram`)

[中文](README.md) · English

[← Back to CoWorker Runtime Plugin System](../../docs/development/plugins.en.md)

Owns the `grammy`-based Telegram long-polling channel adapter with multi-bot concurrency and hot reload, plus a dedicated management panel and bootstrap step.

## Basic Information

| Item | Value |
| :--- | :--- |
| Plugin ID | `builtin:channel-telegram` |
| Workspace package | `@coworker/plugin-channel-telegram` |
| Default status | Enabled by default |
| Frontend tier | Tier 2 dynamic ESM (`src/web/` + `locales/{zh-CN,en}.json`) + Node `channelMeta` |
| Required services (`requires`) | `channels:registry` |
| Runtime dependency | `grammy` (installed with this plugin's `package.json`) |
| Secret config paths (`secretConfigPaths`) | `bots.*.bot_token` |
| Atomic config paths (`atomicConfigPaths`) | `bots` |
| Channel | `telegram` (participant prefixes `tg:`, `telegram:`, `requiresKnownParticipant: true`, `defaultHandoffTransparency: true`) |

## Capabilities

- **Channel manager**: `TelegramChannelManager` (a `ChannelAdapter`) starts an independent `grammy` long-polling bot for each `bots` entry with `enabled !== false` and a non-empty `bot_token`. Participant IDs take the form `tg:<instanceId>:<chatId>`. Supports `conversation_id`, attachments, and progress placeholders.
- **Services and tools**: provides no service tokens and registers no standalone tools. The model interacts through core `communicate` / `list_connections`; `channels.register` contributes `prompt.channel.telegram` to `core:prompt.instructions`.
- **Frontend slots** (browser manifest `target: 'browser'`, `requires: ['web:i18n', 'web:slots']`):
  - `web:admin.channels.item` (`registerList`, key `telegram`): `channelId: 'telegram'`, `order: 30`, options `priority: -30`, mounting the multi-bot settings page (`Panel`) and summary card (`SummaryCard`).
  - `web:admin.bootstrap.step` (`registerList`, key `telegram`): first-run bootstrap step `telegram` (`order: 30`).
  - Node side contributes `clientBundle` (`resolvePluginWebBundle`) and `channelMeta` (icon `Send`) on `server:web.ui`, and registers `locales/{zh-CN,en}.json` dictionaries.

## Configuration and Defaults

Plugin runtime config is `{ bots: Record<string, TelegramBotEntry> }`, with `bots` defaulting to `{}` (no bots start). `bots` must be an object keyed by bot instance ID and is replaced atomically (`atomicConfigPaths: ['bots']`).

`TelegramBotEntry` fields (`src/telegram/telegramManager.ts`):

| Field | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `enabled` | boolean | `true` (enabled unless `false`) | Whether this bot instance runs |
| `bot_token` | string | None (empty string does not start) | Bot token, redacted in admin snapshots as `bots.*.bot_token` |
| `display_name` | string | `''` | Instance display name |
| `api_base_url` | string | `https://api.telegram.org` | Bot API base URL |
| `local_mode` | boolean | `false` | Whether to use a local Bot API server mode |
| `max_download_mb` | number | `20` | Maximum download size per file (MB) |
| `max_upload_mb` | number | `50` | Maximum upload size per file (MB) |
| `upload_timeout_seconds` | number | `60` | Upload timeout (seconds) |
| `poll_timeout_seconds` | number | `30` | Long-poll `getUpdates` timeout (seconds) |

- **Persistence and bridging**: the top-level `admin_config.json` section `telegram` (`telegram.bots`) remains the persisted surface. At boot, `packages/server/src/cli.ts` seeds it with `telegramConfigFromSection` and overlays persisted `plugins.config['builtin:channel-telegram']` (explicit fields win); runtime `PATCH /api/admin/config` changes to `telegram` trigger `pluginHost.updateConfig` through this plugin's `createTelegramLegacyBridge()` in `src/legacyBridge.ts` (including `TELEGRAM__*` env folding, aggregated by server `channelConfigBridges.ts`).
- **Environment variables**: `TELEGRAM__BOTS` (JSON object keyed by instance ID). If `TELEGRAM__BOT_TOKEN` is set and `TELEGRAM__BOTS` has no `default` instance, it folds into `bots.default` (defaults `api_base_url: 'https://api.telegram.org'`, `max_download_mb: 20`, `max_upload_mb: 50`, `upload_timeout_seconds: 60`, `poll_timeout_seconds: 30`).
- **Hot reload**: the Tier 2 settings panel saves `telegram.bots` via `PATCH /api/admin/config`. Plugin `ctx.config.onUpdate` runs `await manager.reconfigure(next.bots)`; the host awaits `reconfigure` before reporting config as applied and reports `apply_failed` on reconfigure failure.

## Security and Runtime Boundaries

- **Credential protection**: `bot_token` is redacted in admin config snapshots; logs and status endpoints expose instance identifiers and metrics only. Web requests go through `WEB_API_SERVICE` to the Bearer-gated `/api/admin/config`.
- **Participants and handoff**: `requiresKnownParticipant: true` enforces communication access policy before handling inbound messages; `defaultHandoffTransparency: true` enables default handoff transparency notices.
- **Disable cleanup**: `channels.register` wraps the adapter in a caller-bound `ctx.effect`. Disabling or unloading revokes `core:prompt.instructions` and unregisters the channel, then calls `manager.stop()` to stop all active bot instances (aborting their `AbortController`s, exiting polling loops, and clearing runtime context), while withdrawing `clientBundle` and slot registrations.

## Related Documentation

- [Telegram Setup Guide](../../docs/channels/telegram.en.md)
- [API and Channels](../../docs/channels/api-and-channels.en.md)
- [Runtime Plugin System](../../docs/development/plugins.en.md)

## Verification Commands

```bash
pnpm test plugins/channel-telegram/
```
