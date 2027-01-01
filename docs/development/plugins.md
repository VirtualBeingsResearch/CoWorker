# CoWorker 运行时插件系统

中文 · [English](plugins.en.md)

[← 返回开发与协作](README.md)

CoWorker 前后端统一采用 **「四层业务自治同构架构」**，以原生 `cordis@4.0.0-rc.16` 为底层运行时、以零依赖无业务的 `@coworker/plugin-sdk`（API v2）为契约边界，将业务能力的定义权、界面扩展与资源管理交还给各领域模块。13 个内置业务插件与外部本地插件（`plugins.external`）使用相同的服务端 Manifest 分发。带有浏览器扩展的插件还共享 Capability Path 静态托管、浏览器原生 ESM `import()` 与 W3C Import Map 加载链路。`apps/web` 对内置业务插件保持零静态导入、零业务 ID 硬编码。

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
   - **`@coworker/server` + `@coworker/server-contracts`**（`createServerProvider` → `builtin:server-provider`）：契约发布在无实现依赖的 `@coworker/server-contracts`；定义 `server:status.fields`、`server:network.endpoint_candidates`、`server:runtime.diagnostics` 与 **`server:web.ui`（`WEB_UI_EXTENSION_POINT`，含 `resolvePluginWebBundle()` 辅助函数）**，提供调用方绑定的 `server:http`、`server:admin`、`server:upgrades`（支持按所有者交接保留前缀 `reservedOwners`）、`server:host_env`（`NODE_HOST_ENV_SERVICE`，提供全局 `dataDir`、按插件 ID 隔离消毒的 `pluginDataDir` 与 `workspaceRoot`）、`server:runtime_info` 及可选快捷入口 `ctx.http` / `ctx.admin` / `ctx.upgrades` / `ctx.hostEnv` / `ctx.serverInfo`。
   - **`@coworker/web-contracts` + `builtin:web-provider`**（浏览器端，位于 `apps/web/src/provider/webProvider.ts`）：在公开首页 `/` 与管理中枢 `/admin` 双表面挂载同一套 `@coworker/plugin-host/browser`，定义全部前端 Service 令牌、10 个核心扩展点与 3 类运行时事件（`WEB_CONTRACTS_API_VERSION = 1`）。
4. **第四层 · 业务插件（前后端同机制装配）**
   - 消费第三层契约与 SDK 令牌，注册型操作通过 `provideBound` 自动归属调用插件并在停用/重载时自动按 LIFO 撤销；所有业务快捷属性均为可选（`?:`），可与 `ctx.services.require(...)` 互换使用。浏览器端 `plugins/*/src/web/index.tsx` 与服务端 `src/plugin.ts` 同为标准 `CoworkerPlugin`。

## 首批内置业务插件（前后端映射）

| 插件 ID | 源码位置 | 前端形态 | 职责 |
| :--- | :--- | :--- | :--- |
| `builtin:tool-browser` | `plugins/tool-browser` | **Tier 1** 声明式 | 托管共享 `BrowserSessionStore` 与全部 `browser_*` 工具；Playwright（可选依赖）随本插件安装，停用即撤下工具并关闭全部会话 |
| `builtin:tool-code-exec` | `plugins/tool-code-exec` | **Tier 1** 声明式 | 托管 `CodeJobRunner` 与 `execute_code` / `get_code_result` / `kill_code_job`；按 `main` / `sprite` / `bubble` 三域各建独立作业运行器 |
| `builtin:tool-script` | `plugins/tool-script` | **Tier 1** 声明式设置 | 托管 `tool_script`、JS/Python 桥接、配额、输出落盘和按作用域取消 |
| `builtin:net-tailscale` | `plugins/net-tailscale` | **Tier 1** 声明式 | 周期探测 Tailscale HTTPS 端点并经 `server:network.endpoint_candidates` 扩展点发布候选 |
| `builtin:channel-openai-compat` | `plugins/channel-openai-compat` | **Tier 1** 声明式 + `channelMeta` | 拥有 `/v1/*` 保留前缀与 `call_client_tool` 三域作用域工具；`api.compat_*` 配置段经插件配置桥接 |
| `builtin:tool-web-search` | `plugins/tool-web-search` | **Tier 2** 动态 ESM | 托管 `search_web` / `fetch_url`（Readability + linkedom + Turndown 随本插件安装），独立前端设置页与双语字典位于 `src/web/` 与 `locales/` |
| `builtin:channel-weixin` | `plugins/channel-weixin` | **Tier 2** 动态 ESM | 托管 `WeixinChannelManager`、扫码登录与轮询清理（接入 `ctx.effect`）；经 `ADMIN_CHANNEL_ITEM_EP` 与 `ADMIN_BOOTSTRAP_STEP_EP` 挂载 |
| `builtin:channel-telegram` | `plugins/channel-telegram` | **Tier 2** 动态 ESM | 托管 `TelegramChannelManager`（grammy 随本插件安装）与多 Bot 实例管理面板；经信道与引导槽位挂载 |
| `builtin:channel-wecom` | `plugins/channel-wecom` | **Tier 2** 动态 ESM | 托管 `WeComChannelManager`（`ws` 适配随本插件安装）与多 Bot 实例管理面板；经信道与引导槽位挂载 |
| `builtin:net-relay` | `plugins/net-relay` | **Tier 2** 动态 ESM | 拥有出站 E2EE Relay 会话与 `/api/admin/relay*` 管理路由，提供 `server:relay_status` 与独立前端管理页 |
| `builtin:net-tunnel` | `plugins/net-tunnel` | **Tier 2** 动态 ESM | 拥有 `cloudflared` 监督器与 `/api/admin/tunnel*` 管理路由（含端点 QR），提供 `server:tunnel_status` 与独立前端管理页 |
| `builtin:service-host` | `plugins/service-host` | **Tier 1** 声明式 + **Tier 2** 动态 ESM | 默认关闭，托管静态站点、受管进程与 HTTP/WebSocket 代理，提供单个 `hosted_service` Agent 工具和独立管理页 |
| `builtin:im` | `plugins/im` | **Tier 2** 动态 ESM（复用 `@coworker/ui/node-admin`） | 托管 `ImRuntime`、`ImProtoAttentionBridge`、`ImToolService`、`/a2a*` 与 `/api/admin/im/*`；将 `@coworker/ui/node-admin` 打包进自身 `dist/web/` |

