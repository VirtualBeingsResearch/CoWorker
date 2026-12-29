# CoWorker 运行时插件系统

中文 · [English](plugins.en.md)

[← 返回开发与协作](README.md)

CoWorker 服务端采用 **「四层业务自治架构」**，以原生 `cordis@4.0.0-rc.16` 为底层运行时、以零依赖无业务的 `@coworker/plugin-sdk`（API v2）为契约边界，将业务能力的定义权与资源管理交还给各领域模块。

## 四层架构

> **最高原则**：新增、修改或删除任何业务能力，都不需要修改 `@coworker/plugin-sdk` 或 `@coworker/plugin-host`。

1. **第一层 · Cordis Runtime（`cordis@4.0.0-rc.16`）**
   - 仅由 `packages/plugin-host` 精确锁定并封装；全仓其他包及所有 `.d.ts` 公开声明零 Cordis 依赖与泄漏。
   - 原生承担组件 `Fiber` 实例生命周期、服务能力硬依赖（`inject`）、作用域隔离（`isolate`）、异步配置校验与并发 supersede（`fiber.update` + Standard Schema）、在途任务排空与取消（`fiber.task` / `fiber.signal`）及依赖逆序整体停机（`root.fiber.dispose`）。
2. **第二层 · CoWorker Plugin SDK / Host（`@coworker/plugin-sdk` + `@coworker/plugin-host`）**
   - **`@coworker/plugin-sdk`**（`dependencies: {}`、`PLUGIN_API_VERSION = 2`，不兼容 v1，运行时无关/零 `node:*`）：仅提供通用身份、日志、服务（`provide` / `provideBound` / `inject`）、声明式扩展点（`extensionPoints`）、强类型事件（`events`）、嵌套子插件（`plugins.mount`）、配置（`config`）、串行 LIFO 副作用（`effect`）、托管任务（`task`）、隔离作用域（`createScope`）、可选运行时目标声明（`manifest.target?: 'node' | 'browser' | 'isomorphic'`）与空扩展缝 `BusinessContextExtensions`（不包含 Node 文件系统路径）。
   - **`@coworker/plugin-host`**：以纯同构内核（`coreHost.ts`，零 `node:*`、零 `@coworker/logging`）为基础，对外提供 `./node`（根入口 `.` 默认重导出，接入 `@coworker/logging` 与 `loadExternalPlugins`，默认宿主 `target: 'node'`）与 `./browser`（零 Node 依赖，默认宿主 `target: 'browser'`，轻量控制台日志适配）双入口；承担 Manifest 校验、API v2 与 `manifest.target` 错配强拒载（含嵌套子插件挂载）、外置白名单加载失败诊断、`critical` 基础提供者禁停保护、`plugins.disabled` / `plugins.enabled` 启停意愿持久化、敏感配置路径脱敏快照、有界启动与卸载超时诊断、通用 `ExtensionPointBus`（优先级/归属/稳定 key 排序、校验归责与悬空告警）及 `PluginEventBus`。
3. **第三层 · 业务能力提供者（各自归属所属包，`critical: true`）**
   - **`@coworker/core`**（`createCoreProvider` → `builtin:core-provider`）：定义 `core:prompt.instructions`（强制稳定 `key`），提供调用方绑定的 `core:tools`（含实时同步 `ToolRegistry.scoped()` 与三域 `ToolScopeRegistry`）、`core:communicate`、`core:attention` 及可选快捷入口 `ctx.tools` / `ctx.communicate` / `ctx.attention`。
   - **`@coworker/channels`**（`createChannelProvider` → `builtin:channels-provider`）：提供调用方绑定的 `channels:registry`（热启用时等待 `startOne` 并在失败时回滚）及可选快捷入口 `ctx.channels`。
   - **`@coworker/i18n`**（`createI18nProvider` → `builtin:i18n-provider`）：提供调用方绑定的 `i18n:registry` 及可选快捷入口 `ctx.i18n`。
   - **`@coworker/server` + `@coworker/server-contracts`**（`createServerProvider` → `builtin:server-provider`）：契约发布在无实现依赖的 `@coworker/server-contracts`；定义 `server:status.fields`、`server:network.endpoint_candidates`、`server:runtime.diagnostics`，提供调用方绑定的 `server:http`、`server:admin`、`server:upgrades`（支持按所有者交接保留前缀 `reservedOwners`）、`server:host_env`（`NODE_HOST_ENV_SERVICE`，提供全局 `dataDir`、按插件 ID 隔离消毒的 `pluginDataDir` 与 `workspaceRoot`）、`server:runtime_info` 及可选快捷入口 `ctx.http` / `ctx.admin` / `ctx.upgrades` / `ctx.hostEnv` / `ctx.serverInfo`。
