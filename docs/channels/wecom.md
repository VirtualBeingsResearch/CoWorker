# 企业微信（WeCom）

中文 · [English](wecom.en.md)

[← 返回通信与客户端](README.md)

企业微信插件（`builtin:channel-wecom`）把企业微信智能机器人的 WebSocket 长连接接入 Coworker，
支持多个 Bot 实例并行运行、断线重连、热重载和管理页面管理。它与[微信 Claw](weixin-claw.md)
不同：企业微信使用官方智能机器人网关，微信 Claw 使用个人微信 iLink 接口。

## 创建智能机器人

1. 在企业微信管理后台创建智能机器人，取得 Bot ID 与 Secret。Secret 等同于凭据，复制进
   Git、日志、截图或聊天记录都会泄露该 Bot 的控制权。
2. 默认使用企业微信官方网关 `wss://openws.work.weixin.qq.com`；只有接入自建代理或测试网关时
   才需要修改 `ws_url`，并自行保证该地址的 TLS 与网络边界。
3. 在 Coworker 管理端启用 `builtin:channel-wecom`（默认启用），打开「设置 → 消息信道 → 企业微信」
   添加 Bot，或直接编辑配置。

无人值守部署可以在 `.env` 中配置单个实例：

```dotenv
WECOM__ENABLED=true
WECOM__BOT_ID=demo-bot-id
WECOM__SECRET=demo-secret-not-valid
WECOM__WS_URL=wss://openws.work.weixin.qq.com
```

多实例使用 JSON 对象写入 `WECOM__BOTS`，或保存到 `admin_config.json` 的 `wecom.bots` 段：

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

管理端设置页与 `PATCH /api/admin/config` 写入 `wecom.bots`（或 `plugins.config['builtin:channel-wecom']`）
后会热重载全部 Bot 连接，不需要重启 Coworker。旧的单 Bot 扁平字段（`WECOM__BOT_ID` /
`WECOM__SECRET` / `enabled` / `ws_url`）会折叠为 `bots.default`。

## Participant 与消息

每个 Bot 实例使用 `wecom:<instanceId>` 作为 participant 前缀；不同实例即使面对同一企业微信
用户也不会混淆。模型通过核心 `communicate` 与 `list_connections` 与该信道交互，没有单独的
企业微信工具。插件通过 `channels.register` 向系统提示词贡献 `prompt.channel.wecom`，停用或
卸载插件时自动撤回。

- **入站**：Bot 收到消息后按统一入站外壳交给 Coworker；只有通过信道访问规则检查的来源才会
  进入 Agent。
- **出站**：模型可向已发现的 `wecom:<instanceId>` 发送文本与附件；上传等待上限由
  `upload_timeout_seconds` 控制（默认 60 秒）。
- **连接状态**：每条长连接带心跳与自动重连；管理端摘要卡展示真实运行状态与最近指标，重连
  失败会继续按退避重试，不会阻塞其他 Bot 或插件。

## 访问控制与安全边界

使用顶层 `channel_access` 规则限制企业微信来源，规则名固定为 `wecom`，participant 使用
`wecom:` 前缀，deny 优先于 allow：

```dotenv
CHANNEL_ACCESS={"wecom":{"inbound_allow":["wecom:*"],"inbound_deny":["wecom:blocked-bot"],"outbound_allow":["wecom:*"],"outbound_deny":[]}}
```

- `secret` 在管理配置快照中按 `bots.*.secret` 脱敏，页面不会回显原值；日志只记录实例 ID、
  连接状态和错误摘要，不记录密钥或消息正文。
- WebSocket 连接由插件持有；停用插件或卸载时逐个停止 Bot、清理心跳与重连定时器并关闭连接。
- 企业微信消息与附件属于不可信外部输入，可能包含提示注入或恶意文件；请保持最小权限和访问
  规则。

## 状态与排障

- 管理端打开「设置 → 消息信道 → 企业微信」查看每个 Bot 的启用状态、重连情况与配置卡片；
  页面上的修改保存后立即生效。
- Bot 不连接：确认 `enabled` 为真、`bot_id` 与 `secret` 均已填写，并检查主机到
  `openws.work.weixin.qq.com`（或自定义 `ws_url`）的出站连接与代理设置。
- 收不到消息：确认企业微信侧机器人已启用、Coworker 的 `channel_access` 允许该 participant，
  并检查插件是否为 `active` 状态（`GET /api/admin/plugins`）。
- 需要临时停止连接时，在插件管理页停用 `builtin:channel-wecom`；再次启用会按当前配置重新建立
  连接。配置持久化在 `admin_config.json` 的 `wecom` 段及 `plugins.config['builtin:channel-wecom']`。

## 相关文档

- [企业微信插件技术与配置手册](../../plugins/channel-wecom/README.md)
- [API 与消息信道](api-and-channels.md)
- [运行时插件系统](../development/plugins.md)
