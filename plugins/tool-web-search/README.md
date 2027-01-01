# `builtin:tool-web-search`（`plugins/tool-web-search`）

中文 · [English](README.en.md)

[← 返回运行时插件系统](../../docs/development/plugins.md)

托管 `search_web` 与 `fetch_url` 两个网页搜索/抓取工具，提供多搜索引擎后端策略、Readability 正文提取与独立的设置面板。

## 基本信息

| 项目 | 值 |
| :--- | :--- |
| 插件 ID | `builtin:tool-web-search` |
| 工作区包名 | `@coworker/plugin-tool-web-search` |
| 默认状态 | 默认启用（非 `critical` 业务工具插件，可停用） |
| 前端形态 | Tier 2 动态 ESM 设置面板（`src/web/` + `locales/{zh-CN,en}.json`） |
| 依赖服务（`requires`） | `core:tools`（要求 `registerScopedFactory`） |
| 运行时依赖 | `@mozilla/readability`（网页正文提取）、`linkedom`（DOM 解析）、`turndown`（HTML 转 Markdown），均随本插件 `dependencies` 安装 |

## 提供的能力

- **搜索与抓取工具**（`src/webTools.ts`）：
  - `search_web`：按配置的搜索引擎顺序与策略发起搜索，支持 `auto`（按 `providerOrder` 依次尝试可用后端、跳过 `disabledProviders`）与 `fixed`（固定使用 `provider` 指定后端）两种 `strategy`。支持的后端包括 `ddgs`（默认，`ddgsBackend` 默认 `'auto'`）、`bocha`、`zhipu`、`zhipu_prime`（智谱 Coding Plan 搜索）、`deepseek`、`qianfan`、`linkai`、`anysearch`、`serply`、`tavily`、`searxng`、`keenable` 等（具体可用性取决于对应 API Key 或 Base URL 是否配置）。
  - `fetch_url`：抓取网页内容，使用 `linkedom` 解析 HTML、`@mozilla/readability` 提取正文、`turndown` 转为 Markdown 返回。
  - **异步与内联回执**：主线工具结果慢于快速等待窗口且当前调用没有 owner 且非 inline（例如不是来自 `tool_script` 的同步调用）时，转入后台执行并把结果以 `web_async` 事件推入作用域 inbox；没有 inbox 的调用方或 inline 调用则阻塞到完成。每个非泡泡作用域的工具资源包带独立 `AbortController`，停用时中止在途请求。
- **作用域注册**：通过 `TOOL_SERVICE.registerScopedFactory` 注册，`main` 与 `sprite` 作用域各自挂载绑定 `scope.inbox` 的 `search_web` / `fetch_url`；对 `bubble` 返回 `undefined`（泡泡无独立 inbox，继承主线的工具并直接阻塞等待返回）。
- **前端槽位**（`src/web/index.tsx`，`target: 'browser'`）：
  - `web:admin.settings.panel`（`registerKeyed`，key `web_search`，选项 `priority: -5`）：`group: 'web_search'`、`settingsGroup: 'runtime'`、`order: 5`，挂载 `WebSearchSettingsPage`（含 `SearchBackendOrderEditor` 后端顺序编辑器、`searchFields` 策略/固定后端/超时字段搜索索引）。
  - Node 侧通过 `server:web.ui` 的 `clientBundle`（`resolvePluginWebBundle`）声明前端包；`locales/{zh-CN,en}.json` 由浏览器端 `i18n.register` 注册。

## 配置与默认值

插件运行时配置类型为 `WebSearchProviderConfig`（定义在 `@coworker/server-contracts`），存储于 `plugins.config['builtin:tool-web-search']`，并由 `webSearchPluginConfigSchema` 校验。

`configSchema` 核心校验规则：
- 必须是普通对象（`undefined` / `null` 视为 `{}`）。
- `strategy` 只能是 `'auto'` 或 `'fixed'`。
- `timeoutSeconds` 必须是大于 0 的有限数。
- `providerOrder` 与 `disabledProviders`（若提供）必须是字符串数组。

配置键与顶层 `web_search.*` 映射（`webSearchConfigFromSection` 与 `createWebSearchLegacyBridge()` 位于 `plugins/tool-web-search/src/`）：

