# API and Communication Channels

[中文](api-and-channels.md) · English

[← Back to Channels and Clients](README.en.md)

> The current v0.x releases target local or trusted-network deployment. Read the
> [security policy](../../SECURITY.en.md) before deployment.

All outbound communication is first routed by `ChannelRegistry` to an independent transport such as Stream, WeCom, Telegram, or Weixin Claw. Within Stream, `StreamChannel` delegates workbench participants to the built-in Desktop/Workbench profile. The DSH plugin shares Stream Runtime registration, connections, queues, and lifecycle and uses the existing participant IDs and message protocol. `list_connections` aggregates participants that are online or otherwise reachable across channels and profiles. `/status` reports runtime, model, and usage state; `list_connections` provides connection discovery.

When sending through the built-in Stream, Desktop, WeCom, Telegram, or Weixin Claw channels, `communicate` accepts only complete participant IDs present in `list_connections` (an exact shorthand explicitly supported by a channel remains valid). An unknown ID is never corrected automatically and no message is sent. If it is within an edit distance of four characters from a known ID, the tool lists similar complete IDs for the model to choose from; otherwise it treats the ID as nonexistent and asks the model to call `list_connections` again. A registered Stream participant remains known while offline and can still receive outbox delivery.

## Channel development model

`from coworker.channels import BaseChannel, ChannelAccessController, ChannelActivityStore, ChannelTrafficStore, ChannelCapabilities, ChannelRuntime, ChannelModule, ChannelManagement, ChannelSettings, StreamProfile, create_channel_system` is the stable development entry point. `create_channel_system(outbox_dir, activity_path=None, access_config=None, traffic_path=None)` is the application's single communication composition root. It returns:

- `registry`, which registers Channels, routes inbound and outbound traffic, and starts or stops each shared Runtime exactly once.
- `stream_runtime`, which owns WS/SSE connections, participant registrations, attachment storage, and offline outbox delivery and provides Stream infrastructure to HTTP and WebSocket routes.
- `activity`, which records each participant's latest successful send and receive times. When `activity_path` is provided, atomic JSON persistence restores them after an application restart.
- `access`, the shared inbound/outbound participant-access controller used by the Registry, Channels, and Stream profiles.
- `traffic`, a bounded history containing message-traffic metadata only. When `traffic_path` is provided, it writes rotating JSONL for cross-restart administration queries.
- `modules`, which stores management interfaces and hot-settings providers contributed by complete channel modules.

To add an independent transport, subclass `BaseChannel`. A transport-only integration may call
`channel_system.registry.register(channel)`. Connection management or hot settings are provided
through `ChannelModule`: implement `ChannelModule` and call `channel_system.install(module)` to
register the transport, optional `ChannelManagement`, and optional `ChannelSettings` together.
Admin only routes snapshots and commands
through `/api/admin/channels/{channel}/management`; hot configuration iterates the modules' declared
`config_key` values. Neither generic layer interprets channel-private semantics. A Channel owns participant resolution, raw inbound normalization, and outbound semantics; mutable connection state, background tasks, and lifecycle belong to its `runtime`. For new protocol behavior over Stream, subclass `StreamProfile` and call `channel_system.register_stream_profile(profile)`. A profile owns its participant prefix, capabilities, inbound normalization, and outbound decoration while reusing `StreamRuntime`. Desktop is the built-in Stream profile. Registration boundaries report all name, prefix, base-class, Runtime, and duplicate issues in one diagnostic. `CommunicateTool` adapts model tool calls into outbound Registry requests.

A Channel may override `agent_instructions()` to teach the agent stable channel operations. The Registry only aggregates text contributed by enabled channels, and `SystemPromptBuilder` places it in a cache-stable `[CHANNELS]` section; injecting dynamic connection lists or polling state would break that cache stability. Live participants remain discoverable through `list_connections`; interpretation and execution of channel-private `extra` structures stay inside the destination Channel, and the Registry does not inspect them.

