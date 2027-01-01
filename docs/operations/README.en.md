# Configuration and Operations

[中文](README.md) · English

[← Back to the documentation index](../README.en.md)

This domain contains configuration and operational guidance for deploying and running Coworker.

- [Configuration and models](configuration.en.md): environment variables, model selection, multi-instance setup, and runtime model switching.
- [Provider Configuration Guide](providers.en.md): Provider dialects, model roles, multiple instances, and common call failures.
- [Long-running Deployment](deployment.en.md): Docker, source process management, networking, security, and go-live checks.
- [Upgrading and Migration](upgrading.en.md): repository remotes, Coworker self-upgrade, Docker/manual upgrades, data migration, and rollback.
- [Backup and Restore](backup-and-restore.en.md): emergency context, `data/` snapshots, and full disaster recovery.
- [Observability and Routine Operations](observability.en.md): health, diagnostics, logs, usage, cost, and routine checks.
- [Troubleshooting](troubleshooting.en.md): one diagnostic order for the service, console, models, memory, Desktop, Relay, and containers.
- [Self-hosted Relay](relay.en.md): path-based public access, end-to-end encryption, pairing, bans, and operations.
- [Public access (Cloudflare Tunnel)](tunnel.en.md): outbound tunnels, temporary versus fixed hostnames, capability limits, and security prerequisites.
- [Tailscale remote-access endpoint discovery](tailscale.en.md): read local Tailscale status and publish HTTPS endpoint candidates.
- [Hosted services (Service Host)](service-host.en.md): enabling, configuring, and securing static sites, managed processes, and external proxies.
- [Relay v1 protocol](relay-protocol.en.md): key derivation, inner TLS, virtual HTTP, and compatibility boundaries.
- For local data, external services, and cleanup scope, see [Data and trust boundaries](../architecture/data-boundaries.en.md).
