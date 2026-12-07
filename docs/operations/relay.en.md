# Self-hosted Relay

English · [中文](relay.md)

Coworker Relay lets a Coworker on a private network establish an outbound connection and lets the
DSH plugin (and OpenAI-compatible `/v1` over a Relay-protocol client) reach status, registration,
messaging, SSE, and the OpenAI-compatible API through one public endpoint:

```text
http://relay.example.com:8443/i/{instance_id}
```

The outer endpoint may use plain HTTP/WebSocket because the DSH plugin and Coworker establish a
public-key-pinned TLS 1.3 connection inside the relayed byte stream. Relay can observe source IP,
instance, connection times, sizes, and timing, but cannot read or forge tokens, paths, headers,
messages, attachments, or SSE events. Availability still depends on Relay,
which can drop, delay, or rate-limit traffic.

Relay has no legacy HTTP proxy facade; ordinary paths such as
`/i/{instance_id}/status` return `404`.

## Initialization and deployment

`apps/coworker-relay/` provides one `coworker-relay` service and administration tool. Releases
include a Relay image and platform binaries. On the first `init`, the wizard asks whether to use
a container.

For container deployment (the default), run:

```bash
mkdir coworker-relay-deploy
cd coworker-relay-deploy
coworker-relay init
docker compose up -d
```

For native deployment, the generated configuration uses host data paths and binds the
administration listener only to loopback:

```bash
mkdir coworker-relay-deploy
cd coworker-relay-deploy
coworker-relay init --deployment native \
  --public-url http://203.0.113.10:8443
coworker-relay serve
```

The wizard shows a public-origin example and requires an explicit public origin; the
default port `8443` applies only when the entered origin omits a port. It does not require
a domain, certificate, ACME, or public port 80. Use `--deployment container|native` for
non-interactive initialization:

```bash
coworker-relay init \
  --public-url http://203.0.113.10:8443 \
  --deployment native
```

`coworker-relay --help` and each subcommand's `--help` are self-contained. Initialization writes
a mode-`0600` `.env` containing a random administrator token. The service and CLI read `.env`
from the current directory by default; `--config` and `RELAY_CONFIG` select another file.
Existing files are never silently overwritten.
`init` writes deployment files to the current directory by default; `--dir` selects another
directory.

Native mode stores the database and Relay signing key under `data/` in the deployment directory.
Compose mode publishes public port `8443` and binds the administration port only on the host
loopback:

```text
0.0.0.0:8443 -> relay:8443
127.0.0.1:8444 -> relay:8444
```

The administration port is not a public surface: both Compose and native deployments bind it only
to the host loopback (for example `127.0.0.1:8444`); administration runs on the Relay host itself,
reached over SSH. The minimum configuration is:

```text
RELAY_PUBLIC_URL=http://relay.example.com:8443
RELAY_LISTEN=:8443
RELAY_ADMIN_LISTEN=127.0.0.1:8444
RELAY_DATABASE=/var/lib/coworker-relay/relay.db
RELAY_SIGNING_KEY=/var/lib/coworker-relay/relay-signing.key
RELAY_ADMIN_TOKEN=<random value of at least 24 characters>
```

An HTTPS/WSS reverse proxy may be placed in front. In that case, set `RELAY_PUBLIC_URL` to the
public HTTPS origin and enable WebSocket forwarding. Inner end-to-end encryption remains enabled.
Only proxies in `RELAY_TRUSTED_PROXY_CIDRS` may supply the source IP.

## Pairing and the DSH plugin

From the deployment directory, create a single-use pairing code valid for ten minutes:

```bash
coworker-relay instance create --name home-coworker
```

Enter the Relay URL and pairing code on Coworker's Remote Access page. Pairing uses a
challenge-HMAC, so the pairing code is never sent in plaintext. Coworker generates an instance
key and pins Relay's signing key. Then enter the displayed Base URL and current communication
token in the DSH plugin:

```text
Base URL: http://relay.example.com:8443/i/cw_xxx
Bearer Token: cwct_v1_...
```

If pairing does not complete within ten minutes, Relay automatically removes the unpaired
instance during its next garbage-collection pass, which runs every minute. A paired instance is
not removed when its pairing-code record expires.

The DSH plugin needs no transport, certificate, or public-key fields. It recognizes the exact
instance path, displays “Relay / End-to-end encrypted,” and never falls back to plaintext HTTP after
connection, identity, or protocol failures.

Relay requires communication tokens in `cwct_v1_<32-byte-base64url>` format. Enabling Relay
generates and securely persists one when no token exists. An existing weak-format token requires
an explicit rotation so direct DSH plugin configurations are not silently broken. Every client
must be updated after rotation.

“Test connection” authenticates a real pairing or control connection; it does not request a public
`/status`.

