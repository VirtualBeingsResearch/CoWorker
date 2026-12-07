# Desktop/Workbench Protocol

[中文](desktop.md) · English

[← Back to Development and Collaboration](README.en.md)

> This page covers the Coworker IM plugin for DSH and the separate server-side Workbench protocol,
> local hosting, and release workflow.

## Use Coworker IM in DSH

Exchange pairing bundles to connect DSH as an independent human node on the CoWorker IM network.
This release supports direct text messages with CoWorker's `main` and exposed sprite actors. Run
DSH and CoWorker on the same machine for bidirectional messaging. DSH listens for inbound messages
on `127.0.0.1`. Group chats, spaces, channels, live media, relay, and workbench management are
future work.

```bash
pnpm install --frozen-lockfile
pnpm --filter @virtualbeings/im-proto build
pnpm --filter @virtualbeings/dsh-plugin-coworker-im build
```

1. In DSH `0.2.2-rc.5`, open **Plugins → Add plugin** and select the built local directory
   `packages/dsh-plugin/dist/bundle`.
2. Open **Coworker IM** from the DSH sidebar and copy the DSH pairing bundle. Paste it into
   **IM Network & Peers → Direct peers** in CoWorker Admin and add the peer.
3. Copy the bundle under **Local node → Copy pairing bundle** on the same CoWorker page. Paste
   it into **Coworker IM** in DSH, add the peer, and select an actor to start chatting. Obtain
   pairing bundles through a trusted channel.

The CoWorker pairing bundle must include an `/a2a` address reachable by the DSH Host. Same-host
HTTP can use `127.0.0.1`. Messages go into the local SQLite outbox before sending. The plugin
retries temporary failures for up to 23 hours. The sent status means the peer accepted the message
frame. DSH stores the private keys in Credentials and keeps peers and chat history in
`coworker-im/messages.sqlite` in the current profile. Disabling the plugin stops messaging and
retains this data.

## Protocol overview

The workbench protocol is implemented by `packages/channels` and `packages/server`. Workbench
clients can reuse its registration, command RPC, SSE/WebSocket, and approval semantics. Only one
identity prefix remains:

- `coworker-dsh:<desktop_id>:<actor>:<rand>`: the dynamic Actor address format for Workbench registrations.

The legacy `coworker-desktop:` prefix and its Actor snapshot registry were retired with the Desktop
client. Identities carrying that prefix are no longer treated as workbench participants, and
`desktop.actor.snapshot` is no longer part of the protocol (unrecognized or retired `desktop.*`
events are logged on the server and silently dropped without waking the agent).

