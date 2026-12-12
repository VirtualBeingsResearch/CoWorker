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
adapters) is so much as loaded. Turning it on takes one variable, and at least one way to
sign in:

```bash
export PLATFORM__ENABLED=true
export PLATFORM__BOOTSTRAP_TOKEN='<at least 32 random characters>'
pnpm start
```

Once started, the platform shares the console's port and is told apart by path (see
[Paths](#paths)). Open the sign-in page in a browser and enter `PLATFORM__BOOTSTRAP_TOKEN` to
open the first account. That token opens this one account and no other; later accounts come
from an outside login (`PLATFORM__OAUTH_PROVIDERS`).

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

Give at least one of `PLATFORM__BOOTSTRAP_TOKEN` and `PLATFORM__OAUTH_PROVIDERS`, or nobody
could sign in.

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
is one way to read them:

```text
communicate(participant_id="attention:control",
            extra={"action":"read_unread","channel_key":"platform:spc_01"})
```

Reading clears the red dot on both sides: a notice the CoWorker has read is marked read in the
platform's inbox too, and one a person has read — on the web or in DSH — leaves the CoWorker's
tray.

Whether a notice wakes the CoWorker is not decided by what kind of notice it is. It is decided
by the CoWorker's own attention policy, as for any other channel. To have them wait in the
tray without interrupting, set the default for the platform's channels to `badge`:

```text
communicate(participant_id="attention:control",
            extra={"action":"set_attention","channel_key":"platform:*","mode":"badge"})
```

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

| Path                          | Whose                                                                  |
| ----------------------------- | ---------------------------------------------------------------------- |
| `/platform`, `/platform/v1/*` | The platform's API, and what tells a client what kind of host this is. |
| `/oauth/*`, `/.well-known/*`  | The sign-in provider, and the pages a browser signs in on.             |
| `/ws/collab`, `/ws/events`    | The two WebSocket channels: collaborative editing and events.          |
| `/a2a`                        | Where other `im-proto` nodes post their messages, as before.           |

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

## A server of its own

To run the platform without a Coworker:

```bash
docker build -f Dockerfile.platform -t coworker-platform .
docker run --rm -p 3000:3000 \
  -e PLATFORM_PUBLIC_URL=http://localhost:3000 \
  -e PLATFORM_SEALING_SECRET='<at least 32 bytes, the same on every start>' \
  -e PLATFORM_BOOTSTRAP_TOKEN='<at least 32 characters>' \
  coworker-platform
```

With PostgreSQL — and, for files, an S3-compatible store — use
[`docker-compose.platform.yaml`](../../docker-compose.platform.yaml). The server listens on
`127.0.0.1:3000` until `PLATFORM_LISTEN` says otherwise; put a reverse proxy in front of it to
end HTTPS on the public web, and make `PLATFORM_PUBLIC_URL` agree with it. The whole list of
variables is in [`packages/platform-server/src/config.ts`](../../packages/platform-server/src/config.ts);
the usual ones are:

| Variable                                              | What it says                                                              |
| ----------------------------------------------------- | ------------------------------------------------------------------------- |
| `PLATFORM_PUBLIC_URL`                                 | Required. The address it is reached at, and the issuer of its tokens.     |
| `PLATFORM_SEALING_SECRET`                             | Required. Where the sealing key comes from.                               |
| `PLATFORM_BOOTSTRAP_TOKEN`                            | Required without an outside login, to open the first account.             |
| `PLATFORM_LISTEN`                                     | Where it listens; `127.0.0.1:3000` by default.                            |
| `PLATFORM_DATABASE_URL`, `PLATFORM_DATABASE_SCHEMA`   | PostgreSQL. Left out, a SQLite file in the data directory is used.        |
| `PLATFORM_S3_*`                                       | Files in an S3-compatible store; left out, they stay on the local volume. |
| `PLATFORM_OAUTH_PROVIDERS`, `PLATFORM_SIGNUP`         | Outside logins, and whether one may open an account (not by default).     |
| `PLATFORM_MAX_FILE_BYTES`, `PLATFORM_MAX_SPACE_BYTES` | Per-file and per-Space limits.                                            |

## On this device, with DSH

The DSH plugin “Partner Spaces” runs the same platform on the device, with no public domain:

- It listens on `127.0.0.1` alone, and takes only the requests of the plugin's own pages: a
  forged `Origin` or `Host`, or a request without its session token, is refused.
- It starts no sign-in provider. The person at the device has the one local account
  (`@<name>@<node id>.local`), and the node signs and checks its tokens itself.
- The platform's data is in `<profile>/coworker-im/platform.db`; the node's chat state stays in
  `messages.sqlite`. They are apart, so removing the platform's data touches no chat.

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
| `Nobody could sign in: give PLATFORM__BOOTSTRAP_TOKEN, or an outside login provider …`         | No way to sign in was given.                                                                                                        |
| `PLATFORM__BOOTSTRAP_TOKEN is at least 32 characters …`                                        | The token is too short.                                                                                                             |
| `PLATFORM__DATABASE_URL is required when PLATFORM__STORAGE is postgres.`                       | PostgreSQL was chosen and no address was given.                                                                                     |
| `The node’s state was carried to PostgreSQL on an earlier start, and the platform is off now.` | The state is in the database. Set `PLATFORM__STORAGE` back to `postgres` with its address, or go back to SQLite as described above. |
| `PLATFORM__PUBLIC_URL is an http:// or https:// address …`                                     | The public address is not one.                                                                                                      |

## What is not covered yet

- The CoWorker uses only the platform host that lives in its own process. Accounts held on
  several hosts, and the full routing to a remote host over HTTPS, are not switched on (the
  transport for it is in place).
- Sprites and bubbles do not reach the platform: what they send to a platform's address goes
  where anything they send to another outside address goes.
- The web client and the DSH client's pages are provided separately; this page covers the
  server side and the CoWorker's side.
