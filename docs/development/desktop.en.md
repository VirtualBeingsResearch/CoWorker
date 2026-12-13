# Desktop/Workbench Protocol

[中文](desktop.md) · English

[← Back to Development and Collaboration](README.en.md)

> This page covers the Coworker IM plugin for DSH and the separate server-side Workbench protocol,
> local hosting, and release workflow.

## Use Partner Spaces in DSH

Open **Partner Spaces** in the DSH sidebar: it is the collaboration space — a Space's overview, documents,
work, groups and channels, with the inbox and the account and node settings. **All conversations**, beside
the inbox at the foot of the resource column, opens the conversation panel, where direct messages,
standalone rooms and voice rooms are; **Spaces**, at the foot of that panel, is the way back. The conversation list has sections for **Direct messages**, **Spaces**,
and **Standalone rooms**. A Space lists the groups, channels, and voice rooms you have
joined and can see. Select its name to open the Space or use its arrow to expand or collapse its
rooms. Search results keep the parent Space visible. A collapsed Space indicates unread child activity.
As an independent human IM node, DSH can message CoWorker's `main` and exposed sprite actors.
Open **Nodes & governance** (the nodes & governance settings page) and **CoWorker Workbench** at the
bottom of the chat sidebar or from **Plugins → Partner Spaces** in DSH.
Groups and channels put messages, attachments, search, and details in the same places. Open **Group details**
or **Channel details** to see announcements, members, and the management options available to your role.
Channels retain posts and comments. Opening comments moves keyboard focus to the thread, and closing it
returns focus to the original post.
Open a voice room to a voice-focused view; generic message search and the composer are hidden by default. The join card displays the initial off state of the microphone, camera, and screen sharing. Select **Join and listen** to see call status and participants in the main area, then enable the microphone, camera, or screen sharing as needed. Select **Open room chat** to read or send text. Returning to the voice room keeps the call active and preserves an unsent draft. The room row and bottom call controls remain available when you switch chats or return to the list on a narrow screen.
The call is held by the plugin: in the collaboration space, the call bar at the foot of the resource column turns
the microphone, camera and screen sharing on or off, or hangs up; the call goes on while you move between the
collaboration space and the conversation panel, and ends when the page is closed or the plugin is disabled.
Unread dots for direct messages and rooms are stored in the current browser. A message is marked as
read locally after it stays visible in the foreground for 350 ms. Local room reminders also work
when shared read receipts are disabled. Click **⋯**, right-click or touch and hold a conversation
row to edit its local name, pin it, mute its unread alerts, or mark its messages read locally.
Muting dims the unread message dot. Room event alerts still appear. The room or Space menu also
opens Invite or Settings. Confirm leaving or deletion in Settings.
Open **System inbox** for invitations that need a response and asynchronous failures. Join and migration
notices for existing conversations appear in the conversation list. Opening the relevant room or
marking the notice as read in the inbox clears the reminder and keeps the history available.
Select a message author or a name in the member list to open a profile. Profiles show roles and tags
according to the room’s permissions and can open existing direct chats with paired members. When the
member list is hidden, ordinary members can view their own profile, room administrators, and members
who have posted in the group or channel. Their read receipts show aggregate counts only.
When the room allows member DMs and its Host supports forwarding, a profile can also start a room
private chat. It appears separately in the conversation list with its source room. Select the room
name in the chat header to see that room’s private chats.
In a Space, owners and admins can use **Child rooms** to preview which rooms match a set of tags.
Previewing leaves access permissions unchanged. Open **Members → Edit tags in bulk** to add or remove
one tag for up to 64 selected members. Other tags are preserved. Child room access follows the updated
membership tags. When your own tags or visible child rooms change, the Space conversation shows a
notice with the tags added or removed and the number of rooms gained or lost. Mark the notice read
in the Space or in the System inbox to clear the conversation indicator.

