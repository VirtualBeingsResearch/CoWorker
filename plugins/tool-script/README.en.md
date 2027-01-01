# `builtin:tool-script` (`plugins/tool-script`)

[中文](README.md) · English

[← Back to CoWorker Runtime Plugin System](../../docs/development/plugins.en.md)

Provides the `tool_script` tool so the model can orchestrate tools callable in the current scope programmatically inside a single JavaScript or Python subprocess script, with loops, conditionals, concurrent fan-out, live tool discovery, and selective native content block forwarding.

## Basic Information

| Item | Value |
| :--- | :--- |
| Plugin ID | `builtin:tool-script` |
| Workspace package | `@coworker/plugin-tool-script` |
| Default status | Enabled by default (non-`critical` business plugin, disablable from the shared Plugins console) |
| Frontend tier | Tier 1 declarative settings (no separate browser bundle; rendered by the host `SchemaForm`) |
| Runtime target (`target`) | `node` (explicitly declared in the server manifest) |
| Required services (`requires`) | `core:tools` (requires `registerScopedFactory` and the scope `scope.tools` invoker) |
| Tool provided | `tool_script` (one instance per `main` / `sprite` / `bubble` scope) |

## Capabilities

`tool_script` is registered per `main` / `sprite` / `bubble` scope via `TOOL_SERVICE.registerScopedFactory` and accepts these arguments:

| Argument | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `code` | string | Required | Script source code (must be non-empty) |
| `language` | string | `'js'` | `'js'` (Node.js via `process.execPath -e JS_BOOTSTRAP`) or `'python'` (via `resolvePython` with `-c PYTHON_BOOTSTRAP`) |
| `timeout_seconds` | integer | Config `defaultTimeoutSeconds` (60) | Per-run timeout in seconds (alias `timeout`), clamped between `1` and `maxTimeoutSeconds` |
| `output_limit` | integer | `8000` | Maximum script text characters returned to the model, clamped between `1` and `PAGE_CHAR_MAX` (10,000) |
| `on_error` | string | `'throw'` | Child failure handling: `'throw'` aborts the script, `'return'` returns `{ ok: false, is_error: true }` and continues |

In-script calling conventions:

- Every child call takes one object argument: `tools.<name>({...})` or `tools.call(name, {...})` (Python likewise passes a dict).
- Only currently allowed tool names exist on `tools`, so `typeof tools.<name> === 'function'` reliably tests availability.
- `tools.list()` queries live availability, `tools.names` and `tools.has(name)` read the script-start snapshot, and `tools.require` always throws when a tool is missing or unavailable.
- Tool descriptions and result messages come from `tool_script` in `packages/i18n/catalogs/{zh-CN,en}/tool_schema.toml` and `tool_result.tool_script.*` keys in `packages/i18n/catalogs/{zh-CN,en}/`, listing current budgets, forbidden tools, and forwarding rules.

## Nested Tool Orchestration

`builtin:tool-script` is default-enabled and contributes one `tool_script` instance to each main, sprite, and bubble scope. It has no separate browser bundle. The shared Plugins console controls enablement and declarative settings control budgets. Disabling code execution leaves script orchestration available, and disabling script orchestration leaves code execution available.

`ToolScopeRegistry` injects a read-only `scope.tools` invoker into each factory. `names()` and `isAvailable()` inspect the current registry dynamically, including inherited plugin tools and interception rules. `invoke()` dispatches through that same registry and combines the call signal with the factory and scope cancellation signals. It preserves the caller owner, inline mode, derived tool-call IDs, errors, and recalled memory IDs. Main, sprite, and bubble assembly supply `toolObserver` through `createToolInvocationObserver` so nested calls and explicit skill loads reach the owning runtime's interaction log and usage statistics. The generic SDK and host have no script-specific contracts.

