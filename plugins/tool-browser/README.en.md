# `builtin:tool-browser` (`plugins/tool-browser`)

[中文](README.md) · English

[← Back to CoWorker Runtime Plugin System](../../docs/development/plugins.en.md)

Owns a shared Chromium session store (`BrowserSessionStore`) and exposes `browser_*` web automation tools across `main`, `sprite`, and `bubble` scopes, reclaiming browser sessions when scopes close or the plugin is disabled.

## Basic Information

| Item | Value |
| :--- | :--- |
| Plugin ID | `builtin:tool-browser` |
| Workspace package | `@coworker/plugin-tool-browser` |
| Default status | Enabled by default (non-`critical` business tool plugin, freely disablable) |
| Frontend tier | Tier 1 declarative config card (status-only card, no browser bundle) |
| Required services (`requires`) | `core:tools` (requires `registerScopedFactory` support on the tool service, otherwise throws on `apply`) |
| Optional services (`optionalRequires`) | `server:host_env` |
| Optional runtime dependency (`optionalDependencies`) | `playwright` (`^1.66.0`, installed with this plugin; runtime also tries `playwright-core` as fallback) |

## Capabilities

Registers a scoped tool factory via `TOOL_SERVICE.registerScopedFactory` providing these 7 tools (defined in `src/browserTools.ts`):

| Tool | Purpose |
| :--- | :--- |
| `browser_open` | Launches the browser and navigates to a URL (`headless`, viewport width/height, `timeout_ms`), returning `session_id` |
| `browser_action` | Runs page interactions (`click`, `type`, `fill`, `select`, `hover`, `press_key`, `navigate`, `scroll`, `wait`, `evaluate`) |
| `browser_screenshot` | Screenshots the page to a PNG file and returns its path (`full_page`, optional `filename`) |
| `browser_get_content` | Reads page text or HTML (`fmt: 'text' \| 'html'`, optional CSS `selector` and `start` offset; up to 3000 chars per call) |
| `browser_close` | Closes the given session and returns the titles and links of its pages |
| `browser_view` | Screenshots the page and returns it directly as an image for vision models (`full_page`, `full_resolution`) |
| `browser_list_sessions` | Lists active sessions owned by the calling owner along with their URLs |

- **Scope dispatch and ownership**:
  - `main` and `sprite` scopes: the factory returns the `browser_*` toolset (`createBrowserTools`) with `defaultOwner` set to `scope.scopeId` for sprites (`'main'` for the main line) and `imageMaxDimension` injected.
  - `bubble` scope: the factory returns `{ tools: [] }`. Bubbles inherit `browser_*` from the main registry (their calls identify themselves via `ToolContext.owner`), while the factory binding ensures `store.closeByOwner(scope.scopeId)` runs when the bubble closes. Later calls from an already-closed bubble owner are rejected by `assertOwnerLive`.
- **Declarative UI** (`server:web.ui`, key `settings`): `binding` is `{ mode: 'plugin_config', pluginId: 'builtin:tool-browser' }` under `settingsGroup: 'tools'`, `navId: 'tool-browser'`, `order: 10`. The single `runtime` card has an empty `fields` array and renders status copy from `locales/{zh-CN,en}.json`.

## Configuration and Defaults

- **Explicit `configSchema`, no configurable runtime fields**: this plugin declares a `configSchema` (accepts an empty object only and rejects unknown fields) and does not read `ctx.config`; its `declarativeConfig` binding only renders the status card (no fields).
- **Lazy initialization**: `apply` never launches Chromium. Only on the first browser tool call does `BrowserSessionStore` lazily load the driver via `import('playwright')` (falling back to `import('playwright-core')`) and launch Chromium.
- **Screenshot directory**: resolved through `NODE_HOST_ENV_SERVICE`, defaulting to `<pluginDataDir>/browser_screenshots` (`pluginDataDir` is the host's per-plugin isolated directory; files previously written under `<dataDir>/browser_screenshots` remain there and stay readable). Explicit `options.dataDir` still overrides for tests/embedders, and hosts without host_env fall back to `<cwd>/browser_screenshots`.

## Security and Runtime Boundaries

- **Optional Playwright dependency**: `playwright` is an `optionalDependency`. When `playwright` / `playwright-core` or the Chromium browser binary is not installed, lazy loading throws an explicit error (instructing `pnpm install` and `pnpm run browser:install chromium`) instead of failing plugin startup.
- **Session ownership and isolation**: `BrowserSessionStore` tracks sessions by owner (`main`, sprite `scopeId`, bubble `scopeId`). Accessing another owner's `session_id` throws a cross-owner session error, and `browser_list_sessions` returns only the caller's own sessions, preventing sprites or bubbles from driving each other's pages. Browser automation does not provide an OS sandbox: page scripts and downloads run with the privileges of the host Chromium process and are subject to deployment network controls.
- **Teardown order**: host cleanups run strictly LIFO. The plugin registers `ctx.effect(() => dispose, 'browser:session-store')` before `tools.registerScopedFactory(factory)` (which registers its own `ctx.effect` entry), so unloading unregisters `browser_*` from every scope and awaits per-scope `closeByOwner` before `store.stop()` closes the shared store. Teardown is idempotent per binding and runs at most once regardless of whether the scope or the plugin closes first.

## Related Documentation

- [Core Concepts (scopes and tools)](../../docs/architecture/concepts.en.md)
- [Runtime Plugin System](../../docs/development/plugins.en.md)

## Verification Commands

```bash
pnpm test plugins/tool-browser/
```