_(注：全部 13 个内置业务插件均已迁入顶层 `plugins/<slug>` 独立工作区包，`@coworker/core` 不再依赖 `playwright`、`linkedom`、`@mozilla/readability`、`turndown`、`@virtualbeings/im-proto` 与 `@coworker/im-runtime`，`@coworker/channels` 仅保留 `shared/*` 与 `desktop/*` 并卸掉 `grammy`，`apps/web` 不再静态导入任何内置业务插件或 `@coworker/ui/{im,node-admin}`。)_

## 前端同构扩展体系（Tier 1 / Tier 2 / Tier 3）

### 三种前端挂载形态

1. **Tier 1 · 声明式配置与展示元数据（零前端代码）**
   - Node 侧向 `server:web.ui` 贡献 `declarativeConfig` 与/或 `channelMeta`、`locales`；宿主用 `@coworker/ui/patterns` 的 `SchemaForm` 自动渲染设置侧栏、表单卡片、字段搜索、`hotReload` 标记、`SettingsOverrideStrip` 环境变量覆盖提示、`secret` 脱敏输入与 `visibleWhen` 条件显隐。
   - **新外部插件强制使用 `binding: { mode: 'plugin_config', pluginId }`**（持久化至 `plugins.config.<pluginId>`；字段级 `clear_overrides` 与 `SettingsOverrideStrip` 覆盖提示同样适用）；`legacy_group` 仅用于既有内置插件兼容顶层历史配置段。
   - **消息信道插件零前端代码接入工作台**：声明式配置带 `settingsGroup: 'channels'`（可选 `channelMeta.channelId`）时，Tier 1 表单自动挂入管理端「消息信道」Tab，并由宿主 `DefaultChannelSummaryCard` 展示 `GET /api/admin/channels` + SSE `channel.status_changed` 的真实运行状态（healthy/degraded/error/stopped + summary/metrics）；Tier 2 插件向 `web:admin.channels.item` 注册时省略 `SummaryCard` 同样自动回退到该默认卡。
2. **Tier 2 · 嵌入式动态 ESM（共享 Import Map 单例）**
   - 由 `@coworker/plugin-build`（CLI：`coworker-plugin-build`）将 `src/web/index.tsx` 打包到 `dist/web/`（`index.js`、`chunks/*`、去重后的 `index.css`、`manifest.json`、`THIRD_PARTY_NOTICES.md`），Node 侧通过 `resolvePluginWebBundle(import.meta.url)` 声明。
   - 宿主通过 W3C Import Map（唯一真源：`packages/web-contracts/src/sharedModules.ts`）仅共享极小单例集合：
     - `react`、`react-dom`、`react-dom/client`、`react/jsx-runtime`
     - `@coworker/web-contracts`
     - `@coworker/ui/primitives`、`@coworker/ui/patterns`、`@coworker/ui/icons`、`@coworker/ui/portal`、`@coworker/ui/keyboard-composition`、`@coworker/ui/input-modality`、`@coworker/ui/i18n`
   - **严禁将 `@coworker/ui/im`、`@coworker/ui/node-admin` 等 L2 领域包放入 Import Map**；需要它们的插件直接将其打入自身 `dist/web/`，`@coworker/plugin-build` 会自动把 L2 内部对 L1 入口的相对导入重写为外部 Import Map 说明符。
   - 开发态（`COWORKER_WEB_DEV=1`）下，工作区内置插件经 `/__cw_dev_plugins/:slug` 走 Vite 原生 HMR。
3. **Tier 3 · 独立整页应用（Standalone Page）**
   - Node 侧声明 `standalonePage`（`slug`、`rootDir`、`principals`、可选 `csp` 与 `entryLink`），由服务端直接托管于 `/p/<slug>/*`。
   - 自带独立 `index.html` 与任意前端技术栈/React 版本，不受宿主 React 主版本约束，默认响应严格 `Content-Security-Policy`。

