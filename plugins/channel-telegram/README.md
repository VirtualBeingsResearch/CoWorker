# `builtin:channel-telegram`（`plugins/channel-telegram`）

中文 · [English](README.en.md)

[← 返回运行时插件系统](../../docs/development/plugins.md)

托管基于 `grammy` 的 Telegram 长轮询信道适配器，支持多 Bot 实例并行运行与热重载，并提供独立的管理面板与首次引导步骤。

## 基本信息

| 项目 | 值 |
| :--- | :--- |
| 插件 ID | `builtin:channel-telegram` |
| 工作区包名 | `@coworker/plugin-channel-telegram` |
| 默认状态 | 默认启用 |
| 前端形态 | Tier 2 动态 ESM（`src/web/` + `locales/{zh-CN,en}.json`）+ Node 侧 `channelMeta` |
| 依赖服务（`requires`） | `channels:registry` |
| 运行时依赖 | `grammy`（随本插件 `package.json` 安装） |
| 敏感配置脱敏（`secretConfigPaths`） | `bots.*.bot_token` |
| 原子配置路径（`atomicConfigPaths`） | `bots` |
| 提供信道 | `telegram`（参与者前缀 `tg:`、`telegram:`，`requiresKnownParticipant: true`，`defaultHandoffTransparency: true`） |

## 提供的能力

- **信道管理器**：`TelegramChannelManager`（实现 `ChannelAdapter`）按 `bots` 表为每个已启用且填有 `bot_token` 的实例 ID 启动独立的 `grammy` Bot 长轮询；参与者地址形如 `tg:<instanceId>:<chatId>`。支持 `conversation_id`、附件与进度占位能力。
- **服务与工具**：不提供服务令牌、不单独注册工具；模型通过核心 `communicate` / `list_connections` 与本信道交互，并通过 `channels.register` 向 `core:prompt.instructions` 贡献 `prompt.channel.telegram`。
- **前端槽位**（浏览器端 manifest `target: 'browser'`，`requires: ['web:i18n', 'web:slots']`）：
  - `web:admin.channels.item`（`registerList`，key `telegram`）：`channelId: 'telegram'`、`order: 30`、选项 `priority: -30`，挂载多 Bot 管理面板（`Panel`）与摘要卡（`SummaryCard`）。
  - `web:admin.bootstrap.step`（`registerList`，key `telegram`）：首次设置向导步骤 `telegram`（`order: 30`）。
  - Node 侧 `server:web.ui` 贡献 `clientBundle`（`resolvePluginWebBundle`）与 `channelMeta`（图标 `Send`），通过 `locales/{zh-CN,en}.json` 注册双语字典。

## 配置与默认值

插件运行时配置为 `{ bots: Record<string, TelegramBotEntry> }`，`bots` 默认为 `{}`（空对象表示不启动任何 Bot）。`bots` 必须是按实例 ID 索引的对象，整体作为原子表替换（`atomicConfigPaths: ['bots']`）。

`TelegramBotEntry` 支持字段（`src/telegram/telegramManager.ts`）：

| 字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `enabled` | boolean | `true`（非 `false` 即视为启用） | 是否启动该 Bot 实例 |
| `bot_token` | string | 无（空字符串不启动） | Bot Token，在管理快照中按 `bots.*.bot_token` 脱敏 |
| `display_name` | string | `''` | 实例显示名称 |
| `api_base_url` | string | `https://api.telegram.org` | Bot API 基础地址 |
| `local_mode` | boolean | `false` | 是否使用本地 Bot API 服务模式 |
| `max_download_mb` | number | `20` | 单文件下载大小上限（MB） |
| `max_upload_mb` | number | `50` | 单文件上传大小上限（MB） |
| `upload_timeout_seconds` | number | `60` | 上传超时（秒） |
| `poll_timeout_seconds` | number | `30` | 长轮询 `getUpdates` 超时（秒） |

- **持久化与桥接**：顶层 `admin_config.json` 的 `telegram` 配置段（`telegram.bots`）为持久化表面。启动时服务端 `packages/server/src/cli.ts` 用 `telegramConfigFromSection` 生成种子并叠加 `plugins.config['builtin:channel-telegram']`（显式字段优先）；运行期 `PATCH /api/admin/config` 对 `telegram` 的修改经插件 `src/legacyBridge.ts` 导出的 `createTelegramLegacyBridge()`（含 `TELEGRAM__*` env 折叠，由服务端 `channelConfigBridges.ts` 纯聚合）触发 `pluginHost.updateConfig`。
- **环境变量**：`TELEGRAM__BOTS`（JSON 对象，按实例 ID 索引）；若设置了 `TELEGRAM__BOT_TOKEN` 且 `TELEGRAM__BOTS` 中没有 `default` 实例，会自动折成 `bots.default`（默认 `api_base_url: 'https://api.telegram.org'`、`max_download_mb: 20`、`max_upload_mb: 50`、`upload_timeout_seconds: 60`、`poll_timeout_seconds: 30`）。
- **热更新**：Tier 2 管理面板通过 `PATCH /api/admin/config` 保存 `telegram.bots`。插件 `ctx.config.onUpdate` 执行 `await manager.reconfigure(next.bots)`；宿主会等待 `reconfigure` 完成后再报告配置已应用，重配失败返回 `apply_failed` 而不是静默忽略。

## 安全与运行边界

- **凭据保护**：`bot_token` 在管理配置快照中脱敏；日志与状态接口只暴露实例标识和运行指标。Web 请求经 `WEB_API_SERVICE` 调用受 Bearer 保护的 `/api/admin/config`。
- **参与者与透明交接**：`requiresKnownParticipant: true` 要求通信访问策略放行后才处理来信，`defaultHandoffTransparency: true` 启用默认接手透明提示。
- **停用与作用域回收**：`channels.register` 通过调用方绑定的 `ctx.effect` 管理适配器；停用或卸载插件时先撤销 `core:prompt.instructions` 贡献并注销信道，再调用 `manager.stop()` 停止全部活跃 Bot 实例（中止各自 `AbortController`、退出轮询循环并回收运行时上下文），同时撤销前端 `clientBundle` 与槽位注册。

## 相关文档

- [Telegram 接入指南](../../docs/channels/telegram.md)
- [API 与消息信道](../../docs/channels/api-and-channels.md)
- [运行时插件系统](../../docs/development/plugins.md)

## 验证命令

```bash
pnpm test plugins/channel-telegram/
```
