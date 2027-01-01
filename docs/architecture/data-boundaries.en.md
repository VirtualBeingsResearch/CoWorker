# Data and Trust Boundaries

[中文](data-boundaries.md) · English

[← Back to Architecture and Core Concepts](README.en.md)

Coworker is a locally operated autonomous agent, but “running locally” does not mean that data never leaves the device. It calls the model providers and tools you configure as tasks require. This page describes the default boundaries; individual model services and third-party integrations remain subject to their own privacy policies, logging practices, and deployment settings.

## Data stored locally by default

The following paths are relative to Coworker's working directory unless configuration overrides them:

| Path | Main contents |
|---|---|
| `.env`, `providers.json` | External configuration such as provider endpoints, models, and API keys |
| `data/admin_config.json` | Administrator token and settings saved through the administration page, which may include API keys and a custom system prompt template |
| `data/` | Identity, memory stores (`data/memory/long_term/` and temporal relation entity cards under `data/memory/entities/`), tasks, inboxes and outboxes, attachments, runtime state, Bubble snapshots/isolated workspaces (`data/logs/bubbles/`), per-Sprite runtime directories (`data/sprites/`), and logs |
| `data/plugins/<sanitized-plugin-id>/` | Per-plugin isolated directories for built-in stateful plugins: IM identity and SQLite, Weixin Claw state, OpenAI-compatible details/request attachments, browser screenshots, and tunnel child records. Legacy IM, Weixin, OpenAI-compatible, and tunnel state/details/records under `data/` or `data/memory/` are detected and kept in place; earlier browser screenshots stay in their old directory while new data goes to the isolated directory |
| `.coworker/` | Skills, memory palaces, subconscious modes, and user changes to them |
| `relay` fields in Coworker administration configuration | Self-hosted Relay URL, instance ID, instance private key, and pinned Relay public key |
| Relay's separate data volume | Instance public keys, authentication epochs, pairing state, source-IP bans/failures, audit events, and aggregate traffic statistics |

These files may contain conversations, prompts, tool arguments and results, webpage content, file content, and personal information. `.env`, `providers.json`, and the administration configuration are ordinary local files; Coworker core does not encrypt them for you, and their protection comes from operating-system permissions, disk encryption, and a least-privileged account. Configuration export bundles include runtime data and secrets and are credential-equivalent files.

The long-term memory **temporal entity-relation graph** is local data as well. The `file` backend writes it as Obsidian Markdown entity cards under `data/memory/entities/<owner>/`, complete with `[[...]]` bidirectional links and a relative path to the source memory file; the Chroma backend writes it to the `graph_edges` collection in the same database, with metadata carrying entity ids, validity intervals, and `source_memory_id`. Relation content may likewise include personal names, project names, and business facts, and it enters model context during recall just like memory bodies. A Sprite view of the `file` backend can read only its own `entities/sprite_<id>/` and `entities/shared/`, and Chroma graph queries are filtered by owner.

The default configuration does not automatically synchronize the entire `data/` or `.coworker/`
directory to a project-operated server, and explicitly disables anonymous telemetry from mem0 and
Chroma. Setting `MEM0_TELEMETRY=true` or `ANONYMIZED_TELEMETRY=true` explicitly in the process
environment opts back into the corresponding telemetry. Downloads made by third-party dependencies,
model services, and the tools below still produce network requests.

By default, Compose bind-mounts the host Git checkout as the workspace and keeps runtime data and
the model cache in the separate `coworker-state` and `coworker-models` volumes. When running the
image directly or setting `COWORKER_WORKSPACE_SOURCE=coworker-workspace`, the `offline` image
initializes a workspace volume from its embedded Git bundle without having the startup initializer
contact a repository remote, and it blocks automatic runtime downloads of missing Hugging Face
content. This is not container-level network isolation: model Providers and user-authorized Agent
tasks that use Git, search, a browser, or integrations may still access the network. Deleting a
volume or the host checkout also deletes the corresponding history, state, or model cache.

## Data that may leave the machine

