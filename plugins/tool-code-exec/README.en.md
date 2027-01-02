# `builtin:tool-code-exec` (`plugins/tool-code-exec`)

[中文](README.md) · English

[← Back to CoWorker Runtime Plugin System](../../docs/development/plugins.en.md)

Owns isolated code job runners (`CodeJobRunner`) per `main` / `sprite` / `bubble` scope, exposing `execute_code`, `get_code_result`, and `kill_code_job` and publishing job completion events onto the owning runtime's `code_job_done` hub.

## Basic Information

| Item | Value |
| :--- | :--- |
| Plugin ID | `builtin:tool-code-exec` |
| Workspace package | `@coworker/plugin-tool-code-exec` |
| Default status | Enabled by default (non-`critical` business tool plugin, disablable) |
| Frontend tier | Tier 1 declarative config (`server:web.ui` `declarativeConfig`, no browser bundle) |
| Required services (`requires`) | `core:tools` (requires `registerScopedFactory`, otherwise throws in `apply`) |
| Runtime dependencies | `resolvePython` from `@coworker/memory`; process primitives `spawnShell` / `killProcessTree` / `UTF8_ENV` / `findPowerShell` from `@coworker/core` |

## Capabilities

- **Per-scope runners**: every `main` / `sprite` / `bubble` scope gets its own `CodeJobRunner` built by `createCodeExecScopeFactory`, bound to `scope.codeHardTimeoutMs` (`hardTimeoutMs`) and `scope.pythonCwd ?? scope.workspaceRoot` (`pythonCwd`, so worktree bubbles still resolve Python from the main project). Runners execute `node`, `shell`, and `python` jobs with statuses `running` / `done` / `killed` / `timed_out`.
- **Tools**:

| Tool | Main arguments | Behavior |
| :--- | :--- | :--- |
| `execute_code` | `code` (required), `language` (`'node'` \| `'shell'` \| `'python'`, default `'node'`), `timeout_seconds` (alias `timeout`), `cwd` (resolved relative to `workspaceRoot`, must exist), `output_limit` (default `PAGE_CHAR_LIMIT` = 3000), `block` | Starts a job; if still running after the quick-wait window, returns a job ID and (in scopes with an inbox) schedules a completion notice. `block: true` takes effect only in bubble scopes (bubbles have no inbox and wait for completion); main and sprite ignore `block` |
| `get_code_result` | `job_id` (required), `offset`, `limit` | Queries status and paginated output; reading a finished job cancels any undelivered completion notice (running jobs keep theirs) |
| `kill_code_job` | `job_id` (required) | Terminates a running job via `killProcessTree` and silences its completion notice; finished jobs return their current status |

- **`code_job_done` publication**: when `scope.codeJobDone` is present, `runner.onJobFinished` forwards finished job snapshots (`job_id`, `language`, `status`, `exit_code`, `stdout`, `stderr`) into the owning runtime's `CodeJobEventHub` for `AgentRuntime` and `LifecycleTriggerSource` without coupling them to the concrete runner type.
- **Declarative settings** (`server:web.ui`): `navId: 'tool-code-exec'`, `settingsGroup: 'tools'`, `order: 20`, with field `codeHardTimeout` bound to `plugins.config['builtin:tool-code-exec']` and hot-reloadable.

## Configuration and Defaults

This plugin declares an explicit SDK `configSchema` (`codeHardTimeout` seconds, default `300`) and reads it dynamically via `ctx.config`; its Tier 1 declarative binding is `{ mode: 'plugin_config', pluginId: 'builtin:tool-code-exec' }`:

| Config key | Legacy source (compatibility) | Default | Accepted values | When it applies |
| :--- | :--- | :--- | :--- | :--- |
| `codeHardTimeout` | `agent.code_hard_timeout` (`admin_config.json` override > env `AGENT__CODE_HARD_TIMEOUT` > `300`) | `300` (seconds, i.e. 300,000 ms) | Integer between 1 and 86400 (seconds) | Seed precedence: `plugins.config['builtin:tool-code-exec'].codeHardTimeout` > legacy `agent.code_hard_timeout` > env > default; `ctx.config.onUpdate` immediately updates every existing `CodeJobRunner` and future scopes without restart |

- **Legacy interface**: old `PATCH /api/admin/config` writes to `agent.code_hard_timeout` are still forwarded by the plugin's exported legacy bridge into `plugins.config['builtin:tool-code-exec']` (the old key keeps its restart-required semantics); the new `plugins.config` path hot-updates runner hard timeouts.

- A single `execute_code` call may request a shorter `timeout_seconds`, but the effective timeout is always clamped to `runner.hardTimeoutMs` (minimum 500 ms).

## Security and Runtime Boundaries

- **Process privileges**: child processes spawned by `execute_code` (Node/Shell/Python) run with the same operating-system user permissions as the Coworker host. `cwd` is resolved relative to `scope.workspaceRoot`, but the tool itself is not an OS filesystem sandbox.
- **Division of labor with `@coworker/core` process primitives**: shared pure process primitives (`spawnShell`, `killProcessTree`, `UTF8_ENV`) remain in `@coworker/core` at `runtime/processExec.ts`, shared by this plugin and host `CommandProbeTriggerSource` so encoding and process behavior agree. Disabling this plugin removes code job tools only — it never removes core process primitives or breaks command probe triggers.
- **Scope and disable teardown**: `CodeJobRunner.dispose()` is returned as the scoped bundle's `dispose`. Whichever happens first — business scope closure or plugin disable — triggers the scope binding's idempotent `dispose` exactly once per scope, killing every running job in that runner (process tree / `taskkill` group termination) and clearing timers.

## Related Documentation

- [Core Concepts (tools and scopes)](../../docs/architecture/concepts.en.md)
- [Runtime Plugin System](../../docs/development/plugins.en.md)

## Verification Commands

```bash
pnpm test plugins/tool-code-exec/
```
