# `builtin:tool-web-search` (`plugins/tool-web-search`)

[中文](README.md) · English

[← Back to CoWorker Runtime Plugin System](../../docs/development/plugins.en.md)

Owns the `search_web` and `fetch_url` tools with multi-backend search strategy, Readability article extraction, and a dedicated settings panel.

## Basic Information

| Item | Value |
| :--- | :--- |
| Plugin ID | `builtin:tool-web-search` |
| Workspace package | `@coworker/plugin-tool-web-search` |
| Default status | Enabled by default (non-`critical` business tool plugin, disablable) |
| Frontend tier | Tier 2 dynamic ESM settings panel (`src/web/` + `locales/{zh-CN,en}.json`) |
| Required services (`requires`) | `core:tools` (requires `registerScopedFactory`) |
| Runtime dependencies | `@mozilla/readability` (article extraction), `linkedom` (DOM parsing), `turndown` (HTML-to-Markdown), all shipped in this plugin's `dependencies` |

## Capabilities

- **Search and fetch tools** (`src/webTools.ts`):
  - `search_web`: searches using the configured backend order and `strategy` — `'auto'` (tries available backends in `providerOrder` order, skipping `disabledProviders`) or `'fixed'` (uses the `provider` backend). Supported backends include `ddgs` (default, `ddgsBackend` defaults to `'auto'`), `bocha`, `zhipu`, `zhipu_prime` (Zhipu Coding Plan search), `deepseek`, `qianfan`, `linkai`, `anysearch`, `serply`, `tavily`, `searxng`, and `keenable`; availability of a given backend depends on its API key or Base URL being configured.
  - `fetch_url`: fetches a web page and converts HTML via `linkedom` + `@mozilla/readability` + `turndown` into clean Markdown/text.
  - **Async vs inline delivery**: when a main-line call exceeds the quick wait window and has no owner and is not inline (for example not called synchronously from `tool_script`), it moves to the background and delivers results into the scope inbox as a `web_async` event. Callers without an inbox or inline calls block until completion. Each non-bubble scope bundle has its own `AbortController` so disable aborts in-flight requests.
