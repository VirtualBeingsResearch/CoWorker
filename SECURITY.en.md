# Security Policy

[中文](SECURITY.md) · English

## Supported versions

Security fixes are made on the default branch and released in the newest version. Older releases
are not maintained unless a release note says otherwise.

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's **Security → Report a vulnerability**
flow. Include the affected version, impact, reproduction steps, and any suggested mitigation.

If private vulnerability reporting is unavailable, open a public issue containing only a request
for a private contact channel. Do not include exploit details, credentials, personal data, or logs
that may contain secrets in a public issue.

Please allow the maintainers time to confirm and fix the issue before public disclosure. We will
credit reporters who want to be acknowledged.

## Security model

Coworker is an autonomous agent, not a security sandbox. Its tools can execute commands and read or
write files with the permissions of the operating-system user running it. Model output and content
from webpages, messages, attachments, skills, and memory must therefore be treated as untrusted.

See [Data and trust boundaries](docs/architecture/data-boundaries.en.md) for what is stored locally, what may leave
the machine, and what the cleanup script does and does not remove.

For the current v0.x releases:

- Run Coworker as a dedicated, least-privileged user or inside an isolated container or VM.
- Give it access only to disposable or backed-up workspaces.
- Do not provide production credentials unless the deployment is specifically isolated for them.
- The API binds to `127.0.0.1` and, once `API__COMMUNICATION_TOKEN` is explicitly set,
  requires a Bearer token for REST messages, full status snapshots, the identity profile, the
  runtime log stream, and Desktop traffic. In that case `GET /status` without a valid token
  returns only basic lifecycle information; without an explicitly set token those endpoints keep
  their previous behavior. If you expose it through a reverse proxy, terminate TLS there, set an
  explicit `API__HOST`, configure `API__CORS_ORIGINS` to trusted browser origins, and set a strong
  `API__COMMUNICATION_TOKEN`.
- Desktop `security.development_mode` permits loopback `http://` debugging only and must never
  be enabled on a shared or public listener.
- Do not expose port 8000 directly to the public internet or an untrusted network. The admin token
  protects the management API, but it is not a complete authorization boundary for every route.
- Use [self-hosted Relay](docs/operations/relay.en.md) for public Desktop access. New Desktop and
  Coworker establish public-key-pinned TLS 1.3 inside Relay's byte stream, so Relay observes
  connection metadata but cannot decrypt or forge business requests. Still use a non-root
  container, pinned image versions, a strong local administrator token, backups, and a minimal
  `RELAY_TRUSTED_PROXY_CIDRS`.
- Relay v1 is single-node. Do not share its bbolt volume among replicas or load-balance one
  instance's tunnel and requests across different replicas.
- Optional [public access (Cloudflare Tunnel)](docs/operations/tunnel.en.md) does not replace
  Relay: `cloudflared` terminates TLS at Cloudflare's edge, so Cloudflare can read plaintext. Set
  `API__COMMUNICATION_TOKEN` explicitly before enabling it; prefer Cloudflare Access on the console
  hostname and rate-limit `/api/admin/*`. Desktop cannot send Access credentials, so do not enable
  Access on the hostname Desktop uses.
- Keep `.env`, `providers.json`, runtime data, logs, exported configuration, and desktop credentials
  out of commits and vulnerability reports.
- **Optional service hosting** — `builtin:service-host` is disabled by default. Managed child processes share Coworker’s operating-system user privileges. Use least-privileged containers or dedicated users. Static roots and managed working directories are restricted to the workspace or plugin `sites` directory. External proxy targets default to loopback, with administrator-approved upstreams treated as trusted dependencies. Anonymous public access is globally disabled by default. `/apps/<slug>/` responses use a CSP sandbox by default. The proxy removes the plugin session cookie and CoWorker authentication credentials from requests. Subpath proxies remove upstream Set-Cookie headers. Isolated subdomains retain application cookies with Domain attributes removed. `subpathOriginPolicy: "trusted"` allows hosted code to access same-origin administration resources and requires fully trusted code.
- **Plugin frontend trust boundaries and isolation** (see the [Runtime Plugin System](docs/development/plugins.en.md)):
  - **External local plugins (Node + same-origin browser trust)**: external plugins are disabled by
    default and require both `COWORKER_ALLOW_EXTERNAL_PLUGINS=1` (or
    `PLUGINS__ALLOW_EXTERNAL=true`) and explicit absolute paths or installed package specifiers in
    `plugins.external`. Tier 2 embedded ESM plugins execute in the **same browser origin** as the
    host SPA and hold the same DOM, storage, and admin API authority, mirroring the same-process
    Node trust boundary.
  - **Dual-surface `surface × principal` isolation**: the server filters UI manifests strictly by
    `(surface, principal)` (`public` / `admin` × `anonymous` / `authenticated` / `admin`).
    `GET /api/public/plugins/ui-manifest` never returns `admin`-only plugin IDs, schemas, or asset
    tokens. Tier 2 bundles exposed on `public` can be downloaded by anonymous visitors and must never
    contain secrets or private data.
  - **Capability Path asset serving (`/api/plugin-assets/:token/*`)**: the server mints 192-bit
    high-entropy in-memory tokens per `(pluginId, surface, rev)` and revokes them immediately (returning
    `404`) when a plugin leaves `active`. File resolution enforces both lexical (`path.resolve`) and
    physical (`realpathSync`) confinement to block traversal and symlink escapes. Tier 2 uses a
    strict MIME allowlist that forbids `.html` (preventing same-origin HTML XSS) and always sets
    `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.
  - **Tier 3 standalone pages and CSP (`/p/:slug/*`)**: standalone HTML responses include a strict
    default `Content-Security-Policy` (`default-src 'self'; script-src 'self'; style-src 'self'
    'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ws: wss:; frame-ancestors
    'none'`). Custom per-plugin CSP overrides should avoid weakening `script-src` or removing
    `frame-ancestors 'none'`.
  - **Release mismatch protection**: when the server's advertised `release` fingerprint changes,
    the browser host refuses to mix old and new ESM modules and prompts the user to reload.

Reports about authentication bypasses, command or path traversal, secret disclosure, unsafe update
handling, Relay cross-instance access, header-boundary confusion, ban bypasses, and escapes from
documented permission boundaries are especially welcome.
