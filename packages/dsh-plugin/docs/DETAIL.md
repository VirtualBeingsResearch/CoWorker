# Coworker for DeepSeek Harness

`@virtualbeings/dsh-plugin-coworker` brings Coworker teammates into DSH Web and DSH
Desktop: direct messages with the main line and sprites, group rooms, attention
controls, proactive toasts, and a local teammate managed as an isolated child
process.

## What it does

- Connects remote teammates over HTTPS or the Coworker Relay (TLS 1.3 inner
  channel pinned to the instance certificate public key plus an Ed25519 client
  proof).
- Starts a local Coworker child with `launchLocalCoworker()` in
  `<DSH_HOME>/coworker/<instanceId>`, and lends DSH models to it through a
  loopback OpenAI-compatible bridge protected by a one-time 32-byte token.
- Registers a `coworker-dsh` participant and answers on-demand workbench
  commands (`list_projects`, `list_conversations`, `get_capabilities`,
  `read_conversation`, `status`, local session start/resume/cancel, and
  `resolve_request`). No actor snapshot is published; connected workbenches
  appear in `list_connections()`, and local sessions accept direct
  `conversation_id=<session_id>` messages in both directions.
- Adds two Host tools to local DSH agents: `list_coworkers` and
  `send_to_coworker`. A normal agent answer stays local; only an explicit tool
  call reaches a teammate, and a turn that did not answer explicitly is
  auto-forwarded when it finishes.
- Follows `permissions_mode × approvals_reviewer`: local user, deny, or
  teammate review with fail-closed timeouts.
- Renders a three-column workbench (teammates, conversations/rooms, attention),
  unread badges, settings, and frame-wide proactive toasts. Every direct
  message, room, and space row has a right-click menu (open, rename remark,
  mute, mark read, room settings, invite members, leave, delete), and owners or
  admins can invite members from the room header without opening Settings.

## Configuration

Open **Settings → Coworker**. Each remote teammate records a display name, base
URL, and bearer token. The token is stored in DSH credentials
(`coworker/dsh-tokens`), never in the profile patch. A URL whose path is exactly
`/i/<instance_id>` is detected as Relay and labelled **Relay / end-to-end
encrypted**; any other URL uses direct HTTPS (loopback HTTP only when
`developmentMode` is on).

Local teammates need no token: the plugin launches the child, generates its
communication token, and records the child URL at runtime.

## Security boundaries

- The relay transport never falls back to plaintext when authentication,
  certificate pinning, or the client proof fails.
- The LLM bridge listens on `127.0.0.1:0` only and requires a fresh random token.
- Approval forwarding defaults to fail-closed. `approvals_reviewer: none`
  rejects read-only/workspace-write approvals and allows danger-full-access,
  matching the Desktop protocol contract.
- Tokens are kept out of logs and settings responses (only a `configured`
  boolean is returned).

## Limitations

- The Relay route policy is read-only outside rooms, profile, status, sprites,
  mailbox unread, and the attention snapshot. Attention writes require a direct
  local/admin connection.
- Every conversation is cached locally in `client.sqlite`. Opening a direct
  chat loads its whole retained transcript from that cache, so scrolling up
  reaches the first line this installation still has; opening a room also
  merges the newest page of the teammate's persisted transcript through
  `messages.history`. The cache belongs to this DSH installation: another
  device or a cleared cache starts without the earlier transcript.
- Direct messages are local-only. The teammate keeps no per-message direct
  transcript, so searching and recalling a direct message act on the local
  cache: a recall retracts the local copy and never edits what the partner has
  already stored.
- DSH notifications require an explicit settings toggle; the plugin never asks
  for the browser notification permission on load.

---

## 中文说明

`@virtualbeings/dsh-plugin-coworker` 把 Coworker 搭档接入 DSH Web 与 Desktop：主线/精灵
私聊、群聊房间、注意力面板、主动 Toast，以及以隔离子进程方式运行的本地搭档。

- 远程连接支持 HTTPS 直连与 Relay 端到端加密（TLS 1.3 + 实例证书公钥固定 +
  Ed25519 客户端证明），失败绝不降级明文。
- 本地搭档使用 `launchLocalCoworker()` 启动，数据目录隔离在
  `<DSH_HOME>/coworker/<instanceId>`；DSH 模型通过仅监听 `127.0.0.1:0`、使用一次性
  32 字节令牌的 OpenAI 兼容桥接提供给子进程。
- 以 `coworker-dsh` 身份注册，按需响应工作台命令（`list_projects`、
  `list_conversations`、`get_capabilities`、`read_conversation`、`status`、本地会话
  创建/续跑/取消与 `resolve_request`）。不再上报 `desktop.actor.snapshot`；已连接工作台
  直接出现在 `list_connections()` 中，本地会话可通过
  `conversation_id=<session_id>` 双向收发。
- 为本地 DSH 智能体注册 `list_coworkers` 与 `send_to_coworker` 工具；普通回复只留
  本地，显式调用工具才上报搭档；未显式回复的轮次在结束时自动回传最终回答。
- 审批遵循 `permissions_mode × approvals_reviewer`：本机用户、直接拒绝或搭档代审，
  超时 fail-closed。
- 私聊、群聊与空间行都支持右键菜单（打开、修改备注、免打扰、标记已读、群设置、
  邀请成员、退出/删除群聊）；群主与管理员的群聊标题栏也有「邀请成员」入口，无需进入设置。
- 每个会话都缓存在本地 `client.sqlite`：打开私聊会从该缓存载入全部保留的转录，向上滚动
  可以一直看到本机仍保留的第一条；打开群聊还会通过 `messages.history` 合并搭档已持久化
  的最近一页。缓存仅属于本机 DSH 安装，换设备或清除缓存后不会带回早先记录。
- 私聊只保存在本地。搭档侧没有逐条的私聊消息库，因此私聊的搜索与撤回都作用于本地缓存：
  撤回只收回本机副本，不会改写搭档已经存下的内容。