### 前端契约令牌（`@coworker/web-contracts`）与 API 稳定性分级

- **10 个核心服务令牌**（通过 `provideBound` 绑定调用插件，停用时按 LIFO 自动回收）：`web:slots`（`ctx.slots`）、`web:router`（`ctx.router`，含自动回收的脏状态锁 `registerDirtyGuard`）、`web:chrome`（`ctx.chrome`）、`web:session`（`ctx.session`）、`web:i18n`（`ctx.webI18n`，彻底替代模块级语言单例）、`web:format`（`ctx.format`）、`web:api`（`ctx.webApi`）、`web:config`（`ctx.webConfig`）、`web:style`（`ctx.styles`，节点标注 `data-cw-plugin-id`）、`web:events`（`ctx.webEvents`）。
- **10 个核心扩展点**：
  - 管理端（6 个）：`web:admin.nav`、`web:admin.route`、`web:admin.settings.panel`、`web:admin.channels.item`、`web:admin.bootstrap.step`、`web:admin.command`。
  - 公开端（4 个）：`web:public.route`、`web:public.topbar.action`、`web:public.status.card`、`web:public.chat.toolbar`。
- **API 稳定性分级**：
  - **Stable（严格 SemVer，变更前至少保留一个次版本废弃期）**：`@coworker/plugin-sdk`、`@coworker/web-contracts` 核心服务令牌、Manifest JSON 协议、Tier 3 独立页协议、`WEB_CONTRACTS_API_VERSION`。
  - **Experimental（可随实际演进迭代并在 CHANGELOG 显式注明）**：Import Map 中的 `@coworker/ui` L1 共享子集、`web:public.*` 公开面扩展点、新增可选字段。

### 运行时加载、实时同步与故障隔离

- **Capability Path 资产托管**：`GET /api/plugin-assets/:token/*` 为每个 `(pluginId, surface, rev)` 签发 192-bit 内存高熵随机令牌；插件停用/重载/退出 `active` 时立即吊销并返回 `404`；路径解析同时通过 `path.resolve` 与 `realpathSync` 校验，严格限制 MIME 白名单并禁止返回 `.html`。
- **预取 + 原子切换**：浏览器拉取 `ui-manifest` 后对新增或 `rev` 变化的插件先预取 `import(entryUrl)` 与 CSS，失败时保留旧版本运行并在插件管理页展示 `前端加载失败` 与重试按钮；成功后才卸载旧 Fiber 并启动新版本。
- **实时同步与 Release 守卫**：管理端通过 `@microsoft/fetch-event-source` 连接 Bearer 鉴权的 `GET /api/admin/events`（推送 `hello`、`plugin.graph_changed`、`config.patched`、节流后的 `channel.status_changed`）；浏览器首次加载记录 `initialRelease`，一旦检测到服务端 `release` 变更即弹出刷新横幅并拒绝混跑新旧版本 ESM 模块。
- **信道插件真实状态**：`webEvents.onChannelStatusChanged()` + `webApi.request('/api/admin/channels')`（或契约内置的 `useChannelHealth()` hook）驱动信道概览卡展示真实健康态与指标；审计/记忆/气泡聊天的信道显示名统一经 `useChannelDisplayNameMap()`（descriptor `displayName` → `channelMeta` 标签）解析，基座与前端均不硬编码渠道名。
- **渲染故障隔离**：宿主对插件路由、设置面板、信道卡与公开面卡片统一包裹 `<PluginErrorBoundary>`，单插件崩溃不影响宿主侧边栏与其他页面。

### 开发、构建与测试外部全栈插件

仓库提供可直接复制的完整参考模板 [`examples/fullstack-plugin/`](../../examples/fullstack-plugin/README.md)，同时演示 Tier 1 声明式表单、Tier 2 双表面动态 ESM 与 Tier 3 独立整页：

```bash
# 1. 先在仓库根目录构建依赖包
pnpm run build

# 2. 在模板目录独立安装、类型检查、构建并运行单测
cd examples/fullstack-plugin
pnpm install --ignore-workspace
pnpm run typecheck
pnpm run build
pnpm run test
```