The smallest outbound Channel subclasses `BaseChannel` and implements only `send`. The defaults provide a no-op Runtime, no shorthand resolution, no inbound support, an empty connection list, and activity helpers:

```python
from coworker.channels import BaseChannel, create_channel_system
from coworker.core.types import CommunicateRequest, ToolResult


class TeamChannel(BaseChannel):
    name = "team"
    participant_prefix = "team:"

    async def send(self, request: CommunicateRequest) -> ToolResult:
        await deliver_to_team(request.participant_id, request.message)
        return ToolResult(tool_call_id="", content="sent")


channels = create_channel_system("data/outbox")
channels.registry.register(TeamChannel())
```

When wrapping an existing async sender, no Channel class is needed:

```python
channels.registry.register(BaseChannel.from_sender("team:", send_to_team))
```

The built-in Stream, Desktop, WeCom, Telegram, and Weixin Claw implementations share `channels.activity`. A custom Channel that wants `list_connections` activity to survive restarts can receive `activity=channels.activity` and call `record_received` / `_record_sent` only after accepting inbound traffic or completing outbound delivery; failed attempts do not advance activity timestamps.

A Channel declares support for `conversation_id`, `attachments`, `extra`, and inbound `progress` placeholders through `ChannelCapabilities`. The first three are outbound fields; the default accepts `message` only. Before delivery, the Registry omits unsupported optional fields. As long as a message or other supported content remains, delivery continues and the tool result tells the AI exactly which fields were not passed. Unsupported attachments or `extra` therefore never discard a valid message. `progress` is not a `communicate` field: the coordinator opens placeholders only where a channel reports the capability for that participant, and the first `communicate` overwrites the placeholder in place. A channel that can only update one-to-one chats simply withholds the capability for its group participants.

## Channel access lists

`CHANNEL_ACCESS` configures inbound and outbound participant allowlists and denylists by channel. The same settings can be changed in **Channel Access** in the administration console and take effect immediately. The console supports both one-at-a-time additions and multiline paste in each list; enter one rule per line, and duplicates are ignored and appended to the current list without replacing existing rules:

```env
CHANNEL_ACCESS={"wecom":{"inbound_allow":["wecom:trusted:*"],"inbound_deny":["wecom:trusted:blocked"],"outbound_allow":[],"outbound_deny":["wecom:external:*"]},"desktop":{"inbound_allow":[],"inbound_deny":[],"outbound_allow":["coworker-desktop:*:local:*"],"outbound_deny":[]}}
```

Each channel has four lists: `inbound_allow`, `inbound_deny`, `outbound_allow`, and `outbound_deny`. Patterns match the complete participant ID case-sensitively and support `*`, `?`, and `[...]`; a value without wildcards is exact. Evaluation is: a matching deny rejects; otherwise a non-empty allow requires a match; otherwise access is allowed. An unconfigured channel, `{}`, or four empty lists therefore preserves the compatible allow-all behavior.

Built-in configuration keys are `stream`, `desktop`, `wecom`, `telegram`, `weixin`, and `openai`. A Stream profile uses its own channel name, so Desktop participants are governed by `desktop`, not `stream`. Extension Channels use their registered names. Inbound rejection happens before attachment download, reply-frame/context-token caching, activity recording, and Agent handling: REST `/messages` returns `403` with an explanation; WebSocket sends a rejection message before closing with `1008`; and WeCom, Telegram, or Weixin Claw makes a best-effort attempt to return a generic rejection message to the source conversation before dropping the original message. A rejection notice is a transport control response and bypasses outbound lists; failure to send it never admits the original message. The Registry enforces outbound rejection, and denied participants are hidden from the Agent's `list_connections` while their rules remain editable by administrators.

**Diagnostics and Audit → Message traffic** displays recent inbound and outbound results and supports direction, status, and text filters; the page refreshes every five seconds. Inbound records include received, policy-denied, processing-failed, and duplicate Desktop messages. Registry outbound records include sent, policy-denied, and delivery-failed attempts, and the delivery result of a rejection notice is recorded as well. The corresponding administration API is the authenticated `GET /api/admin/channel-traffic`.