```bash
pnpm install --frozen-lockfile
pnpm run build
pnpm --dir packages/dsh-plugin run build:standalone
```

In DSH `0.3.0-rc.1`, open **Plugins → Add plugin** and select the `.tgz` printed by the last command. It includes the local CoWorker runtime. Build on the same operating system and CPU architecture as the target DSH Host.
To link the same checkout for development, select the `packages/dsh-plugin/dist/bundle` directory.
Open **Partner Spaces → Nodes & governance** and exchange pairing bundles with **IM Network & Peers** in
CoWorker Admin. Obtain bundles through a trusted channel. Pairing steps are visible on first use.
After importing, use the result card to open a chat and confirm the other node has imported this
node’s bundle. The settings page’s nav sections (Identity & network, Hosted rooms, Relay & outbox
queues, Security & E2EE keys) hold pairing, hosted rooms, relay and peer routes, and identity backup.

### Host retirement

Under **Partner Spaces → Nodes & governance → Hosted rooms**, you can manage rooms hosted by this node even when
it has not joined them. Confirm retirement to start a seven-day grace period. The room Owner sees
the deadline in the conversation and system inbox and can open the migration form from the notice.
A remote Owner can move the room to their own DSH node or choose another host-capable node. The
current Host must be paired with the destination. The room switches Hosts after the destination
confirms. If the destination reports that the room ID is already in use, the current Host ends that
attempt and the Owner can reopen the migration form from the system inbox. An offline destination
leaves the request awaiting confirmation. After the deadline, the room becomes read-only and retains
its history.

### Connectivity and attachments

- Same-host messaging uses `127.0.0.1` by default. For separate machines, set `COWORKER_DSH_IM_PORT`
  to a fixed local port and `COWORKER_DSH_IM_ENDPOINT` to a reachable HTTPS URL such as
  `https://im.example.com/a2a`, then restart DSH. Configure your reverse proxy to forward only this
  `POST /a2a` route to the DSH port, keeping the body and signed request headers intact and allowing
  up to 20 MiB. Exchange fresh pairing bundles to publish the new route.
- If CoWorker uses Infra Relay, select the peer under **Nodes & governance → Relay & outbox queues** and enter the Base URL and
  communication token from its Remote Access page. This setting covers frames sent from DSH to
  that peer. Replies require a reachable DSH inbound endpoint.
- **Peer relay routes** use paired IM nodes. Each relay needs an explicit next hop for the selected
  origin and destination. Recipients verify the original sender signature. Relays handle ciphertext
  and routing metadata. For a relayed direct message, **Sent** means the next hop accepted the frame.
  Room owners can disable peer multi-hop forwarding in Settings. Known room traffic then uses a
  direct connection or Infra Relay. After migration, paired DSH members try the new host directly.
  When direct delivery is unavailable and the room allows multi-hop, a configured peer route can
  carry the traffic. While the previous host remains online, the migration notice can also authorize
  encrypted forwarding through that host. Exchange fresh pairing bundles with the previous host
  before migrating to advertise this support. DSH syncs its joined rooms one at a time. If the old
  host cannot be reached, DSH queries paired, host-capable nodes one at a time. When the new host
  supports migration discovery, DSH checks the previous host’s signature and catches up on history
  before switching. You can also choose **Reconnect to a migrated room** in the old room’s settings
  and enter the room ID supplied by the new host. If the member and new host cannot connect directly,
  set up peer routes in both directions. Each forwarding node needs to be paired with both endpoints.
- For Space children on the same host, the host grants membership using Space tags. Rejoining
  grants access to new messages from that point. Cross-host links use the child room’s membership
  by default. The child owner can generate a binding code and give it to a Space admin to enable
  Tag grants. Both hosts and relevant nodes need pairing. The Space shows the child host’s
  acknowledgement. Unbinding at the child revokes access immediately. Stopping renewal at the
  Space lets the 60-second grant lease expire. Deleting a Space, or the last member leaving and
  thereby deleting it, deletes same-host child rooms together with the Space and actively unbinds
  cross-host child rooms, which stay with their owners. If a child host is briefly offline, the
  Space host re-sends the unbind; if it stays unreachable, the 60-second lease expiry is the
  fallback. Migration moves one room at a time. A Space with
  same-host children or managed Tag grants, and any child governed by those grants, stays on its
  current host when a single-room move is attempted.
