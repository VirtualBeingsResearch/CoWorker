# `builtin:service-host` (`plugins/service-host`)

[中文](README.md) · English

[← Back to CoWorker Runtime Plugin System](../../docs/development/plugins.en.md)

An optional, default-disabled service-hosting plugin. Once enabled, the agent can deploy and manage static sites, supervised local processes, and approved external HTTP upstreams via `hosted_service`, with a Hosted Services admin page and a parameter settings form.

## Basic Information

| Item | Value |
| :--- | :--- |
| Plugin ID | `builtin:service-host` |
| Workspace package | `@coworker/plugin-service-host` |
| Default status | **Disabled by default** (`defaultEnabled: false`; must be enabled explicitly under Plugin Management) |
| Frontend tier | **Tier 1** declarative settings form + **Tier 2** dynamic ESM admin view (`src/web/` + `locales/{zh-CN,en}.json`) |
| Required services (`requires`) | `core:tools`, `server:host_env`, `server:http`, `server:admin`, `server:host_http`, `server:host_upgrades`, `server:upgrades`, `server:runtime_info` (8 hard dependency tokens) |
| Provided services (`providesServices`) | None |
| Runtime dependencies | Node.js built-ins only (`node:http`, `node:net`, `node:fs`, `node:child_process`, etc.) plus `@coworker/*` workspace contracts; HTTP server, reverse proxy, WebSocket forwarding, and static serving are implemented inside the plugin |

## Hosting Modes and Access Routes

`builtin:service-host` is an optional Node built-in plugin that is disabled by default. Once enabled, the agent uses the `hosted_service` tool (routed by `action`) to manage static sites, supervised local processes, and approved HTTP upstreams. It uses the generic Host HTTP and Upgrade dispatch capabilities and supports `<slug>.localhost:<port>`, configured service subdomains, and `/apps/<slug>/` path fallback. The admin view can inspect service status and logs, start, stop, or restart managed processes, change access levels, create static or external services, and delete service records.

Three hosting modes (`mode`):
- **`static` (static site)**: serves an existing directory (`root_dir`) with optional `spa_fallback` (default `true`, falling back to the entry HTML on missing paths). Default static root is `<pluginDataDir>/sites/<slug>` (`roots[1]`).
- **`managed` (supervised process)**: runs and supervises a local `command` in `cwd` with a supervisor-assigned port from the port pool and health probing. Default working directory is `<workspaceRoot>/services/<slug>`.
- **`external` (external HTTP proxy)**: reverse-proxies traffic to the upstream `target_url`. Only `http:` origins without credentials or subpaths (pathname must be `/`, no query or hash) are accepted.

Service URLs are computed by `urlsFor`:
1. **Dedicated service subdomains**: when `appsDomain` is set (e.g. `apps.example.com`), URLs look like `https://<prefix><slug>.<appsDomain>/` (`<prefix>` is the optional `subdomainPrefix`), matched via `server:host_http` and `server:host_upgrades` by `hostSuffix`.
2. **localhost subdomains**: when `enableLocalhostSubdomains` is `true`, `http://<slug>.localhost:<serverPort>/` is served through Host HTTP and Host Upgrade dispatch.
3. **Subpath fallback**: when `allowSubpathFallback` is `true`, registers `ALL /apps/:slug` and `ALL /apps/:slug/*` on `server:http`, plus `pathPrefix: '/apps'` WebSocket upgrades on `server:upgrades` (non-canonical `/apps/<slug>` paths and static-mode upgrade requests return `false` so dispatch falls through to the host).

## Configuration and Defaults

Plugin settings hot-reload through declarative configuration. Service records live in the plugin data directory's `services.json`, and deleting a service does not remove workspace source files. Disabling the plugin revokes its routes and stops managed processes.

The Hosted Services admin page provides open and copy actions for service addresses, access controls, process actions, and a log drawer. Settings expose `appsDomain`, `subdomainPrefix`, `enableLocalhostSubdomains`, `allowSubpathFallback`, `defaultAccess`, `allowPublicExposure`, `subpathOriginPolicy`, `allowedUpstreamHosts`, service and process limits, and the port range. Defaults allow 20 records and 5 managed processes, with ports 19100–19999. Deployment infrastructure supplies DNS, wildcard TLS, and tunnel routing for service subdomains. The plugin does not change Cloudflare settings. Quick Tunnels can use `/apps/<slug>/` fallback.

### Declarative Binding and Hot-Reload Mechanics

