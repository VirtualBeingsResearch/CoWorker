# `builtin:tool-browser`（`plugins/tool-browser`）

中文 · [English](README.en.md)

[← 返回运行时插件系统](../../docs/development/plugins.md)

托管一个跨作用域共享的 Chromium 会话存储（`BrowserSessionStore`），按 `main` / `sprite` / `bubble` 作用域提供网页自动化工具 `browser_*`，并在停用或作用域关闭时回收浏览器会话。

## 基本信息

| 项目 | 值 |
| :--- | :--- |
| 插件 ID | `builtin:tool-browser` |
| 工作区包名 | `@coworker/plugin-tool-browser` |
| 默认状态 | 默认启用（非 `critical` 业务工具插件，可随时停用） |
| 前端形态 | Tier 1 声明式配置卡（纯状态说明卡，无独立前端 bundle） |
| 依赖服务（`requires`） | `core:tools`（要求宿主工具服务支持 `registerScopedFactory`，否则拒绝加载并抛错） |
| 可选依赖服务（`optionalRequires`） | `server:host_env` |
| 可选运行时依赖（`optionalDependencies`） | `playwright`（`^1.66.0`，随本插件包安装；运行时也可回退尝试 `playwright-core`） |

## 提供的能力

通过 `TOOL_SERVICE.registerScopedFactory` 注册作用域工具工厂，提供以下 7 个工具（定义于 `src/browserTools.ts`）：

| 工具名 | 用途 |
| :--- | :--- |
| `browser_open` | 启动浏览器并导航到指定 URL（支持 `headless`、视口宽高、`timeout_ms`），返回 `session_id` |
| `browser_action` | 在会话页面执行交互操作（`click`、`type`、`fill`、`select`、`hover`、`press_key`、`navigate`、`scroll`、`wait`、`evaluate`） |
| `browser_screenshot` | 对页面截图并保存为 PNG 文件，返回文件路径（支持 `full_page`、可选 `filename`） |
| `browser_get_content` | 获取页面文本或 HTML（`fmt: 'text' \| 'html'`，支持 CSS `selector` 与 `start` 分页，单次最多 3000 字符） |
| `browser_close` | 关闭指定会话并返回其中所有页面的标题与链接 |
| `browser_view` | 对页面截图并直接作为图片内容返回给视觉模型（支持 `full_page`、`full_resolution`） |
| `browser_list_sessions` | 列出当前调用者 owner 名下的活跃会话及其 URL |

- **按作用域分派与归属**：
  - `main` 与 `sprite` 作用域：工厂返回上述 `browser_*` 工具集（`createBrowserTools`），精灵作用域的 `defaultOwner` 设为 `scope.scopeId`（主线为 `'main'`），并注入 `imageMaxDimension`。
  - `bubble` 作用域：工厂返回 `{ tools: [] }`，泡泡继承主线注册表中的 `browser_*` 工具（调用时通过 `ToolContext.owner` 标识自身），但工厂绑定保证泡泡关闭时执行 `store.closeByOwner(scope.scopeId)` 回收该泡泡打开的全部会话；已关闭泡泡 owner 的后续调用会被 `assertOwnerLive` 拒绝。
- **声明式界面**（`server:web.ui`，key `settings`）：`binding` 为 `{ mode: 'plugin_config', pluginId: 'builtin:tool-browser' }`，`settingsGroup: 'tools'`、`navId: 'tool-browser'`、`order: 10`。唯一卡片 `runtime` 的 `fields` 为空，展示 `locales/{zh-CN,en}.json` 中的运行状态说明。

## 配置与默认值

- **显式 `configSchema`，无可配置运行参数**：本插件声明 `configSchema`（仅接受空对象并拒绝未知字段），不读取 `ctx.config`；`declarativeConfig` 绑定仅用于呈现说明卡片（字段列表为空）。
- **惰性加载**：插件 `apply` 时不启动 Chromium。首次实际调用浏览器工具时，`BrowserSessionStore` 才通过 `import('playwright')`（失败后尝试 `import('playwright-core')`）惰性加载驱动并启动 Chromium。
- **截图存储目录**：通过 `NODE_HOST_ENV_SERVICE` 解析，默认 `<pluginDataDir>/browser_screenshots`（`pluginDataDir` 为宿主按插件 ID 隔离的目录；旧版本写入 `<dataDir>/browser_screenshots` 的文件保留在原路径可继续读取）。显式 `options.dataDir` 仍作为测试/嵌入方覆盖，无宿主环境时回退 `<cwd>/browser_screenshots`。

## 安全与运行边界

- **Playwright 可选依赖缺失**：`playwright` 位于 `optionalDependencies`。若运行环境未安装 `playwright` / `playwright-core` 或未安装 Chromium 浏览器二进制，惰性加载会抛出明确错误（提示执行 `pnpm install` 与 `pnpm run browser:install chromium`），而不是在插件启动时使整个插件加载失败。
- **会话归属与隔离**：`BrowserSessionStore` 按 owner（`main`、精灵 `scopeId`、泡泡 `scopeId`）管理会话。访问其他 owner 的 `session_id` 会抛出跨 owner 会话拒绝错误，`browser_list_sessions` 也只返回当前调用者自己的会话；会话列表按线程隔离，避免不同精灵或泡泡互相操作对方的页面。浏览器工具不具备独立操作系统沙箱——页面内的脚本与下载运行在宿主 Chromium 进程权限下，访问外部网络时同样受部署网络环境约束。
- **停用回收顺序**：宿主按严格 LIFO 执行清理栈。插件先通过 `ctx.effect(() => dispose, 'browser:session-store')` 登记存储清理，再调用 `tools.registerScopedFactory(factory)`（其自身登记在 `ctx.effect` 栈上），因此卸载时先从所有工具作用域注销 `browser_*` 并等待各作用域 `closeByOwner` 完成，最后执行 `store.stop()` 关闭整个共享会话存储；同一过程对每个绑定幂等，无论作用域先关闭还是插件先停用都只回收一次。

## 相关文档

- [核心概念（作用域与工具）](../../docs/architecture/concepts.md)
- [运行时插件系统](../../docs/development/plugins.md)

## 验证命令

```bash
pnpm test plugins/tool-browser/
```
