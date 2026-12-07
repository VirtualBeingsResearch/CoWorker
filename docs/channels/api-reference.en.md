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

An empty (or whitespace-only) `content` with no attachments is not a message: the call still
returns the same success response, but nothing is queued and no model turn starts. A payload with
text, any attachment, or both is queued as usual.

#### Direct Web Chat with a Sprite

`POST /messages` accepts an optional `target`:

- omitted, empty, or `"main"`: the ordinary main-line flow above;
- `"sprite:<id>"`: deliver the message to that Sprite instead of the main line. An omitted
  `conversation_id` is normalized to `"sprite:<id>"`, and the response also carries `target`:

```json
{
  "status": "queued",
  "sender_id": "w:alice",
  "conversation_id": "sprite:spr_atlas",
  "target": "sprite:spr_atlas"
}
```

Direct Web Chat is a local first-party foreground channel: it uses the same authentication rules as
`/profile`, `/messages`, and `/sse/:participant_id`, and does not consult the external IM
allow-lists. A malformed target returns `400`, an internal / `*:control` / empty `sender_id` returns
`400`, a missing Sprite returns `404`, an archived one `409`, an unloaded runtime `503`, and a
Desktop envelope may not target a Sprite (`422`). `GET /api/chat/sprites` lists every non-archived
Sprite (active first, then sleeping) for the Web Chat conversation list.

#### Outbound attribution and `extra`

- Top-level `actor` / `actor_name` identify who spoke (`main`, `sprite:<id>`, `bubble:<id>`, plus a
  display name).