Unloading a factory first removes its tools and then aborts its cancellation domain. Scope closure also aborts that domain. The script bundle cancels active runs, kills script subprocess trees, aborts queued calls, signals active child tools, and waits for script execution promises before disposal completes. Child tools must cooperate with their abort signal to stop work already dispatched. Captured invokers cannot dispatch further calls after cancellation, and re-enabling creates fresh bundles. Script subprocesses retain the operating-system permissions documented in the security model.

The tool schema order follows scoped plugin attachment. Disabling removes `tool_script` from every active scope and re-enabling restores it. The bilingual descriptions list the current restrictions and budget defaults. Changes to these descriptions alter prompt-cache prefixes.

## Listing Script Tools

`tools.list()` returns an array of callable tool names in the current scope. JavaScript returns a Promise, so await it. Scripts output values through explicit return or printing. A standalone expression or assignment to a local variable produces no output.

```js
return await tools.list()
```

```python
result = tools.list()
```

For diagnostic output, use `console.log(JSON.stringify(await tools.list()))` in JavaScript or `print(tools.list())` in Python. An actual `[]` means no tools remain after current scope visibility, interception, and forbidden-tool filtering. `tools.list()` queries the live scope. `tools.names` and `tools.has(name)` use the script-start snapshot. Discovery does not invoke a child tool or consume the call quota.

## Configuration and Defaults

Plugin config lives at `plugins.config['builtin:tool-script']` and is validated strictly by `toolScriptConfigSchema` (**unknown keys are rejected**, every value must be a safe integer within its allowed range, and `defaultTimeoutSeconds` must not exceed `maxTimeoutSeconds`). There is no bridged legacy top-level section and no dedicated environment variable.

Tier 1 declarative settings are contributed on `server:web.ui` (`settingsGroup: 'tools'`, `navId: 'tool-script'`, `order: 25`) with `binding: { mode: 'plugin_config', pluginId: 'builtin:tool-script' }` and `hotReload: true` on all 7 fields. The plugin's `ctx.config.onUpdate` handler updates a closure-held reference in place so the next invocation reads the new budgets without restarting the plugin fiber.

### Script Budgets and Nested Results

The declarative Tool Script settings page uses plugin configuration and requires no separate browser bundle. Save configuration through the shared plugin API or the settings page. Changes apply to the next invocation in existing main, sprite, and bubble scopes. Active scripts keep their initial budgets.

| Configuration | Default | Accepted values |
| --- | --- | --- |
| `maxCalls` | 200 | Nonnegative safe integer, 0 disables the count limit |
| `maxConcurrency` | 6 | Integer from 1 to 256 |
| `maxContentBlocks` | 8 | Integer from 0 to 256, 0 disables native block forwarding |
| `maxContentBytes` | 8388608 (8 MiB) | Integer from 0 to 67108864 (64 MiB), 0 disables native block forwarding |
| `defaultTimeoutSeconds` | 60 | Integer from 1 to 86400, at most `maxTimeoutSeconds` |
| `maxTimeoutSeconds` | 300 | Integer from 1 to 86400 |
| `maxRefusedCalls` | 100 | Positive safe integer |

Reads and writes share the same call budget. There is no separate write-tool name list or write quota. Concurrency, deadlines, refused-call protection, cancellation, spill retention, scope interception, and nested-call accounting remain active when `maxCalls=0`. The removed `maxWriteCalls` embedder option and `TOOL_SCRIPT_WRITE_TOOLS` export are no longer supported.

Only `tool_script`, `restart_self`, `sleep`, `breathe`, `switch_model`, `clear_short_term_memory`, `bubble_done`, and `bubble_wait_input` remain blocked. Other tools still require visibility and permission in the current scope. Code tasks retain their native runner ownership and background lifetime. Script completion, timeout, or cancellation does not implicitly terminate jobs already handed to the code runner. Use `kill_code_job` or dispose the owning code scope to terminate them.

`call_client_tool` returns a dispatch acknowledgment and call ID. It does not await client execution. The native dispatch completes the current HTTP turn unless a batch was prepared by the native caller. Script `Promise.all` and Python `tools.parallel` do not prepare a client batch. Subsequent dispatches to the same conversation require another active HTTP turn. The channel continues validating participant and conversation, native-name restrictions, and bubble pinning.

