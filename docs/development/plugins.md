# CoWorker 运行时插件系统

中文 · [English](plugins.en.md)

[← 返回开发与协作](README.md)

CoWorker 前后端统一采用 **「四层业务自治同构架构」**，以原生 `cordis@4.0.0-rc.16` 为底层运行时、以零依赖无业务的 `@coworker/plugin-sdk`（API v2）为契约边界，将业务能力的定义权、界面扩展与资源管理交还给各领域模块。所有内置业务插件（`plugins/*`）与外部本地插件（`plugins.external`）使用相同的服务端 Manifest 分发。带有浏览器扩展的插件还共享 Capability Path 静态托管、浏览器原生 ESM `import()` 与 W3C Import Map 加载链路。`apps/web` 对内置业务插件保持零静态导入、零业务 ID 硬编码。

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

## 内置业务插件索引

| 插件 ID | 源码与文档 | 前端形态 | 职责 |
| :--- | :--- | :--- | :--- |
| `builtin:channel-openai-compat` | [`plugins/channel-openai-compat`](../../plugins/channel-openai-compat/README.md) | **Tier 1** 声明式 + `channelMeta` | 提供 `/v1/*` OpenAI-compatible 端点与 `call_client_tool` 桥接，桥接 `api.compat_*` 配置 |
| `builtin:channel-telegram` | [`plugins/channel-telegram`](../../plugins/channel-telegram/README.md) | **Tier 2** 动态 ESM | 托管 `TelegramChannelManager` 多 Bot 长轮询信道与管理面板 |
| `builtin:channel-wecom` | [`plugins/channel-wecom`](../../plugins/channel-wecom/README.md) | **Tier 2** 动态 ESM | 托管 `WeComChannelManager` 多 Bot WebSocket 信道与管理面板 |
| `builtin:channel-weixin` | [`plugins/channel-weixin`](../../plugins/channel-weixin/README.md) | **Tier 2** 动态 ESM | 托管 `WeixinChannelManager` 微信 Claw 长轮询信道、扫码配对与管理面板 |
| `builtin:im` | [`plugins/im`](../../plugins/im/README.md) | **Tier 2** 动态 ESM | 托管端到端加密 IM 网络运行时、A2A 路由、注意力桥接与管理控制台 |
| `builtin:net-relay` | [`plugins/net-relay`](../../plugins/net-relay/README.md) | **Tier 2** 动态 ESM | 托管出站端到端加密 Relay 会话、`/api/admin/relay*` 路由与管理面板 |
| `builtin:net-tailscale` | [`plugins/net-tailscale`](../../plugins/net-tailscale/README.md) | **Tier 1** 声明式 | 周期探测本机 Tailscale HTTPS 端点并发布远程访问候选地址 |
| `builtin:net-tunnel` | [`plugins/net-tunnel`](../../plugins/net-tunnel/README.md) | **Tier 2** 动态 ESM | 托管 `cloudflared` 监督器、`/api/admin/tunnel*` 路由与隧道管理面板 |
| `builtin:service-host` | [`plugins/service-host`](../../plugins/service-host/README.md) | **Tier 1** 声明式 + **Tier 2** 动态 ESM | 托管静态站点、受管进程与外部 HTTP 代理，提供 `hosted_service` 工具 |
| `builtin:tool-browser` | [`plugins/tool-browser`](../../plugins/tool-browser/README.md) | **Tier 1** 声明式 | 托管共享 `BrowserSessionStore` 与各作用域的 `browser_*` 工具 |
| `builtin:tool-code-exec` | [`plugins/tool-code-exec`](../../plugins/tool-code-exec/README.md) | **Tier 1** 声明式 | 托管按作用域隔离的 `CodeJobRunner` 与代码执行工具 |
| `builtin:tool-script` | [`plugins/tool-script`](../../plugins/tool-script/README.md) | **Tier 1** 声明式 | 提供 `tool_script` JS/Python 工具编排、预算控制与原生块转交 |
| `builtin:tool-web-search` | [`plugins/tool-web-search`](../../plugins/tool-web-search/README.md) | **Tier 2** 动态 ESM | 托管 `search_web` / `fetch_url` 工具与搜索引擎设置面板 |

