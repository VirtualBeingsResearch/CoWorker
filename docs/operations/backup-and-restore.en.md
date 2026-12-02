# Backup and Restore

[中文](backup-and-restore.md) · English

[← Back to Configuration and Operations](README.en.md)

Coworker has three different backup mechanisms, matching three recovery targets: a short-term
conversation, runtime files under `data/`, or a complete instance including configuration and
external components.

| Mechanism | Scope | Best for |
|---|---|---|
| Management emergency backup | One short-term-context snapshot | Summary or full-context recovery after repeated Agent errors |
| `scripts/cleanup.ts` | Files below `data/`, excluding `data/_backups/` | Local runtime snapshots, reset, and restore |
| Full disaster-recovery backup | Workspace, `data/`, `.coworker/`, configuration, clients, and Relay data | Upgrades, device migration, disk failure, and full recovery |

Neither an emergency backup nor a cleanup snapshot replaces a full instance backup.

## Full backup inventory

Stop Coworker, then account for the locations used by the deployment:

- the Git workspace, including unpushed branches, commits, and uncommitted work;
- `data/`: identity, memory, tasks, alarms, logs, inbox/outbox, and runtime state;
- `.coworker/`: Skills, Palaces, subconscious modes, and their assets;
- `.env`, `providers.json`, and configuration injected by external services;
- the Desktop operating-system data directory containing settings, credentials, indexes, and logs;
- anonymous workspace, state, and model volumes created by a direct Docker run, or Compose
  `coworker-workspace`, `coworker-state`, and `coworker-models` volumes and bind mounts;
- the Relay bbolt database, signing key, `.env`, and deployment files.

Backups may contain model keys, administrator tokens, Relay private keys, conversations, and file
content, which matches encrypted storage with restricted access. A backup committed to Git,
attached to an issue, or placed in a regular shared drive exposes those credentials.

## Back up and restore `data/`

Inspect the scope:

```bash
pnpm run cleanup -- status
```

Create a timestamped snapshot:

```bash
pnpm run cleanup -- backup
```

Snapshots are written to `data/_backups/<timestamp>/`. They do not include `.env`,
`providers.json`, `.coworker/`, Desktop data, or Docker volumes.

Stop Coworker and select the intended snapshot before restoring:

```bash
pnpm run cleanup -- restore
pnpm run cleanup -- restore --from 20260428_123456
```

Restore copies snapshot files over files with the same names. It does not remove extra current
files that are absent from the snapshot. Reproducing an exact point in time typically starts by
preserving the current state and validating the restore in an isolated directory.

> [!WARNING]
> `delete` and `backup-delete` remove runtime files below `data/`. Running them while the service
> writes removes active data as well; `--yes` skips the interactive confirmation, so scope
> verification in automation falls entirely to the caller.

## Recover short-term context

Emergency backups in Runtime Center are created only when the short-term context genuinely cannot
continue (such as a context overflow that emergency compression could not resolve, or repeated
invalid-request/unknown execution failures on substantive context):

- Transient network issues, HTTP 429 rate limits, upstream 5xx outages, and auth/quota/config
  errors preserve the short-term context and retry with backoff without creating an emergency backup
  or clearing history.
- If no substantive messages were added after a reset, Coworker does not keep writing duplicate
  empty emergency backups.

For each emergency backup, Runtime Center offers three actions:

- **Summary restore** calls the summary model and injects the result as new input without replacing current context.
- **Full restore** replaces the main short-term context and trims incomplete tool-call chains.
- **Delete** requires confirmation with the Coworker name, removes only the selected emergency
  backup file, and cannot be undone.

Summary restore has the smaller impact of the two, and the common practice is to prefer it. A full
restore is typically preceded by a record of the current message count, backup filename, and time.
Neither mode restores long-term memory, Skills, or configuration.

## Docker and Relay

### Run the Docker image directly

A direct `docker run` creates anonymous volumes for the workspace, runtime state, and model cache.
They survive container restarts, but lose their easy-to-recognize association after the container
is removed. Stop writes, inspect the actual volume names, then use a temporary container to archive
the workspace and state onto the host:

```bash
umask 077
mkdir -p coworker-backup
docker stop coworker
docker inspect coworker \
  --format '{{range .Mounts}}{{println .Destination "->" .Name}}{{end}}'
docker run --rm \
  --volumes-from coworker \
  --mount type=bind,src="$PWD/coworker-backup",dst=/backup \
  --entrypoint sh \
  ghcr.io/virtualbeingsresearch/coworker:offline \
  -ec 'tar -C /app --exclude=./data -czf /backup/workspace.tgz .; tar -C /var/lib/coworker -czf /backup/state.tgz .'
```

`workspace.tgz` contains Git history, uncommitted files, `.coworker/`, and workspace
configuration. `state.tgz` contains identity, memory, tasks, logs, attachments, administrator
tokens, and possible model keys. The command excludes the `/app/data` link so state is not stored
twice. The default `offline` image can repopulate its model cache; if you added a custom model that
cannot be recreated, archive `/opt/huggingface` separately with the same pattern.

After backup, use `docker start -a coworker` to continue with the original container. See
[Upgrading and Migration](upgrading.en.md#upgrade-a-direct-docker-run) for image replacement,
volume reuse, and migration to Compose. Before the backup is verified, `docker rm -v coworker`
deletes the workspace, state, and model cache together with the anonymous volumes.

### Docker Compose

Stop Coworker with `docker compose stop`, then resolve its actual mounts with
`docker compose config`, `docker volume ls`, and `docker volume inspect <name>`. A complete backup
must cover both the host checkout used as the workspace (or the legacy `coworker-workspace`
volume) and the state volume. The model cache is rebuildable, although retaining it shortens
recovery. The container writable layer contains neither the workspace nor the state volume, so
copying it alone is not a complete backup. On a fresh host, create the state volume with
`docker compose create --no-build`; if an old volume already exists, remove or empty it first.
Then import the backup before Coworker starts and verify that workspace and state come from the
same backup point.

### Relay

Create a consistent Relay database snapshot with its own command:

```bash
coworker-relay health
coworker-relay backup --output relay-backup.db
```

The database snapshot does not include Relay `.env`, signing keys, or reverse-proxy configuration.
Protect those separately. See [Self-hosted Relay](relay.en.md) for Relay recovery.

## Recovery drill

A drill is scheduled at least before major upgrades:

1. restore in an isolated directory or temporary host, not over the only working copy;
2. use the same or an explicitly compatible Coworker version;
3. verify `/status`, identity, memory, tasks, and one test message;
4. reusing a live instance identity when testing Desktop or Relay makes the drill instance
   conflict with the production one;
5. record recovery time, missing items, and improvements.

[← Back to project home](../../README.en.md)