### Local Go Relay interoperability test

Start the repository's Go Relay in a disposable deployment with its administration port bound to `127.0.0.1`. Set `COWORKER_DSH_TEST_RELAY_ADMIN` (for example, `http://127.0.0.1:8444`) and `COWORKER_DSH_TEST_RELAY_TOKEN` (the test deployment's administrator token) in the test process, then run from the repository root:

```bash
pnpm test packages/dsh-plugin/test/relay.test.ts
```

The test creates a temporary instance, enrolls CoWorker and delivers a DSH private message through the actual Relay using inner TLS. It revokes the instance during cleanup. It simulates a failed acknowledgement after delivery and verifies that DSH retries the same frame after restart and that CoWorker delivers it once. This loopback deployment covers protocol interoperability. Public deployment acceptance also requires clients on separate networks to verify the public ingress and WebSocket forwarding through any reverse proxy.

### Public deployment acceptance

1. Use a disposable test instance and run CoWorker and DSH on separate networks. Check the public `/healthz` endpoint from both networks. In CoWorker's Remote Access page, enroll using the deployed public origin and a fresh pairing code, then confirm that the control connection is established. For HTTPS, verify that the reverse proxy upgrades both the control and per-instance connections to WebSockets.
2. Complete IM pairing. In DSH, open **Pairing → Infrastructure Relay**, select the CoWorker peer, and save the instance Base URL and communication token shown in CoWorker. Send a unique test DM and confirm one delivery on the CoWorker side. The DSH send status confirms transport acceptance. Use the recipient record to confirm delivery.
3. Interrupt the test CoWorker's outbound Relay connection. After it recovers, send another test DM. Verify that the control connection reestablishes and that the new message arrives. To verify replies, separately confirm that CoWorker can reach the inbound `/a2a` endpoint advertised in the DSH pairing bundle, then test both directions.
4. Record the UTC time, DSH and CoWorker versions, Relay version or image digest, public ingress type (HTTP/WS or HTTPS/WSS), proxy version, and delivery results before and after reconnection. Correlate the sender and recipient records using test message identifiers. Remove pairing codes, tokens, and authorization headers from the evidence. Revoke the disposable instance when finished.

## Administration, bans, backup, and restore

```bash
coworker-relay health
coworker-relay version
coworker-relay instance list
coworker-relay instance revoke cw_xxx
coworker-relay bans list --instance cw_xxx
coworker-relay bans remove --instance cw_xxx --ip 203.0.113.8 --reason "false positive"
coworker-relay metrics
coworker-relay gc
coworker-relay backup --output relay-backup.db
```

Relay counts invalid entry signatures by `instance_id + source IP`. Five failures in ten minutes
produce a persistent one-hour ban. Removing a ban requires an audit reason. Connection-rate,
frame-size, and global signature-verification limits run before expensive verification. Relay
only forwards bounded binary chunks and cannot interpret inner requests or routes.

The usual practice is to back up the database, `.env`, and Relay signing key before upgrading. When
the database schema is not E2EE Relay v1, startup stops with backup, removal, and reinitialization
instructions instead of guessing a migration.

### Restore

Stop the Relay service, then restore the database from a backup:

```bash
coworker-relay restore --from <backup.db> --database <relay.db>
```

Add `--force` when the destination already exists; the previous file is preserved as
`<relay.db>.before-restore-<UTC timestamp>`. Start Relay again and verify it with
`coworker-relay health`.

Relay v1 is single-node: sharing one bbolt volume among replicas or randomly load-balancing an
instance across replicas is not supported. SIGTERM stops new connections, closes tunnels, and
performs a bounded shutdown.

## Data and security boundary

- Public endpoints are limited to `GET /healthz`, pairing WebSocket, Coworker control WebSocket,
  and the per-instance DSH plugin WebSocket.
- Relay persists instance public keys, authentication epochs, pairing state, source-IP bans,
  audit events, and aggregate traffic counters. It does not cache business content.
- Relay logs, databases, metrics, errors, and crash output do not contain raw tokens, Authorization,
  request paths, headers, bodies, messages, or attachments.
- After decryption, Coworker exposes workbench (DSH plugin) communication and the OpenAI-compatible
  `GET /v1/models` plus `POST /v1/chat/completions`. Administration, logs, backups, release
  management, and arbitrary HTTP/TCP proxying stay inaccessible.
- The original Bearer remains inside the encrypted request and is still authenticated by
  Coworker's existing endpoint authentication.
- v1 does not provide P2P, WebRTC, WireGuard, offline messaging, per-device authorization, or
  multi-node high availability.

See [Relay v1 protocol](relay-protocol.en.md) for byte formats, key domains, and compatibility.