| 插件配置键 | 顶层配置键（`web_search.*`） | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `strategy` | `strategy` | `'auto'` | `'auto'` 自动按序回退 / `'fixed'` 固定后端 |
| `provider` | `provider` | `'ddgs'` | `fixed` 策略使用的默认后端 |
| `providerOrder` | `provider_order` | 由环境/默认列表决定 | 自动策略下后端尝试顺序 |
| `disabledProviders` | `disabled_providers` | `[]` | 禁用的后端列表 |
| `timeoutSeconds` | `timeout_seconds` | `30` | 单次搜索请求超时（秒） |
| `ddgsBackend` | `ddgs_backend` | `'auto'` | DDGS 具体子后端 |
| 各后端 Key / Base URL / 开关 | `bocha_api_key`、`zhipu_api_key`、`zhipu_api_base`、`zhipu_search_engine`、`zhipu_prime_api_key`、`zhipu_prime_api_base`、`deepseek_api_key`、`deepseek_api_base`、`qianfan_api_key`、`linkai_api_key`、`anysearch_api_key`、`serply_api_key`、`tavily_api_key`、`searxng_url`、`keenable_api_key` 等 | 大多为空字符串；`zhipu_api_base` 默认 `https://open.bigmodel.cn/api/paas/v4`，`zhipu_prime_api_base` 默认 `https://open.bigmodel.cn/api/mcp/web_search_prime/mcp`，`deepseek_api_base` 默认 `https://api.deepseek.com`，`tavily_search_depth` 默认 `'basic'` | 各搜索引擎凭据与端点配置；另有 `zhipu_use_llm_key`、`deepseek_use_llm_key` 等布尔开关控制是否复用 `llm.*` 模型 Key |

- **持久化与桥接**：顶层 `web_search.*`（以及共享的 `llm.zhipu_api_key` / `llm.deepseek_api_key`）仍是持久化表面。
  - **启动种子**：装配层调用 `webSearchConfigFromSection(effective['web_search'], effective['llm'])` 生成 `initialWebSearchConfig` 作为种子，再叠加已持久化的 `plugins.config['builtin:tool-web-search']`（后者显式字段优先）。
  - **热更新**：`PATCH /api/admin/config` 修改 `web_search.*` 或 `llm.zhipu_api_key` / `llm.deepseek_api_key` 时，通用 `PluginSectionBridge` 管线（由本插件导出的 `createWebSearchLegacyBridge()` 提供触发条件、映射与密钥路径）调用 `pluginHost.updateConfig('builtin:tool-web-search', next)`。若校验失败返回 `422` 且不写入磁盘。设置面板同时支持通过 `secrets` 与 `clear_overrides` 字段管理密钥与清除覆盖项。
  - **就地生效**：插件通过 `ctx.config.onUpdate` 更新闭包变量 `liveConfig`，`getSearchConfig()` 在每次工具调用时实时读取，无需重新注册工具或重启 Fiber。
- **敏感配置脱敏（`secretConfigPaths`）**：`bochaApiKey`、`zhipuApiKey`、`zhipuPrimeApiKey`、`deepseekApiKey`、`qianfanApiKey`、`linkaiApiKey`、`anysearchApiKey`、`serplyApiKey`、`tavilyApiKey`、`keenableApiKey`、`llmZhipuApiKey`、`llmDeepseekApiKey`（对应顶层桥接路径如 `web_search.bocha_api_key` 等由插件 bridge 导出的 `secretRelPaths` 脱敏）。

## 安全与运行边界

- **密钥脱敏**：所有搜索引擎 API Key 在管理配置快照中脱敏，前端密钥输入框留空表示保持原值；不要将真实 API Key 写入日志或文档示例。
- **SSRF 与网络访问**：`fetch_url` 与搜索后端请求通过宿主 `fetch`（可注入 `fetchImpl`）访问外部网络，超时受 `timeoutSeconds` 约束；工具不在进程内执行远端返回的 JavaScript（仅做 HTML 解析与文本/Markdown 转换）。
- **停用回收**：停用插件会从主线与所有精灵作用域撤销 `search_web` 与 `fetch_url` 工具注册（泡泡因继承主线工具同步失去可用性），中止各作用域 `AbortController` 取消在途搜索请求并释放前端 `clientBundle` 与设置面板槽位；持久化的 `web_search` 配置保留供重新启用后使用。

## 相关文档

- [核心概念（工具与作用域）](../../docs/architecture/concepts.md)
- [运行时插件系统](../../docs/development/plugins.md)

## 验证命令

```bash
pnpm test plugins/tool-web-search/
```
