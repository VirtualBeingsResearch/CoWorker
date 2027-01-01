# `builtin:tool-script`（`plugins/tool-script`）

中文 · [English](README.en.md)

[← 返回运行时插件系统](../../docs/development/plugins.md)

提供 `tool_script` 工具，让模型在单个 JavaScript 或 Python 子进程脚本中以编程方式编排当前作用域内可调用的工具，支持循环、条件、并发扇出、实时工具发现和原生内容块选择性转交。

## 基本信息

| 项目 | 值 |
| :--- | :--- |
| 插件 ID | `builtin:tool-script` |
| 工作区包名 | `@coworker/plugin-tool-script` |
| 默认状态 | 默认启用（非 `critical` 业务插件，可通过插件管理界面停用） |
| 前端形态 | Tier 1 声明式设置（无独立浏览器 bundle，设置页由宿主 `SchemaForm` 渲染） |
| 运行时目标（`target`） | `node`（服务端清单显式声明 `target: 'node'`） |
| 依赖服务（`requires`） | `core:tools`（要求 `registerScopedFactory` 与作用域 `scope.tools` 调用入口） |
| 提供工具 | `tool_script`（每个 `main` / `sprite` / `bubble` 作用域各一个实例） |

## 提供的能力

`tool_script` 通过 `TOOL_SERVICE.registerScopedFactory` 按 `main` / `sprite` / `bubble` 作用域注册，调用参数如下：

| 参数 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `code` | string | 必填 | 要执行的脚本源码（非空） |
| `language` | string | `'js'` | `'js'`（Node.js，`process.execPath -e JS_BOOTSTRAP`）或 `'python'`（`resolvePython` 解析解释器 `-c PYTHON_BOOTSTRAP`） |
| `timeout_seconds` | integer | 配置 `defaultTimeoutSeconds`（60） | 单次脚本超时秒数（兼容别名 `timeout`），会被夹在 `1` 与配置 `maxTimeoutSeconds` 之间 |
| `output_limit` | integer | `8000` | 返回给模型的脚本文本字符上限，夹在 `1` 与 `PAGE_CHAR_MAX`（10,000）之间 |
| `on_error` | string | `'throw'` | 子调用失败处理：`'throw'` 抛出并中止脚本，或 `'return'` 返回 `{ ok: false, is_error: true }` 并继续执行 |

脚本内调用约定：

- 每次子调用只接受一个对象参数，写作 `tools.<name>({...})` 或 `tools.call(name, {...})`（Python 同样支持位置对象字典）。
- `tools` 上只暴露当前允许的工具名，可用 `typeof tools.<name> === 'function'` 判断。
- `tools.list()` 查询实时可用工具，`tools.names` 与 `tools.has(name)` 读取脚本启动时的快照；`tools.require` 调用不存在或不可用的工具时始终抛出。
- 工具描述与返回提示分别来自 `packages/i18n/catalogs/{zh-CN,en}/tool_schema.toml` 的 `tool_script` 条目和 `packages/i18n/catalogs/{zh-CN,en}/` 下 `tool_result.tool_script.*` 键；描述中包含当前预算、禁用名单与转交规则。

## 嵌套工具编排

`builtin:tool-script` 默认启用，为主线、精灵和气泡各提供一个 `tool_script` 实例。它没有独立浏览器包，通过共享插件管理界面启停，通过声明式设置页面管理预算。停用代码执行插件仍可使用脚本编排，停用脚本编排插件也保留代码执行能力。

`ToolScopeRegistry` 向每个工厂注入只读的 `scope.tools` 调用入口。`names()` 和 `isAvailable()` 动态读取当前注册表，反映继承的插件工具和拦截规则。`invoke()` 通过同一注册表分派调用，并组合调用、工厂和作用域的取消信号，保留调用者 owner、inline 模式、派生调用 ID、错误及召回记忆 ID。主线、精灵和气泡在装配时通过 `createToolInvocationObserver` 提供 `toolObserver`，将嵌套调用和显式技能加载记录到所属运行时的交互日志与用量统计。通用 SDK 和宿主无需增加脚本专用契约。