- Config persists at `plugins.config['builtin:service-host']`: `declarativeConfig.binding` is `{ mode: 'plugin_config', pluginId: 'builtin:service-host' }` under `settingsGroup: 'network'`, `navId: 'service-host-config'` (`order: 90`), with `hotReload: true` on every field. Form labels and admin management copy come from `plugins/service-host/locales/{zh-CN,en}.json` (including the `service_host.settings.*` bilingual entries).
- Three declarative cards: `routing` (domains and subpaths), `accessSecurity` (access and security), and `limits` (resource ceilings).
- `ctx.config.onUpdate` applies changes in place: closes active service connections (`connections.close()`), merges `runtimeConfig`, calls `supervisor.reconfigure` to update the port pool, and re-registers Host and subpath routes without restarting the plugin fiber.

### All Configuration Keys (12 Total)

| Key | Default | Type and accepted values | Description |
| :--- | :--- | :--- | :--- |
| `appsDomain` | `''` | string, `''` or lowercase valid domain (no scheme/port) | Base domain suffix for dedicated service subdomains; empty disables this matcher |
| `subdomainPrefix` | `''` | string, `''` or matching `^[a-z0-9][a-z0-9-]{0,30}$` | Optional label prefix on generated subdomains (e.g. `dev-`) |
| `enableLocalhostSubdomains` | `true` | boolean | Enables `<slug>.localhost:<port>` access |
| `allowSubpathFallback` | `true` | boolean | Enables `/apps/<slug>/` subpath fallback |
| `allowPublicExposure` | `false` | boolean | Global anonymous public-access gate; when `false`, `public` services are rejected on deploy (`400`/`422`) and denied on request (`403`) |
| `defaultAccess` | `'authenticated'` | `'authenticated'` \| `'admin'` \| `'local_only'` \| `'public'` | Default access level when `deploy` omits `access` |
| `subpathOriginPolicy` | `'sandbox'` | `'sandbox'` \| `'trusted'` | Isolation policy for subpath and static responses (see Security Boundaries) |
| `allowedUpstreamHosts` | `[]` | string array (compared lowercase) | Extra hostnames allowed for `external` upstreams beyond loopback |
| `maxServices` | `20` | integer `1–200` | Maximum stored service records |
| `maxRunningProcesses` | `5` | integer `0–50` | Maximum concurrently running managed processes (`0` disallows running managed processes) |
| `portRangeStart` | `19100` | integer `1024–65535` and `<= portRangeEnd` | Port pool start (always filled with default by `configSchema`) |
| `portRangeEnd` | `19999` | integer `1024–65535` and `>= portRangeStart` | Port pool end |

Runtime config merges as `{ ...defaults, ...ctx.config.get() }`.

## `hosted_service` Tool and Arguments

After enabling the plugin, call `hosted_service` with `action="deploy"` and the following arguments. `root_dir` and `cwd` accept workspace-relative paths. Static roots and managed working directories must already exist.

```json
{"action":"deploy","slug":"demo","name":"Demo","mode":"static","root_dir":"public/demo","access":"authenticated","ttl_seconds":3600}
```

Managed mode accepts `mode: "managed"`, `command`, and `cwd`, with optional `env`, `preferred_port`, `health_path`, `startup_timeout_ms` (default `15000` ms, range `1000–120000`), `restart_policy` (default `'on-failure'`, options `'always'` / `'on-failure'` / `'never'`), and `auto_start` (default `true`). When supplied, `health_path` must start with a single `/` (no leading `//` or newlines). Commands read runtime information from `PORT`, `HOST`, `COWORKER_BASE_PATH`, `COWORKER_PUBLIC_URL`, and `COWORKER_SERVICE_SLUG`. Explicit `env` entries reach the child process, so keep production credentials out of these entries. `auto_start` controls startup when the plugin is enabled again. Initial deployment still starts and probes the service. External mode accepts `mode: "external"` and `target_url`, limited to an HTTP origin without credentials or a subpath.

`hosted_service` routes by `action`: `start`, `stop`, `restart`, `delete`, and `set_access` control an existing service, with `set_access` requiring `access`. Stop persists the disabled state, and delete removes only the service record. `action="list"` supports `mode` and `status` filters; `action="logs"` supports `tail` and `stream` and returns an error when the service does not exist. Optional `ttl_seconds` blocks new HTTP and WebSocket connections at expiry, followed by background process shutdown, connection teardown, and persisted disabling.

Tool schema (`HOSTED_SERVICE_TOOL_NAME = 'hosted_service'`, description from i18n `tool_schema.description.hosted_service`):

