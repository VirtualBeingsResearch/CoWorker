# API 参考

中文 · [English](api-reference.en.md)

[← 返回通信与客户端](README.md)

本页记录供本地集成使用的 HTTP、SSE 和 WebSocket 契约。Channel 扩展模型与完整行为说明见
[API 与通信入口](api-and-channels.md)。当前 v0.x 没有企业级多租户授权边界，直接暴露到
公网的实例仅由「认证范围」一节列出的默认校验保护。

## OpenAPI

初始化完成后，FastAPI 默认提供：

- OpenAPI JSON：`GET /openapi.json`
- Swagger UI：`GET /docs`
- ReDoc：`GET /redoc`

首次设置尚未完成时，普通路由会重定向到 `/admin`。自动 schema 包含管理端实现接口；
`/api/admin/*` 主要供同版本 Web 管理后台使用，不承诺独立客户端的长期兼容。

## 认证范围

| 接口 | 默认认证 |
|---|---|
| `POST /messages` | 显式设置 `API__COMMUNICATION_TOKEN` 后要求 Bearer；未显式设置时依赖回环/可信网络边界 |
| `GET /status` | 显式设置令牌且未携带有效 Bearer 时返回基础生命周期信息；未显式设置或携带有效 Bearer 时返回完整快照 |
| `GET /profile` | 显式设置令牌后要求 Bearer；未显式设置时不校验 |
| `GET /logs/stream` | 显式设置令牌后要求 Bearer；未显式设置时不校验 |
| `WebSocket /ws/{participant_id}` | 显式设置令牌后所有连接要求 Bearer；未显式设置时仅 `coworker-desktop:*` 要求 |
| `SSE /sse/{participant_id}` | 显式设置令牌后所有连接要求 Bearer；未显式设置时仅 `coworker-desktop:*` 与 Relay 内层请求要求 |
| Desktop participant、Desktop 注册、Relay 内层请求 | `Authorization: Bearer <API__COMMUNICATION_TOKEN>`（未显式设置时回退管理员令牌） |
| `/api/admin/*` | 管理员令牌 |
| Desktop 发布管理 | Desktop update 管理令牌或管理员令牌 |

只有显式设置 `API__COMMUNICATION_TOKEN` 后，普通 REST 消息、完整状态快照、身份档案、运行日志流、
WebSocket 和 SSE 连接才启用通信 Bearer 校验；未显式设置时这些接口保持旧行为。Desktop 通信未显式设置
令牌时回退使用管理员令牌。长期使用通常显式设置独立的 `API__COMMUNICATION_TOKEN`。

## 核心 HTTP 接口

| 方法与路径 | 用途 |
|---|---|
| `POST /messages` | 把消息和可选附件加入 Agent 入站队列 |
| `GET /status` | 返回运行、模型和用量快照 |
| `GET /profile` | 返回身份、自述和最早日志时间 |
| `POST /switch_model` | 切换主线 Provider/模型 |
| `GET/PATCH /model_config` | 读取或修改 summary、fallback、vision 配置 |
| `GET/POST /backfill_tree` | 查询或启动历史记忆树回溯 |
| `GET /backups` | 列出应急短期上下文备份 |
| `POST /backups/restore` | 以 `full` 或 `summarize` 模式恢复应急备份 |
| `GET /api/debug/tasks` | 排查事件循环任务；仅用于受信任的诊断环境 |
| `GET /v1/models` | OpenAI 兼容模型目录，返回 `coworker` |
| `POST /v1/chat/completions` | OpenAI 兼容入站；Bearer 短名映射为 `openai:{短名}` |