4. **第四层 · 业务插件（与第三层同机制装配）**
   - 消费第三层契约与 SDK 令牌，注册型操作通过 `provideBound` 自动归属调用插件并在停用/重载时自动撤销；所有业务快捷属性均为可选（`?:`），可与 `ctx.services.require(...)` 互换使用。

## 首批内置业务插件

| 插件 ID                         | 源码位置                        | 职责                                                                                                                                                                                                     |
| :------------------------------ | :------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `builtin:im`                    | `plugins/im`                    | 托管 `ImRuntime`、`ImProtoAttentionBridge`、`ImToolService`、`/a2a*` 协议路由与 `/api/admin/im/*` 管理路由；向 `core:prompt.instructions` 贡献稳定 key 的 IM 提示词指令，并向外提供 `builtin:im.runtime` |
| `builtin:channel-weixin`        | `plugins/channel-weixin`        | 托管 `WeixinChannelManager`、通过 `channels:registry` 注册渠道与管理快照，支持运行时热启停；`weixin.*` 顶层配置键经装配层桥接到插件 SDK v2 配置                                                          |
| `builtin:channel-telegram`      | `plugins/channel-telegram`      | 托管 `TelegramChannelManager`（grammy 随本插件安装），`telegram.*` 顶层配置段桥接到插件 SDK v2 配置                                                                                                      |
| `builtin:channel-wecom`         | `plugins/channel-wecom`         | 托管 `WeComChannelManager`（`ws` 适配随本插件安装），`wecom.*` 顶层配置段（含旧版扁平键折叠）桥接到插件 SDK v2 配置                                                                                      |
| `builtin:channel-openai-compat` | `plugins/channel-openai-compat` | 拥有 `/v1/*` 保留前缀（装配层授予 `reservedOwners`）与 `call_client_tool` 三域作用域工具；`api.compat_timeout_seconds` 与 `api.compat_tool_result_fold_chars` 热更新经插件配置桥接 |
| `builtin:net-relay`             | `plugins/net-relay`             | 拥有出站 E2EE Relay 会话与 `/api/admin/relay*` 管理路由，提供 `server:relay_status` 只读快照并贡献 `server:runtime.diagnostics` 运行时诊断                                                  |
| `builtin:net-tunnel`            | `plugins/net-tunnel`            | 拥有 `cloudflared` 监督器与 `/api/admin/tunnel*` 管理路由（含端点 QR），提供 `server:tunnel_status` 只读快照，并贡献 `server:network.endpoint_candidates` 与 `server:runtime.diagnostics` |
| `builtin:net-tailscale`         | `plugins/net-tailscale`         | 周期探测 Tailscale HTTPS 端点并经 `server:network.endpoint_candidates` 扩展点发布候选                                                                                                                    |
| `builtin:tool-browser`          | `plugins/tool-browser`          | 托管共享 `BrowserSessionStore` 与全部 `browser_*` 工具；Playwright（可选依赖）随本插件安装，停用即从所有域撤下工具并关闭全部会话                                                                         |
| `builtin:tool-code-exec`        | `plugins/tool-code-exec`        | 托管 `CodeJobRunner` 与 `execute_code` / `get_code_result` / `kill_code_job`；按 `main` / `sprite` / `bubble` 三域各建独立作业运行器，停用即停掉全部在跑作业                                             |
| `builtin:tool-web-search`       | `plugins/tool-web-search`       | 托管 `search_web` / `fetch_url`（Readability + linkedom + Turndown 随本插件安装），读取实时 `web_search` 配置段；停用即从所有域撤下工具                                                                  |

