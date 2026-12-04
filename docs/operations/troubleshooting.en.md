# Troubleshooting

[简体中文](troubleshooting.md) · English

[← Back to Configuration and Operations](README.en.md)

This page provides one diagnostic order for the Coworker service, management
console, models, Desktop, Relay, and container deployment: evidence is gathered
before state changes. Deleting `data/`, configuration, Docker volumes, or
reinstalling the application removes the state that diagnosis depends on.

## General diagnostic order

1. **Narrow the scope**: did the service fail to start, is the management page
   unavailable, did a model call fail, or is only one Channel or actor affected?
2. **Record time and version**: note when it happened, Coworker/Desktop versions,
   how it is running, and the most recent change.
3. **Inspect status**: use the terminal, Management Console Diagnostics and
   Audit, Desktop Status, or Relay health.
4. **Align logs**: the first ERROR or WARN in the same time range marks the
   origin; later entries are cascading results.
5. **Verify configuration source**: confirm the file, environment, and working
   directory the current process actually uses.
6. **Apply the smallest recovery**: retry one connection or perform a safe
   restart; restore, cleanup, and migration rewrite runtime data, so a backup
   usually precedes them.

A problem report can pick up Bearer tokens, API keys, Relay private keys,
QR-code content, complete message bodies, or unreviewed configuration exports.

## Coworker does not start

Check:

```bash
node --version
pnpm --version
pnpm run version:check
```

- the Node.js version satisfies the project requirement (≥ 24.0.0) and pnpm is 10.19+;
- dependencies match the current checkout's lock file and `pnpm run build` has succeeded;
- one working directory runs a single Coworker process at a time;
- `data/` is writable and the disk is not full;
- no other process occupies port `8000`;
- if running `mem0`/PyTorch embedding preload on platforms without wheel support (such as Intel macOS), use the Dev Container or Docker.

If only browser tools fail while the Agent starts, install Chromium:

```bash
pnpm run browser:install chromium
```

On Debian or Ubuntu with missing system libraries:

```bash
pnpm run browser:install --with-deps chromium
```

Memory and identity data are unrelated to a browser dependency failure.

## Management page unavailable or sign-in rejected

### Page is unreachable

- Confirm the Coworker process is still running.
- The default URL is <http://127.0.0.1:8000/admin>.
- For containers, check port mapping and container health.
- From another machine, publishing port `8000` drops the loopback-binding
  protection; controlled network access or the supported Relay scenario is the
  typical cross-device path.

### Token is rejected

- The effective administrator token is the one printed by the current startup
  terminal.
- Confirm the process reads `data/admin_config.json` from the expected working
  directory.
- Desktop communication, Relay, and administrator tokens are three distinct,
  non-interchangeable token types.
- If the browser retained an old token, sign out of the management session and
  enter the current one.

Before first-time setup completes, ordinary pages and APIs redirect to `/admin`,
and the Agent loop and external Channels do not start. This is setup mode, not
a runtime failure.

## Model or Provider calls fail

Check in order:

1. current Provider, model ID, and fallback in Model Orchestration;
2. saved Provider API key, Base URL, and TLS settings in Runtime Settings;
3. whether the model and gateway support tool/function calling;
4. account quota, rate limit, and network access;
5. whether summary, vision, and main models point to different or retired
   Providers unexpectedly;
6. the first upstream response status in logs rather than later recovery errors.

A manually entered model is not probed online. Successful plain-text generation
does not prove tool-calling support.

Fallback takes over when the main model fails; after a backup model serves a
call, a background probe replays the real request input and switches back
automatically. If the Agent stays on a backup model for a long time, check
item 6 and `LLM__FALLBACK_RECOVERY_SECONDS` (a negative value disables automatic
recovery), or switch back manually.

When changing the long-term-memory embedding model or switching storage backends (`file` ↔ `mem0`), Coworker does not automatically rewrite existing data on startup (to avoid unintended embedding API spend from misconfiguration). While a Chroma collection's dimension or model fingerprint does not match, long-term memory and relation-graph queries fall back to lexical matching and new writes are staged safely in `memories_lexical` / `graph_edges_lexical`. Once you verify the target setup, trigger online re-embedding or cross-backend hot-swap from the Admin Console (**Memory Center → Long-term memory**) or run `node packages/server/dist/cli.js --memory-migrate-check` / `--memory-migrate [--to file|mem0]`; concurrent writes during migration are staged and reconciled before the live hot-swap, and the previous collections or directories are retained as backups until you confirm cleanup. The panel's **Probe model and refresh** (and `--memory-migrate-check`) actually loads the target embedding model and checks that the target Chroma answers (or, for a managed server, that the `chroma` CLI executes); the first load can take tens of seconds to several minutes, while a normal refresh never triggers it.

## Memory, task, or context problems

- Short context is too large: the common path is to inspect the message tail and
  memory tree first, then decide on full compression.
- Backfill keeps running: progress is visible through `GET /backfill_tree` or the
  console; running offline backfill at the same time repeats work over the same
  history.
- Long-term memory is not found: verify the mem0 Provider, embedding model, and
  database path did not change.
- Long-term memory matches by keyword only and the log shows `Error finding id`:
  the Chroma vector index lacks some memories, so filtered vector queries fail.
  After each start Coworker checks for them in the background and writes those
  records again (`MEMORY__CHROMA_AUTOFIX=false` turns it off) and logs the
  outcome. If it reports an incomplete repair and the reason is an unavailable
  embedding, a dimension mismatch, or a failed request, fix the cause and
  restart to retry. If the vector index did not take in the records written to
  it, the server can no longer rebuild the index: the memories themselves are
  intact, but vector search stays unavailable. A second process writing to the
  same data directory causes it again.
