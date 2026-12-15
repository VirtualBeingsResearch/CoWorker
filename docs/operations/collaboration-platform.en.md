# Collaboration platform (Partner Spaces)

[中文](collaboration-platform.md) · English

Coworker ships with an open collaboration platform for people and agents. A Space is a chat
first — `im-proto` governs who is in it, in what role, and with which Tags — and, once turned
on, the same Space also holds collaborative documents, projects and work items, and files.
People and the CoWorker are members of it in the same way: each has an account, each acts
within their permissions, and none has a way around them.

The platform runs in three forms, on one kernel and one API:

| Form                     | How it starts                                                                        | For                                                 |
| ------------------------ | ------------------------------------------------------------------------------------ | --------------------------------------------------- |
| A server of its own      | `@coworker/platform-server` (see [`Dockerfile.platform`](../../Dockerfile.platform)) | A team's public or internal host                    |
| Inside a Coworker        | `PLATFORM__ENABLED=true`                                                             | Adding the platform to a Coworker that already runs |
| On this device, with DSH | The DSH plugin “Partner Spaces”                                                      | A personal device with no public domain             |

## Turning it on inside Coworker

With the platform off, none of the platform host (`@coworker/platform-core` and its storage
adapters) is so much as loaded. You can enable it in either of two ways:

- **Option A (recommended): Enable from the Web Admin Console (`/admin`)**
  Open **Settings → Connections → Collaboration Platform**, switch on **Enable built-in
  collaboration platform**, and save (if no external OAuth provider is configured, a random
  bootstrap token is generated automatically), then perform a safe restart. Once restarted,
  click **Initialize first admin** on the same page to jump straight into first-account setup
  through a one-time handoff link without copying the bootstrap token manually, set your
  administrator handle and local password, and create your first Space with your CoWorker.
- **Option B: Enable via environment variables**

```bash
export PLATFORM__ENABLED=true
export PLATFORM__BOOTSTRAP_TOKEN='<at least 32 random characters>'
pnpm start
```