_(注：自 Phase 4 起重型/高权限工具插件已迁入顶层 `plugins/<slug>` 独立工作区包，`@coworker/core` 不再依赖 `playwright`、`linkedom`、`@mozilla/readability` 与 `turndown`；全部消息信道（微信、Telegram、企业微信、OpenAI 兼容端点）、IM 与网络层（Relay、Tunnel、Tailscale）均已迁出至顶层 `plugins/*` 包，`@coworker/channels` 仅保留 `shared/*` 与 `desktop/*` 并卸掉 `grammy`，`@coworker/core` 不再依赖 `@virtualbeings/im-proto` 与 `@coworker/im-runtime`。)_

## 三域工具作用域与重型工具插件

- **`TOOL_SERVICE.registerScopedFactory(factory)`**（由 `@coworker/core` 的 `ToolScopeRegistry` 支持）：插件按 `main` / `sprite` / `bubble` 三域注册工具工厂；任一域开启作用域（主线、每个精灵、每个气泡）时工厂即时产出工具并挂到该域注册表（同名覆盖继承工具且保持 schema 槽位顺序），域关闭或插件停用**任一端先发生**都会幂等回收同一份资源（关闭作业、关闭浏览器会话）。
- **作用域上下文**：`ToolScopeContext` 携带 `workspaceRoot`、`dataDir`、`inbox`（长时工具回执）、`imageMaxDimension`、`codeHardTimeoutMs`、`pythonCwd`（worktree 气泡的 Python 解释器仍从主工程解析）与 `codeJobDone` 回调。
- **`code_job_done` 通用契约**：`@coworker/core` 只暴露结构化的 `CodeJobEventSource` / `CodeJobEventHub`（`triggers/codeJobEvents.ts`）；代码执行插件把各自作用域的完成事件发布进所属运行时的 hub，`AgentRuntime` 与 `LifecycleTriggerSource` 零依赖具体运行器类型。纯进程原语（`spawnShell` / `killProcessTree` / `UTF8_ENV`）保留在 `@coworker/core` 的 `runtime/processExec.ts`，供代码执行插件与 `CommandProbeTriggerSource` 共享同一编码与进程行为。
- **Web Hub 绑定**：`web_search` 设置面板与侧边导航项绑定 `pluginId: 'builtin:tool-web-search'`，插件停用时面板自动降级并隐藏入口；三个工具插件均为可停用的业务插件（非 `critical`），启停入口在「设置 → 插件扩展 → 插件管理」。

## 依赖声明与 API v2 约定

- **`manifest.requires` 表达服务能力令牌 ID**（例如 `core:tools`、`server:http`、`channels:registry`），不再使用插件 ID；同一插件不得同时 `requires` 与 `providesServices` 同一服务。
- **不提供 v1 兼容层**：`apiVersion !== 2` 的插件会在 `apply()` 执行前明确拒载并标记 `rejected`。
- **`manifest.target` 运行时目标校验**：可选字段 `'node' | 'browser' | 'isomorphic'`（缺省视作同构）。当插件声明了与宿主目标（`node` / `browser`）冲突的具体运行时，宿主会在 `apply()` 前拒载并标记 `rejected`（错误码 `target_mismatch`，且阻止后续 `enable()` / `reload()` / `updateConfig()`；`critical: true` 或嵌套子插件挂载不匹配时立即抛错）。
- **`core:prompt.instructions`**：由 `@coworker/core` 定义并启用 `requireKey: true`，贡献者必须提供非空稳定 `key`，排序严格按 `options.priority` 降序 → `pluginId` 升序 → `key` 码点升序，保护主线与精灵的 Prompt Cache 前缀。

## 管理 API 与 Web 控制台

管理员接口（均受 `Authorization: Bearer <ADMIN__TOKEN>` 保护）：