`coworker-dsh:*` is governed by the `desktop` channel policy and the communication Bearer token, and
never falls back to anonymous participant rules. `actor_id` must match
`^[a-z0-9][a-z0-9._:-]{0,63}$` and must not contain `..`, `/`, or `\`.

## Registration and authentication

Register through `POST /api/communicate/register`:

```json
{
  "kind": "coworker-dsh",
  "client_id": "desk-dsh:dsh:standard",
  "display_name": "DSH Standard",
  "metadata": {
    "protocol_versions": [2],
    "desktop_id": "desk-dsh",
    "actor_id": "dsh:standard"
  }
}
```

- `kind` accepts only `coworker-dsh`; the legacy `coworker-desktop` kind returns 422;
- `metadata.protocol_versions` must include `2`; the response returns
  `negotiated_protocol_version: 2` (older v1-only plugins are rejected with 422 at registration);
- registration, listing, and deletion use `POST /api/communicate/register`,
  `GET /api/communicate/register`, and `DELETE /api/communicate/register/{registration_id}`;
- every registration endpoint, plus `/messages`, `/sse/*`, and `/ws/*` for `coworker-dsh:*`
  identities, requires `Authorization: Bearer <communication token>`. The server falls back to the
  administrator token when no communication token is explicitly configured, and returns `503` when
  neither exists.

One SSE or WebSocket connection is allowed per `participant_id`; later connections are rejected.
Raw text sent by a desktop identity over WebSocket is consumed as a protocol frame and never enters
the ordinary chat inbox.

## Messages, command RPC, and SSE

- `POST /messages` accepts ordinary chat messages; workbench protocol messages use `message_id`
  for bounded deduplication.
- `GET /sse/{participant_id}` carries outbound events only; inbound messages still use
  `POST /messages`.
- Workbench connections appear directly in `list_connections()` (`channel: "desktop"`, and
  `kind: "desktop:actor:<actor_id>"` when `metadata.actor_id` was registered). There is no pinned
  registry anymore, and no `desktop.actor.snapshot` is needed to make a connection visible.
- Query on demand with `communicate(participant_id="coworker-dsh:...", extra={"operation": ...})`:
  - `list_projects`, `list_conversations`, `get_capabilities`, `read_conversation`, `status`;
  - `start_local_agent`, `resume_local_agent`, `cancel_local_agent`;
  - `resolve_request`.
  `StreamChannelAdapter` registers a request_id waiter for commands carrying `operation`. A
  `desktop.command.result` that finishes within 2 seconds returns directly from `communicate`; the
  timeout path returns a pending notice and later delivers the result to the inbox as
  `channel.desktop.command_async_result`. A dropped connection fails the waiter immediately instead
  of waiting out the 2 seconds.

## Approvals and user input

A workbench requests approval or additional input through events:

- `desktop.approval.requested`: command, file, or permission approval;
- `desktop.user_input.requested`: `item/tool/requestUserInput` or MCP elicitation.

Reply with `communicate(..., extra={"operation": "resolve_request", ...})`. The request field is
declared through `request_id_field`, which accepts only `request_id`, `server_request_id`,
`approval_id`, or `user_input_request_id`; any other name falls back to `request_id`.
`permissions_mode` describes the boundary (`read-only`, `workspace-write`, `danger-full-access`)
and `approvals_reviewer` selects the reviewer (`none` or `coworker`). With
`approvals_reviewer=none`, read-only and workspace-write requests are denied immediately while full
access is approved directly. With `approvals_reviewer=coworker`, the request waits for a reply and
fails closed on timeout.

## DSH local hosting

A Node.js host can call `launchLocalCoworker()` exported by `@coworker/server` to start an isolated
child process:

- it uses a separate `COWORKER_DATA_DIR` by default;
- it binds `127.0.0.1:0` and generates a communication token;
- readiness and graceful restarts use the `coworker:ready` / `coworker:restart` IPC messages.

A host that wants to reuse its own OpenAI-compatible model endpoint can set
`COWORKER_UPSTREAM_LLM_URL` and `COWORKER_UPSTREAM_LLM_TOKEN` (optionally `..._MODEL` and
`..._PROVIDER`). Only `127.0.0.1`, `localhost`, and `[::1]` are accepted by default; a remote
address requires `COWORKER_UPSTREAM_LLM_ALLOW_REMOTE=1`. When no primary model is explicitly
configured, the server activates `dsh-bridge` automatically and never overrides an existing
`default_provider`.

For local HTTP debugging, the Coworker API still requires a communication token; it no longer
offers a development-mode authentication bypass. Never use unauthenticated HTTP on a shared
network.

## Development and validation

```bash
pnpm install --frozen-lockfile
pnpm run build
pnpm test packages/channels/test/desktopBridge.test.ts packages/server/test/streamInbound.test.ts
```

Related implementation and guides:

- [`packages/channels/src/workbenchProtocol.ts`](../../packages/channels/src/workbenchProtocol.ts)
- [`packages/channels/src/desktopDispatcher.ts`](../../packages/channels/src/desktopDispatcher.ts)
- [`packages/server/src/streamHub.ts`](../../packages/server/src/streamHub.ts)
- [Relay protocol](../operations/relay-protocol.en.md)

## Versioning and releases

The root `VERSION` file is the single product version source. The root `package.json`, every
`packages/*/package.json`, `pyproject.toml`, `uv.lock`, `web/package.json`, and
`web/package-lock.json` must match it. The repository no longer contains a Rust workspace, Tauri
configuration, or desktop installers.

```bash
pnpm run version:bump -- 0.2.0
pnpm run version:check
```

Release flow:

1. Run `Prepare CoWorker Release` from the default branch and merge the version-preparation PR.
2. Run `Build CoWorker Release Draft` and review the notes under the `release-candidate-vX.Y.Z`
   draft.
3. Run `Publish CoWorker Release` to create the immutable tag and publish the draft.
4. The publish workflow starts
   [`container-release.yml`](../../.github/workflows/container-release.yml) and
   [`relay-release.yml`](../../.github/workflows/relay-release.yml).

Desktop installers, Tauri updater signing, notarization, and the `/api/desktop-updates/*` update
distribution service are no longer part of the release process.

[← Back to the project home](../../README.en.md)
