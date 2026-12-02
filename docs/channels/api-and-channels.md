# API 与通信入口

中文 · [English](api-and-channels.en.md)

[← 返回通信与客户端](README.md)

> 当前 v0.x 版本面向本机或可信网络部署。部署前请阅读
> [安全策略](../../SECURITY.md)。

所有出站通信先由 `ChannelRegistry` 路由到独立传输信道，例如 Stream、企业微信、Telegram 或微信 Claw。进入 Stream 后，Desktop participant 由 `StreamChannel` 交给内置 Desktop profile 处理。Coworker Desktop 共享 Stream Runtime 的注册、连接、队列与生命周期，并使用现有 participant ID 和消息协议。`list_connections` 聚合各信道及 profile 当前在线或已知可达的通信对象。`/status` 报告运行、模型与用量状态，连接发现通过 `list_connections` 完成。

向内置 Stream、Desktop、企业微信、Telegram 或微信 Claw 信道发送消息时，`communicate` 只接受 `list_connections` 中存在的完整 participant ID（信道明确支持的精确简写仍可使用）。未知 ID 不会被自动纠正，也不会发送消息：如果与已知 ID 的编辑距离不超过 4 个字符，工具会列出相近的完整 ID 供模型重新选择；否则按不存在处理并提示重新调用 `list_connections`。已经注册但当前离线的 Stream participant 仍属于已知对象，可继续使用 outbox 投递。

## Channel 开发模型

`from coworker.channels import BaseChannel, ChannelAccessController, ChannelActivityStore, ChannelTrafficStore, ChannelCapabilities, ChannelRuntime, ChannelModule, ChannelManagement, ChannelSettings, StreamProfile, create_channel_system` 是稳定的开发入口。`create_channel_system(outbox_dir, activity_path=None, access_config=None, traffic_path=None)` 是应用唯一的通信装配入口，返回：

- `registry`：注册 Channel、路由 inbound/outbound，并确保共享 Runtime 只启动和停止一次。
- `stream_runtime`：承接 WS/SSE 连接、participant 注册、附件存储和离线 outbox，并向 HTTP 与 WebSocket 路由提供 Stream 基础设施。
- `activity`：记录 participant 最近成功发送与接收时间。传入 `activity_path` 时使用原子 JSON 持久化，应用重启后仍可恢复。
- `access`：共享的 participant 入站/出站访问控制器；Registry、Channel 与 Stream profile 使用同一份配置。
- `traffic`：只记录消息收发元数据的有界历史。传入 `traffic_path` 时写入轮转 JSONL，供管理端跨重启查询。
- `modules`：保存完整信道模块贡献的管理接口和热设置应用器。

新增独立传输时继承 `BaseChannel`。只需要传输时可调用
`channel_system.registry.register(channel)`；连接管理或热设置经由 `ChannelModule` 提供：
实现 `ChannelModule` 并调用 `channel_system.install(module)`，一次注册 transport、可选
`ChannelManagement` 和可选 `ChannelSettings`。Admin 只通过通用
`/api/admin/channels/{channel}/management` 路由快照与命令；配置热应用遍历模块声明的
`config_key`，两者都不解释信道私有语义。Channel 负责 participant 解析、原始入站归一化和出站语义；可变连接状态、后台任务及启停逻辑放在它的 `runtime`。如果只是 Stream 上的新协议行为，则继承 `StreamProfile` 并调用 `channel_system.register_stream_profile(profile)`；profile 负责自己的 participant 前缀、能力、入站归一化和出站修饰，并复用 `StreamRuntime`。Desktop 是内置的 Stream profile。注册边界会一次性报告名称、前缀、基类、Runtime 与重复项等全部配置问题。`CommunicateTool` 将模型工具调用转换为 Registry 出站请求。

需要教给 Agent 的稳定信道操作可以由 Channel 覆写 `agent_instructions()` 提供。Registry 只聚合已启用信道贡献的文本，`SystemPromptBuilder` 将其放入缓存稳定的 `[CHANNELS]` 段；注入动态连接列表或轮询状态会使该段失去缓存稳定性。实时 participant 仍通过 `list_connections` 发现，动作解释和执行仍属于目标 Channel，Registry 不检查 `extra` 的信道私有结构。