- Required argument: `action` (enum: `deploy`, `list`, `logs`, `start`, `stop`, `restart`, `delete`, `set_access`).
- `deploy` accepts both snake_case and camelCase aliases (`root_dir`/`rootDir`, `target_url`/`targetUrl`, `spa_fallback`/`spaFallback`, `health_path`/`healthPath`, `restart_policy`/`restartPolicy`, `auto_start`/`autoStart`, `startup_timeout_ms`/`startupTimeoutMs`, `preferred_port`/`preferredPort`, `strip_prefix`/`stripPrefix`, `ttl_seconds`/`ttlSeconds`).
- `slug` rules: normalized with `.trim().toLowerCase()`, must match `^[a-z0-9](?:[a-z0-9-]{0,47}[a-z0-9])?$` (1–49 lowercase letters, digits, or hyphens, starting and ending alphanumeric), and must not be a reserved slug (`admin`, `api`, `assets`, `apps`, `health`, `status`, `www`).
- `name` must be non-empty on `deploy`.
- `ttl_seconds` ranges from `1` to `31536000` (up to 1 year), scanned by an unref'd 1-second expiry timer.
- `startup_timeout_ms` ranges from `1000` to `120000`; `tail` ranges from `1` to `500` (default `100`); `stream` is `'all'` (default), `'stdout'`, or `'stderr'`; `status` filter accepts `'stopped'`, `'starting'`, `'running'`, or `'failed'`.

## Admin API and Frontend UI

Admin routes are mounted on `ADMIN_HTTP_SERVICE` (`/api/admin`) and protected by the admin Bearer token:

| Method and path | Description |
| :--- | :--- |
| `GET /api/admin/service-host/overview` | Returns effective config, all services with supervisor snapshots and URLs, and running managed process count |
| `POST /api/admin/service-host/services` | Creates/deploys a service (`201` on success; `400` or `422` on invalid input/policy) |
| `PUT /api/admin/service-host/services/:slug` | Updates a service (`:slug` from path overrides body `slug`) |
| `GET /api/admin/service-host/services/:slug/logs` | Reads logs (`tail` default 100, max 500; `stream` default `all`); `404` when missing |
| `POST /api/admin/service-host/services/:slug/:action` | Process control (`start`, `stop`, `restart` only; other actions return `400`) |
| `PATCH /api/admin/service-host/services/:slug/access` | Updates `access` and/or `enabled`; setting `public` requires `allowPublicExposure`; `enabled: false` stops the process and closes connections |
| `DELETE /api/admin/service-host/services/:slug` | Deletes the service record (workspace source files remain untouched) |

Frontend UI (`src/web/index.tsx`):

- Browser manifest: `target: 'browser'`, `requires: ['web:i18n', 'web:slots', 'web:router', 'web:api', 'web:format']` (browser manifest `defaultEnabled` is `true`, but the host only serves/loads the bundle while the server plugin is enabled).
- `web:admin.nav` (`registerList`): `id: 'service-host'`, `workspace: 'secondary'`, `path: '/admin/p/service-host/'`, `order: 90`.
- `web:admin.command` (`registerList`): command palette entry `id: 'service-host'` navigating to `/admin/p/service-host/`.
- `web:admin.settings.panel` (`registerKeyed`, key `service-host`): `group: 'service-host'`, `settingsGroup: 'network'`, `order: 89`, rendering `ServicesPage` (service management list; separate from the `navId: 'service-host-config'` declarative parameter form above).
- `web:admin.route` (`registerKeyed`, key `service-host`): `pathPattern: '/admin/p/service-host/*'`.

## Security and Runtime Boundaries

The security boundary must remain explicit. Managed processes run as the same operating-system user as Coworker. Their working directories are restricted to the workspace or plugin sites directory, and inherited environment variables are filtered through an allowlist. Hosted code retains the full process permissions of that operating-system user. Do not give the agent production credentials. External proxy targets are limited to loopback by default, and additional upstream hosts require explicit administrator approval. Anonymous public access is disabled by default. The agent may request `public` access, but an administrator must first enable the global gate. Path-fallback responses use a CSP sandbox without `allow-same-origin` by default. The proxy removes the service-session cookie and CoWorker authentication credentials from requests. Subpath proxies remove upstream Set-Cookie headers. Isolated subdomains retain application cookies with Domain attributes removed. Administrators can set `subpathOriginPolicy` to `"trusted"` to remove subpath isolation. Hosted code can then access same-origin administration resources, so this setting requires fully trusted code. Applications that need browser storage should prefer a dedicated service subdomain.

