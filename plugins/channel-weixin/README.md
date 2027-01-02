# `builtin:channel-weixin`（`plugins/channel-weixin`）

中文 · [English](README.en.md)

[← 返回运行时插件系统](../../docs/development/plugins.md)

托管微信 Claw（iLink）长轮询信道适配器，提供扫码登录配对、连接管理与独立的配对管理路由。

## 基本信息

| 项目 | 值 |
| :--- | :--- |
| 插件 ID | `builtin:channel-weixin` |
| 工作区包名 | `@coworker/plugin-channel-weixin` |
| 默认状态 | 默认启用（插件本身默认启用，信道内 `enabled` 控制是否激活连接） |
| 前端形态 | Tier 2 动态 ESM（`src/web/` + `locales/{zh-CN,en}.json`）+ Node 侧 `channelMeta` |
| 依赖服务（`requires`） | `channels:registry`、`server:admin` |
| 运行时依赖 | `qrcode`（在 `src/weixin/weixinMedia.ts` 中把配对二维码渲染为 PNG buffer） |
| 提供信道 | `weixin`（参与者前缀 `weixin:`，控制参与者 `weixin:control`，`requiresKnownParticipant: true`，`defaultHandoffTransparency: true`） |

## 提供的能力

- **信道管理器**：`WeixinChannelManager` 连接微信 iLink 服务（默认基础地址 `https://ilinkai.weixin.qq.com`，CDN 地址 `https://novac2c.cdn.weixin.qq.com/c2c`），按账号执行 `getupdates` 长轮询、发送 `sendmessage`、通过 CDN 上传/下载加密媒体，并维护心跳健康状态。
- **管理路由**（挂在 `ADMIN_HTTP_SERVICE` 的 `/api/admin` 下，前缀 `/channels/weixin` 在宿主 `adminReservedOwners` 中保留给本插件）：
  - `GET /api/admin/channels/weixin/management`：返回连接列表、当前配对会话与运行状态快照。
  - `POST /api/admin/channels/weixin/management/:command`：执行管理命令（前端面板使用 `start_pairing`、`verify_pairing`、`update_connection`、`remove_connection`），成功与失败均写入审计（事件名 `channel.weixin.<command>`），失败返回 `400`。
- **控制参与者与工具**：不注册独立工具；模型通过核心 `communicate`（目标为 `weixin:control` 且携带控制 `extra.action`，如 `connect`、`status`、`verify`、`remove`）执行配对/连接控制操作。信道向 `core:prompt.instructions` 贡献 `prompt.channel.weixin`。
- **前端槽位**（浏览器端 manifest `target: 'browser'`，`requires: ['web:i18n', 'web:slots']`）：
  - `web:admin.channels.item`（key `weixin`，`channelId: 'weixin'`，`order: 20`，`priority: -20`）：挂载微信连接管理面板、二维码展示与摘要卡。
  - `web:admin.bootstrap.step`（key `weixin`，`order: 20`，`priority: -20`）：首次设置向导步骤。

## 配置与默认值

插件运行时配置经 `weixinConfigSchema` 校验：

| 插件配置键 | 顶层持久化键（`weixin.*`） | 默认值 | 合法范围 / 说明 |
| :--- | :--- | :--- | :--- |
| `enabled` | `enabled` | `true` | 布尔值；是否启用信道账号轮询 |
| `maxDownloadMb` | `max_download_mb` | `200` | ≥ 1 的有限数；单文件下载上限（MB） |
| `maxUploadMb` | `max_upload_mb` | `200` | ≥ 1 的有限数；单文件上传上限（MB） |
| `uploadTimeoutSeconds` | `upload_timeout_seconds` | `300` | ≥ 1 的有限数；上传超时（秒） |

- **桥接与持久化**：`weixinConfigFromSection` 将顶层 `weixin` 段的 snake_case 键映射为 camelCase 插件配置。启动时 `packages/server/src/cli.ts` 以 `weixinEnvRuntimeConfig()`（定义在插件 `src/config.ts`）与 `weixin` 段生成种子，再叠加 `plugins.config['builtin:channel-weixin']`（显式字段优先）；运行期 `PATCH /api/admin/config` 修改 `weixin` 段经插件 `src/legacyBridge.ts` 导出的 `createWeixinLegacyBridge()`（由服务端 `channelConfigBridges.ts` 纯聚合）推送 `pluginHost.updateConfig`。
- **环境变量**：`WEIXIN__ENABLED`（默认 `true`）、`WEIXIN__MAX_DOWNLOAD_MB`（默认 `200`，1–10000）、`WEIXIN__MAX_UPLOAD_MB`（默认 `200`，1–10000）、`WEIXIN__UPLOAD_TIMEOUT_SECONDS`（默认 `300`，1–3600）。
- **热更新**：`ctx.config.onUpdate` 调用 `manager.reconfigure(next)` 就地更新开关与传输上限，不重启插件 Fiber。配对与连接管理操作走上述 `/management/:command` 路由，不依赖配置热重载。

## 安全与运行边界

- **凭据与状态存储**：连接令牌与账号状态通过 `NODE_HOST_ENV_SERVICE` 解析，空白新实例写入 `<pluginDataDir>/memory`，附件写入 `<pluginDataDir>/attachments`；升级老实例仅当旧 `<dataDir>/memory` 已存在 `weixin_connections.json` / `weixin_state.json` 时沿用原路径并在日志说明（共享 `<dataDir>/attachments` 不作为老实例判据）。配对二维码图片以 `weixin-pairing-` 前缀保存在状态文件旁；`workspaceRoot` 默认取 `hostEnv.workspaceRoot`，测试可用 `options.dataDir` 显式覆盖。管理路由位于 `/api/admin` Bearer 鉴权与 `/channels/weixin` 保留前缀保护之下。
- **轮询与取消清理**：长轮询循环绑定在信道运行上下文的 `AbortSignal` 上（`context.signal`），各账号轮询、配对任务与上传跟踪器受各自 `AbortController` 管理。`channels.register` 的调用方绑定 `ctx.effect` 在插件停用或重载时撤销信道注册并触发 `manager.stop()`：取消配对会话、中止所有账号轮询 `AbortController`、取消上传跟踪器并等待在途轮询与配对 Promise 收尾；重新启用时创建全新连接状态。

## 相关文档

- [微信 Claw 接入指南](../../docs/channels/weixin-claw.md)
- [API 与消息信道](../../docs/channels/api-and-channels.md)
- [运行时插件系统](../../docs/development/plugins.md)

## 验证命令

```bash
pnpm test plugins/channel-weixin/
```
