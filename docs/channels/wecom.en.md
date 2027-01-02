# WeCom (Enterprise WeChat)

[中文](wecom.md) · English

[← Back to Channels and Clients](README.en.md)

The WeCom plugin (`builtin:channel-wecom`) connects Enterprise WeChat smart-bot WebSocket
long-lived sessions to Coworker, supporting multiple Bot instances, reconnects, hot reload, and an
admin management page. It differs from [Weixin Claw](weixin-claw.en.md): WeCom uses the official
smart-bot gateway, while Weixin Claw uses the personal-Weixin iLink interface.

## Create a smart bot

1. Create a smart bot in the WeCom admin console and copy its Bot ID and Secret. A Secret is a
   credential: putting it in Git, logs, screenshots, or chat history gives away control of that bot.
2. Use the official gateway `wss://openws.work.weixin.qq.com` by default. Change `ws_url` only
   for a self-hosted proxy or test gateway, and make sure its TLS and network boundaries are sound.
3. Keep `builtin:channel-wecom` enabled in Coworker (enabled by default), then open
   **Settings → Message Channels → WeCom** to add a Bot, or edit the configuration directly.

For unattended deployments, configure one instance in `.env`:

```dotenv
WECOM__ENABLED=true
WECOM__BOT_ID=demo-bot-id
WECOM__SECRET=demo-secret-not-valid
WECOM__WS_URL=wss://openws.work.weixin.qq.com
```

For multiple instances, set `WECOM__BOTS` to a JSON object or save a `wecom.bots` section in
`admin_config.json`:

```json
{
  "wecom": {
    "bots": {
      "main": {
        "enabled": true,
        "bot_id": "demo-bot-id",
        "secret": "demo-secret-not-valid",
        "ws_url": "wss://openws.work.weixin.qq.com",
        "upload_timeout_seconds": 60
      }
    }
  }
}
```

Saving through the admin settings page or `PATCH /api/admin/config` (to `wecom.bots` or
`plugins.config['builtin:channel-wecom']`) hot-reloads every Bot connection without restarting
Coworker. Legacy flat single-bot fields (`WECOM__BOT_ID` / `WECOM__SECRET` / `enabled` /
`ws_url`) are folded into `bots.default`.

## Participants and messages

Each Bot instance uses `wecom:<instanceId>` as its participant prefix; instances stay distinct even
when the same WeCom user talks to more than one bot. The model interacts through the core
`communicate` and `list_connections` tools; there is no separate WeCom tool. The plugin contributes
`prompt.channel.wecom` to the system prompt through `channels.register` and withdraws it when
disabled or unloaded.

- **Inbound**: messages arrive through the unified inbound envelope; only sources allowed by the
  channel access policy reach the agent.
- **Outbound**: the model can send text and attachments to discovered `wecom:<instanceId>`
  participants. `upload_timeout_seconds` bounds each upload wait (default 60 seconds).
- **Connection health**: every long-lived socket has heartbeats and automatic reconnects. The admin
  summary card shows live health and recent metrics; retries use backoff without blocking other
  bots or plugins.

## Access control and security boundaries

Use top-level `channel_access` rules to restrict WeCom sources. The rule channel is `wecom`,
participants use the `wecom:` prefix, and deny wins over allow:

```dotenv
CHANNEL_ACCESS={"wecom":{"inbound_allow":["wecom:*"],"inbound_deny":["wecom:blocked-bot"],"outbound_allow":["wecom:*"],"outbound_deny":[]}}
```

- `secret` is redacted as `bots.*.secret` in admin config snapshots and is never echoed back.
  Logs keep instance IDs, connection states, and error summaries, without secrets or message bodies.
- The plugin owns the WebSocket connections; disabling or unloading stops every bot, clears
  heartbeat and reconnect timers, and closes sockets.
- WeCom messages and attachments are untrusted external input and may contain prompt injection or
  malicious files. Keep least privilege and explicit access rules.

## Status and troubleshooting

- Open **Settings → Message Channels → WeCom** in the admin console to inspect each bot's enabled
  state, reconnect status, and settings card. Changes apply immediately after saving.
- Bot does not connect: verify `enabled` is true, both `bot_id` and `secret` are present, and the
  host can reach `openws.work.weixin.qq.com` (or your custom `ws_url`) through its outbound network
  and proxy settings.
- No messages arrive: check that the bot is enabled on the WeCom side, `channel_access` allows the
  participant, and the plugin is `active` (`GET /api/admin/plugins`).
- To stop connections temporarily, disable `builtin:channel-wecom` from the Plugins page. Re-enabling
  recreates connections from the current configuration. Configuration persists under the `wecom`
  section of `admin_config.json` and `plugins.config['builtin:channel-wecom']`.

## Related documentation

- [WeCom plugin technical and configuration manual](../../plugins/channel-wecom/README.en.md)
- [API and communication channels](api-and-channels.en.md)
- [Runtime plugin system](../development/plugins.en.md)