Structured records go to `AGENT__LOGS_DIR/channel_traffic.jsonl` (`data/logs/channel_traffic.jsonl` by default), rotating at 10 MiB with six backups. Normal rejection logs still also go to process output and `AGENT__LOGS_DIR/coworker.log`. Traffic records contain only time, direction, channel, canonical participant ID, status, source, and a short reason—never message bodies, attachment contents, or credentials. A participant ID may itself be sensitive metadata, so the administration API requires administrator authentication, and exported or backed-up logs carry the same sensitive metadata.

These lists answer only whether a canonical participant address is allowed in one channel direction. They are not authentication, tenant isolation, or a policy for who may wake the Agent. Aggregate participants such as groups and bot instances are evaluated by their own participant IDs and are not resolved to real-person identities.

WeCom direct messages do not expose a `conversation_id`; replies automatically use the user's latest fresh frame. Group-chat events expose the frame `req_id` as `conversation_id`, falling back to `msgid` when needed. Passing that value back selects the exact reply frame. If the requested frame is missing or expired, WeCom sends an active message instead of replying through another frame from the same group. A group send without `conversation_id` is also always proactive and never uses a cached frame automatically.

When `AGENT__CHANNEL_PROGRESS_ENABLED` is on, a WeCom one-to-one chat gets an inbound processing placeholder sent with `reply_stream(..., finish=False)` on the same `stream_id`, and that frame is held. The first `communicate` overwrites it with `finish=True`. If the person sends again before a real reply, the old placeholder is overwritten with a short "got a follow-up message" notice, and a new placeholder opens on the latest inbound. A placeholder that is still unanswered after `AGENT__CHANNEL_PROGRESS_TIMEOUT_SECONDS` (600 by default) is replaced with a neutral notice and ends, and the model is told the placeholder is gone; a later reply then arrives as a new message instead of overwriting it. Live placeholders are handled the same way before the process exits, so a restart cannot leave the "thinking" notice behind forever. Group chats get no placeholder, so their inbound frame stays available for the quoting reply described above. A failed stream update falls back to a normal `send_message`. Oversized markdown still splits as today: the first chunk overwrites and finishes the stream, and later chunks are sent as new messages.

A processing placeholder can be reworded in place without ending. When a conversation is handed to a bubble (and the participant has handoff transparency on) while the person is looking at "thinking", that placeholder changes to "handed to the bubble; the bubble is thinking…" and no separate takeover notice is sent. While the handoff lasts, a placeholder opened by a follow-up message shows the same text. When the bubble finishes, the ordinary placeholder returns and the end notice is sent.

Unanswered placeholders are recorded in `<dataDir>/channel_progress.json`. After a process restart, every unanswered record reminds the model at once with an "unanswered across a restart" notice that carries the real waiting time; the timeout still counts from the original arrival. A graceful shutdown closes the placeholders on their channels but keeps the records. A Telegram placeholder message left behind by a crash can still be overwritten by the reply after the restart; a WeCom stream placeholder needs the frame the previous process held and cannot be recovered, so only the reminder remains to make the model reply with a new message.

When an inbound WeCom message quotes an image, file, video, or mixed message containing images, the WeCom Channel downloads the quoted attachments after access control succeeds and passes them to the Agent together with attachments on the current message. On failure, the inbound content identifies the attachment that could not be downloaded. The underlying error remains in runtime logs; download URLs, AES keys, and exception details are not exposed to the Agent, and the current message is not discarded.

WeCom AI Bots currently do not support mentioning group members through the API, so the WeCom Channel does not provide member mentions.

WeCom supports connecting multiple Bot instances at once (see `wecom.bots.<instance_id>` in configuration). Each instance's canonical participant IDs are `wecom:<instance_id>:single:<userid>` and `wecom:<instance_id>:group:<chatid>`. `wecom:*` prefix wildcards still match every instance; the legacy instance-less forms `wecom:single:<userid>` and `wecom:group:<chatid>` are still parsed and folded into the `default` instance, but old rules that put a concrete value in the second segment must be rewritten to the new format.