_(注：所有内置业务插件均已迁入顶层 `plugins/<slug>` 独立工作区包，`@coworker/core` 不再依赖 `playwright`、`linkedom`、`@mozilla/readability`、`turndown`、`@virtualbeings/im-proto` 与 `@coworker/im-runtime`，`@coworker/channels` 仅保留 `shared/*` 与 `desktop/*` 并卸掉 `grammy`，`apps/web` 不再静态导入任何内置业务插件或 `@coworker/ui/{im,node-admin}`。)_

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

### 生成内置插件骨架

在仓库根目录用脚手架生成合规的 `plugins/<slug>` 工作区（支持 Tier 1 声明式与 Tier 2 动态 ESM 前端）：

```bash
pnpm plugin:new --slug <name> --tier <1|2> --category <category>
```

- `--category` 写入插件 `manifest.category`，用于管理台「插件管理」页分组。格式必须匹配 `/^[a-z][a-z0-9_-]*$/`（小写字母开头，可含数字、下划线、连字符）：
  - **内置推荐分组**（管理台按此顺序显示双语标题）：`channels`（消息信道）、`network`（网络接入）、`im`（消息与协作）、`tools`（领域工具）、`other`（其他扩展）。
  - **自定义分组**：允许传入其他合法小写标识符（例如 `integrations`），管理台会排在内置分组之后按字母序成组，并以原始字符串作为分组标题。
  - **保留约定**：`core` 仅用于受保护的 `critical: true` 系统提供者与系统频道，普通业务插件不应使用。

生成物包含 `package.json`（`build` / `typecheck` / `test`）、`tsconfig`、带 `target: 'node'` 与双语文案的 `src/plugin.ts`（Tier 2 另含 `src/web/index.tsx`）、`src/i18n.ts`、成对的 `locales/{zh-CN,en}.json` 与 `locales/runtime.{zh-CN,en}.json`、单测和双语 README；生成的 Node 入口会把 runtime 词条注册到 `I18N_SERVICE`。生成后先在仓库根目录执行 `pnpm install` 链接新工作区包并更新 `pnpm-lock.yaml`，再按命令打印的装配清单在 `packages/server/src/plugins/builtinAssembly.ts` 注册，并在本文件与英文 companion 的字母序索引表中各补一行。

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

### 插件本地化与 per-plugin i18n

- **核心文案 vs 插件文案归属**：跨插件共享的核心领域文案继续放在 `packages/i18n/catalogs/<locale>/` 的 TOML catalog 中，通过 `tr("catalog.key", ...)` 读取；插件自有文案放在插件包内，不进入中央 catalog 或前端 bundle。
- **文件布局**：`plugins/<slug>/locales/{zh-CN,en}.json` 仅承载 UI 词条（Tier 1 声明式配置与 Tier 2 浏览器界面）；`plugins/<slug>/locales/runtime.{zh-CN,en}.json` 仅承载 Node 侧运行时词条（API 错误、诊断与通知、模型可见的工具 schema 与返回值）。两类文件均需成对存在，`zh-CN` 与 `en` 的 key 集合以及每个 key 的 `{{placeholder}}` 集合必须 100% 一致；`plugins/*/src/web/**` 严禁导入 `runtime.*.json`。
- **Node 侧读取与生命周期**：插件通过 `createPluginTranslator(namespace, fallbackDictionaries)` 创建翻译函数（遵循 `currentLocale()` / `withLocale()`）；在 `apply()` 中调用 `ctx.i18n?.register(namespace, dictionaries)` 注册到 `I18N_SERVICE`，并在 `manifest.optionalRequires` 中声明 `I18N_SERVICE.id`，停用或重载时由宿主 effect 自动撤销。未挂载 Host 的纯单元测试自动回退到随包加载的字典。
- **声明式表单与浏览器界面**：`src/plugin.ts` 从 `locales/{zh-CN,en}.json` 静态加载 `locales`，不再内联大型字面量对象；`src/web/` 直接导入同一对 UI 字典。

## 三域工具作用域与重型工具插件

