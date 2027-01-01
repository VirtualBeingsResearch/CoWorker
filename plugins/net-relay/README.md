# `builtin:net-relay`（`plugins/net-relay`）

中文 · [English](README.en.md)

[← 返回运行时插件系统](../../docs/development/plugins.md)

托管出站端到端加密 Relay 客户端会话，把远程 HTTP 请求经加密隧道转发到本机白名单路由，并提供 `/api/admin/relay*` 管理接口与独立管理面板。

## 基本信息

| 项目 | 值 |
| :--- | :--- |
| 插件 ID | `builtin:net-relay` |
| 工作区包名 | `@coworker/plugin-net-relay` |
| 默认状态 | 默认启用（会话是否连接由配置 `relay.enabled` 决定，默认 `false`） |
| 前端形态 | Tier 2 动态 ESM（`src/web/` + `locales/{zh-CN,en}.json`） |
| 依赖服务（`requires`） | `server:admin` |
| 提供服务（`providesServices`） | `server:relay_status`（`RELAY_STATUS_SERVICE`）、`builtin:net-relay.client`（`RELAY_CLIENT_SERVICE`，`RelayClient` 实例） |
| 运行时依赖 | `ws`（出站 WebSocket 连接） |

## 提供的能力

- **出站 Relay 会话**：`RelayClient`（`src/relay/client.ts`）向配置的 Relay 服务建立出站 `ws` 连接。会话在 WebSocket 之上为每个请求建立端到端 TLS 通道（`RelayTlsSession` / `tls.TLSSocket`），使用实例密钥对与 Relay 公钥完成握手校验，线协议与加密工具分别位于 `src/relay/protocol.ts` 和 `src/relay/crypto.ts`（重导出 `@coworker/im-runtime/relay/crypto`）。公网访问入口形如 `<relay_url>/i/<instance_id>`。
- **管理路由**（`ADMIN_HTTP_SERVICE`，挂在 `/api/admin` 下，保留前缀 `/relay`）：

| 方法与路径 | 说明 |
| :--- | :--- |
| `GET /api/admin/relay` | 返回会话快照（默认不暴露原始通信令牌） |
| `GET /api/admin/relay/token` | 返回 `communication_token`（响应带 `cache-control: no-store`，写入审计 `relay.token.read`） |
| `POST /api/admin/relay/connect` | 以 `{ relay_url, pairing_code }` 配对并登记实例；缺少参数返回 `422`，配对/连接失败返回 `502` |
| `POST /api/admin/relay/test` | 测试当前 Relay 连通性 |
| `POST /api/admin/relay/reconnect` | 触发重连，返回 `202` `{ accepted: true, ... }` |
| `POST /api/admin/relay/rotate-token` | 轮换实例通信令牌；新令牌经 `onCommunicationTokenUpdated` 提升为主通信令牌（`tokens.setPrimary(token, true)`） |
| `DELETE /api/admin/relay` | 断开连接（`relayClient.disconnect()`），返回 `204`；保留已持久化的登记凭据 |

- **扩展点贡献**：
  - `server:runtime.diagnostics`：`id: 'relay-e2ee-client'`、`category: 'relay'`，输出 `relayClient.snapshot(false)`（用于 `/api/debug/tasks`）。
  - `server:web.ui`（key `settings`）：声明 `clientBundle`（`resolvePluginWebBundle`）。
- **前端槽位**（`src/web/index.tsx`，`target: 'browser'`）：
  - `web:admin.settings.panel`（`registerKeyed`，key `relay`）：`group: 'relay'`、`settingsGroup: 'network'`、`order: 10`、`priority: -10`。
  - `web:admin.route`（`registerKeyed`，key `net-relay`）：`pathPattern: '/admin/p/net-relay/*'`。

## 配置与默认值

本插件声明 SDK v2 `configSchema`（字段与顶层 `relay.*` 同名 snake_case）与 `secretConfigPaths: ['instance_private_key']`；`src/legacyBridge.ts` 导出 `createLegacyBridge()`（含 `RELAY__*` env 折叠、顶层段映射与密钥路径），由服务端 `channelConfigBridges.ts` 纯聚合接入通用 `PluginSectionBridge` 管线。`RelayClient` 仍读取装配层传入的兼容 `RuntimeConfig.relay`（以及 `api.communicationToken` 与 `admin.configFile`），插件通过 `ctx.config.onUpdate` 将新配置同步回该结构。