- `GET /api/admin/plugins`：返回所有已注册插件与加载失败的外部白名单条目快照（配置字段按 `secretConfigPaths` 脱敏），包含状态（含 `failed` / `rejected`）、归属树、作用域、`cascadeDependents`、清理超时与残留任务诊断；
- `POST /api/admin/plugins/:id/enable`：启用插件并唤醒等待依赖的下游；若插件为 `defaultEnabled: false`，其启用意愿持久化到 `plugins.enabled`；
- `POST /api/admin/plugins/:id/disable`：逆序停用下游与嵌套子插件并持久化 `plugins.disabled`；尝试停用 `critical: true` 核心提供者返回 `409 Conflict`；
- `POST /api/admin/plugins/:id/reload`：热重载插件并在重启失败后安全回退到上次成功提交的配置；
- `PATCH /api/admin/config`：支持按插件路由 `plugins.config.<id>` 热更新并返回 `plugin_results`（校验失败返回 `422` 且不覆盖磁盘配置），持久化后广播脱敏的 `server:admin.config_patched`。

在 Web 搭档中枢中，插件管理位于 **设置 → 插件扩展 → 插件管理**（`?section=plugins`），将「运行时插件列表」与「核心能力提供者（受保护不可停用）」清晰分区展示，并实时联动导航项、命令面板与设置 Tab 显隐。

## 选型与回退（Phase 0 记录）

在 Node 24 / TypeScript 6 环境下对 `@cordisjs/core@3.18.1` 与 `cordis@4.0.0-rc.16` 评估后，选定 **`cordis@4.0.0-rc.16`** 并精确锁版封装在 `@coworker/plugin-host` 内部；`@coworker/plugin-sdk` 保持 `dependencies: {}` 且不泄漏任何 Cordis 类型：

- **原生与适配层职责划分**：
  - **Cordis 4 原生承担**：组件 `Fiber` 生命周期、服务能力硬依赖（`inject`）、`isolate()` 作用域隔离、Standard Schema 异步校验与并发 supersede（`fiber.update`）、托管任务与取消信号（`fiber.task` / `fiber.signal`）、逆序停机（`root.fiber.dispose`）。
  - **`@coworker/plugin-host` 适配层补齐**：串行 LIFO 异步清理栈（补偿 Cordis 4 并发执行兄弟 effect）、执行期 `execAlive` 令牌（阻断超时或重启后的迟到注册）、有界启动/卸载超时与残留任务诊断、调用方绑定服务包装（`provideBound` + `BusinessContextExtensions` 快捷入口防冲突）、无 `onUpdate` 处理器时的配置自动重启，以及通用 `ExtensionPointBus` / `PluginEventBus`。
- **预发布风险与回退边界**：显式接受 `4.0.0-rc.16` 的预发布风险并通过精确锁版 + `packages/plugin-host/test/pluginHost.test.ts` 行为套件回归兜底。回退仅涉及替换 `packages/plugin-host` 内部适配器实现与锁文件依赖（将 `packages/plugin-host/package.json` 中的 `cordis@4.0.0-rc.16` 换回 `@cordisjs/core@3.18.1` 并重生成 `pnpm-lock.yaml`），不改变任何插件 ID、用户数据目录、配置键或 11 个业务插件代码。
- **架构与同构守卫**：`packages/plugin-host/test/architectureBoundaries.test.ts` 持续验证 SDK 零依赖、全仓源码与 `.d.ts` 产物无 Cordis 泄漏、非装配文件不导入具体插件、工作区无循环依赖及业务自治金丝雀校验；`packages/plugin-host/test/browserHost.test.ts` 持续验证 `@coworker/plugin-host/browser` 通过 esbuild `platform: 'browser'` 零 `node:*` 打包与 `manifest.target` 拒载语义。

## 从 SDK v1 迁移（v1 → v2）

v1 插件清单与 v2 不兼容，宿主会在 `apply()` 执行前拒载 `apiVersion !== 2` 的插件（`state: 'rejected'`）。迁移要点：