Telegram uses `tg:<instance_id>:<chat_id>` to distinguish known chats reached through multiple Bots,
and maps a forum topic's `message_thread_id` to `conversation_id`. It supports text and attachments
and sends only to chats discovered through inbound messages. See [Telegram](telegram.en.md) for the
complete behavior and configuration. With processing placeholders enabled, a Telegram private chat gets
a placeholder message that the reply overwrites with `edit_message_text`; a second inbound replaces the
old placeholder with a short notice, ends it, and sends a new one. Groups, channels, and the Weixin Claw,
Stream, Desktop, and OpenAI-compatible channels do not show a user-visible placeholder.

For inbound traffic, override `receive_raw`, normalize the payload into an `IncomingEvent`, then call `publish_inbound`. For background connections, inject a `ChannelRuntime` that implements `start` and `stop`. The Registry rejects duplicate names, duplicate participant prefixes, and late registration after startup so configuration mistakes fail during composition.

## REST API

```bash
# Send a message (Authorization is required once a communication token is configured)
curl -X POST http://localhost:8000/messages \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <API__COMMUNICATION_TOKEN>" \
  -d '{"sender_id": "alice", "content": "Hi, who are you?"}'

# Check status (when a token is configured: no Bearer returns basic status; a valid token returns the full snapshot)
curl http://localhost:8000/status \
  -H "Authorization: Bearer <API__COMMUNICATION_TOKEN>"

# Switch models (provider is a registered instance name; omit model_id to use its default_model)
curl -X POST http://localhost:8000/switch_model \
  -H "Content-Type: application/json" \
  -d '{"provider": "qwen", "model_id": "qwen-plus"}'

# View or change summary, fallbacks, and vision model settings online
# Changes are written to LLM__RUNTIME_CONFIG_FILE
curl http://localhost:8000/model_config
curl -X PATCH http://localhost:8000/model_config \
  -H "Content-Type: application/json" \
  -d '{"summary":{"provider":"deepseek","model":"deepseek-v4-flash","thinking":false},"fallbacks":["zhipu-userB","deepseek/deepseek-chat"],"vision":{"provider":"anthropic","model":"claude-sonnet-4-6","thinking":false}}'

# Rebuild the multiscale memory tree online from the complete raw log history (runs in background)
curl -X POST http://localhost:8000/backfill_tree \
  -H "Content-Type: application/json" \
  -d '{"max_leaves": 64}'

# Query backfill progress ({running, done, total})
curl http://localhost:8000/backfill_tree
```

With a valid Bearer, the `usage_stats` object in the `/status` response contains `today`, `last_7_days`, and `lifetime` windows. Each window provides both `by_model` aggregation by model name and `by_provider_model` for exact `provider/model` attribution. `by_scope` divides usage into six sources—`main`, `summary`, `vision`, `bubble`, `subconscious`, and `long_term`—using the same structure as the window total. Both window totals and `by_scope` include `thinking_calls`, `thinking_seconds`, and `avg_thinking_seconds`, which report average thinking time for lifecycles with a `thinking_start -> llm_response` sequence. Auxiliary summary, vision, and long_term calls without a start event are excluded from that average. Historical logs without provider information are grouped under `unknown/<model>`. When source-level statistics are introduced during an upgrade, Coworker first rebuilds them from logs; if the raw logs have been lost, the source attribution of older aggregate data cannot be recovered.

You can also run the interactive example:

```bash
python3 examples/api.py
```

## WebSocket

```javascript
const ws = new WebSocket("ws://localhost:8000/ws/alice");
ws.onmessage = (event) => console.log("Received:", event.data);
ws.send("Hello!");
```

Only one SSE or WebSocket long-lived connection may use the same `participant_id` at a time; the first connection wins. A later WebSocket with the same ID receives a rejection message and closes with code `1008`. A later SSE connection receives one rejection event and then ends. After the existing connection closes, the same ID can connect again.

### Direct Bubble handoff