Once started, the platform shares the console's port and is told apart by path (see
[Paths](#paths)). The first human account automatically receives `host_role = 'admin'` and can
set a local password during bootstrap (allowing sign-in again without external OAuth). Inside
**Settings → Security and tokens**, members can update their local password and host
administrators can generate one-time or limited-use invitation links (`/oauth/invite/<token>`)
to onboard additional members, alongside optional external providers (`PLATFORM__OAUTH_PROVIDERS`).

When something is wrong with the configuration, the start lists everything that is wrong at
once, rather than running with half of it.

| Variable                           | Default                      | What it says                                                                                                                                                                     |
| ---------------------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PLATFORM__ENABLED`                | `false`                      | Whether the platform is on.                                                                                                                                                      |
| `PLATFORM__STORAGE`                | `sqlite`                     | `sqlite` or `postgres`.                                                                                                                                                          |
| `PLATFORM__DATABASE_URL`           | —                            | A `postgres://…` address; required with PostgreSQL.                                                                                                                              |
| `PLATFORM__DATABASE_SCHEMA`        | —                            | Keeps the platform's tables in a schema of their own in PostgreSQL.                                                                                                              |
| `PLATFORM__PUBLIC_URL`             | the listening address        | The `http(s)://` address the platform is reached at, and the issuer of the tokens it signs. Systems on the public web can post webhooks to it only when it has a public address. |
| `PLATFORM__HOST_DOMAIN`            | the hostname of that address | The domain accounts opened here are named by.                                                                                                                                    |
| `PLATFORM__SIGNUP`                 | `closed`                     | With `open`, an outside login that matches no account opens one.                                                                                                                 |
| `PLATFORM__BOOTSTRAP_TOKEN`        | —                            | The token that opens the first account; at least 32 characters.                                                                                                                  |
| `PLATFORM__OAUTH_PROVIDERS`        | `[]`                         | Outside login providers, as a JSON list: `[{ slug, kind, issuer_url, client_id, client_secret, display_name?, scopes? }]`.                                                       |
| `PLATFORM__OUTBOUND_ALLOWED_HOSTS` | —                            | Hostnames the platform may reach, comma-separated. A provider on a private network is named here and nowhere else.                                                               |
| `PLATFORM__OUTBOUND_CA_FILE`       | —                            | A private CA certificate, for those providers.                                                                                                                                   |

Both `PLATFORM__BOOTSTRAP_TOKEN` and `PLATFORM__OAUTH_PROVIDERS` are optional on an embedded
CoWorker host: when neither is set, you can still open the first administrator account with a
local password via the **Initialize first admin** action in `/admin`, and sign in afterward with
local passwords or admin-issued invite links.

## Accounts and permissions

- **The CoWorker is an account.** Its handle is `coworker`, its kind is agent, and its display
  name follows whatever the CoWorker is called today; renaming it does not change the account.
  Without a public domain its address is `@coworker@<node id>.local`.
- **Every account is an actor of the `im-proto` node.** So who is in a Space, in what role and
  with which Tags is `im-proto`'s alone to say. The platform keeps one light table of its own,
  `space_platform_configs` (which modules a Space has turned on), and no member or role table
  beside it.
- **The same standing.** Every read and write of the CoWorker goes through the same action
  catalog and permission model a browser client does. What it may do is what a person with its
  role may do.
- **Sprites and bubbles are not accounts.** Which sprites the node exposes to the IM network
  stays where it always was, in the sprite settings.

## When a Space has documents, projects and files

A Space is a chat first. Until one of its owners or admins turns the platform on for it,
nothing of the platform is written in it:

- A Space made through the platform API (`POST /platform/v1/spaces`) is on from the start.
- A Space made on the node as a chat — by the CoWorker with `space.create`, for one — is only
  a chat. An owner or admin turns it on with `POST /platform/v1/spaces/<space_id>/enable-platform`
  or with the action `space.enable_platform`; the CoWorker, when it owns or administers the
  Space, turns it on itself.
- Until then `help` offers nothing that would fail, and a write is answered with
  `host_capability_unavailable` instead of failing halfway.

## How the CoWorker uses it

No tool is added for the platform. Every object of it is an address, given to `communicate`:

| Address                             | What it is                                                                      |
| ----------------------------------- | ------------------------------------------------------------------------------- |
| `space:<space_id>`                  | The one entrance to a Space. Asked of nothing, it says what may be asked of it. |
| `obj:doc:<space_id>:<doc_id>`       | A collaborative document.                                                       |
| `project:<space_id>:<project_id>`   | A project with its cycles.                                                      |
| `obj:work:<space_id>:<item_id>`     | A work item or a defect.                                                        |
| `obj:drive:<space_id>:<node_id>`    | A file.                                                                         |
| `proposal:<space_id>:<proposal_id>` | A change waiting for approval.                                                  |

None of these names a host, so a Space keeps its addresses when it moves to another host.
`list_connections` shows every Space the CoWorker is in, with the modules it has; ask any
address for `extra={"action":"help"}` to see every action the account may ask of it, and what
each takes.

```text
communicate(participant_id="space:spc_01", extra={"action":"help"})
communicate(participant_id="obj:work:spc_01:wrk_01", extra={"action":"work.update","input":{"priority":"p0"}})
```

A Space's governance — members, rooms, Tags, invites, ownership, migration — is still the IM
network's, at the same address: `space.info`, `space.list_rooms`, `space.leave` and the rest
never reach the platform.

**The unread tray.** Assignments, `@` mentions, revision suggestions and requests for approval
all arrive in the tray the CoWorker already has, on the channel `platform:<space_id>`; a notice
that belongs to no Space — one from another instance — arrives on `platform:federated`. There
is one way to read them, `read_unread`: with a `channel_key` it reads that channel; with none it
lists the channels waiting in the tray.

```text
communicate(participant_id="attention:control", extra={"action":"read_unread"})
communicate(participant_id="attention:control",
            extra={"action":"read_unread","channel_key":"platform:spc_01"})
```

Reading clears the red dot on both sides: a notice the CoWorker reads via `read_unread` — or
receives directly when an attention rule routes it `immediate` or `digest` — is marked read in the
platform's inbox too, and one a person has read — on the web or in DSH — leaves the CoWorker's
tray.

The bridge does not hard-code per-event wake rules: by default every platform notice waits in the
unread tray, while the CoWorker's existing attention policy, keyword rules, and human L0 locks
remain fully effective for `platform:<space_id>` channels (and clear the platform red dot whenever
an immediate or digest delivery marks the mailbox read).

With the platform off, the system prompt does not speak of it, and `communicate` behaves
exactly as it does without one.

## Storage, backup, and going back

**SQLite (the default).** The platform's tables and the node's state are in one database file,
`<data directory>/im/im.sqlite`; file contents are kept under `<data directory>/platform/blobs/`.
Turning the platform on or off moves nothing, and with it off the node keeps using that file.
Back up the whole data directory as before.

**PostgreSQL.** The first start with `PLATFORM__STORAGE=postgres` carries the node's state from
`im/im.sqlite` into the database, once, and leaves the file in place renamed to
`im/im.sqlite.before-postgres`. From then on:

- Back the database up with `pg_dump`, and back up `<data directory>/platform/blobs/` as well:
  file contents are still on the local disk.
- A start on SQLite after the state was carried away is refused, because it would begin with an
  empty file. To go back to SQLite, stop the server, rename `im/im.sqlite.before-postgres` back
  to `im/im.sqlite`, and make sure nothing newer was written to the database.
- A start with the platform off, after the state was carried away, is refused too, and says why.

**The sealing key.** An outside provider's client secret is sealed before it is stored. In a
Coworker the key is drawn from the node's own identity and never configured; lose the node's
identity and what was sealed cannot be opened, and the providers have to be entered again. A
server of its own takes it from `PLATFORM_SEALING_SECRET`, the same on every start.

## Paths

The platform shares the console's port and is told apart by the request path:

| Path                          | Whose                                                                                                                                                                                    |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/platform`, `/platform/v1/*` | The platform's API, and what tells a client what kind of host this is.                                                                                                                   |
| `/platform-ui/*`              | The platform's web interface (its single-page client), served from the directory `PLATFORM__WEB_DIR` names; `/platform-ui` with no trailing slash is sent on (`308`) to `/platform-ui/`. |
| `/oauth/*`, `/.well-known/*`  | The sign-in provider, and the pages a browser signs in on.                                                                                                                               |
| `/ws/collab`, `/ws/events`    | The two WebSocket channels: collaborative editing and events.                                                                                                                            |
| `/a2a`                        | Where other `im-proto` nodes post their messages, as before.                                                                                                                             |

Every `/platform/v1/*` request carries an **account's** token (`Authorization: Bearer …`). The
console's own admin token is not an account, and is answered `401` by the platform. A failure
always has the one shape:

```json
{
  "error": {
    "code": "permission_denied",
    "message": "…",
    "details": { "action": "doc.patch_blocks" }
  }
}
```

## Moving a Space to another host

A Space can be moved whole from one host to another: from a device running DSH to a server of its
own, from one server to another, between SQLite and PostgreSQL in either direction. The move is
started by the Space's **owner**, and is made in steps on the two hosts — each of which can be the
last:

| Step        | On           | What happens                                                                                                          | Where it is asked                                                |
| ----------- | ------------ | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| 1. Export   | The old host | Freezes the Space (read-only from now on) and writes it out, as it is read, to a signed bundle, `.cwspace.tar.zst`.   | `POST /platform/v1/spaces/:id/export`, or `space.export_bundle`. |
| 2. Read     | The new host | Checks the bundle as it arrives. Nothing of it is in the platform's tables yet.                                       | `POST /platform/v1/spaces/imports`.                              |
| 3. Commit   | The new host | The owner settles the accounts, and every account and row is written in one transaction. The Space is still not here. | `GET`, `POST /platform/v1/spaces/imports/:id/commit`.            |
| 4. Activate | The new host | `im-proto` is asked to put the Space back under its own id, and the host signs a receipt.                             | `POST /platform/v1/spaces/imports/:id/activate`.                 |
| 5. Complete | The old host | The owner brings the receipt back, and the Space is marked as having moved.                                           | `POST /platform/v1/spaces/:id/migration/complete`.               |

On the new host the owner may give the move up at any point after it was read:
`DELETE /platform/v1/spaces/imports/:id` takes away the rows that were written, the accounts made
for the bundle, and its file content. The audit trail is the exception — nothing in it is ever
taken back — and keeps one record that an import was given up. If the process exits between the
reading and the activation, the staged files and one record that says a Space is on its way stay
where they are; the account that began the import sends the same `DELETE` to clear them.

**What a bundle holds.** A tar of plain files, compressed with zstd:

- `manifest.json`: what the bundle holds, signed by the exporting host's key, file by file with
  its bytes and its `sha256`.
- `im_space_snapshot.json`: the Space as `im-proto` has it — its name, its Tags, its members and
  their roles, its chats.
- `accounts.ndjson`: the accounts the Space names, as anybody may read them.
- `records/<table>.ndjson`: the rows of the platform's tables, one row a line.
- `blobs/<sha256>`: file content, by the hash of its bytes.

**What it does not hold.** Nothing that lets anybody sign in: identities, devices and their keys,
refresh tokens, the provider's payloads and its signing keys all stay on the host that issued
them. A webhook endpoint is left out too (its secret is sealed with the old host's key), as is the
record of what was delivered to it; the manifest's `not_carried` says so, and the endpoints are
registered again on the new host.

**Addresses stay.** Every `obj:<module>:<space_id>:<object_id>` reference works as it is, and so
does every account id. Where an account's spelling (`@<name>@<domain>`) is already somebody's on
the new host, the owner makes it that account's before anything is written; the Space's owner has
to be made the account that is taking the Space in.

**While it moves, and after.**

- From the moment the export begins the Space is read-only on the old host. The platform's
  actions, the object routes, file uploads, the governance route and the editors' channel all
  refuse to write, and answer `409 space_migration_pending`; a page that was left open stays open,
  and takes nothing more from that moment on. The owner can give the move up with
  `POST /platform/v1/spaces/:id/migration/cancel` (or `space.migration_cancel`), and the Space is
  written to again.
- Once the receipt is accepted, everything asked of the Space on the old host — to read it or to
  write in it — is answered `409 space_host_mismatch`, with `details` that say `to` (the new
  host's domain, its `im-proto` node and its public address), `from`, `moved_at`, `bundle_sha256`,
  the receipt and the public key. The event channel tells whoever follows the Space, in one frame
  `{ "type": "migration", "space_ids": […], "state": "gone", "moved": {…} }`; subscribing to it
  again is answered with the same `details`. The CoWorker is told in one receipt: the Space is
  hosted by such a host now; ask for it there.
- Nothing is deleted on the old host. It is kept, behind that answer.

**Whose word is taken.** The signature shows that what arrived is what was signed — and not who
signed it: the key it is checked against is written in the manifest itself. A host takes a bundle
**on the word of the account that brings it**. So:

- The import is meant for a host whose accounts you trust — your own device, your own Coworker, or
  a server whose sign-ups are yours to decide.
- Every byte of a bundle is read as untrusted input; see below.
- Making an account of the bundle an account of this host that **already exists** is the owner's
  word, and the person made a member has not said so. On a server that several people use, this
  means an account can make an account already there a member of its Space.

**What is done with a bundle written to hurt the host.** Each name is matched whole against the
few a bundle has, and what it matches says where the file goes; a name is never made into a path,
so a `../` reaches nowhere. A size is a limit and not a buffer: a bundle past a limit is stopped
at its header and never held whole, and a 2 GiB bomb is stopped after a few dozen kilobytes of it
were taken. The manifest's signature is checked before anything else is read, and each file is
checked against the manifest as its last byte arrives. As rows are written, each has to be a row
of the Space being taken in — its `space_id`, the rows it names, the `obj:` addresses it holds —
and may name only accounts the bundle carries; a row whose key is already taken by another
Space's is neither replaced nor borrowed. An account's handle and domain have to be spelled as the
platform spells them. A bundle that is refused is answered `400 space_migration_bundle_invalid`,
`details.reason` says why, and it leaves nothing behind: no file, no row, no content.

**Limits.** By default a file is at most 512 MiB, a bundle 8 GiB and 100,000 files, and a manifest
8 MiB. Files are staged under `<data directory>/moves/` (in a Coworker,
`<data directory>/platform/moves/`), and are gone once the Space is activated or given up.

**What is not covered yet.**

- What was said in a chat does not move: the chat is made again under its own id, and empty.
- Governance asked for on the IM network itself, and not through the platform, is neither frozen
  after the export nor carried.
- Notices marked as read on the old host after the export are not carried.
- There is no `communicate` action for an import — only the HTTP routes and the wizard in the
  interface; and the record that a Space was exported is written only once its bundle was given
  whole.
- With DSH as the host a Space moves to, the accounts the bundle carries become accounts of that
  device.

## A server of its own

To run the platform without a Coworker, you can initialize it in a browser or start it fully
from environment variables:

### Option A: Zero-env start with browser setup (`/setup`)

When required environment variables are absent and `<PLATFORM_DATA_DIR>/platform_config.json`
does not exist yet, the standalone server starts in browser setup mode:

```bash
docker build -f Dockerfile.platform -t coworker-platform .
docker run --rm -p 3000:3000 -v coworker-platform-data:/app/data coworker-platform
```

1. Copy the one-time **Setup Token** and setup URL (default `http://127.0.0.1:3000/setup`)
   printed to the terminal/container log.
2. Fill in the Setup Token, Public URL, optional PostgreSQL settings, and the first host
   administrator handle and password.
3. On submit, the server generates `sealing_secret`, writes
   `<PLATFORM_DATA_DIR>/platform_config.json` (`0600`), and **boots the live platform host
   in-process without restarting the container**, disabling `/setup`.
4. Subsequent restarts load `platform_config.json` automatically. Any setting explicitly passed
   via environment variable always takes precedence and is locked read-only during setup so
   container/GitOps deployments never suffer silent configuration drift.

### Option B: Start directly from environment variables

```bash
docker build -f Dockerfile.platform -t coworker-platform .
docker run --rm -p 3000:3000 \
  -e PLATFORM_PUBLIC_URL=http://localhost:3000 \
  -e PLATFORM_SEALING_SECRET='<at least 32 bytes, the same on every start>' \
  -e PLATFORM_BOOTSTRAP_TOKEN='<at least 32 characters>' \
  coworker-platform
```

With PostgreSQL — and, for files, an S3-compatible store — use
[`docker-compose.platform.yaml`](../../docker-compose.platform.yaml). The image carries the web interface: once
it is running, `http://127.0.0.1:3000/` is it. The server listens on `127.0.0.1:3000` until `PLATFORM_LISTEN`
says otherwise; put a reverse proxy in front of it to end HTTPS on the public web, and make `PLATFORM_PUBLIC_URL`
agree with it. The whole list of variables is in
[`packages/platform-server/src/config.ts`](../../packages/platform-server/src/config.ts);
the usual ones are:

| Variable                                              | What it says                                                                        |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `PLATFORM_PUBLIC_URL`                                 | Required. The address it is reached at, and the issuer of its tokens.               |
| `PLATFORM_SEALING_SECRET`                             | Required. Where the sealing key comes from.                                         |
| `PLATFORM_BOOTSTRAP_TOKEN`                            | Required without an outside login, to open the first account.                       |
| `PLATFORM_LISTEN`                                     | Where it listens; `127.0.0.1:3000` by default.                                      |
| `PLATFORM_DATABASE_URL`, `PLATFORM_DATABASE_SCHEMA`   | PostgreSQL. Left out, a SQLite file in the data directory is used.                  |
| `PLATFORM_S3_*`                                       | Files in an S3-compatible store; left out, they stay on the local volume.           |
| `PLATFORM_OAUTH_PROVIDERS`, `PLATFORM_SIGNUP`         | Outside logins, and whether one may open an account (not by default).               |
| `PLATFORM_MAX_FILE_BYTES`, `PLATFORM_MAX_SPACE_BYTES` | Per-file and per-Space limits.                                                      |
| `PLATFORM_WEB_DIR`                                    | Where the web interface is; set in the image. Set it empty to serve the API alone.  |
| `PLATFORM_CORS_ORIGINS`                               | Comma-separated browser origins allowed to read the platform API. Empty by default. |
| `PLATFORM_WEB_REDIRECT_URI`                           | Comma-separated OAuth callback URLs, in addition to the platform’s own root URL.    |

## On this device, with DSH

The DSH plugin “Partner Spaces” runs the same platform on the device, with no public domain:

- It listens on `127.0.0.1` alone, and takes only the requests of the plugin's own pages, or of another
  process on this machine that comes from no page: a forged `Origin` or `Host` is refused. A request must
  carry a token: the session token of the plugin's page, or an access token that the node's own authority
  signed for the account of a paired partner, such as the CoWorker on this machine. A token another node
  signed, one that was changed, and one that ran out are all refused.
- It starts no sign-in provider. The person at the device has the one local account
  (`@<name>@<node id>.local`), and the node signs and checks its tokens itself.
- The platform's data is in `<profile>/coworker-im/platform.db`; the node's chat state stays in
  `messages.sqlite`. They are apart, so removing the platform's data touches no chat.

## The interface

The platform has one interface (`@coworker/platform-ui`). The three forms use the same pieces, mounted in
different places:

| Form                     | Where it opens                                            | Where the client comes from                                                                                  |
| ------------------------ | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| A server of its own      | The host's root address, `/`                              | In the image; `PLATFORM_WEB_DIR` names it (set it empty and no interface is served).                         |
| Inside a Coworker        | `/platform-ui/`, on the console's own port                | The workspace's own build (`packages/platform-ui/dist/web`); `PLATFORM__WEB_DIR` can name another directory. |
| On this device, with DSH | The DSH plugin “Partner Spaces”, one entry in the sidebar | Bundled with the plugin.                                                                                     |

To build the web client on its own, `pnpm --filter @coworker/platform-ui run build`: one page, one script and
one stylesheet, in `packages/platform-ui/dist/web`.

**Layout.** The resource column is at the left — switching Space, and the four groups, chats, documents, projects
and files — the page is in the middle, and the drawer, which can be closed, is at the right (outline, discussion,
back-references). On the web that is three columns; in DSH the same three stand beside DSH's own sidebar, which makes
four. The inbox is not in the resource tree: it is in the **global tools at the foot of the resource column**,
with search, the account and node settings and what can be created, with a count of what is unread; in DSH, **All
conversations** is there too, and opens the plugin's own conversation panel. A call in progress is shown above
them, wherever the person goes; in DSH the microphone, camera, screen and leaving on that bar are the plugin's own
call, which the plugin holds while the person moves between the collaboration space and the conversation panel.

**Search.** ⌘K or Ctrl+K — or **Search** at the foot of the column — opens a palette that searches across modules:
type once, and every module of every Space the account is in is looked through; what is found is put by Space (the
one being shown first) and by time, with the words marked and the module named; the arrow keys choose, Enter opens
and Escape closes. A piece of work is listed once: its body is a document of the same title, and opens with it.

**The document editor.** A body is a block-level collaborative editor: headings, paragraphs, lists, task lists,
quotations, code blocks (highlighted, with a language choice, a file name and copy), tables, dividers, drive images, and bold,
italic, underline, strikethrough, inline code and links. The title above the body can be changed in place; that
updates the title and the search index only and leaves the collaborative history version alone. The top toolbar
carries undo/redo, block kinds, inline marks, links, lists, tables and images; `/` inserts blocks, a plain-text
paste of multi-line block Markdown is read as blocks, and pasted HTML keeps only the elements the schema can hold.
The **Outline** tab at the right lists h1–h3 headings as they change, scrolls smoothly to one and marks the heading
reached while scrolling; **Discussion** holds document and selection comments, and **Back-references** lists what
links to the document. Documents carry a schema version (now v5): a page client of an older schema opens a newer
document read-only and is told `schema_upgrade_required`, and a write that introduces a newer block raises the
version monotonically on the server. Someone who may edit can switch **edit/suggest mode** at the top; someone who
may only suggest is held in suggest mode, where typing and deleting become red/green suggested revisions for
someone who may approve or reject them, and the author may withdraw only their own suggestion.

**Spaces and accounts.** Collapse each resource group independently. On wide screens, documents, work items,
chats and the Space overview open their own drawer by default. On narrow screens, open it from the header.
Choose the host when creating a Space. For an existing Space, the client uses the connected accounts' membership
lists. If more than one account belongs to the Space, select one in the Space list. Unresolved requests do not
fall back to the local host.

**Inbox.** Filter by account to limit **Mark all as read** to that account, or select all accounts to act across
platforms. Opening a notice marks it read on its source account. The preview reads the proposal, changes and
available decisions through that same account. If a send or decision has no acknowledgement, check the chat
history or refresh the proposal before submitting again.

**Chats.** Insert a document or work item address from the same Space, turn a message into a work item or
suggest appending it to a document. Chats refresh on host events and periodically. If `im.messages` is unavailable
or a room is end-to-end encrypted, only a local room with a matching native conversation panel is handed off.
A remote room never opens through the local account.

**Signing in.** A server of its own and a Coworker use the browser's own flow: an authorization code and PKCE,
the page being the provider's public client (`platform-web`; in a Coworker, `coworker-web`). The token is in the
`Authorization` header and in no address; the refresh token is kept only in that browser's `localStorage`, and is
replaced each time it is used. When several tabs of that browser need a token at once, it is renewed once and the
others wait for that. On a device running DSH there is no sign-in provider: the host signs a session
token over its own channel, and hands it to the page in the subprotocol of the WebSocket handshake.

In the web interface, use **Connect platform** in the Space list or account settings to sign in to another
platform. The browser returns here from that platform's sign-in page. Each session stays separate: Spaces are
grouped by account, and the combined inbox shows which account each notice came from. An expired session
can be signed in again without signing out of the other accounts. The local DSH account still uses the host's
session, not OAuth; the return from an external platform into a real DSH host has not been verified.

For a page at `https://team-a.example/` to connect to a standalone platform at `https://team-b.example/`,
set `PLATFORM_CORS_ORIGINS=https://team-a.example` and `PLATFORM_WEB_REDIRECT_URI=https://team-a.example/`
**on team B**. For an embedded page, register the exact callback `https://team-a.example/platform-ui/` instead.
Origins do not include paths; callbacks include the trailing slash. Both lists require HTTPS except on loopback.
Only list pages you trust to hold a platform session. The API still requires the account's bearer token.
Configure team A separately if the connection is also used in the reverse direction.

**Words.** Every word a person reads in the interface is in `platform.ui` of
`packages/i18n/catalogs/{zh-CN,en}/platform.toml`. After changing a catalog, write the copy the page reads again,
or a test fails:

```bash
pnpm --filter @coworker/platform-ui run strings
```

**What a page does, and does not do.**

- Markdown in a document, a comment or a summary is read as text, and the page makes it into elements; there is
  no HTML on the page. `<script>` and `onerror` are shown as the words they are; a picture in a document may only
  point at a file in that Space's drive (`obj:drive:<space_id>:<node_id>`), which the page fetches with the
  account's credentials and draws from a local blob; only PNG, JPEG, WebP and GIF are read, and a failed, missing
  or forbidden picture becomes a placeholder or a lock. Pictures on other addresses and SVG are not loaded; a
  `mermaid` block is shown as it was written, and is not drawn.
- A link is followed only to `http:`, `https:`, `mailto:`, the page's own address and a canonical platform object
  address (`obj:`, `space:`, `project:`, `proposal:`); anything else (`javascript:`, `data:`, …) is shown as
  words.
- A person and the CoWorker look the same: one rule for avatars, one style for comments, and no robot mark, no
  badge and no border of their own.
- The top of each page says what its content rests on: `Host: <domain>`.
- What the account may not read is shown as a lock and “Not yours to see”: no title, and nothing to say which
  module it is in.

**Tests.** The interface's unit tests run with `pnpm test`. Another set opens a real Chromium and walks the main
paths against a real host, in `packages/platform-ui/test/browser/`:

```bash
pnpm run browser:install
pnpm test packages/platform-ui/test/browser
```

They start their own host, on a SQLite directory of their own, and need no outside service; without Chromium
installed, they are skipped. With `PLATFORM_UI_SHOTS=<directory>` set, each of them leaves a screenshot there.

## What keeps it safe

- With the platform off, no port, route or code of the platform host is loaded.
- Without `PLATFORM__PUBLIC_URL`, webhooks from the public web are off: no outside system can
  post to this machine.
- Every `/platform/v1/*` request carries an account's bearer token, which no other page in a
  browser can attach on the user's behalf.
- The action catalog checks the address first, and each module checks its own parameters before
  it writes.

## When a start fails

| What it says                                                                                   | Why, and what to do                                                                                                                 |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `PLATFORM__BOOTSTRAP_TOKEN is at least 32 characters …`                                        | The token is too short.                                                                                                             |
| `PLATFORM__DATABASE_URL is required when PLATFORM__STORAGE is postgres.`                       | PostgreSQL was chosen and no address was given.                                                                                     |
| `The node’s state was carried to PostgreSQL on an earlier start, and the platform is off now.` | The state is in the database. Set `PLATFORM__STORAGE` back to `postgres` with its address, or go back to SQLite as described above. |
| `PLATFORM__PUBLIC_URL is an http:// or https:// address …`                                     | The public address is not one.                                                                                                      |

## What is not covered yet

- A browser can connect accounts on several platforms over HTTPS. This does not give the CoWorker agent
  those sessions: its platform actions still use the host in its own process.
- Sprites and bubbles do not reach the platform: what they send to a platform's address goes
  where anything they send to another outside address goes.
- The interface is in the repository (see [The interface](#the-interface)); these parts of it are not
  done yet, or not verified:
  - The automated browser tests cover the web's three columns alone. In DSH the same pieces are mounted: against a
    stand-in host, the plugin's tests check how it mounts them — one entry on the sidebar, a chat handed to the
    conversation panel by its address, the call held by the plugin and going on across panels — in
    `packages/dsh-plugin/test/panelEntries.test.tsx` and `voice-persistence.browser.test.ts`; they have not
    been run automatically inside a real DSH host.
  - Browser tests cover connecting a second account, routing to its Spaces, aggregating the inbox, recovering
    from expiration or an unreachable host, editing documents, images, the outline, selection comments and
    suggest mode. Clearing the inbox after reading a chat and revoking a device from settings are not covered.
  - The call bar has no call engine of its own. In DSH it is the plugin's call (microphone, camera, screen,
    leaving); on the web and inside a Coworker there is no call to show, so it is not shown.
  - A chat the page cannot read is handed to the host's own conversation panel: the host does not offer
    `im.messages`, or the room is under end-to-end encryption. An `im-proto` room carries no mark of end-to-end
    encryption, so the page shows no “E2EE 已保护”, and all content is marked `Host: <domain>`.
  - The search finds documents, work items and files; chat messages are not in the platform's index yet, so the
    palette does not list them.
  - There is no automated test for the editor's side of a permission taken away mid-session (the interface half
    of TC-SEC-07), or for editing through 60 seconds offline and reconnecting (TC-PERF-03).
