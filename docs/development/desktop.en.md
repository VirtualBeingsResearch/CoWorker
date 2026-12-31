# Desktop Protocol, DSH Plugin, and Versioning

[中文](desktop.md) · English

[← Back to Development and Collaboration](README.en.md)

> The legacy Tauri desktop client, Rust workspace, and `/api/desktop-updates/*` update service have been retired. This page documents the Coworker IM plugin for DeepSeek Harness (DSH), the Desktop Stream protocol retained on the server, and the repository's versioning and release workflow.

## Coworker IM plugin for DSH (`@virtualbeings/dsh-plugin-coworker-im`)

`packages/dsh-plugin/` ships a peer-to-peer IM node plugin for DeepSeek Harness (`0.3.x`/`0.4.x`). It registers the **Coworker IM** (`coworker-im`) sidebar entry and conversations panel plus a bundle settings page under **Plugins → Coworker IM**:

- **Conversations and rooms**: exchange direct messages with Coworker's `main` actor, exposed Sprites, and other human DSH nodes, and participate in groups, channels, Spaces with managed child rooms, threads, room-scoped private chats, end-to-end encrypted attachments (for both 1-on-1 direct messages and rooms; host-relayed room-scoped private chats remain text-only), message search, and the system inbox. Direct and group chats share the same floating-card composer, and direct messages display delivery status only when queued or failed.
- **Deleting private chats**: the conversation menu can delete the local history of a direct message or a room-scoped private chat. This only affects the current DSH profile's local records; the other participant keeps their copy, and new messages make the conversation reappear in the list.
- **Node administration**: manage node pairing, encrypted identity backup and restore, infrastructure Relay settings, explicit multi-hop relay routes, and retirement or deletion of locally hosted rooms.
- **Connected peers**: the **Identity & network** section lists paired nodes, supports search across names, actors, and endpoints plus online/blocked/disabled filters, and offers **Start chat** for each actor. The pairing area collapses while peers exist and expands automatically on first use with zero peers; clicking **+ Start direct chat** in the sidebar or the empty-state button after deleting direct chats returns to **Identity & network** with pairing expanded.
- **One-time / time-limited friend invites and approval**: alongside static pairing bundles (`im-id:v1:`), either node can issue capability-token invites (`im-pair:v1:`, defaulting to 15 minutes, single use, and manual confirmation, with optional 24-hour TTL, multi-use, or single-use 15-minute auto-approval). Pasting into the unified import box runs a zero-network local preview first (displaying node name, `node_id`, Ed25519 fingerprint, reachability scope, and loopback/expiry warnings) before sending an E2EE friend request over `/a2a` (working across both direct HTTPS and Infrastructure Relay). The recipient verifies the requester's `node_id`, Ed25519 key fingerprint, endpoint or outbound-only status, and local invite note in the DSH System Inbox or CoWorker Web Admin console before approving (declines are silent and revoke single-use invites). Requests without a valid invite token still fail closed with silent `401`, and unapproved requests never enter the CoWorker Agent's conversation or memory context.
- **Outbound-only reverse stream and live network configuration**: a DSH node behind NAT pairs with a remote CoWorker by declaring `reachability: "outbound_only"` (avoiding spurious loopback warnings) and maintaining an Ed25519-authenticated `GET /a2a/stream` (SSE) reverse channel with explicit `POST /a2a/ack` acknowledgements over both direct HTTPS and self-hosted Relay TLS 1.3 tunnels for pair confirmations, direct messages, and room events. On CoWorker, when Cloudflare Tunnel is active and no manual public IM endpoint is configured, the active `https://<host>/a2a` tunnel URL is automatically advertised and stays in sync with the tunnel. To expose a custom direct HTTPS endpoint or change the local listening port, configure it live from **Configure cross-device access** or CoWorker Web Admin (including read-only Tailscale `https://*.ts.net` candidate detection, live port rebind with automatic rollback on conflict, and `network.probeSelf` verification) without restarting DSH; `COWORKER_DSH_IM_ENDPOINT` and `COWORKER_DSH_IM_PORT` remain optional startup overrides.
- **Agent and CLI diagnostics (AX)**: structured JSON commands (`coworker im inspect <code>`, `coworker im status`, `coworker im doctor`), admin APIs (`POST /api/admin/im/inspect`, `GET /api/admin/im/diagnose`, `GET/PATCH /api/admin/im/network`), DSH RPCs (`pairing.inspect`, `network.{get,update,probeSelf,diagnose}`), and read-only CoWorker `im:control` actions (`node.status`, `peer.diagnose`) make pairing and connectivity inspectable while preserving strict L0 isolation for unapproved friend requests.
- **Instant connectivity and mutual-pairing probe**: after pairing a new node, updating a direct endpoint, refreshing a pairing code, or clicking **Test connection** on a peer row, the host calls `probePeer` to send a transient, non-queued signed and encrypted `peer.room.ping` control frame. The UI immediately reports whether the peer is mutually paired and online, rejected authentication (`401`, reciprocal pairing missing), is unreachable, hit a relay error, or rejected delivery, updates peer health, and surfaces blocked-delivery notices in direct chats; the pairing area stays expanded after a first pairing so users can finish reciprocal pairing and click **Check again**.
- **Local display names**: set a local note per peer and restore the original pairing-bundle name in one click. The note applies to this device's peer list, direct chats, relay and multi-hop routes, room host pickers, and invitation lists; it never changes the peer's cryptographic identity.
- **Enable and disable**: disabling a peer immediately rejects its signed inbound frames (401) and pauses outbound delivery while chat history, relay credentials, and route configuration are kept; re-enabling resumes the queued backlog. While disabled, direct-message history stays readable with a read-only composer, and room invitations and host candidates skip the peer.
- **Direct endpoint override**: set a direct endpoint that is either `https://` or a loopback `http://` URL without credentials, query, or fragment; it is normalized to the `/a2a` path on save.
- **Refreshing pairing information**: importing another pairing code for the same `node_id` validates that node ID first (`expectedNodeId`), then refreshes the endpoint and actors from the new bundle without overwriting the local note or enable state; codes for other nodes are rejected (`peer_mismatch`).
- **Unbind and empty state**: before trust is revoked, unbinding settles both sides' room relationships: the node is removed from rooms you host, rooms it owns on your node are terminated and deleted, and rooms hosted by it are left and removed locally, with related invitations revoked (the confirmation dialog itemizes this room impact); an online node receives best-effort transient removal notices under a hard time budget, while an offline node never blocks the unbind. Unbinding also removes the peer's related multi-hop routes and infrastructure relay credentials, stops retries for its pending room frames, and marks queued direct messages as failed. Local direct-message history is kept by default (the confirmation can delete it as well), while room-scoped direct messages follow their room's lifecycle. With zero connected nodes, the **Relay & outbox queues** section shows guidance and a shortcut back to pairing.
- **Room leave and local fallback**: leaving a locally hosted room keeps the regular flow (owners transfer first). For a remotely hosted room whose host is unbound, disabled, rejecting this node, or archived, the UI offers **Remove from this device** (`force_local`) directly, which drops the local view — including the Space's same-host sub-rooms — without touching the remote copy; when the host is reachable but the leave request fails (queued, unreachable, unknown peer, and similar), the same escape hatch appears next to the regular leave button. A Host-signed terminal rejection (room deleted, not a member, and similar) converges the stale local view automatically and records one `room.removed` notice in the system inbox.
- **Outbox backlog**: the **Relay & outbox queues** section summarizes queued direct messages, failed sends, pending room frames, and relayed frames, with **Retry now** per peer and **Clear failed**; clearing removes only failed outbound direct messages and leaves sent/received history and queued messages untouched.
- **Data boundary**: RPC routes admit only authenticated DSH Owner principals; chat databases and identity credentials are isolated per DSH profile, and uninstalling never deletes local chat history.