工厂卸载先移除工具，再取消其运行域。作用域关闭也会取消该运行域。脚本资源包取消正在运行的脚本，终止脚本子进程树，取消排队调用，向正在执行的子工具传递取消信号，并等待脚本执行 Promise 结束后完成回收。已经分派的子工具需要配合取消信号停止自身工作。保存的调用入口在取消后无法继续调用，重新启用会创建全新资源包。脚本子进程仍具有安全模型中说明的操作系统权限。

工具注册跟随作用域插件挂载。停用插件会从所有活动作用域移除其 schema，重新启用后恢复。双语描述已同步当前限制和预算，描述变更会影响提示缓存前缀。

## 列出脚本可用工具

`tools.list()` 返回当前作用域可调用工具的名称数组。JavaScript 返回 Promise，需要 await。脚本通过显式返回或打印输出结果，单独的表达式或局部变量赋值不会输出该值。

```js
return await tools.list()
```

```python
result = tools.list()
```

调试输出可以在 JavaScript 中使用 `console.log(JSON.stringify(await tools.list()))`，在 Python 中使用 `print(tools.list())`。实际返回 `[]` 表示当前作用域经过可见性、拦截和禁用过滤后没有剩余工具。`tools.list()` 查询实时作用域，`tools.names` 和 `tools.has(name)` 使用脚本启动时的快照。查询工具列表不会执行子工具，也不消耗调用次数配额。

## 配置与默认值

插件配置存放在 `plugins.config['builtin:tool-script']`，经 `toolScriptConfigSchema` 严格校验（**未知配置键直接拒绝**，所有值必须为安全整数且落在允许范围内，且 `defaultTimeoutSeconds` 不得大于 `maxTimeoutSeconds`）。没有桥接的旧顶层配置段，也没有对应的 `*_` 环境变量。

Tier 1 声明式设置通过 `server:web.ui` 贡献（`settingsGroup: 'tools'`、`navId: 'tool-script'`、`order: 25`），`binding` 为 `{ mode: 'plugin_config', pluginId: 'builtin:tool-script' }`，全部 7 个字段标记 `hotReload: true`。插件通过 `ctx.config.onUpdate` 就地更新闭包内的配置引用，下一次调用即读取新预算，不重启插件 Fiber。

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

## 安全与运行边界

- **子进程与协议隔离**：脚本作为独立子进程运行，工作目录固定为该作用域的 `workspaceRoot`（Python 解释器从 `scope.pythonCwd ?? workspaceRoot` 解析）。`stdio` 使用四个管道（`['pipe', 'pipe', 'pipe', 'pipe']`），其中 fd 3 专用于脚本桥接器与宿主之间的私有 JSON-line 协议通信，脚本的 `stdout` / `stderr`（fd 1 / fd 2）不会被协议帧污染。非 Windows 平台子进程使用独立进程组（`detached: true`）以便超时时按进程树终止（`killProcessTree`）。Python 子进程额外注入 `UTF8_ENV` 与 `PYTHONUNBUFFERED: '1'`。
- **操作系统权限**：脚本子进程与脚本内调用的子工具都以宿主进程的操作系统用户权限运行；资源预算（调用次数、并发、超时、字节数）只约束模型脚本行为，不构成操作系统沙箱，也不替代工作区写权限校验。
- **取消与生命周期隔离**：每个作用域的脚本工具拥有独立 `AbortController`，与 `scope.signal` 及单次调用的 `context.signal` 组合（`AbortSignal.any`）；`dispose` 先 `controller.abort()` 并等待全部在途执行 Promise 完成（`Promise.allSettled`），保证旧作用域的工具调用入口在取消后无法再发起新调用。

## 相关文档

- [核心概念（作用域与工具）](../../docs/architecture/concepts.md)
- [运行时插件系统](../../docs/development/plugins.md)

## 验证命令

```bash
pnpm test plugins/tool-script/
```