An active Bubble bound to the same `participant_id` (and optional `conversation_id`) receives matching WebSocket or REST inbound messages and sends direct replies back through that ID's live stream. SSE is outbound-only: after subscribing to `/sse/{participant_id}`, subsequent messages are sent through `POST /messages` with the same `sender_id`; they are still handed directly to the Bubble.

To enable transparent handoff by communication participant, configure case-sensitive full-ID globs:

```env
AGENT__BUBBLE_HANDOFF_TRANSPARENCY_PARTICIPANT_MATCHES=["wecom:*","weixin:*","tg:*","coworker-desktop:*:local:*"]
```

`*`, `?`, and `[...]` are glob wildcards; an entry without wildcards is an exact `participant_id`. These defaults make WeCom, Weixin Claw, Telegram, and the Desktop `local` actor transparent. Historical saved copies of the old default list evolve with the product defaults; custom lists, including an explicit `[]`, remain unchanged.

Every live generic WebSocket/SSE session enables a transparent Bubble lifecycle by default. The takeover notice is delayed until the Bubble first receives a new message from that conversation or is about to reply directly. A matching completion notice is sent only after takeover was announced successfully; merely creating or binding a Bubble emits nothing externally. The corresponding default is:

```env
AGENT__BUBBLE_HANDOFF_TRANSPARENCY_STREAM_TRANSPORTS=["websocket","sse"]
```

List only one value to enable transparency for that transport alone, or set `[]` to disable both. Desktop identities never fall through to this generic rule: they must explicitly match a participant glob, so the defaults make only `coworker-desktop:d:local:…` transparent, never the `claude` or `codex` actors.

Outbound channels that support structured `extra` (generic WebSocket/SSE and Desktop) also carry provenance for transparent handoff messages under `extra.bubble`. Handoff state is read from `extra.bubble`; display copy is not a stable interface:

```json
{
  "message": "🫧 This conversation has been handed to a Bubble…",
  "extra": {
    "bubble": {
      "id": "bbl_260719120000",
      "kind": "handoff",
      "phase": "start",
      "resumed": false
    }
  }
}
```

An announced handoff uses `phase: "end"` when it completes. Direct Bubble replies use `kind: "reply"`. Plain channels without structured `extra` support, such as WeCom, Telegram, and Weixin Claw, do not receive this metadata and retain textual takeover/completion notices plus the `🫧 泡泡：` reply prefix; Desktop has guaranteed support for the structured metadata, so it receives the original reply body and neither injects nor parses that prefix.

When `API__COMMUNICATION_TOKEN` is explicitly set, `POST /messages` (including ordinary REST
messages), `GET /profile`, `GET /logs/stream`, every `/ws/{participant_id}` WebSocket connection,
every `/sse/{participant_id}` SSE connection, and all messages, registration, SSE, and WebSocket
operations for `coworker-desktop:*` and `coworker-dsh:*` participants require `Authorization: Bearer
<API__COMMUNICATION_TOKEN>`. The web chat consumes generic SSE through an authenticated fetch
stream instead of the native `EventSource`, which cannot set an Authorization header. In that case
`GET /status` without a valid token returns only basic lifecycle information; with a valid token it
also returns model configuration and usage. Without an explicitly set communication token, those
endpoints keep their pre-authentication behavior. Workbench communication falls back to the
administrator token when no dedicated token is explicitly set for a smoother first local
connection; when neither is configured, workbench communication returns `503`. Permission isolation
comes from an explicitly configured dedicated token.

Browser examples:

- `examples/chat.html`
- `examples/api_test.html`
- `examples/openai_compat.py`

## OpenAI-compatible channel

Coworker exposes the running lifeform as an OpenAI-compatible model: `GET /v1/models` returns `coworker`, and `POST /v1/chat/completions` is the inbound entry. Cursor, Open WebUI, or an SDK can call it as a model. This is an ordinary Channel, not a second Agent. Both routes are on the Relay allowlist and may traverse a paired instance's end-to-end encrypted tunnel; there is still no plaintext HTTP proxy facade on the public origin, so callers need a Relay-protocol client.