1. **升级 `manifest.apiVersion: 2`**，并将 `requires` / `optionalRequires` 全部改写为**服务能力令牌 ID**（如 `core:tools`、`server:http`、`channels:registry`、`server:tunnel_status`），不再引用插件 ID；
2. **移除旧 `ctx.core` / `ctx.core.attention`、SDK 路径字段与内置业务适配器**（`ctx.dataDir`、`ctx.workspaceRoot`、`PluginCoreServices`、`PluginToolAdapter`、`PluginChannelAdapter`、`PluginCommunicateAdapter`、`PluginI18nAdapter`），改为从各自领域契约包导入令牌（`TOOL_SERVICE`、`CHANNEL_SERVICE`、`COMMUNICATE_SERVICE`、`ATTENTION_SERVICE`、`PUBLIC_HTTP_SERVICE`、`ADMIN_HTTP_SERVICE`、`NODE_HOST_ENV_SERVICE`、`I18N_SERVICE`）并通过 `ctx.services.require/optional/inject` 或可选快捷属性（如 `ctx.hostEnv`）访问；
3. **移除旧 IM 服务令牌**（`IM_TOOLS_SERVICE`、`IM_BRIDGE_SERVICE`），IM 对外统一通过 `builtin:im.runtime`（`IM_RUNTIME_SERVICE`）、`COMMUNICATE_SERVICE` 目的地注册与 `ATTENTION_SERVICE.onRead` 绑定；
4. **副作用与注册归属调用方**：通过 `provideBound` 或 `ctx.effect(() => dispose, label)` 登记，使路由、工具、信道与监听随调用插件停用自动按 LIFO 撤销；
5. **配置与扩展点**：将配置校验以 `configSchema` 挂在 `CoworkerPlugin` 对象上并配合 `ctx.config.get()/onUpdate`（`manifest.secretConfigPaths` 支持 `bots.*.field` 通配脱敏）；旧 `prompt.instructions` 扩展点已重命名为 `core:prompt.instructions` 且强制携带稳定 `key`；
6. **测试装配隔离**：需要替身的测试在测试装配层（`CoworkerPluginHost` / `ServerPluginDispatchers` 选项）注入，不在生产路由或业务插件中保留 fallback。

## 模型可见改动说明

- **`core:prompt.instructions` 确定性拼装**：主线与精灵的 `[CHANNELS]` 段落按 `priority` 降序 → `pluginId` 升序 → `key` 码点升序稳定输出，插件乱序启停或重载后不破坏 Prompt Cache 前缀。
- **动态工具集可见性**：`browser_*`、`execute_code`/`get_code_result`/`kill_code_job`、`search_web`/`fetch_url`、`call_client_tool` 与 IM 工具随对应插件启停在主线、精灵与泡泡作用域实时增删；停用插件不会移除纯进程原语，也不会破坏 `CommandProbeTriggerSource`。
- **泡泡客户端工具停用提示**：当泡泡运行期间 `builtin:channel-openai-compat` 被停用导致继承的 `call_client_tool` 不可用时，模型会收到双语提示 `bubble.client_tool_unavailable`（`packages/i18n/catalogs/{zh-CN,en}/runtime.toml`）。

## 外部本地插件安全边界

外部本地插件与 CoWorker 运行在**同一 Node.js 进程**内，具备同等进程权限，因此**默认关闭**且要求双重显式开启：

1. 显式设置环境变量 `COWORKER_ALLOW_EXTERNAL_PLUGINS=1`（或配置 `PLUGINS__ALLOW_EXTERNAL=true`）；
2. 在 `PLUGINS__EXTERNAL` 或 `admin_config.json` 的 `plugins.external` 数组中显式列出本地绝对路径或已安装包名（**拒绝相对路径、通配符和目录自动扫描**）。

外部插件必须声明 `apiVersion: 2`、`trustTier: 'local'`，且禁止使用保留前缀 `builtin:`；加载或校验失败的条目会在 `/api/admin/plugins` 中以 `rejected` 状态可见。

## 验证命令

```bash
pnpm test packages/plugin-host/test packages/core/test/toolRegistry.test.ts packages/server/test/pluginDispatchers.test.ts packages/server/test/pluginAdminRoutes.test.ts packages/server/test/builtinPlugins.test.ts packages/server/test/toolPlugins.test.ts packages/server/test/adminRoutesContract.test.ts plugins/
pnpm run build:clean
pnpm run verify:ci
pnpm run server:check
```

[← 返回开发与协作](README.md)
