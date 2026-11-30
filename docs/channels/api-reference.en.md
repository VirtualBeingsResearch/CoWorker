# API Reference

[中文](api-reference.md) · English

[← Back to Channels and Clients](README.en.md)

This page documents HTTP, SSE, and WebSocket contracts for local integrations. See
[API and Communication Channels](api-and-channels.en.md) for Channel extension and full behavior.
Coworker v0.x does not provide an enterprise multi-tenant authorization boundary; an instance
exposed directly to the public internet is protected only by the default checks listed under
Authentication scope.

## OpenAPI

After first-time setup, FastAPI provides:

- OpenAPI JSON: `GET /openapi.json`
- Swagger UI: `GET /docs`
- ReDoc: `GET /redoc`

Before setup is complete, ordinary routes redirect to `/admin`. The generated schema includes
management implementation endpoints. `/api/admin/*` primarily serves the matching Web management
console and is not a long-term compatibility promise for independent clients.

## Authentication scope

| Endpoint class | Default authentication |
|---|---|
| `POST /messages` | Requires a Bearer once `API__COMMUNICATION_TOKEN` is explicitly set; otherwise relies on loopback/trusted-network isolation |
| `GET /status` | Returns basic lifecycle information when a token is explicitly set but the Bearer is missing; returns the full snapshot when no token is explicitly set or with a valid Bearer |
| `GET /profile` | Requires a Bearer once a token is explicitly set; no check otherwise |
| `GET /logs/stream` | Requires a Bearer once a token is explicitly set; no check otherwise |
| `WebSocket /ws/{participant_id}` | Requires a Bearer for every connection once a token is explicitly set; otherwise only `coworker-desktop:*` IDs require one |
| `SSE /sse/{participant_id}` | Requires a Bearer for every connection once a token is explicitly set; otherwise only `coworker-desktop:*` IDs and inner Relay requests require one |
| Desktop participants, Desktop registration, and inner Relay requests | `Authorization: Bearer <API__COMMUNICATION_TOKEN>` (administrator-token fallback when not explicitly set) |
| `/api/admin/*` | Administrator token |
| Desktop release management | Desktop-update administrator token or administrator token |

Communication Bearer checks for ordinary REST messages, full status snapshots, the identity
profile, the runtime log stream, WebSocket, and SSE connections apply only after
`API__COMMUNICATION_TOKEN` is explicitly set; without it those endpoints keep their previous
behavior. Desktop communication falls back to the administrator token when no dedicated token is
explicitly set. Long-running deployments typically set a dedicated `API__COMMUNICATION_TOKEN`.

## Core HTTP endpoints

| Method and path | Purpose |
|---|---|
| `POST /messages` | Queue a message and optional attachments for the Agent |
| `GET /status` | Runtime, model, and usage snapshot |
| `GET /profile` | Identity, profile text, and earliest log time |
| `POST /switch_model` | Switch the main Provider/model |
| `GET/PATCH /model_config` | Read or change summary, fallback, and vision settings |
| `GET/POST /backfill_tree` | Query or start historical memory-tree backfill |
| `GET /backups` | List emergency short-term-context backups |
| `POST /backups/restore` | Restore an emergency backup in `full` or `summarize` mode |
| `GET /api/debug/tasks` | Event-loop diagnostics for trusted environments only |
| `GET /v1/models` | OpenAI-compatible model list; returns `coworker` |
| `POST /v1/chat/completions` | OpenAI-compatible inbound; the Bearer short name maps to `openai:{short_name}` |