The arriving Bearer maps to participant `openai:{short_name}`. The primary `API__COMMUNICATION_TOKEN` is `openai:api`; the workbench copy entry and the Relay tunnel identity use that primary token. Inner `/v1/*` authentication matches direct access: primary and extras both work. `communicate` on `openai:control` (`extra.action` of `issue` / `rotate` / `revoke` / `list`) operates on extras only; it does not issue, rotate, or revoke the primary token. Short names match `[a-z][a-z0-9_-]{0,31}`; `api` and `control` are rejected. `issue` may also persona-bind with `person_id` or `person`; the secret appears once in the issue/rotate result. `openai:{short_name}` is a 1:1 bindable address; persona bind uses that address without `conversation_id`. Unbound extras can still send inbound messages. `conversation_id` is a window under that address (body field, `X-Coworker-Conversation-Id`, or a fingerprint of the first system plus every user message in the first request; later turns of that window keep this id and do not hash newly appended user messages); `communicate` and bubbles reuse that window ID, and it is not another participant. Inbound text includes every user message of the current turn: all user messages in the first request (clients often put harness context such as skill lists or the current date in extra user messages), or user messages appended after the last assistant/tool message.

Per-request `tools` / `system` live on two system-managed pins. A content pin is keyed by kind and digest and is shared across windows, including different clients. A pointer pin is keyed by `participant_id` and `conversation_id` and names those content pins by digest so a later turn can find them after earlier messages are compressed. Unchanged live content leaves the content pin alone; a different digest gets its own content pin so `reinject_missing_pins` restores the agent-visible text after short-term compression. The pointer pin is removed when this window's HTTP turn ends (`end_turn`, timeout, or discard). The content pin is removed when no window still holds it. Both are attached again on the next request. It stays while waiting for client `tool_calls`. Each section longer than about 1500 characters is folded under `data/openai/detail/` under a content-addressed key (the pin keeps a head summary or tool-name list plus a `read_file` path); the full client schemas remain in the turn waiter for `call_client_tool` dispatch. User messages accept OpenAI multimodal `content` arrays: `text` and `image_url` (only `data:image/jpeg|png|gif|webp;base64,...`; remote URLs are rejected to avoid SSRF). Images are saved under the attachment directory and supplied inline to the model, with at most 5 images per turn and 20 MiB each. Client tool results accept the same images: a `tool` message `content` may be an `image_url` array, a whole data-URL string, or (when the history includes the pending call IDs) images on a trailing `user` message; those images arrive as inbound attachments instead of empty text. The main thread and bound bubbles invoke client functions through the stable `call_client_tool`; client schemas are not registered on `get_schemas()`. `call_client_tool` dispatches without waiting: the HTTP turn returns the caller's original `tool_calls`, and the client result arrives as a later inbound message. A single result longer than `API__COMPAT_TOOL_RESULT_FOLD_CHARS` (default 2000) characters is folded under `data/openai/detail/` under a content-addressed key: the inbound message keeps only a short preview plus a `read_file` path, and the model reads the complete result on demand. A later tool round may resend earlier `tool` messages; only the currently pending call IDs are consumed. `communicate` may push intermediate content more than once; only `extra={"end_turn": true}` ends the HTTP turn (`stop`). Non-stream responses concatenate those texts into the final `message.content`; with `stream=true` each `communicate` emits a `chat.completion.chunk` (`delta`), and `end_turn` sends `finish_reason: stop` plus `[DONE]`. The waiter timeout is `API__COMPAT_TIMEOUT_SECONDS` (default 180). During first-run setup, `/v1/*` returns JSON `503` rather than a 303 HTML redirect to `/admin`.

The administration console lists extras and supports copy, revoke, and optional add. The status page, ChatDock, and workbench copy entry still show only the primary Bearer.

## File messages

Message files placed in `data/inbox/` are read and processed by the agent during polling. Replies are written to `data/outbox/`, and connected WebSocket users also receive a push notification.