The supervisor connects to a dedicated launcher over IPC. On disconnect, the launcher reclaims its own process tree. This replaces cleanup based on historical PID files and avoids terminating unrelated programs after PID reuse. Unexpected exits trigger restart backoff, with automatic retries stopping after five failures within 60 seconds. Logs retain the latest 500 lines in memory.

Additional implementation details (`src/supervisor.ts`, `src/auth.ts`, `src/proxy.ts`, `src/staticServer.ts`, `src/managedLauncher.ts`):

- **Realpath directory checks**: `root_dir` and `cwd` are resolved via `path.resolve` and `realpath`, then verified by `serviceCwdIsAllowed` against the two allowed roots — `workspaceRoot` (`roots[0]`) and `<pluginDataDir>/sites` (`roots[1]`, created on startup). The inherited environment allowlist `SAFE_ENV` contains only `PATH`, `HOME`, `USERPROFILE`, `TEMP`, `TMP`, `SystemRoot`, `ComSpec`, `LANG`, `LC_ALL`, `NODE_ENV`, `VIRTUAL_ENV`, `PYTHONHOME`, `PYTHONPATH`, `APPDATA`, `LOCALAPPDATA`. Child runtime variables set are `PORT`, `HOST: '127.0.0.1'`, `COWORKER_BASE_PATH: '/apps/<slug>'`, `COWORKER_PUBLIC_URL`, and `COWORKER_SERVICE_SLUG` (with explicit `env` merged afterward).
- **External upstream restrictions**: `validateExternalTarget` permits only `http:` with no username/password, `pathname === '/'`, no query or hash, and a port different from `serverPort`; the hostname must be loopback or listed in `allowedUpstreamHosts`.
- **Process tree teardown**: the IPC launcher listens for `process.once('disconnect', stopTree)` (and `SIGTERM`) and kills the whole tree via `taskkill /PID <pid> /T /F` (Windows) or process-group `SIGKILL` (POSIX). Log lines are capped at 4096 characters.
- **Authentication and cookie/header filtering**: `local_only` checks loopback hostnames/remote addresses (`localhost`, `127.0.0.1`, IPv4-mapped loopback); `authenticated` matches communication tokens; `admin` uses HMAC comparison against the admin token. Unauthorized non-`local_only` requests get a `303` redirect to the service's own login endpoint, which issues `_cw_svc_session`. Proxying strips `_cw_svc_session`, non-service-owned `Authorization` headers (`auth.ownsAuthorization`), and hop-by-hop headers, and rejects requests already carrying `x-coworker-service-hop` with `508`. The default subpath CSP is `sandbox allow-scripts allow-forms allow-popups allow-downloads allow-modals; frame-ancestors 'none'`.
- **Disable cleanup**: the cleanup function returned from `apply` runs first among plugin cleanups (host LIFO). It clears the expiry timer, disposes `ctx.config.onUpdate`, removes prompt and UI contributions, disposes the tool factory, closes active proxy connections (`connections.close()`), disposes admin and dynamic host/subpath routes, and finally calls `supervisor.dispose()` to stop all managed processes.

## Model-Facing Notes

Through `core:prompt.instructions`, the plugin contributes the `service-host:guide` instructions with aligned English and Chinese semantics, plus a single `hosted_service` tool description. Instructions follow the existing extension-point ordering while the plugin is enabled and are removed on disable. They guide model choices of hosting mode, allocated loopback ports, returned hosting URLs, and startup-log handling. Hosted code and logs remain untrusted input, and these instructions grant no additional operating-system permissions.

- Extension point contribution: `PROMPT_INSTRUCTIONS_EXTENSION_POINT` (`core:prompt.instructions`), item `{ id: 'service-host-guide', resolve: () => tr('service_host.prompt.guide') }`, options `{ key: 'service-host:guide', priority: 0 }`.
- `service_host.prompt.guide` (`plugins/service-host/locales/runtime.{zh-CN,en}.json`) tells the model to keep projects under workspace `services/<slug>`, listen on `HOST=127.0.0.1` with the assigned `PORT`, prefer relative asset paths or `COWORKER_BASE_PATH`, treat anonymous access as unavailable until an admin enables public exposure, and verify files and endpoints before publishing. Because these instructions enter the system prompt, enabling or disabling the plugin changes the prompt prefix.

## Related Documentation

- [Security Policy (including optional service hosting)](../../SECURITY.en.md)
- [Hosted services operations guide](../../docs/operations/service-host.en.md)
- [Public Access (Cloudflare Tunnel, quick tunnel fallback)](../../docs/operations/tunnel.en.md)
- [Runtime Plugin System](../../docs/development/plugins.en.md)

## Verification Commands

```bash
pnpm test plugins/service-host/
```
