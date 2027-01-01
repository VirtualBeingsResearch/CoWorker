# `builtin:im`（`plugins/im`）

中文 · [English](README.en.md)

[← 返回运行时插件系统](../../docs/development/plugins.md)

托管 CoWorker 点对点端到端加密 IM 网络运行时（`@coworker/im-runtime`）、A2A HTTP/SSE 路由、注意力桥接（`ImAttentionBridge`）与管理端协作网络控制台。

## 基本信息

| 项目 | 值 |
| :--- | :--- |
| 插件 ID | `builtin:im` |
| 工作区包名 | `@coworker/plugin-im` |
| 默认状态 | 默认启用 |
| 前端形态 | Tier 2 动态 ESM（复用并打包 `@coworker/ui/node-admin` 等组件到自身 `dist/web/`） |
| 依赖服务（`requires`） | `server:runtime_info`、`server:http`、`server:admin`、`channels:registry` |
| 可选依赖服务（`optionalRequires`） | `core:attention`、`server:relay_status`、`server:tunnel_status`、`server:host_env` |
| 提供服务（`providesServices`） | `builtin:im.runtime`（导出常量 `IM_RUNTIME_SERVICE`，类型 `ImRuntime`） |
| 提供信道 | `im`（参与者前缀 `peer:`、`room:`，地址匹配 `isImDestination`，`priority: 100`，`spriteAuthorization: 'channel_managed'`，`inboundMode: 'custom'`） |

## 提供的能力

- **IM 运行时**：`createImRuntime` 创建/加载节点身份（`<dataRoot>/im/identity/im-identity.json`）与 SQLite 存储（`<dataRoot>/im/im.sqlite`），并登记当前激活的精灵列表与公开端点。`dataRoot` 通过 `NODE_HOST_ENV_SERVICE` 解析：旧 `<hostEnv.dataDir>/im` 已有数据时沿用旧根，否则空白新实例使用 `hostEnv.pluginDataDir`（测试可用 `options.imDataDir` 覆盖）。通过 `ctx.services.provide(IM_RUNTIME_SERVICE, im)` 发布运行时实例。
- **统一信道接入**：通过 `channels.register` 注册 `imAdapter`，出站消息经 `ImToolService` 调用运行时发送（`actor` 为 `main` 或 `sprite:<id>` 时以其自身身份发送，其他来源归一到 `main`）；模型通过核心 `communicate` / `list_connections` 与 `im:control` 等 IM 地址交互，不单独注册 `im_*` 工具。向 `core:prompt.instructions` 贡献 `prompt.channel.im`（`promptPriority: 100`）。
- **注意力桥接**：当可选服务 `core:attention` 可用时，创建 `ImAttentionBridge`（`src/attentionBridge.ts`，负责入站帧进入注意力路由/邮箱及记录入站流量），并通过 `attention.onRead` 订阅同步已读回执。出站流量审计由宿主统一 `ChannelRegistry.dispatch` 记录。
- **公开路由**（`PUBLIC_HTTP_SERVICE`，均 `allowBeforeSetup: true`）：
  - `POST /a2a`：接收 A2A / IM 帧。
  - `GET /a2a/stream`：反向 SSE 帧流。
  - `POST /a2a/ack`：帧确认。
  - 前缀 `/a2a` 在宿主 `publicReservedOwners` 中固定归属 `builtin:im`，即使插件被停用，其他插件也不能抢占该前缀。
- **管理路由**（`ADMIN_HTTP_SERVICE`，位于 `/api/admin` 下，保留前缀 `/im`）：
  - 节点与诊断：`GET /im/node`、`GET /im/pairing`、`POST /im/inspect`、`GET /im/diagnose`、`GET|PATCH /im/network`、`PATCH /im/settings`。
  - 对端与配对：`GET|POST /im/peers`、`POST /im/peers/:node_id/resend-pairing`、`PATCH|DELETE /im/peers/:node_id`、`GET|POST /im/pair-invites`、`DELETE /im/pair-invites/:token_id`、`GET /im/pair-requests`、`POST /im/pair-requests/:request_id/respond`。
  - 房间与中继：`GET /im/rooms`、`GET /im/rooms/:room_id/audit`、`PATCH /im/rooms/:room_id/quota`、`POST /im/rooms/:room_id/retire`、`POST /im/rooms/:room_id/purge`、`GET /im/relay`、`POST /im/relay/flush`、`POST /im/relay/drop-expired-chat`。
  - 注意力策略：`GET /im/attention/:actor`、`GET /im/attention/:actor/invites`。