`/v1/*` authenticates with any communication token (primary or extras) and always requires a Bearer. During first-run setup it returns JSON `503` instead of a 303 HTML redirect to `/admin`. `GET /v1/models` and `POST /v1/chat/completions` are on the Relay allowlist and may be reached over the inner encrypted tunnel (there is no plaintext public facade). Optional `conversation_id` or `X-Coworker-Conversation-Id`; otherwise the window fingerprint is the first system plus every user message in the first request, and later turns keep that id. Inbound text includes every user message of the current turn: all user messages in the first request, or user messages appended after the last assistant/tool message. User and `tool` `content` may be a string or a multimodal array of `text` / `image_url` parts (data URLs only); images in tool results arrive as inbound attachments. `stream=true` emits `chat.completion.chunk` events (`delta`) as each `communicate` arrives, then `finish_reason` and `[DONE]` on `extra.end_turn`; it is not a model token stream. See [OpenAI-compatible channel](api-and-channels.en.md#openai-compatible-channel).

### Send a message

When a communication token is configured (`API__COMMUNICATION_TOKEN`, falling back to the
administrator token), every `POST /messages` request must include:

```text
Authorization: Bearer <API__COMMUNICATION_TOKEN>
```

```json
{
  "sender_id": "integration:alice",
  "content": "Summarize today's tasks",
  "conversation_id": "daily",
  "attachments": [
    {
      "filename": "notes.txt",
      "media_type": "text/plain",
      "data": "base64-encoded-bytes"
    }
  ]
}
```

An ordinary accepted message returns:

```json
{
  "status": "queued",
  "sender_id": "integration:alice",
  "conversation_id": "daily"
}
```

`sender_id` contributes to the persistent conversation-isolation boundary; the boundary holds
while IDs are stable, auditable, and unique to the participant. Attachment `data` is Base64. HTTP success means queued,
not that a model response has completed. If the channel's inbound access lists reject `sender_id`,
the server returns `403` before decoding attachments or queuing the message.

### Status and models

```bash
# When a token is configured: no Bearer returns basic status; a valid token returns the full snapshot
curl http://127.0.0.1:8000/status \
  -H "Authorization: Bearer <API__COMMUNICATION_TOKEN>"

curl -X POST http://127.0.0.1:8000/switch_model \
  -H "Content-Type: application/json" \
  -d '{"provider":"deepseek","model_id":"deepseek-chat"}'
```

`/switch_model` installs the new main Provider/model immediately and aborts any main-model call in
progress: the interrupted turn retries on the new model, and summary calls that follow the main
model also retry there. Explicitly configured summary and vision calls are unaffected. A hung
request on the previous Provider therefore cannot keep the Agent stuck. Re-submitting the same
target still counts as an explicit switch and can be used to unstick a request.

When an administrator has configured a communication token, unauthenticated `/status` returns
`status`, `is_running`, `is_sleeping`, `setup_mode`, `communication_token_configured`, and
`authenticated`; it never includes providers, model configuration, or usage. When no token is
configured or a valid Bearer is supplied, the endpoint returns the full snapshot. The endpoint may
gain fields when optional modules are available; clients that tolerate unknown fields keep working
across versions. Integrations that require an audit trail typically retain the raw response and
Coworker version.

## SSE and WebSocket

- WebSocket: `ws://127.0.0.1:8000/ws/{participant_id}` for bidirectional text.
- SSE: `GET /sse/{participant_id}` for outbound messages; send inbound messages through
  `POST /messages` with the same ID.
- Only one SSE or WebSocket connection may use a `participant_id` at a time.
- SSE sends a comment heartbeat every 15 seconds; response buffering in a proxy delays event delivery.
- Once `API__COMMUNICATION_TOKEN` is explicitly set, every `/ws/{participant_id}` WebSocket and
  `/sse/{participant_id}` SSE connection requires a Bearer; otherwise only `coworker-desktop:*`
  IDs and inner Relay requests require one.
- `coworker-desktop:*` IDs require a communication Bearer. The web chat consumes generic SSE
  through an authenticated fetch stream instead of the native `EventSource`, which cannot set an
  Authorization header.
- The runtime log stream `GET /logs/stream` also requires a Bearer once a communication token is
  explicitly set; the identity page consumes it through an authenticated fetch stream.

Outbound events contain message text and may include structured `extra`, such as Bubble handoff
state. Handoff state is read from `extra.bubble`; localized notice text is not a stable interface.

## Errors and retries

FastAPI errors usually have this form:

```json
{"detail":"error description"}
```

| Status | Response |
|---|---|
| `400/422` | Caused by request, model, or protocol fields; an unchanged retry fails the same way |
| `401/403` | Points to the token, authentication scope, or channel access lists; the full Authorization value is a credential, and logging it leaks that credential |
| `404` | The resource does not exist, or the version or feature is not enabled |
| `409` | A task or connection already exists; `GET /status` reports the current state |
| `503` | Agent, Channel, or token is not ready; retries after backoff typically succeed once initialization completes |

Ordinary `/messages` has no general idempotency key. Only the Desktop protocol uses `message_id`
for bounded deduplication; retries therefore produce duplicate side-effecting user messages in
custom integrations.

## Management and release endpoints

`/api/admin/*` and `/api/desktop-updates/*` can change configuration, restore state, or publish
artifacts, and they follow the contract of the matching official console. The Web UI is the regular
entry point for these operations; see
[Web Management Console](../guides/README.en.md) and
[Data and Trust Boundaries](../architecture/data-boundaries.en.md) for context.

The console's Thought / Bubbles panel consumes the live bubble stream from
`GET /api/admin/bubbles/events`. Like every other `/api/admin/*` endpoint it requires
`Authorization: Bearer <ADMIN__TOKEN>`. Optional filters are
`scope=bubbles|subconscious|all` (default `all`) and `bubble_id=<id>`. The connection opens with
`event: snapshot` and the currently active (`running`/`waiting`) bubbles, then forwards every
lifecycle change as `event: bubble`: `spawned`, `activity`, `checkpoint`, `waiting`, `resumed`,
and the terminal `done`/`timeout`/`error`/`cancelled`/`interrupted`. The `bubble` field is a full
snapshot with status, activity, cumulative `token_usage`, `parent_id`/`root_id`/`depth`, and
`workspace_mode`. An idle stream receives a `: keepalive` comment every 15 seconds, and the server
unsubscribes immediately when the client disconnects or aborts the request.

[← Back to project home](../../README.en.md)
