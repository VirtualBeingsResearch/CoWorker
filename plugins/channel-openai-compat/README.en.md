# `builtin:channel-openai-compat` (`plugins/channel-openai-compat`)

[中文](README.md) · English

[← Back to CoWorker Runtime Plugin System](../../docs/development/plugins.en.md)

Serves OpenAI Chat Completions–compatible `/v1/*` public endpoints and provides the `call_client_tool` tool in main and sprite tool scopes to bridge tool calls back to the HTTP client.

## Basic Information

| Item | Value |
| :--- | :--- |
| Plugin ID | `builtin:channel-openai-compat` |
| Workspace package | `@coworker/plugin-channel-openai-compat` |
| Default status | Enabled by default |
| Frontend tier | Tier 1 declarative config + `channelMeta` (no separate browser bundle) |
| Required services (`requires`) | `channels:registry`, `core:tools`, `server:http` |
| Optional services (`optionalRequires`) | `server:host_env`, `server:runtime_info` |
| Channel | `openai` (participant prefix `openai:`, control participant `openai:control`, `requiresKnownParticipant: true`) |

## Capabilities

- **Public routes**: registers `ALL /v1/*` on `PUBLIC_HTTP_SERVICE` (`server:http`) with `allowBeforeSetup: true`. An inner Hono router provides `GET /v1/models` and `POST /v1/chat/completions` (streaming and non-streaming responses, image inputs, client tool catalogs, and tool-result follow-ups), authenticated with communication tokens (`Authorization: Bearer`).
- **Setup gating**: when optional service `server:runtime_info` is present and the instance is in first-run setup mode (`isSetupMode() === true`), non-`OPTIONS` requests receive a `503` JSON error `{ error: { code: 'setup_required', type: 'invalid_request_error', ... } }` instead of the host redirect to the admin console HTML.
- **Tool**: registers `call_client_tool` through `TOOL_SERVICE.registerScopedFactory`. `main` and `sprite` scopes each create an instance guarded by that scope's native tool names; the factory returns `null` for `bubble`, so bubbles inherit the main line's `call_client_tool` and are wrapped by the host into pinned-conversation dispatch or interception rules.
- **Prompt instructions**: channel registration (`channels.register`) contributes `prompt.channel.openai` (key `channel:openai`) to `core:prompt.instructions`, attached and removed with the channel lifecycle.

## `call_client_tool` Arguments and Dispatch Semantics

| Argument | Type | Required | Description |
| :--- | :--- | :--- | :--- |
| `participant_id` | string | Yes | Target participant, which must start with `openai:` |
| `name` | string | Yes | Tool name declared in the client request catalog; must not collide with a native tool in the scope |
| `conversation_id` | string | No | Conversation ID; optional only when exactly one turn is in flight for the participant |
| `arguments` | object | No | Arguments object passed to the client tool |

- Calls return a dispatch acknowledgment immediately without waiting for client execution; client results arrive later as inbound messages.
- Multiple `call_client_tool` calls in the same turn can be grouped by `(participant_id, conversation_id)` via `prepareBatch` into batched `tool_calls` on a single response.
- Native tool names win on collision; names absent from the turn's client catalog are rejected.
- If this plugin is disabled while a bubble is running and its inherited `call_client_tool` becomes unavailable, the model receives the localized `bubble.client_tool_unavailable` notice.

## Configuration and Defaults

Plugin runtime config (`plugins.config['builtin:channel-openai-compat']`, validated by `configSchema`):

| Key | Default | Accepted range | Description |
| :--- | :--- | :--- | :--- |
| `timeoutSeconds` | `180` | 1–3600 (floored) | Maximum seconds a `/v1` compatibility request waits to complete |
| `toolResultFoldChars` | `2000` | 1–1,000,000 (floored) | Character threshold above which a tool result folds into a detail file |

- **Tier 1 declarative binding**: `declarativeConfig` on `server:web.ui` uses `binding: { mode: 'plugin_config', pluginId: 'builtin:channel-openai-compat' }` with field keys `timeoutSeconds` and `toolResultFoldChars` under `settingsGroup: 'channels'` (`navId: 'openai-compat'`), alongside `channelMeta` (`channelId: 'openai'`, icon `Plug`).
- **Legacy top-level compatibility**: the old keys `api.compat_timeout_seconds` and `api.compat_tool_result_fold_chars` remain readable/writable. Seed precedence is `plugins.config['builtin:channel-openai-compat']` > legacy `api.compat_*` > environment > defaults (assembly seeds from the legacy section via `openaiCompatConfigFromApiSection`, then overlays persisted `plugins.config`); runtime `PATCH /api/admin/config` changes to `api.compat_*` flow through this plugin's `src/legacyBridge.ts` factory `createOpenAiCompatLegacyBridge()` (aggregated by server `channelConfigBridges.ts`) into plugin config.
- **Environment variables**: `API__COMPAT_TIMEOUT_SECONDS` (default `180`), `API__COMPAT_TOOL_RESULT_FOLD_CHARS` (default `2000`).
- **Hot reload**: the plugin registers `ctx.config.onUpdate` and calls `channel.setTimeoutSeconds` and `channel.setToolResultFoldChars` immediately on save, without restarting the plugin fiber.

## Security and Runtime Boundaries

- **Authentication and participants**: `/v1` requests authenticate against `CommunicationTokenRegistry` communication tokens; the channel sets `requiresKnownParticipant: true` with `openai:control` as its control participant.
- **Storage locations**: directories resolve through `NODE_HOST_ENV_SERVICE`; blank new instances default to `<pluginDataDir>/attachments` and `<pluginDataDir>/openai_details`. Upgraded instances keep the legacy details and attachments paths only when `<stateDir>/openai_details` (with `<dataDir>/memory` when `stateDir` is unset) already contains data, logging the choice; a non-empty shared `<dataDir>/attachments` folder alone does not trigger legacy mode. Tests/embedders may pass explicit `options.dataDir` / `stateDir` overrides.
- **Disable cleanup**: channel registration, `/v1/*` routes, and the scoped tool factory are bound to the plugin context lifetime. Disabling unregisters `/v1/*` routes, stops the `openai` channel, and removes `call_client_tool` from all tool scopes without touching core host communication tools.

## Related Documentation

- [API and Channels](../../docs/channels/api-and-channels.en.md)
- [API Reference](../../docs/channels/api-reference.en.md)
- [Runtime Plugin System](../../docs/development/plugins.en.md)

## Verification Commands

```bash
pnpm test plugins/channel-openai-compat/
```