最小出站 Channel 只需继承 `BaseChannel` 并实现 `send`；默认已包含空 Runtime、无简写解析、无入站、无连接列表和 activity 辅助方法：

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

只包装现有异步发送函数时，不需要再定义一个 Channel 类：

```python
channels.registry.register(BaseChannel.from_sender("team:", send_to_team))
```

应用内置的 Stream、Desktop、WeCom、Telegram 与微信 Claw 共享 `channels.activity`。自定义 Channel 如果也要让 `list_connections` 跨重启保留最近收发时间，可在构造时传入 `activity=channels.activity`，并只在入站已接受或出站已成功后调用 `record_received` / `_record_sent`；失败尝试不会污染活动时间。

Channel 通过 `ChannelCapabilities` 声明是否支持 `conversation_id`、`attachments`、`extra` 和入站 `progress` 占位。前三项是出站字段，默认仅支持 `message`；Registry 会在发送前统一省略目标不支持的可选字段：只要仍有正文或其他受支持内容，就继续投递，并在工具结果中明确告诉 AI 哪些字段未传递；不会因附件或 `extra` 不受支持而丢掉正文。`progress` 不是 `communicate` 字段：Channel 按 participant 声明后，协调器才会为该会话打开占位，并由第一次 `communicate` 原地覆盖；只支持一对一会话的 Channel 可以对群聊 participant 直接不声明该项。

## 信道访问列表

`CHANNEL_ACCESS` 按信道配置 participant 的入站和出站白名单/黑名单；也可以在管理端“信道访问”中修改并立即生效。管理端既可逐条添加，也可在每个列表的批量输入框中粘贴多行规则；每行一条，重复项会自动忽略并追加到当前列表，不会覆盖已有规则：

```env
CHANNEL_ACCESS={"wecom":{"inbound_allow":["wecom:trusted:*"],"inbound_deny":["wecom:trusted:blocked"],"outbound_allow":[],"outbound_deny":["wecom:external:*"]},"desktop":{"inbound_allow":[],"inbound_deny":[],"outbound_allow":["coworker-desktop:*:local:*"],"outbound_deny":[]}}
```

每个信道都有 `inbound_allow`、`inbound_deny`、`outbound_allow`、`outbound_deny` 四个列表。规则按大小写敏感的完整 participant ID 匹配，支持 `*`、`?` 和 `[...]`；没有通配符的值是精确匹配。判定顺序为：命中 deny 时拒绝；否则 allow 非空时必须命中 allow；否则允许。因此未配置某个信道、配置 `{}`，或四个列表都为空时均保持“全部允许”的兼容行为。

内置配置键是 `stream`、`desktop`、`wecom`、`telegram`、`weixin` 和 `openai`；Stream profile 使用自己的信道名，所以 Desktop participant 受 `desktop` 规则而不是 `stream` 规则约束。扩展 Channel 使用其注册名。入站拒绝发生在附件下载、回复帧/上下文令牌缓存、活动记录和 Agent 处理之前：REST `/messages` 返回含说明的 `403`；WebSocket 先发送一条拒绝消息，再以 `1008` 关闭；企业微信、Telegram 和微信 Claw 会尽力向原会话返回一条通用拒绝消息，然后丢弃原消息。拒绝回执属于传输层控制响应，不受出站列表约束；回执发送失败也不会放行原消息。出站拒绝由 Registry 强制执行，被拒绝的 participant 也不会出现在 Agent 的 `list_connections` 中，但仍可在管理端编辑规则。

管理端“诊断与审计 → 消息流量”展示最近的入站和出站结果，可按方向、状态及文本筛选；页面每 5 秒刷新一次。入站会记录已接收、策略拒绝、处理失败及 Desktop 重复消息，Registry 出站会记录已发送、策略拒绝与投递失败，拒绝通知本身也会记录发送结果。对应的管理 API 是已认证的 `GET /api/admin/channel-traffic`。

