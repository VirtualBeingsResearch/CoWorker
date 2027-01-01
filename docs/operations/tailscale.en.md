# Tailscale remote-access endpoint discovery

[中文](tailscale.md) · English

[← Back to Configuration and Operations](README.en.md)

The `builtin:net-tailscale` plugin periodically probes the local Tailscale status and publishes
available HTTPS MagicDNS endpoints as remote-access candidates for relay/tunnel views, the IM
network view, and other consumers. The plugin only reads local Tailscale information; it never
installs, logs in, or changes Tailscale or system network settings.

## Prerequisites

- Tailscale is installed locally (the `tailscale` CLI is executable on `PATH`) and logged in.
- `tailscale status --json` reports `BackendState` as `Running` and a `Self.DNSName` with the
  `.ts.net` suffix. The Tailscale console must enable HTTPS certificates for external clients to
  reach `https://<host>/a2a`.
- The probe itself makes no network requests; external reachability is controlled by Tailscale TLS
  certificates and ACLs.

Confirm the probe input in a terminal first:

```bash
tailscale status --json
```

## Configuration

The plugin has no dedicated top-level section; it reads an optional refresh interval from
`plugins.config['builtin:net-tailscale']`. The declarative card under
**Settings → Network → Tailscale Endpoints** is explanatory and has no input fields.

| Key | Default | Accepted range | Description |
| :--- | :--- | :--- | :--- |
| `refreshIntervalMs` | `30000` | Integer `1000`–`3600000` | Periodic probe interval in milliseconds |

Example:

```json
{
  "plugins": {
    "config": {
      "builtin:net-tailscale": {
        "refreshIntervalMs": 60000
      }
    }
  }
}
```

Saving rebuilds the timer through `ctx.config.onUpdate` without restarting Coworker; the value can
also be edited through the admin plugin configuration. The plugin runs one probe immediately at
startup and then refreshes on the interval; the first read waits for the initial probe to finish.

## Candidate payload and consumers

The plugin publishes a candidate only when the backend state and hostname validation both pass:

```json
{
  "kind": "tailscale",
  "label": "Tailscale (<host>)",
  "url": "https://<host>/a2a"
}
```

Candidates are published on `server:network.endpoint_candidates`; consumers aggregate, rank, and
deduplicate them per request (for example, the IM network view combines local Tailscale addresses
with Relay, Tunnel, and other endpoints). Disabling or unloading the plugin stops the timer and
revokes the extension contribution immediately; subsequent reads return an empty list.

## Troubleshooting

- Empty candidate list: run `tailscale status --json` in a terminal and verify the command exists,
  exits 0, `BackendState === "Running"`, and `Self.DNSName` ends with `.ts.net`.
- Address listed but unreachable externally: check HTTPS certificate, MagicDNS name, and ACL settings
  in the Tailscale admin console. The plugin publishes candidates; it does not issue certificates or
  grant access.
- Probe failures never block startup: missing binary, timeout (1.5 seconds), non-zero exit, or JSON
  parse errors quietly yield an empty candidate list; inspect configuration and existing runtime
  logs for details.
- After changing the interval, check the plugin status in the admin console or restart the plugin
  to confirm the timer was rebuilt.

## Related documentation

- [Tailscale plugin technical and configuration manual](../../plugins/net-tailscale/README.en.md)
- [Public access (Cloudflare Tunnel)](tunnel.en.md)
- [Self-hosted Relay](relay.en.md)
- [Runtime plugin system](../development/plugins.en.md)
