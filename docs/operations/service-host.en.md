# Hosted services (Service Host)

[中文](service-host.md) · English

[← Back to Configuration and Operations](README.en.md)

`builtin:service-host` is a built-in plugin that is disabled by default. Once enabled, the agent
can deploy static sites, supervised local processes, and allowlisted external HTTP upstream proxies
through the `hosted_service` tool; the admin console adds a **Hosted Services** page and 12
declarative parameters. Hosted services run on the same machine as Coworker, so safety depends on
access levels, path validation, and deployment boundaries.

## Enable and access

Open **Settings → Plugin Extensions → Plugins** and enable `builtin:service-host` (disabled by
default; it requires `core:tools`, `server:host_env`, and the host HTTP/upgrade route services).
After enabling, the sidebar shows **Hosted Services** and the admin APIs such as
`POST /api/admin/service-host/services` become available. Disabling the plugin withdraws every
hosted route and stops managed processes; the service list lives in
`<pluginDataDir>/services.json`, and deleting a record never deletes workspace source files.

The plugin supports three service modes:

| Mode | Purpose | Required settings |
| :--- | :--- | :--- |
| `static` | Serve an existing static directory | `root_dir` (relative workspace or allowed root) |
| `managed` | Spawn and supervise a local command on an allocated port | `command`, `cwd`, optional `health_path`, `startup_timeout_ms`, `restart_policy` |
| `external` | Reverse-proxy to an allowlisted HTTP upstream | `target_url` (credential-free `http:` origin with no subpath) |

Services are reachable through a dedicated subdomain when `appsDomain` is configured, through
`http://<slug>.localhost:<port>/` by default, and through the `/apps/<slug>/` subpath fallback when
enabled.

## Configuration

Configuration is stored in `plugins.config['builtin:service-host']`; the declarative form lives
under **Settings → Network → Hosted Parameters**:

| Key | Default | Description |
| :--- | :--- | :--- |
| `appsDomain` | `''` | Dedicated service domain suffix; empty disables subdomain routing |
| `subdomainPrefix` | `''` | Subdomain label prefix (for example `dev-`) |
| `enableLocalhostSubdomains` | `true` | Enable `<slug>.localhost:<port>` |
| `allowSubpathFallback` | `true` | Enable the `/apps/<slug>/` fallback |
| `allowPublicExposure` | `false` | Allow anonymous `public` services (denied by default, including access) |
| `defaultAccess` | `'authenticated'` | Default access when omitted (`authenticated` / `admin` / `local_only` / `public`) |
| `subpathOriginPolicy` | `'sandbox'` | Subpath/static response isolation policy (`sandbox` / `trusted`) |
| `allowedUpstreamHosts` | `[]` | Allowlisted non-loopback hostnames for external upstreams |
| `maxServices` | `20` | Stored service record cap (1–200) |
| `maxRunningProcesses` | `5` | Concurrent managed process cap (0–50) |
| `portRangeStart` | `19100` | Managed port pool start (1024–65535) |
| `portRangeEnd` | `19999` | Managed port pool end (≤65535) |

All fields are `hotReload: true`; saving closes active proxy connections in place, updates the port
pool, and re-registers routes without restarting Coworker.

## Using hosted services

The agent calls the `hosted_service` tool with an `action`. A typical deployment:

```json
{"action":"deploy","slug":"demo","name":"Demo","mode":"static","root_dir":"public/demo","access":"authenticated","ttl_seconds":3600}
```

- `deploy` creates static, managed, or external services; `list` filters by `mode` / `status`;
  `logs` reads the latest 500 in-memory lines; `start` / `stop` / `restart`, `set_access`, and
  `delete` control existing services.
- Managed processes default to cwd `<workspaceRoot>/services/<slug>`; static roots default to
  `<pluginDataDir>/sites/<slug>`. Both must exist inside the allowed roots and pass realpath
  validation.
- The admin page offers URL copy, access changes, process control, a log drawer, and parameter
  configuration; admin APIs under `/api/admin/service-host/*` require the admin bearer token.

## Security boundaries

- Managed processes run with the same operating-system user permissions as Coworker. Only an
  allowlisted environment plus fixed variables such as `PORT` and `HOST` are injected; never put
  production credentials in `env`.
- Anonymous public access is disabled by default; even when the agent asks for `public`, an
  administrator must enable `allowPublicExposure`.
- Subpath responses use a CSP sandbox without `allow-same-origin` by default. Switching
  `subpathOriginPolicy: "trusted"` removes that isolation and is only appropriate for fully trusted
  code.
- External proxies are restricted to loopback addresses by default; extra hosts must be added to
  `allowedUpstreamHosts`. Proxying strips the service session cookie and unrelated `Authorization`
  headers.
- Disabling the plugin first withdraws config, prompt, UI, diagnostics, and tool-factory
  contributions, then closes active proxy connections and unregisters routes, and finally stops all
  managed processes. The launcher reaps its process tree when the host IPC channel disconnects,
  avoiding stale-PID kills.

## Troubleshooting

- Cannot deploy a static site or managed process: verify `root_dir` / `cwd` is inside the workspace
  or `<pluginDataDir>/sites`, exists, and the plugin is enabled.
- Access returns 403/404/503: check the service access level, `allowPublicExposure`, whether the
  service is enabled, whether the generated URL is listening, and inspect process state and logs on
  the Hosted Services page.
- Managed process keeps restarting: inspect logs and `restart_policy`. After five failures within
  60 seconds the supervisor stops automatic retries; fix the command and start or redeploy manually.
- Port pool exhausted: adjust `portRangeStart` / `portRangeEnd` and check for conflicting ports.

## Related documentation

- [Service Host plugin technical and configuration manual](../../plugins/service-host/README.en.md)
- [Security policy (including optional service hosting boundaries)](../../SECURITY.en.md)
- [Public access (Cloudflare Tunnel, temporary tunnel fallback)](tunnel.en.md)
- [Runtime plugin system](../development/plugins.en.md)