Build, install, and uninstall (always name `--profile` explicitly so the real `web` profile is never touched by default):

```bash
# Build the dev bundle to packages/dsh-plugin/dist/bundle (also writes dist/THIRD_PARTY_NOTICES.md)
pnpm run dsh:build

# Build and install as a live dev link into a DSH profile (rebuilds update in place)
pnpm run dsh:install -- --profile dev

# Preview plan, skip build, or install an existing .tgz artifact
pnpm run dsh:install -- --profile dev --dry-run
pnpm run dsh:install -- --profile dev --no-build
pnpm run dsh:install -- --profile dev --artifact /path/to/plugin.tgz

# Uninstall from a profile (preserves local chat data)
pnpm run dsh:uninstall -- --profile dev

# Run plugin unit, interop, and browser tests
pnpm test packages/dsh-plugin/test
```

## Desktop Stream protocol

`@coworker/channels` and `@coworker/server` retain the `coworker-desktop:*` Stream protocol so external workbench clients can register, publish conversation snapshots, exchange messages, and forward approval prompts with Coworker:

- **Identity and addressing**: `coworker-desktop:<desktop_id>:<actor_id>:<instance>` addresses independent actors (`local`, `codex`, `claude`), and each `conversation_id` is scoped to its actor.
- **Authentication**: Registration, messaging, SSE, and WebSocket connections for `coworker-desktop:*` always require `Authorization: Bearer <API__COMMUNICATION_TOKEN>` (falling back to the administrator token when no dedicated communication token is set, and returning `503` when neither is configured).
- **Snapshots and listing**: External clients publish project-grouped recent conversations via `desktop.actor.snapshot`. The server writes a compact index into pinned context (up to the 4 newest conversations per actor) and supports passive full queries via `communicate(..., extra={"operation": "list_conversations"})`.
- **Approvals and user input**: `desktop.approval.requested` and `desktop.user_input.requested` events notify Coworker and accept decisions or answers through `communicate(..., extra={"operation": "resolve_request", ...})`.