- Model calls send the system prompt and the conversations, memories, tool results, and attachment contents needed for the current task. Coworker does not upload the whole working directory unconditionally, but file content read by the agent may later enter model context.
- Custom system prompt text is administrator-trusted input. It enters the system prompt verbatim
  and is sent to the model provider; anything pasted into the template, including secrets, leaves
  the machine the same way.
- `visual_analyze` sends selected images or videos to the configured vision model service.
- Search tools send queries. Browser tools visit target websites and are subject to those sites' logging, cookie, and session policies.
- WeCom, Weixin Claw, Telegram, external Stream clients, and other communication or MCP integrations transmit messages, attachments, and protocol metadata to their corresponding services.
- With self-hosted Relay enabled, Relay can observe source IP, instance, connection times, sizes,
  and timing. Bearers, headers, paths, message bodies, attachments, and SSE events
  remain inside inner TLS 1.3 between the client and Coworker, so Relay cannot decrypt them or create a
  valid client request. Relay can still interrupt, delay, or rate-limit connections.
- Installing dependencies, Playwright browsers, or local embedding models connects to package registries, browser download servers, or model repositories.

If data must not reach an external service, configuring that service for Coworker or letting the
agent read the relevant files is what sends the data across that boundary. A self-hosted model
changes only the model boundary; it does not automatically restrict search, browser, or other integrations.

## Execution and network boundaries

- Coworker is not a security sandbox. Command, file, and browser tools run with the permissions of the operating-system user that started the process; the reach of those tools is determined by that account's permissions and the mounted directories.
- The JS and Python subprocesses of `tool_script`, like `execute_code`, run with the permissions of the operating-system user running Coworker. Calls through `tools.*` use the current scope's registry and follow the invoked tool's permission and interception rules. Direct calls to native file APIs, such as Node.js `fs` or Python `open`, use the operating-system user's permissions.
- When `tool_script` output exceeds `output_limit`, the full output is written as a timestamped run directory split by stream (`meta.json` plus non-empty payload files) under the script workspace's `.coworker/tool_script/` directory (created with the process's default file permissions and living with that workspace). These directories and files are runtime data and may contain sensitive content the script processed; the tool makes a best-effort cleanup by count and age (newest 50 entries kept for seven days by default), and the directory can also be deleted manually.
- Webpages, messages, attachments, skills, memory, and model output are untrusted input. Any of them may contain prompt injection or malicious content.
- The API binds to `127.0.0.1` by default. The administrator token protects the administration API, but the current v0.x releases do not provide a complete multitenant authorization boundary for every route; exposing port 8000 directly bypasses the loopback-binding protection. Remote deployments require TLS, trusted CORS origins, a strong communication token, and additional network access controls. See the [security policy](../../SECURITY.en.md).
- The public end-to-end encrypted access path is [self-hosted Relay](../operations/relay.en.md) rather than a
  published Coworker port 8000. Relay v1 is a single-node public security boundary, not a
  multitenant isolation platform or general proxy.

## Inspection, backup, and cleanup

Stop Coworker first so files are not being written during cleanup. In a source checkout, inspect the scope of `data/` with:

```bash
pnpm run cleanup -- status
```

Resetting runtime data backs it up before deletion:

```bash
pnpm run cleanup -- backup-delete
```

`scripts/cleanup.ts` handles only runtime files under `data/` and preserves `data/_backups/`, so `backup-delete` is not a secure erase. It also does not remove `.env`, `providers.json`, `.coworker/`, `credentials/`, or Docker volumes. Complete removal therefore means handling each of those locations and `data/_backups/` individually, after confirming recovery is no longer needed. Deleting a container leaves its bind-mounted directories and named volumes in place.

Relay data is outside `scripts/cleanup.ts`'s scope. Run `coworker-relay backup` before deletion. Use
`coworker-relay instance revoke` for one instance; it cascades through its public key,
authentication epoch, pairing state, and failure/ban state. Full decommissioning also requires
removing `.env`, the signing key, backups, and the Relay deployment's separate Docker volume.

[← Back to project home](../../README.en.md)