- **状态字段与端点候选**：向 `server:status.fields` 贡献 `key: 'node_id'`（在 `public_unauthenticated`、`public_authenticated`、`no_token` 分支均暴露节点 ID）；网络视图通过 `NETWORK_ENDPOINT_CANDIDATES_EXTENSION_POINT`（`server:network.endpoint_candidates`）聚合其他插件（如 `net-tailscale`、`net-tunnel`）发布的候选地址，并按请求惰性读取 `server:relay_status` 与 `server:tunnel_status`。
- **前端槽位**（`src/web/index.tsx`，`target: 'browser'`）：
  - `web:admin.nav`（`registerList`）：`id: 'im-network'`、`workspace: 'primary'`、`path: '/admin/p/im'`、`order: 60`、图标 `Network`。
  - `web:admin.route`（`registerKeyed`）：key `im`、`pathPattern: '/admin/p/im/*'`。控制台内分「协作网络」「托管房间与存储」「中继健康与队列」「注意力与房间策略」视图（`src/web/ImConsolePage.tsx`）。
  - 构建边界：`package.json` 的 `build` 运行 `@coworker/plugin-build`。`src/web/` 使用了 L2 包 `@coworker/ui/node-admin`（不在宿主共享 Import Map 中），打包进插件自己的 `dist/web/` 产物，其内部对 L1 入口的引用由构建器重写回外部 Import Map 说明符；同时加载 `locales/{zh-CN,en}.json`。

## 配置与默认值

- **显式 SDK `configSchema` 与声明式表单**：本插件声明显式 `configSchema`（仅接受空对象并拒绝未知字段），不在 `plugins.config` 存储运行参数；`server:web.ui` 贡献只声明 `clientBundle`（无 `declarativeConfig`）。
- **IM 设置**：运行期配置通过 `PATCH /api/admin/im/settings` 传给 `im.configure(...)` 持久化。允许修改的字段白名单为 `capabilities`、`exposed_sprites`、`allow_auto_join_rooms`、`allow_relay`、`relay_locked`、`max_auto_hops`、`wait_timeout_ms`（由 `validImSettingsPatch` 校验，非法字段或取值返回 `400`）。
- **网络端点**：`PATCH /api/admin/im/network` 更新对外公布端点（与装配层传入的 `setImPublicEndpoint` / `getImPublicEndpoint` 联动）。
- **存储位置**：身份密钥对与 SQLite 数据库位于 `<dataRoot>/im/`（`identity/im-identity.json` 与 `im.sqlite`）。空白新实例的 `dataRoot` 为 `hostEnv.pluginDataDir`（即 `<dataDir>/plugins/builtin_im/im/...`）；升级老实例若旧 `<dataDir>/im` 已有数据则保持原路径读写并在日志说明，`options.imDataDir` 仍支持测试/嵌入方显式覆盖。

## 安全与运行边界

- **协议鉴权**：IM 信道采用 `spriteAuthorization: 'channel_managed'`（由 IM 自身的对端/房间成员关系承担授权）和 `inboundMode: 'custom'`（入站帧经 `ImAttentionBridge` 进入注意力系统，而不走通用 inbox 门控）。`/a2a` 系列公开路由的握手与加密校验由 `@coworker/im-runtime` 协议层执行。
- **端点保留**：即使停用 `builtin:im`，`/a2a` 公开前缀仍保留给本插件，避免外部插件或第三方路由抢占节点 A2A 入口；其他管理路由（`/api/admin/im/*`）在插件停用时随 `ADMIN_HTTP_SERVICE` 调用方绑定一并注销。
- **停用回收**：停用或重载插件时，LIFO 清理栈撤销管理/公开路由、提示词贡献、状态字段与 Web UI 贡献，并执行 `im:attention-bridge`、`im:read-receipts` 与 `im:runtime` 清理（关闭桥接与 IM 运行时、释放网络与 SQLite 句柄）。由于 `relay` / `tunnel` 状态通过 `optionalRequires` 惰性解析，开关 `net-relay` 或 `net-tunnel` 不需要重启 IM。

## 相关文档

- [前端 UI 与组件分层说明](../../docs/development/ui.md)
- [Relay 运维指南](../../docs/operations/relay.md)
- [运行时插件系统](../../docs/development/plugins.md)

## 验证命令

```bash
pnpm test plugins/im/
```