- 打包规范：所有插件前端样式必须使用 `.module.css` 与 `--cw-*` 语义 Token（零 `:global(`、零硬编码颜色）；双语字典放在 `locales/{zh-CN,en}.json` 且中英文 key 严格双向对齐；`coworker-plugin-build` 在发现误打包 `react`、`react-dom` 或 `@coworker/ui` L1 模块时会立即失败，并按实际 metafile 输出 `dist/web/THIRD_PARTY_NOTICES.md`。
- 独立单测：使用 `@coworker/web-testing` 的 `createMockWebHost()`，无需依赖 `apps/web` 即可在 `vitest` 中验证插槽注册、语言切换、配置补丁、脏状态守卫与停用回收。
- 挂载验证：按[外部本地插件安全边界](#外部本地插件安全边界)设置 `COWORKER_ALLOW_EXTERNAL_PLUGINS=1` 与 `PLUGINS__EXTERNAL` 指向 `dist/index.js`，零修改 `apps/web` 即可在 `/`、`/admin` 与 `/p/fullstack-example` 完整运行。

## 三域工具作用域与重型工具插件

- **`TOOL_SERVICE.registerScopedFactory(factory)`**（由 `@coworker/core` 的 `ToolScopeRegistry` 支持）：插件按 `main` / `sprite` / `bubble` 三域注册工具工厂；任一域开启作用域（主线、每个精灵、每个气泡）时工厂即时产出工具并挂到该域注册表（同名覆盖继承工具且保持 schema 槽位顺序），域关闭或插件停用**任一端先发生**都会幂等回收同一份资源（关闭作业、关闭浏览器会话）。
- **作用域上下文**：`ToolScopeContext` 携带 `workspaceRoot`、`dataDir`、`inbox`（长时工具回执）、`imageMaxDimension`、`codeHardTimeoutMs`、`pythonCwd`（worktree 气泡的 Python 解释器仍从主工程解析）与 `codeJobDone` 回调。
- **`code_job_done` 通用契约**：`@coworker/core` 只暴露结构化的 `CodeJobEventSource` / `CodeJobEventHub`（`triggers/codeJobEvents.ts`）；代码执行插件把各自作用域的完成事件发布进所属运行时的 hub，`AgentRuntime` 与 `LifecycleTriggerSource` 零依赖具体运行器类型。纯进程原语（`spawnShell` / `killProcessTree` / `UTF8_ENV`）保留在 `@coworker/core` 的 `runtime/processExec.ts`，供代码执行插件与 `CommandProbeTriggerSource` 共享同一编码与进程行为。
- **Web Hub 绑定**：`web_search` 设置面板（`plugins/tool-web-search/src/web/`）经 `server:web.ui` 与 `ADMIN_SETTINGS_PANEL_EP` 动态挂载，`tool-browser` 与 `tool-code-exec` 经 Tier 1 `declarativeConfig` 接入；四个工具插件均为可停用的业务插件（非 `critical`），启停入口在「设置 → 插件扩展 → 插件管理」。

### 嵌套工具编排

`builtin:tool-script` 默认启用，为主线、精灵和气泡各提供一个 `tool_script` 实例。它没有独立浏览器包，通过共享插件管理界面启停，通过声明式设置页面管理预算。停用代码执行插件仍可使用脚本编排，停用脚本编排插件也保留代码执行能力。

`ToolScopeRegistry` 向每个工厂注入只读的 `scope.tools` 调用入口。`names()` 和 `isAvailable()` 动态读取当前注册表，反映继承的插件工具和拦截规则。`invoke()` 通过同一注册表分派调用，并组合调用、工厂和作用域的取消信号，保留调用者 owner、inline 模式、派生调用 ID、错误及召回记忆 ID。主线、精灵和气泡在装配时通过 `createToolInvocationObserver` 提供 `toolObserver`，将嵌套调用和显式技能加载记录到所属运行时的交互日志与用量统计。通用 SDK 和宿主无需增加脚本专用契约。

工厂卸载先移除工具，再取消其运行域。作用域关闭也会取消该运行域。脚本资源包取消正在运行的脚本，终止脚本子进程树，取消排队调用，向正在执行的子工具传递取消信号，并等待脚本执行 Promise 结束后完成回收。已经分派的子工具需要配合取消信号停止自身工作。保存的调用入口在取消后无法继续调用，重新启用会创建全新资源包。脚本子进程仍具有安全模型中说明的操作系统权限。

工具注册跟随作用域插件挂载。停用插件会从所有活动作用域移除其 schema，重新启用后恢复。双语描述已同步当前限制和预算，描述变更会影响提示缓存前缀。

### 列出脚本可用工具

`tools.list()` 返回当前作用域可调用工具的名称数组。JavaScript 返回 Promise，需要 await。脚本通过显式返回或打印输出结果，单独的表达式或局部变量赋值不会输出该值。

```js
return await tools.list()
```

```python
result = tools.list()
```

调试输出可以在 JavaScript 中使用 `console.log(JSON.stringify(await tools.list()))`，在 Python 中使用 `print(tools.list())`。实际返回 `[]` 表示当前作用域经过可见性、拦截和禁用过滤后没有剩余工具。`tools.list()` 查询实时作用域，`tools.names` 和 `tools.has(name)` 使用脚本启动时的快照。查询工具列表不会执行子工具，也不消耗调用次数配额。

### 脚本预算与子调用结果

工具脚本通过统一声明式设置页面管理插件配置，无需独立浏览器构建。保存后对已有主线、精灵和气泡作用域的下一次调用生效，正在执行的脚本沿用启动时预算。

| 配置 | 默认值 | 可用值 |
| --- | --- | --- |
| `maxCalls` | 200 | 非负安全整数，0 表示不限次数 |
| `maxConcurrency` | 6 | 1 到 256 的整数 |
| `maxContentBlocks` | 8 | 0 到 256 的整数，0 表示禁用原生内容块转交 |
| `maxContentBytes` | 8388608（8 MiB） | 0 到 67108864（64 MiB）的整数，0 表示禁用原生内容块转交 |
| `defaultTimeoutSeconds` | 60 | 1 到 86400 的整数，不能超过 `maxTimeoutSeconds` |
| `maxTimeoutSeconds` | 300 | 1 到 86400 的整数 |
| `maxRefusedCalls` | 100 | 正安全整数 |

读写调用共用总预算，已移除独立写工具名单及写配额。`maxCalls=0` 时并发、超时、拒绝保护、取消、落盘清理、作用域拦截和统计仍然有效。原 `maxWriteCalls` 嵌入选项及 `TOOL_SCRIPT_WRITE_TOOLS` 导出已移除。

仅保留 `tool_script`、`restart_self`、`sleep`、`breathe`、`switch_model`、`clear_short_term_memory`、`bubble_done` 和 `bubble_wait_input` 的禁用。其他工具仍需在当前作用域内可见且允许调用。代码任务沿用所属 runner 的归属和后台生命周期，脚本结束、超时或取消不会隐式终止已经派发的后台任务，可通过 `kill_code_job` 或关闭代码作用域终止。

`call_client_tool` 返回派发确认和调用 ID，不等待客户端执行结果。除非原生调用方预先准备批次，原生派发会结束当前 HTTP 轮次。脚本 `Promise.all` 和 Python `tools.parallel` 不会准备客户端批次，同一会话后续派发需要新的活跃 HTTP 轮次。通道继续校验参与者、会话、原生工具名称限制以及气泡会话绑定。

子调用回复保留原工具的 `content_blocks` 供脚本检查。JS 用 `await tools.emit(reply, [0])`、Python 用 `tools.emit(reply, [0])` 显式选择转交给所属模型的内容块，索引从 0 开始，省略索引表示选择该回复的全部块。直接返回回复对象不会隐式转交原生块，打印或返回该对象可能将其中的 base64 数据序列化成文本。不需要原生数据时应返回简洁摘要。

选中的内容块会交给所属模型，最前面追加包含脚本输出和执行摘要的文本块。每次调用默认允许转交 8 个原生块、合计 8 MiB 的 UTF-8 JSON 数据，字节数包含 base64 字符串和元数据。自动生成的摘要文本块不计入原生块预算，字节计数不代表模型 token 数或图片处理费用。超预算时整次选择被拒绝，按 `on_error` 处理，并在摘要中记录拒绝。重复选择同一回复块会去重，后续脚本失败时已选择的块仍保留。任一转交预算设为 0 都会禁用转交。此预算只约束选中的原生块，子工具执行和脚本内部检查的回复大小仍沿用原有机制。脚本文本继续受 `output_limit` 管理。

完整输出落盘采用 `YYMMDD-HHMMSS-<6位hex>` 形式的时间戳短目录（如 `261231-213034-4b4b37/`），通过独占创建避免并发冲突。目录内按流拆分为独立文件：始终写出 `meta.json`（包含执行状态、耗时、工具调用计数、错误与文件索引），仅对非空输出按需写出 `stdout.log`、`result.json`（结构化返回值）或 `result.txt`（字符串返回值）、`stderr.log` 与 `error.txt`。这样即便脚本同时打印日志、写 stderr 与返回对象，`result.json` 仍保持合法 JSON 且字段和转义字符串原样保留。截断提示列出目录路径与各文件的字符数、行数及 JSON 顶层轮廓；同时内联预览在输出超限时为错误、stderr 尾部和被 stdout 挤出的返回值保留尾部预算。旧的单文件 `.log` 落盘仍可读取，并与新目录一起按数量和时长（默认最近 50 份、7 天）清理；全局 `find_files`/`grep_files` 遍历工作区时默认跳过 `.coworker/tool_script`，但显式指定该路径或其子目录时仍可检索。脚本仍具有宿主操作系统权限，资源预算不构成操作系统沙箱。双语工具描述已更新，提示缓存前缀会随之变化。

## 依赖声明与 API v2 约定

- **`manifest.requires` 表达服务能力令牌 ID**（例如 `core:tools`、`server:http`、`channels:registry`），不再使用插件 ID；同一插件不得同时 `requires` 与 `providesServices` 同一服务。
- **不提供 v1 兼容层**：`apiVersion !== 2` 的插件会在 `apply()` 执行前明确拒载并标记 `rejected`。
- **`manifest.target` 运行时目标校验**：可选字段 `'node' | 'browser' | 'isomorphic'`（缺省视作同构）。当插件声明了与宿主目标（`node` / `browser`）冲突的具体运行时，宿主会在 `apply()` 前拒载并标记 `rejected`（错误码 `target_mismatch`，且阻止后续 `enable()` / `reload()` / `updateConfig()`；`critical: true` 或嵌套子插件挂载不匹配时立即抛错）。
- **`core:prompt.instructions`**：由 `@coworker/core` 定义并启用 `requireKey: true`，贡献者必须提供非空稳定 `key`，排序严格按 `options.priority` 降序 → `pluginId` 升序 → `key` 码点升序，保护主线与精灵的 Prompt Cache 前缀。

## 管理 API 与 Web 控制台

管理员接口（均受 `Authorization: Bearer <ADMIN__TOKEN>` 保护）：

- `GET /api/admin/plugins`：返回所有已注册插件与加载失败的外部白名单条目快照（配置字段按 `secretConfigPaths` 脱敏），包含状态（含 `failed` / `rejected`）、归属树、作用域、`cascadeDependents`、清理超时与残留任务诊断；
- `GET /api/admin/plugins/ui-manifest`：返回当前 `release` 与管理面可见的 Tier 1/2/3 插件 UI 清单及 Capability Path 资产 URL；
- `GET /api/admin/events`：Bearer 鉴权的 SSE 实时事件流，广播 `hello`（含 `release`）、`plugin.graph_changed` 与 `config.patched`；
- `POST /api/admin/plugins/:id/enable`：启用插件并唤醒等待依赖的下游；若插件为 `defaultEnabled: false`，其启用意愿持久化到 `plugins.enabled`；
- `POST /api/admin/plugins/:id/disable`：逆序停用下游与嵌套子插件并持久化 `plugins.disabled`；尝试停用 `critical: true` 核心提供者返回 `409 Conflict`；
- `POST /api/admin/plugins/:id/reload`：热重载插件并在重启失败后安全回退到上次成功提交的配置；
- `PATCH /api/admin/config`：支持按插件路由 `plugins.config.<id>` 热更新并返回 `plugin_results`（校验失败返回 `422` 且不覆盖磁盘配置），持久化后广播脱敏的 `server:admin.config_patched`。

公开面与资产托管接口：

- `GET /api/public/plugins/ui-manifest`：按可选通信令牌解析 `anonymous` / `authenticated` 身份，仅返回 `surface` 为 `public` 或 `both` 且 `principals` 匹配的活跃贡献，绝不泄露管理端元数据；
- `GET /api/plugin-assets/:token/*`：按高熵 Capability Token 托管 Tier 2 动态 ESM 模块、分包 chunk 与 CSS，插件停用或重载后立即返回 `404`；
- `GET /p/:slug` 与 `GET /p/:slug/*`：托管 Tier 3 独立整页应用 HTML 与静态资源并注入 `Content-Security-Policy`。

在 Web 搭档中枢中，插件管理位于 **设置 → 插件扩展 → 插件管理**（`?section=plugins`），将「运行时插件列表」（按能力/元数据自动分组，零插件 ID 硬编码）与「核心能力提供者（受保护不可停用）」清晰分区展示，并呈现 Tier 1/2/3 挂载状态、表面标签（`admin` / `public`）、加载失败诊断与重试按钮，实时联动导航项、命令面板与设置 Tab 显隐。

## 选型与回退（Phase 0 记录）

在 Node 24 / TypeScript 6 环境下对 `@cordisjs/core@3.18.1` 与 `cordis@4.0.0-rc.16` 评估后，选定 **`cordis@4.0.0-rc.16`** 并精确锁版封装在 `@coworker/plugin-host` 内部；`@coworker/plugin-sdk` 保持 `dependencies: {}` 且不泄漏任何 Cordis 类型：

- **原生与适配层职责划分**：
  - **Cordis 4 原生承担**：组件 `Fiber` 生命周期、服务能力硬依赖（`inject`）、`isolate()` 作用域隔离、Standard Schema 异步校验与并发 supersede（`fiber.update`）、托管任务与取消信号（`fiber.task` / `fiber.signal`）、逆序停机（`root.fiber.dispose`）。
  - **`@coworker/plugin-host` 适配层补齐**：串行 LIFO 异步清理栈（补偿 Cordis 4 并发执行兄弟 effect）、执行期 `execAlive` 令牌（阻断超时或重启后的迟到注册）、有界启动/卸载超时与残留任务诊断、调用方绑定服务包装（`provideBound` + `BusinessContextExtensions` 快捷入口防冲突）、无 `onUpdate` 处理器时的配置自动重启，以及通用 `ExtensionPointBus` / `PluginEventBus`。
- **预发布风险与回退边界**：显式接受 `4.0.0-rc.16` 的预发布风险并通过精确锁版 + `packages/plugin-host/test/pluginHost.test.ts` 行为套件回归兜底。回退仅涉及替换 `packages/plugin-host` 内部适配器实现与锁文件依赖（将 `packages/plugin-host/package.json` 中的 `cordis@4.0.0-rc.16` 换回 `@cordisjs/core@3.18.1` 并重生成 `pnpm-lock.yaml`），不改变任何插件 ID、用户数据目录、配置键或 13 个业务插件代码。
- **架构、样式与同构守卫**：`packages/plugin-host/test/architectureBoundaries.test.ts` 持续验证 SDK 零依赖、全仓源码与 `.d.ts` 产物无 Cordis 泄漏、非装配文件不导入具体插件、工作区无循环依赖、业务自治金丝雀、`apps/web/src` 零具体插件导入与零硬编码 `builtin:(tool|channel|net|im)` ID、`plugins/*/src/web` 与后端/宿主/跨插件隔离、仅 `.module.css`、中英文 `locales/*.json` key 100% 对齐、`packages/server/public/index.html` Import Map 完整性及 `dist/web/` 排除共享单例与 `THIRD_PARTY_NOTICES.md`；`packages/ui/test/invariants.test.ts` 将全部 `plugins/*/src/web/**/*.module.css` 纳入 CSS 不变量审计；`packages/plugin-host/test/browserHost.test.ts` 持续验证 `@coworker/plugin-host/browser` 通过 esbuild `platform: 'browser'` 零 `node:*` 打包与 `manifest.target` 拒载语义。

## 从 SDK v1 迁移（v1 → v2）

v1 插件清单与 v2 不兼容，宿主会在 `apply()` 执行前拒载 `apiVersion !== 2` 的插件（`state: 'rejected'`）。迁移要点：

1. **升级 `manifest.apiVersion: 2`**，并将 `requires` / `optionalRequires` 全部改写为**服务能力令牌 ID**（如 `core:tools`、`server:http`、`channels:registry`、`server:tunnel_status`），不再引用插件 ID；
2. **移除旧 `ctx.core` / `ctx.core.attention`、SDK 路径字段与内置业务适配器**（`ctx.dataDir`、`ctx.workspaceRoot`、`PluginCoreServices`、`PluginToolAdapter`、`PluginChannelAdapter`、`PluginCommunicateAdapter`、`PluginI18nAdapter`），改为从各自领域契约包导入令牌（`TOOL_SERVICE`、`CHANNEL_SERVICE`、`ATTENTION_SERVICE`、`PUBLIC_HTTP_SERVICE`、`ADMIN_HTTP_SERVICE`、`NODE_HOST_ENV_SERVICE`、`I18N_SERVICE`）并通过 `ctx.services.require/optional/inject` 或可选快捷属性（如 `ctx.hostEnv`）访问；
3. **移除旧 IM 服务令牌**（`IM_TOOLS_SERVICE`、`IM_BRIDGE_SERVICE`）；IM 对外统一通过 `builtin:im.runtime`（`IM_RUNTIME_SERVICE`）、`CHANNEL_SERVICE` 统一派发总线（`ChannelRegistry.dispatch`）与 `ATTENTION_SERVICE.onRead` 绑定；
4. **副作用与注册归属调用方**：通过 `provideBound` 或 `ctx.effect(() => dispose, label)` 登记，使路由、工具、信道与监听随调用插件停用自动按 LIFO 撤销；
5. **配置与扩展点**：将配置校验以 `configSchema` 挂在 `CoworkerPlugin` 对象上并配合 `ctx.config.get()/onUpdate`（`manifest.secretConfigPaths` 支持 `bots.*.field` 通配脱敏）；旧 `prompt.instructions` 扩展点已重命名为 `core:prompt.instructions` 且强制携带稳定 `key`；
6. **测试装配隔离**：需要替身的测试在测试装配层（`CoworkerPluginHost` / `ServerPluginDispatchers` 选项）注入，不在生产路由或业务插件中保留 fallback。

## 模型可见改动说明

- **`core:prompt.instructions` 确定性拼装**：主线与精灵的 `[CHANNELS]` 段落按 `priority` 降序 → `pluginId` 升序 → `key` 码点升序稳定输出，插件乱序启停或重载后不破坏 Prompt Cache 前缀。
- **动态工具集可见性**：`browser_*`、`execute_code`/`get_code_result`/`kill_code_job`、`search_web`/`fetch_url`、`call_client_tool` 与 IM 工具随对应插件启停在主线、精灵与泡泡作用域实时增删；停用插件不会移除纯进程原语，也不会破坏 `CommandProbeTriggerSource`。
- **泡泡客户端工具停用提示**：当泡泡运行期间 `builtin:channel-openai-compat` 被停用导致继承的 `call_client_tool` 不可用时，模型会收到双语提示 `bubble.client_tool_unavailable`（`packages/i18n/catalogs/{zh-CN,en}/runtime.toml`）。

## 可选的服务托管插件

`builtin:service-host` 是默认关闭的 Node 端内置插件。启用后，Agent 可通过 `hosted_service` 工具（按 `action` 路由）管理静态站点、受管本机进程与获准的 HTTP 上游。它使用通用 Host HTTP 与 Upgrade 分发能力，支持 `<slug>.localhost:<port>`、配置的服务子域名和 `/apps/<slug>/` 路径回退。管理端可查看服务状态与日志、启停或重启受管进程、调整访问级别、创建静态或外部服务并删除记录。

安全边界需要明确说明。受管进程与 Coworker 以同一操作系统用户运行，工作目录限定在工作区或插件站点目录，基础环境变量通过白名单筛选。托管代码具有该操作系统用户的完整进程权限。不要为 Agent 提供生产凭据。外部代理默认限制到回环地址，额外上游主机需要管理员显式允许。匿名公开访问默认关闭，即使 Agent 请求 `public` 访问级别，也必须由管理员启用全局开关。子路径响应默认使用不含 `allow-same-origin` 的 CSP sandbox。代理会剥离请求中的服务会话 Cookie 与用于 CoWorker 鉴权的 Authorization。子路径代理移除上游 Set-Cookie，独立子域名保留应用 Cookie 并移除 Domain 属性。管理员可设置 `subpathOriginPolicy: "trusted"` 解除子路径隔离，此时托管代码能够访问管理端同源资源，仅适用于完全可信的代码。需要浏览器持久存储的应用应优先使用独立服务子域名。

管理配置通过插件声明式设置项热更新。服务清单保存在插件数据目录的 `services.json`，删除服务不会删除工作区源码。插件停用会撤销路由并停止受管进程。

管理端的“托管服务”页面提供服务地址的打开与复制、权限调整、进程控制和日志抽屉。配置页提供 `appsDomain`、`subdomainPrefix`、`enableLocalhostSubdomains`、`allowSubpathFallback`、`defaultAccess`、`allowPublicExposure`、`subpathOriginPolicy`、`allowedUpstreamHosts`、服务数、进程数和端口范围。默认最多保存 20 个服务、运行 5 个受管进程，端口池为 19100–19999。服务子域名的 DNS、泛域名 TLS 和隧道入口需由部署环境配置，插件不会自动修改 Cloudflare 设置。临时隧道可使用 `/apps/<slug>/` 回退。

启用插件后，可通过 `hosted_service` 的 `action="deploy"` 提供以下参数。`root_dir` 和 `cwd` 可使用工作区相对路径，静态目录和受管工作目录必须已存在。

```json
{"action":"deploy","slug":"demo","name":"Demo","mode":"static","root_dir":"public/demo","access":"authenticated","ttl_seconds":3600}
```

受管模式使用 `mode: "managed"`、`command` 和 `cwd`，可选 `env`、`preferred_port`、`health_path`、`startup_timeout_ms`、`restart_policy` 和 `auto_start`。命令从 `PORT`、`HOST`、`COWORKER_BASE_PATH`、`COWORKER_PUBLIC_URL` 与 `COWORKER_SERVICE_SLUG` 读取运行信息。显式传入的 `env` 会交给子进程，应避免在此放入生产凭据。`auto_start` 控制插件重新启用时的自动启动，首次部署仍会启动并探测服务。外部模式使用 `mode: "external"` 和 `target_url`，仅支持无凭据、无子路径的 HTTP origin。

`hosted_service` 按 `action` 路由：`start`、`stop`、`restart`、`delete`、`set_access` 控制已有服务，其中 `set_access` 需提供 `access`。停止会持久化禁用状态，删除只移除服务记录。`action="list"` 支持 `mode` 和 `status` 筛选，`action="logs"` 支持 `tail` 与 `stream`，且服务不存在时返回错误。可选的 `ttl_seconds` 到期后会阻止 HTTP 和 WebSocket 新连接，并在后台停止进程、断开连接和持久化禁用状态。

进程监督器通过 IPC 连接到专用启动器，连接断开后启动器回收自己的进程树。此机制替代根据历史 PID 文件盲目结束进程，避免 PID 被其他程序复用时误杀。异常退出使用退避重启，60 秒内达到五次失败后停止自动重试，日志仅在内存中保留最近 500 行。

插件通过 `core:prompt.instructions` 的 `service-host:guide` 注入中英文对齐的托管指引，并注册单个 `hosted_service` 工具描述。指引在插件启用期间按扩展点既有顺序拼装，停用后移除，指导模型选择模式、使用分配的回环端口、返回托管 URL 和处理启动日志。托管代码与日志属于不可信输入，指引不会授予额外系统权限。


## 外部本地插件安全边界

外部本地插件与 CoWorker 运行在**同一 Node.js 进程**内，具备同等进程权限，因此**默认关闭**且要求双重显式开启：

1. 显式设置环境变量 `COWORKER_ALLOW_EXTERNAL_PLUGINS=1`（或配置 `PLUGINS__ALLOW_EXTERNAL=true`）；
2. 在 `PLUGINS__EXTERNAL` 或 `admin_config.json` 的 `plugins.external` 数组中显式列出本地绝对路径或已安装包名（**拒绝相对路径、通配符和目录自动扫描**）。

外部插件必须声明 `apiVersion: 2`、`trustTier: 'local'`，且禁止使用保留前缀 `builtin:`；加载或校验失败的条目会在 `/api/admin/plugins` 中以 `rejected` 状态可见。浏览器端 Tier 2 同源信任、公开面零私密约束、Capability Path 防护与 Tier 3 CSP 要求详见 [安全策略](../../SECURITY.md)。

## 验证命令

```bash
pnpm test packages/plugin-host/test packages/plugin-build/test packages/web-contracts packages/core/test/toolRegistry.test.ts packages/server/test/pluginDispatchers.test.ts packages/server/test/pluginAdminRoutes.test.ts packages/server/test/webUiRuntime.test.ts packages/server/test/builtinPlugins.test.ts packages/server/test/toolPlugins.test.ts packages/server/test/adminRoutesContract.test.ts packages/ui/test/invariants.test.ts plugins/
pnpm run build:clean
pnpm run verify:ci
pnpm run server:check
pnpm run dsh:build
```

[← 返回开发与协作](README.md)