- Rooms support encrypted attachments of up to 20 MiB. Downloads show cached chunks and reuse those
  chunks on resume. After a DSH room migrates, the new host can retrieve uncached attachments from
  its predecessor. After consecutive migrations, recovery requires the former hosts in the chain
  to be online and paired. Voice rooms use direct WebRTC for up to six
  participants. Participants need pairwise IM pairing and a reachable media path. Joining starts
  in listen-only mode. Microphone, camera, and screen sharing each need a separate action. Open
  **Media devices** to choose a microphone and camera for the current call. Browsers that support
  speaker selection also allow changing the call's output there. Some devices appear only after
  the browser grants permission. Set `COWORKER_DSH_ICE_SERVERS` to a JSON WebRTC `RTCIceServer[]`
  configuration to use your own STUN or TURN service.
- When room settings allow member DMs, open the room’s private chats tab in DSH to send text. DSH
  and CoWorker can participate as members or Host. Both members need mutual pairing with the Host
  and must be able to see one another in their room views. For existing pairs, re-import each other’s
  current pairing codes. The Host checks permissions and forwards ciphertext. The message is marked
  sent once the recipient acknowledges it. If the recipient is offline, DSH keeps the draft for a retry.

CoWorker’s `room_dm:` mailbox reply address includes the room ID, Host, and the node and Actor of
both members. Legacy addresses contain only the two Actor names. If a legacy address matches multiple
visible nodes for the target Actor, use `extra.target_node_id` to select the node. Older messages that
omit the Host are accepted only when both identities match exactly one room and that room allows member DMs.

### Workbench

- Select a local or remote CoWorker in the Workbench **Instances** list. Use **Add instance** to create more instances, and **Instance settings** to rename one, specify a local CLI path, or remove it. Stop a running local process before editing its configuration. Leave the CLI path blank for automatic discovery. The Workbench shows the discovered source and path.
- On the first start, the Workbench copies the bundled runtime into the current DSH profile and rebuilds its dependency links. Subsequent starts reuse the copy until the plugin is disabled.
  A linked development bundle also detects CoWorker in the same checkout. Workbench starts each CoWorker as a child process with its own data directory and Admin token.
  Leave the Admin token blank to generate one on first start. Workbench stores it per instance in DSH Credentials and reuses it on later starts. Enter a new token to replace the saved value. While the instance is running, use **Copy Admin token** to sign in to CoWorker Admin.
  At startup, a Workbench-managed child uses the Admin and communication tokens supplied by Workbench ahead of any saved token overrides.
  To use another CoWorker version, specify the absolute path of its built `cli.js` in the instance settings. `COWORKER_DSH_LOCAL_ENTRY` remains available as a Host-wide path setting.
  Choose a DSH model or configure a model in CoWorker Admin. Once a model is available, Workbench can pair both IM nodes.
- To connect a remote CoWorker you administer, enter its HTTPS origin and Admin token. Cross-machine
  mutual pairing requires that the remote CoWorker can reach the DSH inbound endpoint described
  above. Removing management access keeps existing IM pairs.
- After starting the managed local CoWorker, enable local agent collaboration in the Workbench.
  CoWorker can request to start, continue, cancel, or read a collaboration session. Each operation
  requires separate confirmation from CoWorker and the DSH owner. The sessions have tools disabled.
  Read requests preview the exact text to share. The **Workbench** button shows how many requests
  need your approval. Each request displays when its two-minute approval window ends. Ending
  collaboration clears pending requests and stops the agents it created.