`/v1/*` 使用任一通信令牌（主令牌或 extras）鉴权，且始终要求 Bearer。首次设置未完成时返回 JSON `503`，不会 303 到 `/admin`。`GET /v1/models` 与 `POST /v1/chat/completions` 在 Relay 允许列表中，可经内层加密隧道访问（公网无明文门面）。可选 `conversation_id` 或 `X-Coworker-Conversation-Id`；省略时由第一条 system 与第一次请求的全部 user 做窗口指纹，后续回合沿用该指纹。入站正文包含本回合全部 user：第一次请求里的每条 user，或上一条 assistant/tool 之后新追加的 user。用户与 `tool` 消息的 `content` 可为字符串，或含 `text` / `image_url`（仅 data URL）的多模态数组；工具回传中的图片作为入站附件。`stream=true` 时按 `communicate` 增量发出 `chat.completion.chunk`（`delta`），`extra.end_turn` 结束后发出 `finish_reason` 与 `[DONE]`；不是模型 token 流。详见 [OpenAI 兼容信道](api-and-channels.md#openai-兼容信道)。

### 发送消息

配置了通信令牌（`API__COMMUNICATION_TOKEN`，未单独配置时回退管理员令牌）时，所有
`POST /messages` 请求都必须携带：

```text
Authorization: Bearer <API__COMMUNICATION_TOKEN>
```

```json
{
  "sender_id": "integration:alice",
  "content": "请汇总今天的任务",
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

普通消息成功后返回：

```json
{
  "status": "queued",
  "sender_id": "integration:alice",
  "conversation_id": "daily"
}
```

`sender_id` 是持续对话隔离边界的一部分，隔离边界依赖稳定、可审计且专属于对应参与者的 ID。附件
`data` 使用 Base64。HTTP 成功只表示已入队，不表示模型已经完成回复。如果 `sender_id`
被对应信道的入站访问列表拒绝，服务端会在解码附件和入队前返回 `403`。

`content` 为空（或只有空白）且没有附件时不构成消息：接口仍返回上面同样的成功响应，但不会入队，
也不会开始一个模型回合。有效载荷只要包含正文或任一附件就会正常入队。

#### Web Chat 直聊精灵

`POST /messages` 可带可选 `target`：

- 省略、空串或 `"main"`：沿用上面的主线流程；
- `"sprite:<id>"`：把这条消息直接交给该精灵，而不是主线。响应中的 `conversation_id` 在省略时规范化为
  `"sprite:<id>"`，并额外返回 `target`：

```json
{
  "status": "queued",
  "sender_id": "w:alice",
  "conversation_id": "sprite:spr_atlas",
  "target": "sprite:spr_atlas"
}
```

直聊是本地第一方前台通道：鉴权规则与 `/profile`、`/messages`、`/sse/:participant_id` 相同，不检查外部 IM
白名单。目标格式无效返回 `400`，内部/`*:control`/空的 `sender_id` 返回 `400`，精灵不存在返回 `404`，
已归档返回 `409`，运行态未加载返回 `503`；Desktop 信封不能指定精灵目标（`422`）。`GET /api/chat/sprites`
列出全部非归档精灵（活跃在前、休眠在后），供网页端构建会话列表。

#### 出站归属与 `extra`

- 顶层 `actor` / `actor_name` 标识说话者（`main`、`sprite:<id>`、`bubble:<id>` 及显示名）；
- 顶层 `conversation_id` 标识会话（主线为 `null`；精灵直聊为 `sprite:<id>`）；
- `extra` 只承载信道级事件或元数据（`extra.bubble` / `extra.sprite` 的 `handoff` 事件、
  `connection_status`、桌面 `request_id`），不再用于出站精灵 provenance。

### 状态与模型

```bash
# 已配置令牌时：无 Bearer 只返回基础状态；携带有效令牌返回完整快照
curl http://127.0.0.1:8000/status \
  -H "Authorization: Bearer <API__COMMUNICATION_TOKEN>"

curl -X POST http://127.0.0.1:8000/switch_model \
  -H "Content-Type: application/json" \
  -d '{"provider":"deepseek","model_id":"deepseek-chat"}'

# 切换某个精灵；provider 传空串表示恢复继承主线
curl -X POST http://127.0.0.1:8000/switch_model \
  -H "Content-Type: application/json" \
  -d '{"provider":"anthropic","model_id":"claude-sonnet-4-6","sprite_id":"spr_atlas"}'
```

`/switch_model` 立即写入新的主线 Provider/模型，并中断正在执行的主线调用：被打断的回合会用新模型重试，
跟随主线的摘要调用也会改在新模型上重试；独立配置的摘要与视觉调用不受影响。因此旧 Provider 卡住的请求
不会继续拖住 Agent。重复提交同一个目标也算一次显式切换，可作为解卡手段。带 `sprite_id` 时只切换该精灵，
支持裸 `spr_...` 或 `sprite:spr_...`，`provider: ""` 让它重新继承主线。

管理员配置了通信令牌时，未认证的 `/status` 返回 `status`、`is_running`、`is_sleeping`、
`setup_mode`、`communication_token_configured` 和 `authenticated`；不包含 Provider、模型
配置、用量与内部故障状态 `error_state`。未配置通信令牌或携带有效 Bearer 时返回完整快照（包含
当前脱敏故障恢复状态 `error_state`，无故障时为 `null`）。字段会随可用模块增加，容忍未知字段的
客户端在不同版本间保持兼容。需要稳定审计的集成通常保存原始响应和 Coworker 版本。

## SSE 与 WebSocket

- WebSocket：`ws://127.0.0.1:8000/ws/{participant_id}`，双向文本消息。
- SSE：`GET /sse/{participant_id}`，只负责出站；入站仍用相同 ID 调用 `POST /messages`。
- 同一 `participant_id` 同时只允许一个 SSE 或 WebSocket 长连接，后来的连接会被拒绝。
- SSE 每 15 秒发送注释心跳；缓冲响应的代理会延迟事件送达。
- 显式设置 `API__COMMUNICATION_TOKEN` 后，`/ws/{participant_id}` 和 `/sse/{participant_id}`
  的所有连接都要求 Bearer；未显式设置时仅 `coworker-desktop:*` 与 Relay 内层请求要求。
- `coworker-desktop:*` ID 必须携带通信 Bearer。网页聊天通过带 Authorization 的 fetch 流
  消费通用 SSE，不再依赖无法设置 Header 的原生 `EventSource`。
- 运行日志流 `GET /logs/stream` 在显式设置通信令牌后也要求 Bearer；身份页使用带
  Authorization 的 fetch 流消费该接口。

出站事件包含正文，并可能包含结构化 `extra`，例如 Bubble 接管状态。接管状态由
`extra.bubble` 承载，本地化提示文字不是稳定接口。精灵接手通知仍由 `extra.sprite`
（`{ id, name, role, kind: "handoff", phase }`）承载；精灵直聊回复不带署名前缀，其
`conversation_id` 为 `sprite:<id>`，说话者身份由顶层 `actor` / `actor_name` 给出。

## 错误与重试

FastAPI 错误通常为：

```json
{"detail":"错误说明"}
```

| 状态 | 处理 |
|---|---|
| `400/422` | 由请求、模型或协议字段引起，原样重试返回同样错误 |
| `401/403` | 对应令牌、认证范围或信道访问列表的问题；完整 Authorization 值是凭据，进入日志即泄露 |
| `404` | 资源不存在，或版本、功能未启用 |
| `409` | 当前已有任务或连接；状态可通过 `GET /status` 查询 |
| `503` | Agent、Channel 或令牌尚未就绪；通常以退避间隔重试直到就绪 |

普通 `/messages` 没有通用幂等键。只有 Desktop 协议使用 `message_id` 做有界去重；重试会在
自定义集成中重复产生有副作用的用户消息。

## 管理与发布接口

`/api/admin/*` 和 `/api/desktop-updates/*` 会修改配置、恢复状态或发布制品，并按同版本官方
管理端的契约设计。常规操作的入口是 Web 界面；相关背景见
[Web 管理后台](../guides/README.md) 和[数据与信任边界](../architecture/data-boundaries.md)。

管理端「思维 / Bubbles」面板通过 `GET /api/admin/bubbles/events` 消费实时泡泡事件流。该
SSE 接口和其余 `/api/admin/*` 一样要求 `Authorization: Bearer <ADMIN__TOKEN>`，可选
`scope=bubbles|subconscious|all`（默认 `all`）与 `bubble_id=<id>` 过滤。连接建立后先收到
`event: snapshot` 和当前活跃（`running`/`waiting`）泡泡数组，随后每次生命周期变化以
`event: bubble` 推送 `spawned`、`activity`、`checkpoint`、`waiting`、`resumed` 及终态
`done`/`timeout`/`error`/`cancelled`/`interrupted`；`bubble` 字段是完整快照，包含状态、
活动、累计 `token_usage`、`parent_id`/`root_id`/`depth` 与 `workspace_mode` 等。空闲期间
服务端每 15 秒发送 `: keepalive` 注释，客户端断开或请求中止时立即退订。

### 统一触发器接口

统一触发器复用原有 `/api/admin/alarms` 路径。以下接口都要求 `Authorization: Bearer <ADMIN__TOKEN>`，并接受 `?sprite=<sprite_id>` 切换主线或精灵；给归档精灵执行写操作返回 `409` 与 `api.admin.sprite_archived`。

| 方法与路径 | 用途 |
|---|---|
| `GET /api/admin/alarms?status=&kind=` | 返回 `{ alarms: TriggerRecord[], archived }`。`status` 为 `active`、`paused` 或 `all`（省略时只返回活跃状态），`kind` 为十种触发器之一；非法值返回 `422`。每条记录包含 v2 的 `trigger`/`policy`/`state` 以及兼容投影 `trigger_at`/`fire_at`/`repeat_seconds`/`fired`。`http_poll` 的敏感请求头在响应中脱敏。 |
| `POST /api/admin/alarms` | 兼容旧 body `{ message, trigger_at, repeat_seconds }` 与 v2 body `{ message, trigger, policy?, tags?, alarm_id? }`。创建 `webhook` 时额外一次性返回 `webhook_token` 与相对路径 `webhook_url`（`/api/triggers/webhook/{token}`）；记录本身只保留摘要和前缀。字段错误或来源被 `TRIGGER__ENABLE_*` 关闭时返回 `422`。 |
| `PATCH /api/admin/alarms/:id` | 支持 `{ status: "paused" \| "active" }` 暂停/恢复，或修改 `message`、`policy`、`tags`。未知 id 返回 `404`，非法 body 返回 `422`。 |
| `POST /api/admin/alarms/:id/test` | 手动演练一次投递；成功返回 `{ id, tested: true, alarm }`，未知 id 返回 `404`。 |
| `DELETE /api/admin/alarms/:id` | 取消并删除记录，返回 `{ deleted: true, cancelled: true }`；未知 id 返回 `404`。 |

`POST /api/triggers/webhook/:token` 与 `POST /api/triggers/webhook`（使用 `X-Coworker-Trigger-Token` 头）接收外部回调。它们**只**校验 256-bit 触发器 Token，独立于 `API__COMMUNICATION_TOKEN` 与管理员令牌；`TRIGGER__ENABLE_WEBHOOK=false` 时与不存在路由一样返回 `404`。

- `202` `{ "accepted": true, "trigger_id": "alarm_..." }`：回调通过并已投递一次触发；
- `200` `{ "accepted": false, "filtered": true }`：Token 有效，但请求体未命中 `payload_pattern`；
- `404`：Token 未知、触发器已暂停/取消，或所属精灵已归档；
- `413`：请求体超过 `TRIGGER__WEBHOOK_MAX_BODY_BYTES`；
- `429`：该 Token 的令牌桶限流已耗尽。

示例：

```bash
curl -X POST http://127.0.0.1:8000/api/triggers/webhook \
  -H "X-Coworker-Trigger-Token: whk_..." \
  -H "Content-Type: application/json" \
  -d '{"event":"push"}'
```

返回的 `webhook_url` 是相对路径；调用方需要加上实际可达的 `API__PUBLIC_URL` 或反向代理 origin。Token 只在创建响应中出现一次，之后列表只显示 `token_preview`。

### 精灵（Sprite）管理接口

以下接口与其余 `/api/admin/*` 一样要求 `Authorization: Bearer <ADMIN__TOKEN>`。`:sprite_id`
必须匹配 `[a-z0-9][a-z0-9_-]{0,47}`，`:bubble_id` 必须是管理端泡泡 ID；格式非法返回 `400`，
未知资源返回 `404`，归档态发消息、重复归档、重复唤醒等状态冲突返回 `409`。创建、升格、
归档、唤醒、授权与直聊发送都会写入管理员审计日志。

| 方法与路径 | 用途 |
|---|---|
| `GET /api/admin/sprites` | 列出全部精灵的 `manifest` 与运行态摘要 |
| `POST /api/admin/sprites` | 直接创建精灵 |
| `POST /api/admin/bubbles/:bubble_id/promote` | 从管理端把指定泡泡升格为精灵 |
| `GET /api/admin/sprites/:sprite_id` | 单个精灵的完整详情 |
| `PATCH /api/admin/sprites/:sprite_id` | 修改名字、名字寓意、职责、`system_prompt_overlay`、`prompt_template`（传空串回到默认布局），以及 `provider` / `model` / `thinking_effort`（空串或 `null` 表示继承主线） |
| `GET /api/admin/sprites/:sprite_id/system-prompt` | 精灵的提示词模板、渲染结果与分段预览（含 `variables`、`mandatory_variables`、`custom`；归档态同样返回 `section_previews` 与 `rendered`） |
| `PUT /api/admin/sprites/:sprite_id/system-prompt` | 以 `{ "template": "..." }` 替换提示词模板，空串为默认布局 |
| `GET /api/admin/sprites/:sprite_id/identity` | 名字、职责、`system_prompt_overlay` 及兼容身份字段 |
| `PUT /api/admin/sprites/:sprite_id/identity` | 修改名字、职责、`system_prompt_overlay` 等身份字段并立即刷新提示词 |
| `POST /api/admin/sprites/:sprite_id/archive` | 归档精灵并释放运行态 |
| `POST /api/admin/sprites/:sprite_id/unarchive` | 唤醒已归档精灵 |
| `POST /api/admin/sprites/:sprite_id/resume` | 唤醒被动休眠中的精灵继续走一轮：这一轮以一次心跳（heartbeat）开场，与主线的空闲信号相同，不投递聊天消息；已归档或未加载时返回 `409` |
| `POST /api/admin/sprites/:sprite_id/authorize` | 授予或撤销外部通信白名单 |
| `POST /api/admin/sprites/:sprite_id/transfer` | 把一个参与者会话交给精灵直接处理，body 为 `{ participant_id, conversation_id?, handover_note? }`；会话正由泡泡处理或已属于别的精灵时返回 `409` |
| `POST /api/admin/sprites/:sprite_id/release` | 把会话收回主线，body 为 `{ participant_id, conversation_id? }` |
| `GET /api/admin/sprites/:sprite_id/logs` | 查询该精灵近期交互日志 |

列表项和创建、修改、归档、唤醒、授权响应使用同一 `sprite` 结构：

被拒绝的创建或修改（名字与现有精灵或主线重名、名字是地址或保留字、提示词模板缺少必含变量等）返回 `detail` 之外还带稳定的 `code`（如 `sprite.name_taken`、`sprite.name_is_host`、`sprite.name_reserved`、`sprite.prompt_template_invalid`、`sprite.transfer_bubble_owns`、`sprite.transfer_other_sprite`、`sprite.transfer_forbidden_address`）与 `params`，便于客户端按界面语言自行本地化；重名、同名主线与会话归属冲突返回 `409`，其余 `400`。

```json
{
  "sprite": {
    "manifest": {
      "id": "spr_atlas",
      "name": "Atlas",
      "role": "维护项目长期资料",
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

`runtime.status` 为 `active`、`sleeping` 或 `archived`；`current_provider`/`current_model`
在精灵未覆盖模型时显示运行中继承的值。为便于调用方直接读取，运行态摘要字段也会镜像到
`sprite` 顶层（例如 `sprite.active_bubbles` 与 `sprite.runtime.active_bubbles` 相同）。
`POST /sprites` 接受 `name`、`role`、
`system_prompt_overlay`、`sprite_id`、`provider`、`model`、`thinking_effort`、`palaces`、
`workspace_path` 与 `authorized_participants`，成功返回 `201`。`POST /bubbles/:bubble_id/promote`
接受 `name`、`role`、`system_prompt_overlay`、`sprite_id`、`provider`、`model`、
`thinking_effort`、`palaces`、`workspace_path`、`transfer_participant` 与
`transfer_workspace`，返回 `{ "sprite": { ... }, "bubble": { ... } }`，其中泡泡状态已变为
`promoted` 并带上 `promoted_sprite_id`。

`GET /sprites/:sprite_id` 返回：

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

`GET /sprites/:sprite_id/logs?limit=100` 返回
`{ "entries": [...] }`，结构与管理端交互日志预览一致。`/api/admin/overview` 的 `counts`
在不改变既有字段的前提下新增 `active_sprites`，表示未归档的精灵数量。精灵接口的错误响应带稳定的
`code` 与 `params`（如 `sprite.name_taken`），`detail` 跟随服务进程语言，管理端按 `code` 自行本地化。

运行中心与记忆中心的主线管理端点（`/api/admin/tasks*`、`/api/admin/alarms*`、
`/api/admin/interactions*`、`/api/admin/memory/*`、`/api/admin/memories*`、`/api/admin/bubbles*`、
`/api/admin/subconscious*`）均支持可选查询参数 `?sprite=<sprite_id>`：传入后直接读写该精灵自己的
任务板、触发器、交互日志、短期/长期记忆与泡泡（含 SSE）；已归档精灵保留只读查询，写操作返回 `409`
与错误码 `api.admin.sprite_archived`。

`GET /api/admin/channel-traffic` 新增可选筛选参数 `?actor=`（支持 `main`、`sprite`、`sprite:<id>`、
`bubble`、`bubble:<id>`），每条记录增加可选字段 `actor` 与 `actor_name`，标明出站发送方或入站接收方。

#### 精灵模型接口

管理端「模型设置」页在 `?sprite=<id>` 下读取和修改精灵模型；不传 `sprite` 时行为与主线模型接口完全一致。

| 方法与路径 | 用途 |
|---|---|
| `GET /api/admin/model?sprite=<id>` | 返回 `subject: "sprite:<id>"`、`sprite: { id, name, status }`、`active: { provider, model }`、`configured: { provider, model, thinking_effort }`、`inherits_model`、`inherits_thinking_effort`、`thinking_effort`、`host_active`、`host_thinking_effort` 与 `providers` |
| `POST /api/admin/model/switch?sprite=<id>` | body 为 `{ provider, model_id }`；`provider: ""` 恢复继承主线，返回更新后的视图与 `active_changed` |
| `PATCH /api/admin/model?sprite=<id>` | body 为 `{ thinking_effort }`；空串或 `null` 表示继承主线，返回更新后的视图 |

这两类精灵模型变更分别写入管理员审计 `sprite.model.switch` 与 `sprite.model.update`；未知精灵返回
`404`，未注册 Provider 返回 `400`。相同字段也可通过 `PATCH /api/admin/sprites/:sprite_id` 提交。

[← 返回项目首页](../../README.md)