- **`TOOL_SERVICE.registerScopedFactory(factory)`**（由 `@coworker/core` 的 `ToolScopeRegistry` 支持）：插件按 `main` / `sprite` / `bubble` 三域注册工具工厂；任一域开启作用域（主线、每个精灵、每个气泡）时工厂即时产出工具并挂到该域注册表（同名覆盖继承工具且保持 schema 槽位顺序），域关闭或插件停用**任一端先发生**都会幂等回收同一份资源（关闭作业、关闭浏览器会话）。
- **作用域上下文**：`ToolScopeContext` 携带 `workspaceRoot`、`dataDir`、`inbox`（长时工具回执）、`imageMaxDimension`、`codeHardTimeoutMs`、`pythonCwd`（worktree 气泡的 Python 解释器仍从主工程解析）与 `codeJobDone` 回调。
- **`code_job_done` 通用契约**：`@coworker/core` 只暴露结构化的 `CodeJobEventSource` / `CodeJobEventHub`（`triggers/codeJobEvents.ts`）；代码执行插件把各自作用域的完成事件发布进所属运行时的 hub，`AgentRuntime` 与 `LifecycleTriggerSource` 零依赖具体运行器类型。纯进程原语（`spawnShell` / `killProcessTree` / `UTF8_ENV`）保留在 `@coworker/core` 的 `runtime/processExec.ts`，供代码执行插件与 `CommandProbeTriggerSource` 共享同一编码与进程行为。
- **Web Hub 绑定**：`web_search` 设置面板（`plugins/tool-web-search/src/web/`）经 `server:web.ui` 与 `ADMIN_SETTINGS_PANEL_EP` 动态挂载，`tool-browser`、`tool-code-exec` 与 `tool-script` 经 Tier 1 `declarativeConfig` 接入；内置工具插件均为可停用的业务插件（非 `critical`），启停入口在「设置 → 插件扩展 → 插件管理」。
- **作用域内工具调用入口**：`ToolScopeRegistry` 向每个工厂注入只读的 `scope.tools` 调用入口。`names()` 和 `isAvailable()` 动态读取当前注册表，反映继承的插件工具和拦截规则；`invoke()` 通过同一注册表分派调用，并组合调用、工厂和作用域的取消信号，保留调用者 owner、inline 模式、派生调用 ID、错误及召回记忆 ID。主线、精灵和气泡在装配时通过 `createToolInvocationObserver` 提供 `toolObserver`，将嵌套调用和显式技能加载记录到所属运行时的交互日志与用量统计。基于该入口的脚本编排实现见 [`builtin:tool-script`](../../plugins/tool-script/README.md)。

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
- **预发布风险与回退边界**：显式接受 `4.0.0-rc.16` 的预发布风险并通过精确锁版 + `packages/plugin-host/test/pluginHost.test.ts` 行为套件回归兜底。回退仅涉及替换 `packages/plugin-host` 内部适配器实现与锁文件依赖（将 `packages/plugin-host/package.json` 中的 `cordis@4.0.0-rc.16` 换回 `@cordisjs/core@3.18.1` 并重生成 `pnpm-lock.yaml`），不改变任何插件 ID、用户数据目录、配置键或各内置业务插件代码。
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