- Recent state is missing after restart: inspect the short-term snapshot,
  `data/logs`, and emergency backups in Runtime Center.
- Model requests keep failing or the Agent is backing off: check the error banner at the top of
  Overview in the admin console (or `error_state` on authenticated `GET /status`). Transient
  network, rate-limit, and 5xx errors preserve context and retry with backoff (up to 60s); auth,
  quota, and configuration errors also preserve context and probe with a longer backoff (up to 5
  minutes) that wakes immediately when you switch models, update credentials, or click **Retry now**.
  Context overflows first attempt emergency compression and only save an emergency backup and reset
  context if compression cannot recover. External senders waiting for a reply also receive a
  sanitized status notice describing the error category.
- A task or alarm does not fire: check time zone, Passive mode, Agent state, and
  whether it was canceled.

Emergency backup recovery has two levels:

- try summary restore first to re-inject history into the current context;
- use full restore only when the current short-term context must be replaced.

The common practice is to record the current version, backup filename, and
message count before restoring. Emergency short-term backups do not replace a
backup of the complete runtime directory.

## Desktop cannot connect

Save all Desktop changes, select the target Coworker, and run diagnostics in
Status.

### Coworker diagnostic fails

- Confirm the URL belongs to the selected instance.
- A direct production address must use HTTPS.
- The Bearer token must be the administrator token or dedicated Desktop
  communication token.
- Coworker must have completed first-time setup.
- Its Desktop Channel runtime may still be starting or restarting.
- With Relay, the URL must contain the exact correct instance path.

Identity, protocol, or end-to-end-encryption failure does not downgrade to
plaintext. Replacing a Relay URL with a public Coworker port does not bypass the
failure; identity and encryption checks still reject the connection.

### Codex or Claude is unavailable

- Confirm the CLI is installed and works in a normal terminal.
- Confirm sign-in is complete.
- Enter an absolute command path only when automatic discovery fails.
- Save the command change and rerun diagnostics.
- One failed actor does not prevent Local or another healthy actor from working.

### A conversation cannot continue

- A lock marks read-only history.
- A native App/CLI conversation must be verified by its app-server before
  resuming.
- A deleted or expired native conversation ID is rejected before writing.
- During an active actor turn you can append input, but cannot switch mode in
  the same message.
- A stopped Bridge cannot create or write conversations.

### A message did not reach Coworker

An ordinary Codex or Claude `final` remains local. Use **Send to Coworker** or
`send_to_coworker` explicitly. Confirm:

- the correct Coworker was selected;
- the Bridge is running;
- the target remains a known participant;
- attachment paths remain readable;
- logs contain no outbox or ACK failure.

### Update fails

- Confirm the update URL matches the current Coworker or Relay instance.
- Check client version and target architecture.
- An asset with a missing signature or a signature that does not match the
  embedded public key is rejected.
- The temporary Relay update adapter permits only fixed paths for the current
  instance, not arbitrary URLs or cross-instance redirects.

An update failure does not prevent continued use of the installed version.
Preserve logs before contacting a release maintainer.

## Relay connection fails

First locate the failing side:

`Desktop → Relay`, `Coworker → Relay`, or Relay itself.

- Run the connection test in Management Console Remote Access.
- Check Relay health, DNS, certificates, system time, and instance state.
- Check whether a token was rotated or an instance revoked.
- Check whether repeated failures blocked the source IP.
- Connection metadata visible in Relay logs does not imply an ability to decrypt
  message content.

See [Self-hosted Relay](relay.en.md) for deployment, pairing, blocking, backup,
and recovery. Protocol and certificate-identity failures do not downgrade
automatically; that is part of the security boundary.

## Docker and offline images

- Code, state, and model cache may use different volumes; resolve actual mounts
  first.
- The `offline` image blocks automatic downloads of missing Hugging Face content and prevents the
  startup initializer from cloning a workspace from a Git remote, but it is not a network sandbox.
  Model services and user-authorized Agent network tools may still connect.
- The preloaded embedding model must match runtime configuration.
- The dependency environment does not pick up changes to `package.json`, `pnpm-lock.yaml`, `pyproject.toml`, or
  `uv.lock` automatically; a rebuild is required.
- In mounted-checkout mode, the host and Agent see the same Git workspace; run `pnpm run build` on the host after editing TS source.

Inspect the data scope:

```bash
pnpm run cleanup -- status
```

To back up and then remove runtime data:

```bash
pnpm run cleanup -- backup-delete
```

`backup-delete` covers only `data/`, preserves `data/_backups/`, and does not
remove `.env`, `providers.json`, `.coworker/`, Desktop data, or Docker volumes;
the detailed impact scope is in
[Data and Trust Boundaries](../architecture/data-boundaries.en.md#inspection-backup-and-cleanup).

## Gather shareable diagnostic information

Typical diagnostic information includes:

- Coworker, Desktop, and Relay versions;
- operating system, CPU architecture, and run method;
- incident time and time zone;
- minimal reproduction;
- the first relevant error with a small amount of surrounding log context;
- whether only one actor, Channel, or instance is affected;
- the most recent successful operation;
- attempted recovery actions and results.

The following items carry credentials or personal information:

- Authorization headers, tokens, API keys, and private keys;
- complete configuration exports;
- user messages, attachments, and file contents;
- Relay pairing material and WeChat QR codes;
- unrelated personal paths and identity information.

Security vulnerabilities and possible credential exposure follow the private
reporting channel defined by the [Security Policy](../../SECURITY.en.md); a
public issue is not the channel for them.

[← Back to the project home](../../README.en.md)
