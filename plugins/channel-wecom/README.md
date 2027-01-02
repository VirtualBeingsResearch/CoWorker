# `builtin:channel-wecom`（`plugins/channel-wecom`）

中文 · [English](README.en.md)

[← 返回运行时插件系统](../../docs/development/plugins.md)

托管企业微信智能机器人的 WebSocket 长连接信道适配器（基于 `ws`），支持多 Bot 实例管理、断线重连与热重载。

## 基本信息

| 项目 | 值 |
| :--- | :--- |
| 插件 ID | `builtin:channel-wecom` |
| 工作区包名 | `@coworker/plugin-channel-wecom` |
| 默认状态 | 默认启用 |
| 前端形态 | Tier 2 动态 ESM（`src/web/` + `locales/{zh-CN,en}.json`）+ Node 侧 `channelMeta` |
| 依赖服务（`requires`） | `channels:registry` |
| 运行时依赖 | `ws`（通过 `src/wsAdapter.ts` 适配为信道内部 WebSocket 接口） |
| 敏感配置脱敏（`secretConfigPaths`） | `bots.*.secret` |
| 原子配置路径（`atomicConfigPaths`） | `bots` |
| 提供信道 | `wecom`（参与者前缀 `wecom:`，`requiresKnownParticipant: true`，`defaultHandoffTransparency: true`） |

## 提供的能力

- **信道管理器**：`WeComChannelManager`（实现 `ChannelAdapter`）使用 `createWebSocketAdapter`（`ws` 封装）为每个已启用的 Bot 实例维护一条到企业微信开放 WebSocket 网关的长连接（默认 `wss://openws.work.weixin.qq.com`），负责心跳、断线重连与消息收发。
- **服务与工具**：不提供服务令牌、不单独注册工具；模型通过核心 `communicate` / `list_connections` 收发消息，信道经 `channels.register` 向 `core:prompt.instructions` 贡献 `prompt.channel.wecom`。
- **前端槽位**（浏览器端 manifest `target: 'browser'`，`requires: ['web:i18n', 'web:slots']`）：
  - `web:admin.channels.item`（`registerList`，key `wecom`）：`channelId: 'wecom'`、`order: 10`、选项 `priority: -10`，挂载多 Bot 管理面板与摘要卡。
  - `web:admin.bootstrap.step`（`registerList`，key `wecom`）：首次设置向导步骤 `wecom`（`order: 10`）。
  - Node 侧 `server:web.ui` 贡献 `clientBundle` 与 `channelMeta`（`label: '企业微信' / 'WeCom'`，图标 `Building2`），通过 `locales/{zh-CN,en}.json` 注册双语字典。

## 配置与默认值

插件运行时配置为 `{ bots: Record<string, WeComBotEntry> }`，`bots` 默认为 `{}`，按实例 ID 索引并作为原子表整体替换（`atomicConfigPaths: ['bots']`）。

`WeComBotEntry` 支持字段（`src/wecom/wecomManager.ts`）：

| 字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `enabled` | boolean | `true`（`isBotConfigured` 仅在 `enabled === false` 时不启用） | 是否启用该 Bot 实例；需 `bot_id` 与 `secret` 均非空才会启动连接 |
| `bot_id` | string | `''` | 企业微信智能机器人 Bot ID |
| `secret` | string | `''` | 连接密钥，按 `bots.*.secret` 脱敏 |
| `ws_url` | string | `wss://openws.work.weixin.qq.com` | WebSocket 接入地址（留空时使用默认值） |
| `upload_timeout_seconds` | number | `60` | 文件上传超时（秒） |

- **旧扁平配置折叠与桥接**：`wecomConfigFromSection` 把顶层 `wecom.*` 段映射到插件配置。当 `bots` 为空且存在旧单 Bot 扁平字段（`enabled`、`bot_id`、`secret`、`ws_url` 任一非空）时，自动折叠为 `bots.default`（其中 `upload_timeout_seconds: 60`）。顶层 `wecom` 段仍是持久化表面；`WECOM__*` env 折叠与 `reconcileWecomLayers` 层协调器位于插件 `src/config.ts`，桥接工厂 `createWeComLegacyBridge()` 位于 `src/legacyBridge.ts`（`secretRelPaths` 包含 `wecom.secret` 与 `wecom.bots.*.secret`，由服务端 `channelConfigBridges.ts` 纯聚合）。
- **环境变量**：`WECOM__ENABLED`、`WECOM__BOT_ID`、`WECOM__SECRET`、`WECOM__WS_URL`（折入 `bots.default`）以及 `WECOM__BOTS`（JSON 对象）。启动时 `plugins.config['builtin:channel-wecom']` 中的显式字段优先于 `wecom` 段种子值。
- **热更新**：Tier 2 管理面板通过 `PATCH /api/admin/config` 保存配置。插件 `ctx.config.onUpdate` 执行 `await manager.reconfigure(next.bots)`，宿主等待重配完成后才报告应用成功，失败返回 `apply_failed`。

## 安全与运行边界

- **凭据保护**：`secret` 与旧扁平字段 `wecom.secret` 均在管理快照中脱敏；Web 面板经 `WEB_API_SERVICE` 调用受管理员 Bearer 令牌保护的 `/api/admin/config`。
- **连接与传输**：默认接入企业微信官方加密 WebSocket 网关；若自定义 `ws_url`，连接安全性由该地址的 TLS/网络部署保证。
- **停用与作用域回收**：`channels.register` 以调用方绑定副作用注册适配器。停用或卸载插件时撤销提示词贡献、注销信道并调用 `manager.stop()`，逐个停止全部 Bot 实例、清理心跳与重连定时器、关闭 WebSocket 并取消待处理请求计时器，同时撤回 `clientBundle` 与前端槽位。

## 相关文档

- [企业微信接入指南](../../docs/channels/wecom.md)
- [API 与消息信道（含企业微信说明）](../../docs/channels/api-and-channels.md)
- [运行时插件系统](../../docs/development/plugins.md)

## 验证命令

```bash
pnpm test plugins/channel-wecom/
```
