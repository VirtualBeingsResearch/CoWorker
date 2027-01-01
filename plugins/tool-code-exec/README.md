# `builtin:tool-code-exec`（`plugins/tool-code-exec`）

中文 · [English](README.en.md)

[← 返回运行时插件系统](../../docs/development/plugins.md)

托管按 `main` / `sprite` / `bubble` 作用域各自独立的代码作业运行器（`CodeJobRunner`），提供 `execute_code`、`get_code_result` 与 `kill_code_job` 三个工具，并把作业完成事件发布到所属运行时的 `code_job_done` 事件枢纽。

## 基本信息

| 项目 | 值 |
| :--- | :--- |
| 插件 ID | `builtin:tool-code-exec` |
| 工作区包名 | `@coworker/plugin-tool-code-exec` |
| 默认状态 | 默认启用（非 `critical` 业务工具插件，可停用） |
| 前端形态 | Tier 1 声明式配置（`server:web.ui` `declarativeConfig`，无独立前端 bundle） |
| 依赖服务（`requires`） | `core:tools`（要求 `registerScopedFactory`，否则在 `apply` 抛错） |
| 运行时依赖 | `@coworker/memory` 的 `resolvePython`（解析 Python 解释器）；进程原语 `spawnShell` / `killProcessTree` / `UTF8_ENV` / `findPowerShell` 来自 `@coworker/core` |

## 提供的能力

- **作用域运行器**：每个 `main` / `sprite` / `bubble` 作用域在工厂 `createCodeExecScopeFactory` 中各自创建独立的 `CodeJobRunner`，绑定该作用域的 `hardTimeoutMs`（来自 `scope.codeHardTimeoutMs`）与 `pythonCwd`（`scope.pythonCwd ?? scope.workspaceRoot`，保证 worktree 气泡的 Python 解释器仍从主工程解析）。运行器支持 `node`、`shell`、`python` 三种作业语言（`CodeJobStatus`：`running` / `done` / `killed` / `timed_out`）。
- **工具列表**：

| 工具名 | 主要参数 | 行为 |
| :--- | :--- | :--- |
| `execute_code` | `code`（必填）、`language`（`'node'` \| `'shell'` \| `'python'`，默认 `'node'`）、`timeout_seconds`（别名 `timeout`）、`cwd`（相对 `workspaceRoot` 解析，必须已存在）、`output_limit`（默认 `PAGE_CHAR_LIMIT` = 3000）、`block` | 启动代码作业；若在快速等待窗口内未结束则返回作业 ID 并（在有 inbox 的作用域）登记完成回执。`block: true` 仅在气泡作用域生效（泡泡无 inbox，直接等待作业结束）；主线与精灵忽略 `block` |
| `get_code_result` | `job_id`（必填）、`offset`、`limit` | 查询作业状态与分页输出；已完成作业读取后会取消尚未送达的完成回执（运行中作业保留回执） |
| `kill_code_job` | `job_id`（必填） | 通过 `killProcessTree` 终止运行中的作业，并静默其后续完成通知；已结束作业返回当前状态提示 |

- **`code_job_done` 事件发布**：当 `scope.codeJobDone` 存在时，通过 `runner.onJobFinished` 把每个结束的作业快照（`job_id`、`language`、`status`、`exit_code`、`stdout`、`stderr`）发布给所属运行时的 `CodeJobEventHub`，供 `AgentRuntime` 与 `LifecycleTriggerSource` 消费，无需感知具体运行器类型。
- **声明式设置**（`server:web.ui`）：`navId: 'tool-code-exec'`、`settingsGroup: 'tools'`、`order: 20`，字段 `codeHardTimeout` 绑定到 `plugins.config['builtin:tool-code-exec']` 且支持热更新。

## 配置与默认值

本插件声明显式 SDK `configSchema`（`codeHardTimeout` 秒数，默认 `300`）并通过 `ctx.config` 动态读取；Tier 1 声明式绑定为 `{ mode: 'plugin_config', pluginId: 'builtin:tool-code-exec' }`：

| 配置键 | 旧配置来源（兼容） | 默认值 | 合法值 | 生效方式 |
| :--- | :--- | :--- | :--- | :--- |
| `codeHardTimeout` | `agent.code_hard_timeout`（`admin_config.json` 覆盖 > 环境变量 `AGENT__CODE_HARD_TIMEOUT` > `300`） | `300`（秒，对应 300,000 ms） | 1–86400 的整数（秒） | 种子优先级为 `plugins.config['builtin:tool-code-exec'].codeHardTimeout` > 旧 `agent.code_hard_timeout` > 环境变量 > 默认值；`ctx.config.onUpdate` 立即更新所有已创建 `CodeJobRunner` 与后续作用域，无需重启 |

- **旧接口兼容**：旧 `PATCH /api/admin/config` 写入 `agent.code_hard_timeout` 仍由插件导出的 legacy bridge 转发到 `plugins.config['builtin:tool-code-exec']`（旧键保持重启提示语义）；`plugins.config` 新路径直接热更新运行器硬超时。

- `execute_code` 单次调用可通过 `timeout_seconds` 请求较短超时，但实际超时会被夹在 `runner.hardTimeoutMs` 上限以内（最小 500 ms）。

## 安全与运行边界

- **进程权限**：`execute_code` 执行的 Node/Shell/Python 子进程拥有与 Coworker 宿主相同的操作系统用户权限；`cwd` 在 `scope.workspaceRoot` 基础上解析，但工具本身不构成操作系统级文件系统沙箱。
- **与 `@coworker/core` 进程原语分工**：跨插件共享的纯进程原语（`spawnShell`、`killProcessTree`、`UTF8_ENV`）保留在 `@coworker/core` 的 `runtime/processExec.ts`，供本插件与宿主 `CommandProbeTriggerSource` 共享同一编码与进程行为。因此停用本插件只移除代码作业工具，不会移除核心进程原语或破坏宿主探测触发器。
- **作用域与停用回收**：`CodeJobRunner.dispose()` 作为作用域资源包的 `dispose` 注册，任一方向先发生（业务作用域关闭或插件停用）都会通过作用域绑定的幂等 `dispose` 终止该运行器下全部运行中的作业（按进程组/`taskkill` 杀进程树）并清理计时器，每个作用域恰好回收一次。

## 相关文档

- [核心概念（工具与作用域）](../../docs/architecture/concepts.md)
- [运行时插件系统](../../docs/development/plugins.md)

## 验证命令

```bash
pnpm test plugins/tool-code-exec/
```