- Top-level `conversation_id` identifies the conversation (`null` for the main line,
  `sprite:<id>` for a Sprite's direct Web Chat).
- `extra` carries only channel-level events or metadata (handoff events under `extra.bubble` /
  `extra.sprite`, `connection_status`, Desktop `request_id`); it is no longer used for outbound
  Sprite provenance.

### Status and models

```bash
# When a token is configured: no Bearer returns basic status; a valid token returns the full snapshot
curl http://127.0.0.1:8000/status \
  -H "Authorization: Bearer <API__COMMUNICATION_TOKEN>"

curl -X POST http://127.0.0.1:8000/switch_model \
  -H "Content-Type: application/json" \
  -d '{"provider":"deepseek","model_id":"deepseek-chat"}'

# Switch one Sprite; an empty provider restores inheritance from the main line
curl -X POST http://127.0.0.1:8000/switch_model \
  -H "Content-Type: application/json" \
  -d '{"provider":"anthropic","model_id":"claude-sonnet-4-6","sprite_id":"spr_atlas"}'
```

`/switch_model` installs the new main Provider/model immediately and aborts any main-model call in
progress: the interrupted turn retries on the new model, and summary calls that follow the main
model also retry there. Explicitly configured summary and vision calls are unaffected. A hung
request on the previous Provider therefore cannot keep the Agent stuck. Re-submitting the same
target still counts as an explicit switch and can be used to unstick a request. With `sprite_id`,
only that Sprite switches; a bare `spr_...` or `sprite:spr_...` is accepted, and `provider: ""`
returns it to inheriting the main line.

When an administrator has configured a communication token, unauthenticated `/status` returns
`status`, `is_running`, `is_sleeping`, `setup_mode`, `communication_token_configured`, and
`authenticated`; it never includes providers, model configuration, usage, or internal `error_state`.
When no token is configured or a valid Bearer is supplied, the endpoint returns the full snapshot
(including the redacted `error_state`, or `null` when healthy). The endpoint may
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
Sprite handoff notices still travel under `extra.sprite`
(`{ id, name, role, kind: "handoff", phase }`). A Sprite's direct Web Chat reply carries no
signature prefix, uses `conversation_id: "sprite:<id>"`, and identifies the speaker through
top-level `actor` / `actor_name`.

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

### Unified trigger endpoints

Unified triggers reuse the existing `/api/admin/alarms` paths. All of the following require
`Authorization: Bearer <ADMIN__TOKEN>` and accept `?sprite=<sprite_id>` to target either the main
line or a sprite; a write against an archived sprite returns `409` with `api.admin.sprite_archived`.

| Method and path | Purpose |
|---|---|
| `GET /api/admin/alarms?status=&kind=` | Returns `{ alarms: TriggerRecord[], archived }`. `status` is `active`, `paused`, or `all` (omitted means active only), and `kind` is one of the ten trigger kinds; an invalid value returns `422`. Each record carries the v2 `trigger`/`policy`/`state` segments plus the legacy `trigger_at`/`fire_at`/`repeat_seconds`/`fired` projections. Sensitive `http_poll` headers are redacted in responses. |
| `POST /api/admin/alarms` | Accepts the legacy body `{ message, trigger_at, repeat_seconds }` and the v2 body `{ message, trigger, policy?, tags?, alarm_id? }`. Creating a `webhook` trigger additionally returns a one-time `webhook_token` and a relative `webhook_url` (`/api/triggers/webhook/{token}`); the record itself keeps only the digest and preview. Invalid fields, or a source disabled by `TRIGGER__ENABLE_*`, return `422`. |
| `PATCH /api/admin/alarms/:id` | Pauses or resumes with `{ status: "paused" \| "active" }`, or updates `message`, `policy`, and `tags`. An unknown id returns `404`; an invalid body returns `422`. |
| `POST /api/admin/alarms/:id/test` | Delivers one manual test wake-up and returns `{ id, tested: true, alarm }`; an unknown id returns `404`. |
| `DELETE /api/admin/alarms/:id` | Cancels and deletes the record, returning `{ deleted: true, cancelled: true }`; an unknown id returns `404`. |

`POST /api/triggers/webhook/:token` and `POST /api/triggers/webhook` (with an
`X-Coworker-Trigger-Token` header) receive external callbacks. They validate **only** the 256-bit
trigger token, independently of `API__COMMUNICATION_TOKEN` and the administrator token; with
`TRIGGER__ENABLE_WEBHOOK=false`, they behave like a missing route and return `404`.

- `202` `{ "accepted": true, "trigger_id": "alarm_..." }`: the callback passed and one trigger was delivered;
- `200` `{ "accepted": false, "filtered": true }`: the token is valid but the body did not match `payload_pattern`;
- `404`: the token is unknown, the trigger is paused or cancelled, or its sprite is archived;
- `413`: the body exceeds `TRIGGER__WEBHOOK_MAX_BODY_BYTES`;
- `429`: that token's rate-limit bucket is exhausted.

Example:

```bash
curl -X POST http://127.0.0.1:8000/api/triggers/webhook \
  -H "X-Coworker-Trigger-Token: whk_..." \
  -H "Content-Type: application/json" \
  -d '{"event":"push"}'
```

The returned `webhook_url` is a relative path; the caller joins it with the reachable
`API__PUBLIC_URL` or reverse-proxy origin. The token appears only in the creation response; later
listings show only `token_preview`.

### Sprite management endpoints

Like every other `/api/admin/*` endpoint, the following require
`Authorization: Bearer <ADMIN__TOKEN>`. `:sprite_id` must match `[a-z0-9][a-z0-9_-]{0,47}`, and
`:bubble_id` must be a console bubble ID. Malformed ids return `400`, unknown resources return
`404`, and state conflicts such as messaging an archived sprite, archiving twice, or waking an active
sprite return `409`. Creation, promotion, archive, wake, authorization, and direct-message sends are
recorded in the administrator audit log.

| Method and path | Purpose |
|---|---|
| `GET /api/admin/sprites` | List every sprite with its `manifest` and runtime summary |
| `POST /api/admin/sprites` | Create a sprite directly |
| `POST /api/admin/bubbles/:bubble_id/promote` | Promote the specified bubble to a sprite from the console |
| `GET /api/admin/sprites/:sprite_id` | Full details for one sprite |
| `PATCH /api/admin/sprites/:sprite_id` | Change the name, what it means, the role, `system_prompt_overlay`, or `prompt_template` (an empty `prompt_template` returns to the default layout), plus `provider` / `model` / `thinking_effort` (empty or `null` inherits the main line) |
| `GET /api/admin/sprites/:sprite_id/system-prompt` | The sprite's prompt template, rendered result, and section previews (`variables`, `mandatory_variables`, `custom`; archived sprites also return `section_previews` and `rendered`) |
| `PUT /api/admin/sprites/:sprite_id/system-prompt` | Replace the prompt template with `{ "template": "..." }`; an empty string is the default layout |
| `GET /api/admin/sprites/:sprite_id/identity` | Name, role, `system_prompt_overlay`, and legacy identity fields |
| `PUT /api/admin/sprites/:sprite_id/identity` | Update name, role, `system_prompt_overlay`, and related fields, refreshing the prompt at once |
| `POST /api/admin/sprites/:sprite_id/archive` | Archive a sprite and release its runtime |
| `POST /api/admin/sprites/:sprite_id/unarchive` | Wake an archived sprite |
| `POST /api/admin/sprites/:sprite_id/resume` | Wake a passively sleeping sprite for one more round: the round opens with one heartbeat tick, the main line's own idle signal, and no chat message is queued. `409` when archived or not loaded |
| `POST /api/admin/sprites/:sprite_id/authorize` | Grant or revoke an external communication allow-list entry |
| `POST /api/admin/sprites/:sprite_id/transfer` | Hand a participant conversation to a sprite; body `{ participant_id, conversation_id?, handover_note? }`. `409` while a bubble handles it or another sprite holds it |
| `POST /api/admin/sprites/:sprite_id/release` | Take the conversation back for the main line; body `{ participant_id, conversation_id? }` |
| `GET /api/admin/sprites/:sprite_id/logs` | Read the sprite's recent interaction logs |

List entries and create, update, archive, wake, and authorize responses share one `sprite` shape:

A refused create or update (a name that repeats an existing sprite or the main line, a name that is an address or reserved word, a prompt template missing a mandatory variable, a transfer onto an address that is not a conversation, and so on) carries a stable `code` next to `detail` (`sprite.name_taken`, `sprite.name_is_host`, `sprite.name_reserved`, `sprite.prompt_template_invalid`, `sprite.transfer_forbidden_address`, `sprite.transfer_bubble_owns`, `sprite.transfer_other_sprite`, ...) plus `params`, so a client can localize the message in its own UI language. A clashing name or a conversation that belongs to someone else returns `409`; everything else returns `400`.

```json
{
  "sprite": {
    "manifest": {
      "id": "spr_atlas",
      "name": "Atlas",
      "role": "Maintains long-term project records",
      "status": "active",
      "provider": "",
      "model": "",
      "palaces": ["records"],
      "workspace_path": "/workspace/demo-project",
      "authorized_participants": ["wecom:group:demo"],
      "promoted_from_bubble_id": null
    },
    "runtime": {
      "status": "active",
      "loaded": true,
      "sleeping": false,
      "active_bubbles": 0,
      "task_count": 1,
      "alarm_count": 0,
      "short_term_messages": 2,
      "memory_tree_nodes": 0,
      "cycle_count": 0,
      "current_provider": "deepseek",
      "current_model": "deepseek-chat"
    }
  }
}
```

`runtime.status` is `active`, `sleeping`, or `archived`. When a sprite does not override its model,
`current_provider`/`current_model` show the inherited running values. Runtime-summary fields are also
mirrored at the top level of `sprite` for convenience (for example, `sprite.active_bubbles` equals
`sprite.runtime.active_bubbles`). `POST /sprites` accepts `name`,
`role`, `system_prompt_overlay`, `sprite_id`, `provider`, `model`, `thinking_effort`, `palaces`,
`workspace_path`, and `authorized_participants`, and returns `201` on success.
`POST /bubbles/:bubble_id/promote` accepts `name`, `role`, `system_prompt_overlay`, `sprite_id`,
`provider`, `model`, `thinking_effort`, `palaces`, `workspace_path`, `transfer_participant`, and
`transfer_workspace`. It returns `{ "sprite": { ... }, "bubble": { ... } }`, where the bubble is now
`promoted` and carries `promoted_sprite_id`.

`GET /sprites/:sprite_id` returns:

```json
{
  "sprite": {
    "manifest": {},
    "runtime": {},
    "short_term": {
      "message_count": 2,
      "token_estimate": 128,
      "tree_nodes": 0,
      "recent_messages": []
    },
    "tasks": [],
    "alarms": [],
    "bubbles": []
  }
}
```

`GET /sprites/:sprite_id/logs?limit=100` returns `{ "entries": [...] }` with the same preview shape
as the console interaction log. The `counts` object of `/api/admin/overview` gains
`active_sprites` without changing existing fields, reporting the number of non-archived sprites.
Sprite endpoint errors carry a stable `code` with `params` (such as `sprite.name_taken`); `detail`
follows the server's language, and the console words the `code` in its own.

The main-line Runtime and Memory Center admin endpoints (`/api/admin/tasks*`, `/api/admin/alarms*`,
`/api/admin/interactions*`, `/api/admin/memory/*`, `/api/admin/memories*`, `/api/admin/bubbles*`,
`/api/admin/subconscious*`) accept an optional `?sprite=<sprite_id>` query parameter to inspect or
manage a sprite's own tasks, triggers, interaction logs, short-term/long-term memory, and bubbles
(including SSE). Archived sprites remain readable and return `409` with `api.admin.sprite_archived`
on runtime write operations.

`GET /api/admin/channel-traffic` accepts an optional `?actor=` filter (`main`, `sprite`,
`sprite:<id>`, `bubble`, `bubble:<id>`), and each entry may include `actor` and `actor_name` naming
the partner-side sender (outbound) or recipient (inbound).

#### Sprite model endpoints

The console's **Model settings** page reads and changes a Sprite's model under `?sprite=<id>`;
without `sprite` the endpoint behaves exactly like the main-line model API.

| Method and path | Purpose |
|---|---|
| `GET /api/admin/model?sprite=<id>` | Returns `subject: "sprite:<id>"`, `sprite: { id, name, status }`, `active: { provider, model }`, `configured: { provider, model, thinking_effort }`, `inherits_model`, `inherits_thinking_effort`, `thinking_effort`, `host_active`, `host_thinking_effort`, and `providers` |
| `POST /api/admin/model/switch?sprite=<id>` | Body `{ provider, model_id }`; `provider: ""` restores inheritance from the main line. Returns the updated view and `active_changed` |
| `PATCH /api/admin/model?sprite=<id>` | Body `{ thinking_effort }`; an empty string or `null` inherits the main line. Returns the updated view |

These Sprite model changes are audited as `sprite.model.switch` and `sprite.model.update`
respectively; an unknown Sprite returns `404` and an unregistered Provider `400`. The same fields
may be sent through `PATCH /api/admin/sprites/:sprite_id`.

[← Back to project home](../../README.en.md)