结构化记录写入 `AGENT__LOGS_DIR/channel_traffic.jsonl`（默认 `data/logs/channel_traffic.jsonl`），单文件达到 10 MiB 后轮转并保留 6 份备份；普通拒绝日志仍同时进入进程输出和 `AGENT__LOGS_DIR/coworker.log`。流量记录只含时间、方向、信道、规范 participant ID、状态、来源和简短原因，不保存消息正文、附件内容或凭据。participant ID 本身仍可能属于敏感元数据，管理 API 因此要求管理员认证，分享或备份的日志
也因此带有同样的敏感元数据。

这些列表只表达“某个信道方向上是否允许某个规范 participant 地址”，不是身份认证、租户隔离或“哪些人可以唤醒 Agent”的权限模型。群聊、机器人实例等聚合 participant 也只按它们自己的 participant ID 判定，不会推导到真实人员身份。

企业微信单聊不提供 `conversation_id`，回复时自动使用该用户最新的新鲜 frame。群聊入站事件会把 frame 的 `req_id`（缺失时使用 `msgid`）作为 `conversation_id` 展示给 AI，回复时传回该值即可精确使用对应 frame；如果指定 frame 已过期或不存在，则改用主动消息发送，不会误用同一群聊的其他 frame。群聊发送时不传 `conversation_id` 也始终视为主动消息，不会自动使用缓存的 frame。

开启 `AGENT__CHANNEL_PROGRESS_ENABLED` 后，企业微信单聊会在入站被接受时用同一 `stream_id` 发送 `reply_stream(..., finish=False)` 处理中占位，并持有该 frame；第一次 `communicate` 用同一 `stream_id` 覆盖后 `finish=True`。对方在正式回复前又来一条时，旧占位会被改写成「收到后续消息」，再在最新入站上开新占位。超过 `AGENT__CHANNEL_PROGRESS_TIMEOUT_SECONDS`（默认 600 秒）仍未被覆盖的占位会被换成一句中性说明并结束，同时告知模型占位已不存在；模型之后若再回复，会作为一条新消息发出而不是覆盖占位。进程退出前也会对存活占位做同样处理，避免重启后那条「正在思考中…」永久留在对方那里。群聊不开占位：群消息仍按上面的规则把 frame 留给回复引用。流式覆盖失败则降级为普通 `send_message`。超长 markdown 仍按现有分块：第一块覆盖流并结束，其余块继续主动发送。

处理中占位可以原地改写而不结束。会话被转交给泡泡（且该对象开启了透明转交）时，如果对方正看着「正在思考中…」，这条占位会改为「已转交给泡泡处理，泡泡正在思考…」，不再另发一条转交通知；转交期间对方再发消息，新开的占位也直接显示这段文案；泡泡结束后恢复普通占位并发送结束通知。

未回复的占位记录在 `<dataDir>/channel_progress.json`。进程重启后，每条未回复的记录都会立即向模型补发一次「重启后待回复」催促，带上真实的等待秒数；之后的超时仍从原始到达时间算起。优雅停机会先把信道上的占位收尾，但保留记录；进程崩溃留下的 Telegram 占位消息在重启后仍可被回复覆盖，企业微信的流式占位依赖旧进程持有的 frame，无法恢复，只能靠催促让模型用新消息回复。

企业微信入站消息引用图片、文件、视频或包含图片的图文混排消息时，WeCom Channel 会在访问控制通过后下载引用附件，并与当前消息的附件一起交给 Agent。下载失败时，入站内容会标明对应附件下载失败；底层错误只写入运行日志，不会向 Agent 暴露下载 URL、AES key 或异常详情，当前消息也不会被丢弃。

企业微信智能机器人目前不支持通过 API @群成员，因此 WeCom Channel 不提供成员提醒能力。

企业微信支持同时连接多个 Bot 实例（见配置中 `wecom.bots.<instance_id>`）。每个实例
下的会话规范 participant ID 形如 `wecom:<instance_id>:single:<userid>` 或
`wecom:<instance_id>:group:<chatid>`。`wecom:*` 前缀通配规则仍匹配所有实例；旧版无需
实例段的 `wecom:single:<userid>` / `wecom:group:<chatid>` 仍会被解析并归入 `default`
实例，但老规则中把具体值写在第二段的写法需按新格式调整。