Child replies include `content_blocks` for script inspection when supplied by the native tool. A script explicitly forwards selected blocks using `await tools.emit(reply, [0])` in JS or `tools.emit(reply, [0])` in Python. Indices are zero-based. Omitting indices selects all blocks in that reply. Returning a reply object does not implicitly forward its native blocks, and printing or returning that object can serialize its base64 data as text. Return a concise summary when native data is unnecessary.

Emitted blocks are returned to the owning model after a leading text block containing script output and the execution summary. Defaults allow 8 native blocks and 8 MiB of aggregate UTF-8 JSON data per invocation, including base64 strings and metadata. The generated summary text block is excluded from these native-block budgets. These byte counts do not measure model tokens or image-processing costs. A budget overflow rejects that entire emission and follows `on_error`, with the refusal recorded in the summary. Re-emitting the same reply block is deduplicated. Earlier selections survive later script failures. Setting either forwarding budget to 0 disables forwarding. The budgets apply to selected native blocks and do not constrain child execution or the size of replies inspected inside the script. Script text is still governed by `output_limit`.

Full output spills use timestamped run-bundle directories named `YYMMDD-HHMMSS-<6-hex>` (such as `261231-213034-4b4b37/`), created exclusively to avoid concurrent collisions. Each directory splits output by stream: `meta.json` is always written (recording execution status, duration, call counts, errors, and the file index), alongside non-empty payload files `stdout.log`, `result.json` (structured return values) or `result.txt` (string return values), `stderr.log`, and `error.txt`. Structured return values therefore remain valid JSON in `result.json` even when the script also writes stdout or stderr, with script-supplied fields and escaped strings preserved as returned. The truncation notice lists the directory path together with each file's character count, line count, and JSON shape outline; inline previews also reserve tail budget for errors, stderr tails, and return values pushed past `output_limit` by verbose stdout. Legacy single-file `.log` spills remain readable and participate in normal retention cleanup (newest 50 entries for seven days by default) alongside bundle directories. Workspace-wide `find_files` and `grep_files` walks skip `.coworker/tool_script` by default while still searching it when targeted explicitly. Scripts retain host OS permissions and resource budgets do not provide an OS sandbox. The bilingual tool descriptions have been updated and alter prompt-cache prefixes.

## Security and Runtime Boundaries

- **Subprocess and protocol isolation**: each script runs as a separate subprocess whose working directory is fixed to the scope's `workspaceRoot` (the Python interpreter resolves from `scope.pythonCwd ?? workspaceRoot`). `stdio` uses four pipes (`['pipe', 'pipe', 'pipe', 'pipe']`): fd 3 carries a private JSON-line protocol between the script bridge and host, while script `stdout` and `stderr` (fds 1 and 2) stay free of protocol frames. On non-Windows platforms the child spawns `detached: true` in its own process group so timeouts kill the whole tree (`killProcessTree`). Python children also receive `UTF8_ENV` and `PYTHONUNBUFFERED: '1'`.
- **Operating-system privileges**: script subprocesses and the child tools they invoke run with the host process's OS user privileges. Resource budgets (calls, concurrency, timeout, bytes) constrain model script behavior only; they are not an OS sandbox and do not replace workspace write-permission checks.
- **Cancellation and lifecycle isolation**: each scope's tool has its own `AbortController` combined via `AbortSignal.any` with `scope.signal` and per-call `context.signal`. `dispose` calls `controller.abort()` and awaits all in-flight execution promises (`Promise.allSettled`), ensuring cancelled invokers can no longer dispatch new calls.

## Related Documentation

- [Core Concepts (scopes and tools)](../../docs/architecture/concepts.en.md)
- [Runtime Plugin System](../../docs/development/plugins.en.md)

## Verification Commands

```bash
pnpm test plugins/tool-script/
```