| `RuntimeConfig.relay` 字段 | 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `enabled` | `RELAY__ENABLED` | `false` | 是否启用并自动连接出站 Relay 会话 |
| `url` | `RELAY__URL` | `''` | Relay 服务地址（去除末尾斜杠） |
| `instanceId` | `RELAY__INSTANCE_ID` | `''` | 已配对的实例 ID |
| `instancePrivateKey` | `RELAY__INSTANCE_PRIVATE_KEY` | `''` | 实例私钥（敏感信息，不应提交到版本库） |
| `relayPublicKey` | `RELAY__RELAY_PUBLIC_KEY` | `''` | Relay 公钥，用于握手时校验对端身份 |
| `authEpoch` | `RELAY__AUTH_EPOCH` | `0`（≥0 整数） | 认证纪元计数 |

- **持久化**：配对、断开与令牌轮换通过 `persist()` 调用 `writeAdminOverrides` 写回 `admin.configFile`（默认 `<dataDir>/admin_config.json`）中的 `relay` 段（`enabled`、`url`、`instance_id`、`instance_private_key`、`relay_public_key`、`auth_epoch`）与 `api.communication_token`，并同步更新内存 `config`。
- **生效方式**：每次插件激活（首次启动、重新启用、热重载）都会通过 `ctx.task(() => relayClient.start(), 'net-relay:start')` 启动会话；当 `relay.enabled` 为 `false` 时 `start()` 自动空转，失败只记录告警而不阻塞插件加载。修改 `relay` 连接设置需经上述管理路由或重连/重新启用插件生效。
- **热转发目标**：若装配层提供 `dispatchRequest`，每次激活都会调用 `relayClient.setDispatchRequest(options.dispatchRequest)`，把解密后的请求重新派发给本地 Hono 应用处理，保证热重启用后仍能转发。

## 安全与运行边界

- **严格路由白名单**：不是把隧道暴露给任意本机路由。`src/relay/policy.ts` 的 `relayRouteAllowed` 只放行固定方法与白名单路径：`/status`、`/messages`、`/api/communicate/register`（`GET`/`POST`）及其 `DELETE /:registration_id`、`/sse/:participant_id`、`/v1/models`、`/v1/chat/completions`、`/profile`、`/api/chat/sprites`、`/api/mailbox/unread`、`/api/attention/snapshot`、`/.well-known/agent-card.json`、`/a2a`、`/a2a/stream`、`/a2a/ack`。`/api/admin/*` 不在白名单内。
- **请求目标绑定**：`resolveRelayRequestUrl` 要求 `path` 与 `target` 的路径部分完全一致、长度不超过 16 KiB、不含 `#`，且路径参数仅允许合法字符（拒绝 `.`、`..` 与编码分隔符），本地源固定为 `http://127.0.0.1`。
- **敏感字段与凭据保护**：状态接口仅暴露 `token_configured` 等价状态与布尔连接态；只有显式的 `GET /api/admin/relay/token`（带审计与 `no-store`）才返回通信令牌。注意：从 Relay 域名进入的外部客户端访问 `/v1/*` 时，本地鉴权与访问策略仍在原应用层照常执行。
- **停用回收**：`ctx.effect(..., 'net-relay:client')` 在停用时执行 `relayClient.stop()` 关闭 WebSocket、销毁 TLS 会话并唤醒监督循环退出；所有管理路由与 `server:relay_status` 等服务均绑定在插件生命周期上，停用时一并撤回，因此远程经本 Relay 的入口会立即失效，而持久化登记信息保留供下次启用恢复。

## 相关文档

- [Relay 运维指南](../../docs/operations/relay.md)
- [Relay 协议说明](../../docs/operations/relay-protocol.md)
- [运行时插件系统](../../docs/development/plugins.md)

## 验证命令

```bash
pnpm test plugins/net-relay/
```