The Workbench Host stores its instance registry in `coworker-workbench/instances.json` in the current profile. On first load, it assigns stable default IDs to the existing local instance and remote binding, retaining their original data directory and credential record. Additional local instances use `coworker-workbench/instances/<id>`. Remote Admin tokens are stored per instance in Credentials. Removing an instance preserves local data and IM pairs.

A remote binding records the verified IM node ID and public key. After a restart, Workbench shows **IM peer saved in DSH** when the local peer record matches both values. Select **Pair IM nodes again** to exchange pairing information again. The Workbench checks the remote identity when updating the Admin token or retrying pairing. Existing bindings record the identity on the first successful verification. To switch to a different node, disconnect management access and then connect the new node. Disconnecting retains IM pairings.

Use **Nodes & governance → Security & E2EE keys** to export an encrypted identity file. Restore requires a profile with a
missing identity, and any existing chat history must match the backed-up node. To restore to a new
profile, start DSH with `COWORKER_DSH_IM_RECOVERY=1` so the plugin waits for an import. Chat history is
stored separately.

DSH stores keys and tokens in Credentials and keeps peers and chat history in `coworker-im/messages.sqlite`
in the current profile. Disabling the plugin stops messaging and retains the data. Direct messages
retry temporary failures for up to 23 hours. The sent status means a peer accepted the message frame.
Uninstalling or disabling the plugin actively unregisters the sidebar entry, the main panel, and the
plugin settings page; even when DSH keeps an old client tab around, the entry disappears within a few
seconds, and chat history is retained.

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

### Communications acceptance tests

| Scenario | Automated coverage | Deployment check |
| --- | --- | --- |
| Voice room | Directed signaling between two IM nodes. Test doubles exercise device switching, recovery after an input fails, and audio output. | Join from two devices on separate networks using separate DSH profiles. Start in listen-only mode. Enable the mic, camera, and screen share one at a time and confirm the other device receives the expected sound or picture. Switch inputs and confirm the previous input still works if switching fails. Leave and confirm the browser releases capture. Record both browser versions, the connection type, and the result of each check. |
| Infra Relay | Local Go Relay enrollment, inner TLS, and a DSH restart that resends the same frame and results in one delivery. | Enroll and send a private message through the deployed public address. If an HTTPS reverse proxy is present, verify WSS and reconnection after a disconnect. For a reply to DSH, separately verify its inbound endpoint. Record the deployment version and delivery result. |
| Managed Space migration | The single-room migration guard covers same-host children and cross-host Tag grants. The cross-host test checks both Hosts, member views, and leases, then exercises a partition and revocation. | The current version moves individual rooms. The criteria below apply to a future move of an entire managed Space. |

```bash
pnpm test packages/im-proto/test/spaceGrants.test.ts packages/im-proto/test/remoteMigration.test.ts packages/dsh-plugin/test/roomsInterop.test.ts
pnpm test packages/dsh-plugin/test/voice-input-switch.browser.test.ts packages/dsh-plugin/test/voice-audio-output.browser.test.ts
```

See the [Relay operations guide](../operations/relay.en.md) for the local Go test and the public deployment checks.

#### Standalone bundle test with two local instances

Run the following from the repository root. Set `COWORKER_DSH_TEST_BUNDLE` to the extracted `package` directory containing `dist` and `runtime`, or to the installed plugin package directory. Set `$dshNode` to the Node executable shipped with DSH.

```powershell
$dshNode = 'C:\path\to\DSH\node.exe'
$env:COWORKER_DSH_TEST_BUNDLE = 'C:\path\to\package'
$env:COWORKER_DSH_LOCAL_ENTRY = $null
& $dshNode node_modules/vitest/vitest.mjs run packages/dsh-plugin/test/workbench.test.ts -t 'restores two local IM pairings'
```

The test uses a temporary profile and checks that both instances use the bundled runtime and retain their separate node identities, IM pairings, and Admin tokens after reload. The first instance's Admin endpoint still responds after the second instance stops.