Telegram 使用 `tg:<instance_id>:<chat_id>` 区分多个 Bot 下的已知聊天，forum topic 的
`message_thread_id` 作为 `conversation_id`。它支持文本与附件，并只会向已通过入站消息发现的
chat 发送；完整行为与配置见 [Telegram](telegram.md)。开启处理提示后，Telegram 私聊先发送占位消息，正式回复用 `edit_message_text` 覆盖；对方后续入站会把旧占位换成一句说明并结束，再发新的。群聊、频道，以及微信 Claw、Stream、Desktop 与 OpenAI 兼容信道不显示用户可见占位。

需要入站时覆写 `receive_raw`，归一化为 `IncomingEvent` 后调用 `publish_inbound`；需要后台连接时注入实现了 `start` / `stop` 的 `ChannelRuntime`。Registry 会拒绝重复名称、重复 participant 前缀和启动后的迟到注册，让配置错误在启动阶段直接暴露。

## REST API

```bash
# 发送消息（配置通信令牌后必须携带 Authorization）
curl -X POST http://localhost:8000/messages \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <API__COMMUNICATION_TOKEN>" \
  -d '{"sender_id": "alice", "content": "你好，你是谁？"}'

# 查看状态（已配置令牌时：无 Bearer 只返回基础状态，带有效令牌返回完整快照）
curl http://localhost:8000/status \
  -H "Authorization: Bearer <API__COMMUNICATION_TOKEN>"

# 切换模型（provider 为已注册的实例名；省略 model_id 则用该实例配置的 default_model）
curl -X POST http://localhost:8000/switch_model \
  -H "Content-Type: application/json" \
  -d '{"provider": "qwen", "model_id": "qwen-plus"}'

# 在线查看/修改 summary、fallbacks、vision 模型配置（写入 LLM__RUNTIME_CONFIG_FILE）
curl http://localhost:8000/model_config
curl -X PATCH http://localhost:8000/model_config \
  -H "Content-Type: application/json" \
  -d '{"summary":{"provider":"deepseek","model":"deepseek-v4-flash","thinking":false},"fallbacks":["zhipu-userB","deepseek/deepseek-chat"],"vision":{"provider":"anthropic","model":"claude-sonnet-4-6","thinking":false}}'

# 在线回溯记忆树（从原始日志全史重建多尺度记忆树，后台运行）
curl -X POST http://localhost:8000/backfill_tree \
  -H "Content-Type: application/json" \
  -d '{"max_leaves": 64}'

# 查询回溯进度（{running, done, total}）
curl http://localhost:8000/backfill_tree
```

携带有效 Bearer 时，`/status` 响应中的 `usage_stats` 会返回 today / last_7_days / lifetime 三个窗口。每个窗口同时提供
`by_model`（按模型名合并）和 `by_provider_model`（按 `provider/model` 精确区分）；
同时在 `by_scope` 中拆出 `main` / `summary` / `vision` / `bubble` / `subconscious` / `long_term`
六类来源统计，结构与窗口总账一致。窗口总账与 `by_scope` 均包含 `thinking_calls`、
`thinking_seconds`、`avg_thinking_seconds`，用于展示有 `thinking_start -> llm_response`
生命周期的平均思考耗时；summary / vision / long_term 等无起点事件的辅助调用不计入该均值。
升级前的历史日志缺少 provider 时会归入 `unknown/<model>`；升级到来源拆分统计时会优先从日志重建，
若原始日志已丢失则无法恢复旧聚合数据的来源归属。

也可以使用交互式示例：

```bash
python3 examples/api.py
```

## WebSocket

```javascript
const ws = new WebSocket("ws://localhost:8000/ws/alice");
ws.onmessage = (event) => console.log("收到:", event.data);
ws.send("你好！");
```

同一个 `participant_id` 同一时间只允许一个 SSE/WS 长连接，按先到先得处理。后来的同名 WebSocket 会收到“连接被拒绝”提示并以 `1008` 关闭；后来的同名 SSE 会收到一条拒绝事件后结束。关闭已有连接后即可用相同 ID 重新连接。

### 泡泡直接转交

绑定了同一 `participant_id`（以及可选 `conversation_id`）的活跃 Bubble 会接收匹配的 WebSocket 或 REST 入站消息，并把直接回复投递回该 ID 的在线流。SSE 是单向出站流：客户端订阅 `/sse/{participant_id}` 后，后续消息通过 `POST /messages` 以相同的 `sender_id` 发送；它们仍会直接转交给 Bubble。