- **分层确定性工具排序与 `core:prompt.instructions` 排序**：`ToolRegistry` 按 `(tier, ownerId, name)` 码点升序确定性输出工具声明（Core 内置工具 `tier=0` → 内置插件 `tier=1` → 外部本地插件 `tier=2`），`scoped()` 替换继承父槽位；`[CHANNELS]` 指令按 `priority` 降序 → `pluginId` 升序 → `key` 码点升序稳定输出。异步启动乱序、精灵启动恢复与运行时新建、以及插件启停重载均产出字节一致的声明顺序。
- **统一前缀会话（`PrefixSession`）与纯数据持久纪元**：主线、各精灵、泡泡与嵌套泡泡共用同一 `PrefixSession` 抽象，持有纯 JSON 可序列化的 `PrefixEpoch`（随 `short_term_snapshot.json` 持久化并记录模板与静态段落的 `static_prompt_hash` 及哈希完整性校验：优雅重启在同模型/同语言且静态身份/模板/技能/宫殿/构建版本未变时直接续用暖缓存，离线修改静态内容、`refreshSystemPrompt()` 后重启或快照损坏均自动轮换干净新纪元；外部刷新请求一律入队并在轮次边界消费，绝不在轮次飞行中清空活跃纪元）。当前纪元内发往模型的 `(systemPrompt, tools[])` 保持字节冻结（`enable` / `disable` / `reload` / 热配置均为 0 破缓存，仅在压缩、记忆树回填/重平衡、清空/恢复、显式手动 `switch_model` 或手动刷新时轮换新 UUID 纪元并记录 `(epoch, toolsHash, promptHash)` 日志）。纪元内变更以纯语义 `CapabilityDelta` 合并写入 `source: 'capability_change'` 尾部消息（每轮先经 `CoworkerPluginHost.waitForSettled()` 落稳），停用但仍在冻结前缀中的工具调用会被安全拦截并返回双语停用提示。
- **静态 Tool Schema 与 `[TOOL_STATE]` 运行时状态分离**：工具 `definition` 严格保持静态形状（`switch_model`、`search_web`、`tool_script` 移除动态 `enum`/易变 `default`，确保热配置不破坏冻结 Schema），通过极简 `Tool.runtimeState()` 钩子在纪元锁定时以 `[TOOL_STATE]` 段落追加在冻结系统提示词尾部（紧邻 `tools[]`），并在纪元内与 `core:prompt.instructions` 共用统一上下文 diff 机制增量同步（含运行时状态清除通知 `prefix.tool_state_cleared`）；`PromptInstructionContribution` 支持可选 `label` 提供本地化增量标题（渠道提供者与 `service-host` 已接入）。
- **纯 `pi-ai` 三档无状态 Wire 编译**：`PiAIProvider` 仅基于 `@earendil-works/pi-ai` 原生能力将活跃纪元的纯语义 `capability_delta` 按目标模型无状态编译为三档：`changes`（Anthropic Claude 4.8/5.x 原生 `tool_addition`/`tool_removal` 及停用后重启用补发、OpenAI Responses `additional_tools`）、`additions`（Kimi K3 / OpenAI `tool_search` 仅首次新增原生追加，避免非增量折叠破缓存）以及 `text_fallback`（其余模型与空初始工具表的 0 破缓存紧凑 JSON 尾注兜底）。因编译无状态，异构自动 fallback 往返恢复主模型时历史 Wire 字节完全一致，保活主模型暖缓存。
- **动态工具集与泡泡同步 CoW 继承**：`browser_*`、`execute_code`/`get_code_result`/`kill_code_job`、`search_web`/`fetch_url`、`call_client_tool`、`tool_script`、`hosted_service` 与 IM 工具随对应插件启停在实时层立即生效与回收；新建同模型 `full` 模式泡泡（含非 `fresh_start` 潜意识泡泡）在拷贝上下文的同一同步时机 CoW 继承直接父级（主线、精灵或父泡泡）的冻结 `PrefixEpoch` 以命中父级 KV 缓存，续跑、`participant`/`fresh`、跨模型、`fresh_start` 潜意识及内部压缩/手动切模型后的泡泡自动轮换独立新 UUID 纪元；泡泡内 `call_client_tool` 失效时继续返回双语提示 `bubble.client_tool_unavailable`（`packages/i18n/catalogs/{zh-CN,en}/runtime.toml`）。

## 外部本地插件安全边界

外部本地插件与 CoWorker 运行在**同一 Node.js 进程**内，具备同等进程权限，因此**默认关闭**且要求双重显式开启：

1. 显式设置环境变量 `COWORKER_ALLOW_EXTERNAL_PLUGINS=1`（或配置 `PLUGINS__ALLOW_EXTERNAL=true`）；
2. 在 `PLUGINS__EXTERNAL` 或 `admin_config.json` 的 `plugins.external` 数组中显式列出本地绝对路径或已安装包名（**拒绝相对路径、通配符和目录自动扫描**）。

外部插件必须声明 `apiVersion: 2`、`trustTier: 'local'`，且禁止使用保留前缀 `builtin:`；加载或校验失败的条目会在 `/api/admin/plugins` 中以 `rejected` 状态可见。浏览器端 Tier 2 同源信任、公开面零私密约束、Capability Path 防护与 Tier 3 CSP 要求详见 [安全策略](../../SECURITY.md)。

## 验证命令

```bash
pnpm test packages/plugin-host/test packages/plugin-build/test packages/web-contracts packages/core/test/toolRegistry.test.ts packages/server/test/pluginDispatchers.test.ts packages/server/test/pluginAdminRoutes.test.ts packages/server/test/webUiRuntime.test.ts packages/server/test/builtinPlugins.test.ts packages/server/test/toolPlugins.test.ts packages/server/test/adminRoutesContract.test.ts packages/ui/test/invariants.test.ts plugins/ scripts/test/pluginDocs.test.ts scripts/test/pluginI18n.test.ts
pnpm run build:clean
pnpm run verify:ci
pnpm run server:check
pnpm run dsh:build
```

[← 返回开发与协作](README.md)