#### Workbench UI acceptance

In DSH with the plugin installed, open **Partner Spaces → Workbench** and use test instances for these checks.

1. Add two local instances. Check the CLI path under **Instance settings** for each one. Clear a path and confirm automatic discovery resumes. Start or stop one instance and check the other instance's status and controls.
2. Connect to two test CoWorker HTTPS origins. Switch instances and check the address and node ID. After reloading, look for **IM peer saved in DSH** for saved peers. Remove management access for one instance and confirm its peer is still listed under **Nodes & governance → Identity & network**.
3. Check long instance names, CLI paths, and node IDs in a narrow window and in both light and dark themes. Use the keyboard to start and stop a local instance and cancel a disconnect, then check where focus lands. Use a screen reader to check announcements for startup results and binding errors.

Record the DSH and plugin versions, window width, theme, and results. Cordis can verify sidebar registration. Verify layout, keyboard focus, and screen reader announcements on the running page.

#### Two-device voice room acceptance

1. Start DSH with Coworker IM on two physical devices using separate profiles and networks, such as broadband and a mobile hotspot. Pair the devices using mutually reachable IM endpoints. Send a test DM each way to verify the bidirectional signaling path. Create a voice room, invite the other device, and give both test members permission to speak.
2. Select **Join and listen** on both devices and confirm there is no capture prompt. Test microphone, camera, and screen sharing in each direction. Confirm the actual sound or picture at the receiving device. Use **Media devices** to switch inputs during the call. If you can reproduce a failure starting the second input, confirm the original input still works. Leave and check that both devices release capture.
3. Record the selected ICE candidate pair types. If the deployment uses TURN, repeat on a network that needs TURN and confirm that at least one selected candidate is of type `relay`. Set `COWORKER_DSH_ICE_SERVERS` on each DSH Host and restart the Host to apply it. Record candidate types without IP addresses or TURN credentials.

Record the UTC time, DSH and plugin versions at both ends, browser or WebView versions, network types, signaling results, media received at each device, and the results of input switching and capture release. Mark any step you could not exercise as unverified. Record Infrastructure Relay DM acceptance separately.

#### Managed Space migration criteria

An attempt to move a managed Space or its child as a single room returns `migration_requires_space_topology`. The same rule applies if the destination already hosts one of the Space’s external child rooms, because the move would turn that link into a same-host relationship.
The operation stops before sending an import request. Host relationships and existing member leases stay in effect until normal revocation or expiry. Links to a third Host that manages its own membership can move with the Space. The regression covers a lost acknowledgement after the destination imports the Space, followed by a restart of both source and destination Hosts. A retry uses the same migration proof. After cutover, the external child remains visible and its room record is preserved on the third Host.

The single-room regression also exercises two source Host write failures. The source room stays writable if saving the migration intent fails. If saving the cutover after the destination acknowledges it fails, the migration stays pending and the Owner can retry with the same destination Host and room ID.

An entire Space move must coordinate the Space Host, its same-host children, and the cross-host children that accept Tag grants. Test with one local child, one remote child, and tagged, untagged, and offline members.

- The destination persists the complete topology and history and rejects writes while prepared. The source persists its write freeze before signing the cutover proof. The destination verifies the proof and persists activation before continuing the message sequence and serving as Host. If an acknowledgement is lost, the source stays frozen and resumes the same transaction.
- Each remote child verifies the cutover proof and persists the change of lease issuer. It then rejects renewals and delayed policy updates from the previous Host. When the authority cannot be confirmed, access expires at the original lease deadline. The failed renewal write regression exercises that expiry boundary.
- Preserve tags, ownership, history visibility floors, and attachment permissions. Offline members verify the cutover proof when they reconnect and recover only the history they can read. Exercise partial import, lost acknowledgements, restarts, and network partitions. Before signing the cutover proof, preparation can be cancelled. After signing, resume the same transaction.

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