- **Scope registration**: registers via `TOOL_SERVICE.registerScopedFactory`. `main` and `sprite` scopes get `search_web` / `fetch_url` bound to `scope.inbox`; the factory returns `undefined` for `bubble` (bubbles have no inbox of their own and inherit the parent line's tools, blocking for results).
- **Frontend slots** (`src/web/index.tsx`, `target: 'browser'`):
  - `web:admin.settings.panel` (`registerKeyed`, key `web_search`, options `priority: -5`): `group: 'web_search'`, `settingsGroup: 'runtime'`, `order: 5`, mounting `WebSearchSettingsPage` (including the `SearchBackendOrderEditor` backend order editor and `searchFields` entries for strategy/provider/timeout search).
  - Node side declares `clientBundle` (`resolvePluginWebBundle`) on `server:web.ui`; the browser entry registers `locales/{zh-CN,en}.json` via `i18n.register`.

## Configuration and Defaults

Plugin runtime config has type `WebSearchProviderConfig` (from `@coworker/server-contracts`), is stored under `plugins.config['builtin:tool-web-search']`, and is validated by `webSearchPluginConfigSchema`.

`configSchema` validation rules:
- Must be a plain object (`undefined` / `null` becomes `{}`).
- `strategy` must be `'auto'` or `'fixed'`.
- `timeoutSeconds` must be a finite number greater than 0.
- `providerOrder` and `disabledProviders` (when present) must be arrays of strings.

Config keys and top-level `web_search.*` mapping (`webSearchConfigFromSection` and `createWebSearchLegacyBridge()` live in `plugins/tool-web-search/src/`):

| Plugin key | Top-level key (`web_search.*`) | Default | Description |
| :--- | :--- | :--- | :--- |
| `strategy` | `strategy` | `'auto'` | `'auto'` fallback in order / `'fixed'` single backend |
| `provider` | `provider` | `'ddgs'` | Backend used by `fixed` strategy |
| `providerOrder` | `provider_order` | Derived from env/defaults | Backend attempt order for `auto` strategy |
| `disabledProviders` | `disabled_providers` | `[]` | Disabled backends |
| `timeoutSeconds` | `timeout_seconds` | `30` | Per-request search timeout (seconds) |
| `ddgsBackend` | `ddgs_backend` | `'auto'` | DDGS sub-backend |
| Per-backend keys / base URLs / flags | `bocha_api_key`, `zhipu_api_key`, `zhipu_api_base`, `zhipu_search_engine`, `zhipu_prime_api_key`, `zhipu_prime_api_base`, `deepseek_api_key`, `deepseek_api_base`, `qianfan_api_key`, `linkai_api_key`, `anysearch_api_key`, `serply_api_key`, `tavily_api_key`, `searxng_url`, `keenable_api_key`, etc. | Mostly `''`; `zhipu_api_base` defaults to `https://open.bigmodel.cn/api/paas/v4`, `zhipu_prime_api_base` to `https://open.bigmodel.cn/api/mcp/web_search_prime/mcp`, `deepseek_api_base` to `https://api.deepseek.com`, `tavily_search_depth` to `'basic'` | Credentials and endpoints per search provider; boolean flags such as `zhipu_use_llm_key` / `deepseek_use_llm_key` reuse keys from `llm.*` |

- **Persistence and bridging**: top-level `web_search.*` (plus shared `llm.zhipu_api_key` / `llm.deepseek_api_key`) remains the persisted surface.
  - **Boot seed**: assembly builds `initialWebSearchConfig` via `webSearchConfigFromSection(effective['web_search'], effective['llm'])` and then overlays persisted `plugins.config['builtin:tool-web-search']` (explicit plugin fields win).
  - **Hot update**: `PATCH /api/admin/config` touching `web_search.*` or `llm.zhipu_api_key` / `llm.deepseek_api_key` triggers the generic `PluginSectionBridge` pipeline (triggers, mapping, and secret paths exported by this plugin's `createWebSearchLegacyBridge()`) which calls `pluginHost.updateConfig('builtin:tool-web-search', next)`. Validation failure returns `422` without writing to disk. The settings panel also manages keys and override clearing through `secrets` and `clear_overrides` in the PATCH payload.
  - **In-place effect**: `ctx.config.onUpdate` updates the `liveConfig` closure variable and `getSearchConfig()` reads it on every tool call, so no tool re-registration or fiber restart is needed.
- **Secret redaction (`secretConfigPaths`)**: `bochaApiKey`, `zhipuApiKey`, `zhipuPrimeApiKey`, `deepseekApiKey`, `qianfanApiKey`, `linkaiApiKey`, `anysearchApiKey`, `serplyApiKey`, `tavilyApiKey`, `keenableApiKey`, `llmZhipuApiKey`, `llmDeepseekApiKey` (the matching top-level `web_search.*_api_key` paths are redacted through the plugin bridge's exported `secretRelPaths`).

## Security and Runtime Boundaries

- **Key redaction**: all provider API keys are redacted in admin config snapshots, and leaving a secret input blank on save preserves the stored value. Never write real API keys into logs or doc examples.
- **Network access**: `fetch_url` and search backends go through `fetch` (or injected `fetchImpl`) with `timeoutSeconds` bounds; fetched pages are parsed as HTML for text/Markdown extraction and their scripts are never executed in-process.
- **Disable cleanup**: disabling the plugin removes `search_web` and `fetch_url` from the main line and all sprite scopes (bubbles lose the inherited tools along with the main line), aborts each scope's `AbortController` to cancel in-flight requests, and withdraws `clientBundle` and the settings panel slot. Persisted `web_search` settings are kept for the next enable.

## Related Documentation

- [Core Concepts (tools and scopes)](../../docs/architecture/concepts.en.md)
- [Runtime Plugin System](../../docs/development/plugins.en.md)

## Verification Commands

```bash
pnpm test plugins/tool-web-search/
```