按通信对象启用透明转交时，配置大小写敏感的整串 glob：

```env
AGENT__BUBBLE_HANDOFF_TRANSPARENCY_PARTICIPANT_MATCHES=["wecom:*","weixin:*","tg:*","coworker-desktop:*:local:*"]
```

`*`、`?` 和 `[...]` 是 glob 通配符；不含通配符的条目表示精确 `participant_id`。上述默认值透明企微、微信 Claw、Telegram 和 Desktop `local` actor，设为 `[]` 可关闭这些默认匹配。历史版本保存的旧默认列表会随默认值演进；任何自定义列表（包括显式 `[]`）保持原样。

所有在线通用 WebSocket/SSE 会话默认启用透明 Bubble 生命周期：Bubble 首次收到该会话的新消息，或首次准备直接回复时，才会发送接管提示；只有接管提示成功发送后，Bubble 结束时才会发送对应的结束提示。仅创建或绑定 Bubble 不会产生外部通知。对应默认配置为：

```env
AGENT__BUBBLE_HANDOFF_TRANSPARENCY_STREAM_TRANSPORTS=["websocket","sse"]
```

只填写其中一项即可只启用该传输层，设为 `[]` 可全部关闭。Desktop 身份不会回退到这条通用规则：它必须显式命中 participant glob，因此默认只透明 `coworker-desktop:d:local:…`，不会透明 `claude` 或 `codex` actor。

支持结构化 `extra` 的出站信道（通用 WebSocket/SSE 与 Desktop）还会在透明转交消息的 `extra.bubble` 中携带来源，接管状态以 `extra.bubble` 为准，提示文案不是稳定接口：

