# CoWorker 运行时插件系统

中文 · [English](plugins.en.md)

[← 返回开发与协作](README.md)

CoWorker 服务端通过 **「内嵌 Cordis（`@cordisjs/core`）+ 外包薄 SDK（`@coworker/plugin-sdk`）」** 架构管理外围能力，将 Agent 核心生命循环与可插拔外围模块解耦。

## 架构分层

- **稳定内核（不插件化）**：`Brain`、`AgentRuntime`、`Identity`、`MemoryEngine`、`BubbleManager`、`SpriteManager`、`SubconsciousScheduler`、`MailboxStore`、`AttentionRouter`、`ToolRegistry`、`ChannelRegistry`、`StreamHub` 与 `RuntimeConfig`。
- **`@coworker/plugin-sdk`（`packages/plugin-sdk`）**：纯契约包，**零 Cordis / Hono / Server 依赖**。定义 `PluginManifest`、`CoworkerPlugin`、`ServiceToken`、`ExtensionPointToken`、`EventToken`、`PluginHostContext` 与 `PluginStatusSnapshot`。所有内置及外部插件只依赖此 SDK。
- **`@coworker/plugin-host`（`packages/plugin-host`）**：唯一封装 `@cordisjs/core` 的宿主运行时包，提供：
  - **多层 DAG 层联与嵌套子插件**：支持按 `requires` 拓扑顺序激活、菱形依赖去重、循环依赖静态拦截、通过 `ctx.plugins.mount()` 在父作用域下挂载可独立开关的子插件，以及父级停用时的逆序级联回收。
  - **11 组对称可逆能力**：跨插件服务（支持 `global` 与仅父子树可见的 `subtree` 作用域）、声明式扩展点总线（`extensionPoints`）、嵌套子插件挂载（`plugins.mount`）、Agent 工具（`tools`）、`communicate` 目标路由（`communicate`）、消息信道及管理提供者（`channels`）、动态 HTTP 与 WebSocket Upgrade 分发（`http`）、管理员路由（`admin`，自动继承 Bearer 鉴权与审计日志）、托管定时器（`timers`）、强类型事件与 `bailAsync` 短路钩子（`events`），以及隔离配置、插件独立 i18n 命名空间（`ctx.i18n.t`）与 `ctx.effect`。
  - **故障隔离与超时停机**：非 `critical` 插件启动异常自动回滚已注册副作用并标记 `degraded`，不阻断主进程启动；每条清理回调均带超时兜底，避免阻塞热卸载或 `restart_self`。

## 首批内置插件

| 插件 ID | 源码位置 | 职责 |
| :--- | :--- | :--- |
| `builtin:im` | `packages/server/src/plugins/imPlugin.ts` | 托管 `ImRuntime`、`ImProtoAttentionBridge`、`ImToolService`、`/a2a*` 协议路由与 `/api/admin/im/*` 管理路由，向 `prompt.instructions` 贡献 IM 提示词指令，并向外提供 `IM_RUNTIME_SERVICE` 供后续协作平台等下游插件依赖 |
| `builtin:channel-weixin` | `packages/server/src/plugins/weixinPlugin.ts` | 托管 `WeixinChannelManager`、通过 `ChannelRegistry` 注册渠道与管理快照，支持运行时热启停 |

## 内置骨架扩展点

- **`PROMPT_INSTRUCTIONS_EXTENSION_POINT`（`prompt.instructions`）**：由宿主在 `CoworkerPluginHost` 初始化时定义并从 `@coworker/plugin-sdk` 导出。任何插件都可以通过 `ctx.extensionPoints.contribute(PROMPT_INSTRUCTIONS_EXTENSION_POINT, { id, priority?, resolve })` 向主线与精灵的 `[CHANNELS]` System Prompt 段落动态贡献能力说明；宿主按 `priority` 降序、`id` 升序稳定排序（保护 Prompt Cache 前缀）并隔离单插件异常，插件停用或卸载时自动摘除。

## 管理 API 与 Web 控制台

管理员接口（均受 `Authorization: Bearer <ADMIN__TOKEN>` 保护）：

- `GET /api/admin/plugins`：返回全部已注册插件的状态、归属树（`parentId` / `children`）、依赖关系与 `cascadeDependents` 级联停用预览；
- `POST /api/admin/plugins/:id/enable`：启用插件并自动唤醒等待依赖的下游插件；
- `POST /api/admin/plugins/:id/disable`：按逆序级联停用全部嵌套子插件与强依赖下游插件，持久化到 `admin_config.json` 的 `plugins.disabled`；
- `POST /api/admin/plugins/:id/reload`：热重载插件及其下游。

在 Web 搭档中枢中，插件管理位于 **设置 → 插件扩展 → 插件管理**（`?section=plugins`）。Hub 通过 `PluginRuntimeProvider` 实时同步 `/api/admin/plugins` 状态：导航项（`NAV.pluginId`）、命令面板与信道/设置面板（`SETTINGS_PANELS[group].pluginId`）在对应插件启停后会立即显隐；直接通过 URL 访问已停用插件页面时会展示引导卡片，不会发出无效的 404 接口请求。

## 外部本地插件安全边界

外部本地插件与 CoWorker 运行在**同一 Node.js 进程**内，具备同等进程权限，因此**默认关闭**且要求双重显式开启：

1. 显式设置环境变量 `COWORKER_ALLOW_EXTERNAL_PLUGINS=1`（或配置 `PLUGINS__ALLOW_EXTERNAL=true`）；
2. 在 `PLUGINS__EXTERNAL` 或 `admin_config.json` 的 `plugins.external` 数组中显式列出本地绝对路径或已安装包名（**拒绝相对路径、通配符和目录自动扫描**）。

外部插件必须声明 `trustTier: 'local'`，且禁止使用保留前缀 `builtin:`。

## 验证命令

```bash
pnpm test packages/plugin-host/test packages/server/test/pluginAdminRoutes.test.ts packages/server/test/builtinPlugins.test.ts packages/server/test/adminRoutesContract.test.ts
pnpm test packages/i18n/test/i18n.test.ts
pnpm run web:test
pnpm run verify:ci
```

[← 返回开发与协作](README.md)