Related implementation and tests:

- [`packages/channels/src/desktop/desktopDispatcher.ts`](../../packages/channels/src/desktop/desktopDispatcher.ts)
- [`packages/channels/src/desktop/desktopRegistry.ts`](../../packages/channels/src/desktop/desktopRegistry.ts)
- [`packages/server/src/streamHub.ts`](../../packages/server/src/streamHub.ts)
- [Relay v1 protocol](../operations/relay-protocol.en.md)

Verify protocol behavior:

```bash
pnpm test packages/channels/test/desktopBridge.test.ts packages/server/test/streamHub.test.ts
```

## Versioning and releases

The root `VERSION` file is the single source of truth for the product version. The root `package.json`, every `packages/*/package.json`, `apps/web/package.json`, `pyproject.toml`, and `uv.lock` must match it. The repository no longer contains a Rust workspace, Tauri configuration, or desktop installers.

```bash
# Update VERSION and package manifests, then add changelog entries
pnpm run version:bump -- 0.7.0

# Run the same check as CI; tag builds also verify vX.Y.Z against VERSION
pnpm run version:check
```

`bump_version.ts` collects commits after the most recent `vX.Y.Z` tag for `CHANGELOG.md` (and still recognizes historical `coworker-desktop-vX.Y.Z` tags). If no release tag exists, it falls back to commits after the last change to `VERSION`. Hand-written notes under `## Unreleased` move into `## X.Y.Z - Unreleased` while keeping an empty `## Unreleased` section at the top; existing manual content for the target version is preserved.

### Release workflows

1. **Prepare release PR**: Run `Prepare CoWorker Release` (`.github/workflows/prepare-release.yml`) from the default branch with a version without the `v` prefix. It runs `bump_version.ts`, version checks, build, typecheck, and tests, verifies that changes stay within the version file allowlist, and opens a `chore/release-vX.Y.Z` pull request.
   - Configure `RELEASE_PR_TOKEN` in Actions secrets (with **Pull requests: write**; used only to open the PR, not to push the branch).
2. **Build revisable draft**: After merging the preparation PR, run `Build CoWorker Release Draft` (`.github/workflows/draft-release.yml`) from the default branch with the `vX.Y.Z` tag. Once it confirms that the tag matches `VERSION` and no final tag exists yet, it creates a revisable GitHub Release draft under the temporary `release-candidate-vX.Y.Z` tag. If review uncovers a fix, merge it to `main` and rerun with the same tag.
3. **Publish release**: Once the draft is approved, run `Publish CoWorker Release` (`.github/workflows/release.yml`) from the default branch. It creates the immutable `vX.Y.Z` tag, publishes the Release, deletes the temporary candidate tag, opens the changelog finalization PR via `scripts/finalize_changelog.ts`, and triggers container (`container-release.yml`) and Relay (`relay-release.yml`) releases.

[← Back to project home](../../README.en.md)