```json
{
  "message": "🫧 当前会话已转交给泡泡处理……",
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

已公告的接管在结束时使用 `phase: "end"`；Bubble 直接回复使用 `kind: "reply"`。不支持结构化 `extra` 的普通信道（如企业微信、Telegram 和微信 Claw）不会收到这段元数据，仍通过接管/结束文本与 `🫧 泡泡：` 回复前缀标识来源；Desktop 已保证消费结构化元数据，因此接收原始正文，不注入也不解析该前缀。

显式设置了 `API__COMMUNICATION_TOKEN` 时，`POST /messages`（包括普通 REST 消息）、
`GET /profile`、`GET /logs/stream`、所有 `/ws/{participant_id}` WebSocket 连接、所有
`/sse/{participant_id}` SSE 连接，以及 `coworker-desktop:*` participant 的消息、注册、SSE
和 WebSocket 都要求 `Authorization: Bearer <API__COMMUNICATION_TOKEN>`。网页聊天使用带
Authorization 的 fetch 流消费通用 SSE，不再依赖无法设置 Header 的原生 `EventSource`。此时
`GET /status` 未携带有效令牌只返回基础生命周期信息，携带令牌后才返回模型配置与用量；未显式
设置通信令牌时，这些接口保持引入认证前的行为。Desktop 通信未显式设置令牌时回退使用管理员令牌，
方便本机首次连接；两者都未配置时，Desktop 通信会返回 `503`。权限隔离由显式配置独立令牌实现。

浏览器示例：

- `examples/chat.html`
- `examples/api_test.html`
- `examples/openai_compat.py`

## OpenAI 兼容信道

Coworker 把运行中的生命体暴露为 OpenAI 兼容模型：`GET /v1/models` 返回 `coworker`，`POST /v1/chat/completions` 作为入站入口。Cursor、Open WebUI 或 SDK 可以把它当作模型调用。这是一条普通 Channel，不是第二个 Agent。两条路径在 Relay 允许列表中，可经已配对实例的端到端加密隧道转发；公网仍没有明文 HTTP 代理门面，调用方需使用 Relay 协议客户端。

到达的 Bearer 映射为 participant `openai:{短名}`。主令牌 `API__COMMUNICATION_TOKEN` 对应 `openai:api`；Desktop 复制入口和 Relay 隧道身份使用该主令牌。内层 `/v1/*` 与直连相同，主令牌与 extras 均可鉴权。`openai:control` 上的 `communicate`（`extra.action` 为 `issue` / `rotate` / `revoke` / `list`）只操作 extras，不签发、轮换或作废主令牌。短名匹配 `[a-z][a-z0-9_-]{0,31}`；`api` 与 `control` 会被拒绝。`issue` 可同时用 `person_id` 或 `person` 做 persona bind；密钥只出现在 issue/rotate 结果里一次。`openai:{短名}` 是 1:1 可 bind 地址；persona bind 使用该地址，不含 `conversation_id`。未绑定的 extras 仍可入站。`conversation_id` 是该地址下的窗口（请求体字段、`X-Coworker-Conversation-Id`，或第一条 system + 第一次请求里全部 user 的指纹；同一窗口的后续回合沿用该指纹，不把后来的 user 算进去）；`communicate` 和泡泡复用同一个窗口 ID，它不是另一个 participant。入站正文包含本回合全部 user 文本：第一次请求里的每条 user（客户端常把 skill 列表、日期等 harness 上下文写成多条 user），或上一条 assistant/tool 之后新追加的 user。

当次请求的 `tools` / `system` 写入两类系统管理 pin。正文 pin 按 kind 与内容摘要寻址，内容相同的窗口共用（不同客户端也一样）。指向 pin 按 `participant_id` 与 `conversation_id` 区分，用 digest 指向对应的正文 pin，便于早期消息被压缩后仍能对上。活着的正文 pin 内容未变则不更新；digest 不同则另开一条正文 pin，短期记忆压缩后由 `reinject_missing_pins` 自动补回。本窗口 HTTP 以 `end_turn`、超时或丢弃结束时卸掉指向 pin；没有任何窗口还引用时才卸正文 pin。下一轮请求再挂上。等待客户端 `tool_calls` 时保持 pin。各自超过约 1500 字符时会按内容寻址折叠到 `data/openai/detail/`（pin 保留摘要或工具名列表与 `read_file` 路径）；完整 client schema 仍保存在本轮 waiter 内存中供 `call_client_tool` 分发。用户消息支持 OpenAI 多模态 `content` 数组：`text` 与 `image_url`（仅 `data:image/jpeg|png|gif|webp;base64,...`，不拉取远程 URL，避免 SSRF）。图片会保存到附件目录并以内联内容交给模型，单次最多 5 张、单张最大 20 MiB。客户端工具结果同样接受这些图片：`tool` 消息的 `content` 可以是带 `image_url` 的数组、整段 data URL 字符串，或（在历史里带有待等待 call ID 时）把图片放在最后一条 `user` 消息里；图片作为入站附件交给模型，而不是只留下空文本。主流程和绑定泡泡通过常驻的 `call_client_tool` 调用客户端函数；客户端 schema 不进入 `get_schemas()`。`call_client_tool` 只分发、不阻塞等待：本轮 HTTP 以调用方原来的 `tool_calls` 返回，客户端结果作为后续入站消息到达。单条结果超过 `API__COMPAT_TOOL_RESULT_FOLD_CHARS`（默认 2000）字符时按内容寻址折叠到 `data/openai/detail/`：入站消息只保留短预览与 `read_file` 路径，模型按需自行读取完整结果。后续工具轮次可以带回更早的 `tool` 消息，但只消费当前待等待的 call ID。`communicate` 可多次推送中间内容；只有 `extra={"end_turn": true}` 才结束本轮 HTTP（`stop`）。非流式响应把多次正文拼接为最终 `message.content`；`stream=true` 时每次 `communicate` 发出一段 `chat.completion.chunk`（`delta`），`end_turn` 再发 `finish_reason: stop` 与 `[DONE]`。等待超时由 `API__COMPAT_TIMEOUT_SECONDS` 控制（默认 180）。首次配置未完成时，`/v1/*` 返回 JSON `503`，而不是 303 到 `/admin` 的 HTML。

管理端可以列出 extras，并提供复制、作废和可选新增。状态页、ChatDock 和 Desktop 复制入口仍只展示主令牌。

## 文件消息

消息文件放入 `data/inbox/` 后，Agent 会在轮询时读取并处理。回复会写入 `data/outbox/`，WebSocket 在线用户也会收到推送。
