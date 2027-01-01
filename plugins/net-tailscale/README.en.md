# `builtin:net-tailscale` (`plugins/net-tailscale`)

[中文](README.md) · English

[← Back to CoWorker Runtime Plugin System](../../docs/development/plugins.en.md)

Periodically probes the local Tailscale MagicDNS hostname to derive HTTPS reachability candidates and publishes them on the shared network endpoint candidates extension point for remote-access views.

## Basic Information

| Item | Value |
| :--- | :--- |
| Plugin ID | `builtin:net-tailscale` |
| Workspace package | `@coworker/plugin-net-tailscale` |
| Default status | Enabled by default |
| Frontend tier | Tier 1 declarative config card (informational card with no fields, no browser bundle) |
| Required services (`requires`) | None (`requires` is omitted) |
| External binary dependency | Local `tailscale` CLI (unavailable or missing binary quietly yields empty candidates) |

## Capabilities

- **Endpoint candidate publishing**: contributes `{ id: 'builtin:net-tailscale', resolve }` to `server:network.endpoint_candidates` (`NETWORK_ENDPOINT_CANDIDATES_EXTENSION_POINT`) with `{ key: 'builtin:net-tailscale', priority: 0 }`.
- **Probe logic** (`detectTailscaleHttpsCandidates` in `src/tailscale.ts`): invokes `execFile('tailscale', ['status', '--json'], ...)` (no shell, `1500` ms timeout, `windowsHide: true`, 512 KiB `maxBuffer`). Only when `BackendState === 'Running'` and `Self.DNSName` normalizes to `[a-z0-9.-]` characters ending in `.ts.net` does it emit `{ kind: 'tailscale', label: 'Tailscale (<host>)', url: 'https://<host>/a2a' }`. Missing binary, timeout, non-zero exit, or JSON parse failure all resolve to `[]` and never throw or block startup.
- **Caching and reads**: `apply` runs one immediate probe and then refreshes on `refreshIntervalMs` (default `REFRESH_INTERVAL_MS = 30_000`), recreating the timer on config updates. `resolve()` awaits the initial probe on first read, then returns a copy of the latest cache, or `[]` once stopped. Consumers (such as `builtin:im`'s network view) aggregate, rank, and deduplicate candidates per request.
- **Declarative UI** (`server:web.ui`, key `settings`): `declarativeConfig` binds `{ mode: 'plugin_config', pluginId: 'builtin:net-tailscale' }` under `settingsGroup: 'network'`, `navId: 'net-tailscale'`, `order: 30`. The single `discovery` card has an empty `fields` array and only displays auto-discovery status text from inline `locales` (`zh-CN` / `en`).

## Configuration and Defaults

- **Explicit `configSchema`**: this plugin declares a `configSchema` validating optional `refreshIntervalMs` (integer 1000–3600000 ms, default `30000`) and bridges no top-level config section. Its declarative card uses `plugin_config` binding to `plugins.config['builtin:net-tailscale']` with no fields.
- **Probe interval**: defaults to `REFRESH_INTERVAL_MS = 30_000` (30 seconds), overridable via `plugins.config['builtin:net-tailscale'].refreshIntervalMs` and hot-updated through `ctx.config.onUpdate`; each `tailscale status --json` call keeps a fixed `TAILSCALE_TIMEOUT_MS = 1_500` (1.5 seconds) timeout.

## Security and Runtime Boundaries

- **Read-only subprocess**: runs a fixed binary with fixed arguments via `execFile` (no shell interpolation), caps output at 512 KiB, enforces a 1.5-second timeout, and never changes local Tailscale configuration.
- **Strict hostname validation**: accepts only a `Self.DNSName` limited to DNS-safe characters and ending in `.ts.net` after trimming trailing dots and lowercasing, preventing malformed strings from entering candidate URLs.
- **Disable cleanup and process exit**: the interval timer is `unref()`'d so it never keeps the host process alive by itself. The `ctx.effect(..., 'net-tailscale:poller')` disposer sets `stopped = true` and clears the timer; subsequent `resolve()` calls return `[]` immediately, and the extension-point contribution is removed on unload.

## Related Documentation

- [Runtime Plugin System](../../docs/development/plugins.en.md)
- [Tailscale remote-access endpoint discovery](../../docs/operations/tailscale.en.md)
- [API and Channels (A2A endpoints)](../../docs/channels/api-and-channels.en.md)

## Verification Commands

```bash
pnpm test plugins/net-tailscale/
```
