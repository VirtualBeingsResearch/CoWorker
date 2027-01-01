# 核心概念与能力

中文 · [English](concepts.en.md)

[← 返回架构与核心概念](README.md)

## 当前能力

- **多 LLM Provider**：支持 Anthropic、OpenAI、DeepSeek、Qwen、Zhipu、MiniMax、OpenCode Go，以及可声明能力的通用 OpenAI 兼容 Provider，可通过 API 或工具热切换模型；可经 `providers.json` 配置同一类型的多个命名实例（如多个智谱 Key），每个实例可带各自的默认模型。主线/摘要/视觉调用均可独立设置思考强度。
- **分层记忆**：短期上下文自动压缩，长期记忆由 **mem0** 管理（底层 ChromaDB + 本地 SentenceTransformer）；原始对话入库时由 mem0 提炼并语义合并，显式写入的已提炼记忆直接保存并精确去重，避免再次调用 LLM；收到新消息时系统自动检索相关记忆以 `[自动回忆]` 形式注入上下文，已回忆/已写入的记忆在同一会话内不重复注入（持久化去重，重启后同样有效）；短期记忆在重启后自动恢复。
- **多人对话隔离**：每个 `participant_id` 拥有独立对话线程，避免不同用户的上下文互相污染。
- **内置交互入口**：文件 inbox/outbox、REST API、SSE/WebSocket 实时通信；外部 Channel 再接入 WeCom、微信 Claw、Telegram 与 Desktop。
- **工具系统**：文件读写、代码执行、网页搜索、浏览器自动化、记忆读写、技能读取、任务板、模型切换等。
- **视觉分析**：配置 `LLM__VISION_PROVIDER/MODEL` 后，纯文本模型（如 DeepSeek）可调用 `visual_analyze`，委托视觉模型理解图片或视频；视频以 Base64 原生输入发送，仅支持声明了视频能力的视觉模型，编码后达到 10 MiB 时会先尝试用 FFmpeg 压缩。
- **泡泡思考**（可选）：设置 `AGENT__BUBBLE_THINKING=true` 后，模型可从当前上下文分叉出独立的并行子任务并发执行并自动合并结论，支持双向通信、记忆宫殿挂载、`participant_id`/`conversation_id` 透明接管与多会话并发提示。泡泡具备缓存感知的工具可见性与边界隔离（`full` 模式复用前缀缓存、`fresh`/`participant` 模式隐藏被禁工具、退出时自动关闭所属浏览器会话）、内部短期记忆自动压缩与超长工具输出折叠、版本化快照持久化与跨重启通用 `resume`、`bubble_wait`/`bubble_wait_input` 编排与多维预算（`timeout_seconds`/`thinking_effort`/`max_input_tokens`）、`artifacts`/`output_schema` 结构化交付、`bubble_inspect` 分页下钻、`concurrencySafe` 同轮只读并发、`worktree`/`tempdir` 工作区隔离、有界嵌套树（`depth <= 2` 与级联取消）以及管理端 `/api/admin/bubbles/events` 实时 SSE 事件流。详见[泡泡与精灵运行机制](bubbles-and-sprites.md)。
- **潜意识思考**（可选）：设置 `AGENT__SUBCONSCIOUS_THINKING=true` 后，系统自动在后台触发多类反省——**自我审计**、**经验总结**（仅在短期记忆压缩前提炼经验写入长期记忆）、自由发散、技能库审视、宫殿园丁等。各模式的周期触发和压缩前触发节奏都写在 `.coworker/subconscious/*/MODE.md`；内置模式让 `summarize` 在每次压缩前处理即将离开的切片，让 `audit` 在每次压缩前审视完整主线，让 `introspect` 每 3 次压缩运行一次；`explore` 每 6 小时最多向主线发送一份三点摘要。`meta` 和 `garden` 的时机不变。环境变量只保留总开关、压缩前总结开关和通用 `max_cycles` 上限。整个过程默认静默运行。
- **技能系统**：从 `.coworker/skills` 加载 `SKILL.md` 风格的自然语言操作指南。
- **记忆宫殿（Memory Block Tree）**：从 `.coworker/palaces` 加载 `PALACE.md` 领域包。每个宫殿是一个领域的「组合层」——一张薄薄的领域速记卡，加上指向 skill（程序）和长期记忆（事实）的指针。系统提示中只常驻薄注册表（名字 + 何时挂载），完整宫殿在执行任务的「泡泡」里按需注入：关键 skill 强加载、相关 skill 列名待按需加载、按 `memory_tags` 召回相关长期记忆。泡泡成功收尾时，其结论会按宫殿标签自动写回长期记忆，使宫殿随任务执行持续「生长」。
- **身份系统**：从 `data/identity` 加载名字和人格；首次启动时可以处于未命名的新生状态。
- **精灵（Sprite）持久化搭档**：主线或人类照看者可通过 `sprite(action='promote')` 把泡泡升格为精灵，或通过 `sprite(action='create')` 直接创建。每个精灵拥有独立目录、身份、模型、短期与长期记忆域、任务板、统一触发器、日志和泡泡，默认事件驱动休眠，空闲时不产生模型调用；管理端提供列表、直聊、归档/唤醒、外部通信授权、记忆/任务/触发器/日志查看与泡泡升格入口。

## 运行时 i18n 与 Prompt 国际化

Coworker 使用实例级 locale 渲染模型可见的自有框架文案。首发支持 `zh-CN` 与 `en`，
默认 `zh-CN`；locale 存在异步安全的上下文中，`SystemPromptBuilder` 创建时固定 locale，
运行中的临时 locale context 不会切换已有系统提示词或缓存。后台模型任务在创建时继承并
固定当前 locale。星期名、消息来源标签、IP 定位请求语言和浏览器默认 locale 也由它驱动；
时区与 ISO 日期格式不变。

内置文案位于 `packages/i18n/catalogs/<locale>/`，按领域拆分为 TOML，使用语义 key
与 `{{variable}}` 占位符。启动和测试会严格验证各语言 key、非空值和占位符集合一致；
未知 locale 或不完整内置 catalog 直接报错，不会把缺失 key 传给模型。工具名、参数名、
枚举值、ID、标签、实际数据和第三方异常原文保持不变。

用户维护的 Markdown 资产可以提供本地化 companion，加载顺序为「精确 locale → 基础语言
→ 原文件」：

- `SKILL.en.md` 只覆盖 `description` 和正文；
- `PALACE.en.md` 只覆盖 `when_to_attach` 和正文；
- `MODE.en.md` 只覆盖 `goal`、`purpose`、`retire_after` 和正文；
- 模型自己维护的 Identity prose 与 `data/thinking.md` 始终读取原文件，不查找 companion。

姓名、稳定 ID、标签、调度参数和其他运行配置始终来自原文件。companion 缺失时静默回退；
格式或占位符不匹配时记录加载警告并回退，原资产仍然可用。系统不会迁移或翻译已有快照、
记忆、任务、触发器、日志或用户资产。重启检测到 locale 变化时会注入一条语言切换系统通知；
新的 Coworker 自有 API 错误、响应说明，以及纳入 catalog 的运维警告与通知使用新 locale。mem0 只接收本地化的
Coworker 包装和要求保留源语言的 custom instructions；mem0、模型 Provider 等第三方库内部
prompt 不复制、不 monkey-patch。

## 主要工具

启动时默认注册（其中 Web / 浏览器 / 代码工具由默认启用的内置插件托管，可在「插件管理」按需热启停）：

- 文件工具：`read_file`、`write_file`、`list_directory`、`find_files`、`grep_files`
- Web 工具：`search_web`（DDGS、博查、智谱、智谱套餐、千帆、DeepSeek、LinkAI、AnySearch、Serply、Tavily、SearXNG、Keenable，可在管理端切换）、`fetch_url`（单次调用最多占用主线 1 秒；未返回时转入后台继续，完成后以异步消息回到主线，不重复发起同一请求；泡泡没有可投递的收件箱，两个工具在泡泡里都会等到结果再返回）
- 浏览器工具：`browser_open`、`browser_screenshot`、`browser_action`、`browser_get_content`、`browser_close`、`browser_list_sessions`（会话属于打开它的线程：泡泡不能操作主线或其他泡泡的会话，`browser_list_sessions` 只列出自己的）
- 代码工具：`execute_code`、`get_code_result`、`kill_code_job`（`execute_code` 默认最多等 2 秒；`block=true` 仅泡泡上下文生效，主线传入会被忽略。`get_code_result` 只返回当前状态，不负责等待；需要等待时先调用 `sleep(state="waiting")` 再重试。Windows 上 shell 任务在 PowerShell 中执行，装有 PowerShell 7 时优先使用，否则使用 Windows PowerShell 5.1（不支持 `&&` 和 `||`）；PowerShell 以 UTF-8 输出，需要 `cmd` 语法时可以用 `cmd /c`。Python 任务以 UTF-8 模式启动，中文输出不会乱码；按系统代码页（如 GBK）保存的批处理文件会因此被读错，需要转存为 UTF-8）
- 程序化编排工具：`tool_script`（由默认启用的 `builtin:tool-script` 插件提供，在 JS 或 Python 子进程里批量调用其他工具，支持循环、依赖编排、`Promise.all`/`tools.parallel` 并发扇出，以及先过滤、聚合中间大结果再返回结论；支持作用域内的代码作业、客户端派发、通信、泡泡编排和通过 `tools.emit(reply, [0])` 显式选择的结构化图片结果。每次调用默认可转交 8 个块、8 MiB UTF-8 JSON，管理员可调整预算；仅禁止自身递归和运行生命周期控制。所有作用域默认读写共用 200 次调用、并发 6、默认 60 秒且最长 300 秒；管理员插件设置对下一次调用生效，`maxCalls=0` 表示不限调用次数。子调用失败默认抛出并中止脚本，设置 `on_error='return'` 可改为返回 `{ok:false,is_error:true}` 并继续执行；`tools.require` 始终在失败时抛出。配额、禁用和未知工具拒绝会以 `blocked=` 计入摘要并列入 `[script_errors]`。返回主体超过 `output_limit` 时，完整输出按流拆分写入工作区 `.coworker/tool_script/` 下的时间戳短目录（`YYMMDD-HHMMSS-<6位hex>/`，含 `meta.json` 及按需生成的 `result.json`/`result.txt`、`stdout.log`、`stderr.log`、`error.txt`，按数量和时长尽力自动清理，默认保留最近 50 份、7 天），截断提示中给出目录路径、各文件行数/字符数与 JSON 结构轮廓；全局 `find_files`/`grep_files` 默认跳过 `.coworker/tool_script`（显式指定路径时仍可检索），只有一整行的超长文件可用 `read_file` 的 `char_offset`/`char_limit` 分页。脚本的 stdout/stderr 使用独立的 fd 1/fd 2，工具协议走 fd 3，因此直接写 fd 1 或继承 stdout 的子进程不会破坏协议。主线上的超长批处理建议派泡泡执行）
- 记忆工具：`query_memory`（综合搜索：query 检索长期记忆；start/end 回忆或过滤时间窗；query 可与 start/end 同用；`file` 后端无搜索接口时返回可读目录与 Markdown 格式说明）、`manage_memory`、`clear_short_term_memory`（手动全量压缩 primary，不删除记忆）、`manage_pinned_context`
- 系统工具：`sleep`（必填 `state` 区分 `idle` 空闲待命与 `waiting` 等待异步工具/回复间隙，统一接入注意力门控与 append-only 托盘增量更新）、`breathe`、`switch_model`、`get_context`、`restart_self`
- 触发器工具：`set_alarm`、`list_alarms`、`cancel_alarm`（统一触发器；`list_alarms` 可按 `status` 与 `kind` 过滤，`cancel_alarm` 的 `action` 支持 `cancel`、`pause` 与 `resume`）
- 通信工具：`communicate`、`list_connections`
- 人物工具（可选子机制，`MEMORY__PERSONA_ENABLED=false` 关闭）：`persona`（`bind` 把通信地址绑定到已知或新建人物并记地址备注、`note` 记录人物级个性化备注、`card` 读渲染的画像框架、`merge` 合并重复人物）
- 技能与任务：`get_skill`、`task_create`、`task_get`、`task_list`、`task_update`
- 泡泡工具（`AGENT__BUBBLE_THINKING=true` 时注册）：`bubble_spawn`、`bubble_wait`、`bubble_wait_input`、`bubble_inspect`、`bubble_check`、`bubble_cancel`、`bubble_control`、`bubble_done`；主线与泡泡之间的消息统一走 `communicate`（地址 `bubble:<id>`）
- 精灵工具（仅主线可用）：一个 `sprite` 工具，`action` 取 `list` / `create` / `promote` / `update` / `archive` / `unarchive` / `authorize`

`visual_analyze` 默认注册，仅对无视觉能力的主模型可见；有视觉能力的主模型改用 `view_image` 直接查看。配置 `LLM__VISION_PROVIDER` + `LLM__VISION_MODEL` 后可用：

- `visual_analyze`：对图片或视频进行视觉分析与推理，支持本地路径和 HTTP(S) URL；视频要求视觉模型支持原生视频输入，Base64 Data URL 必须小于 10 MiB，超限时尝试用 FFmpeg 压缩

仅对有视觉能力的模型可见：

- `view_image`：主动加载本地路径或 URL 图片直接查看，支持 `full_resolution` 参数
- `browser_view`：对浏览器当前页面截图并直接查看，支持 `full_resolution` 参数

## 统一触发器（Unified Triggers）

原来的“闹钟”已经升级为统一触发器系统。主线与每个精灵各自拥有独立的 `TriggerStore` 与
`TriggerEngine`；一条记录由固化的触发条件（`trigger`）、治理策略（`policy`）和运行态
（`state`）组成，通过同一套策略门控与唤醒链路投递到对应运行时的 inbox。

| `trigger.kind`  | 触发条件                                                                         |
| --------------- | -------------------------------------------------------------------------------- |
| `time`          | 绝对时间；可选 `repeat_seconds` 固定间隔                                         |
| `cron`          | Cron 表达式 + 可选 IANA 时区                                                     |
| `message`       | 入站消息的参与者、会话、来源或文本/正则匹配                                      |
| `no_reply`      | 截止时间前未收到指定参与者回复；期间收到回复自动撤防                             |
| `idle`          | 全局或指定参与者的静默时长                                                       |
| `lifecycle`     | `startup`、任务状态、泡泡终态或代码作业完成                                      |
| `file`          | 工作区路径的创建、修改、删除；可选内容匹配                                       |
| `webhook`       | 带一次性 Token 的外部 HTTP 回调                                                  |
| `http_poll`     | 定时 HTTP 探测，支持 `GET`/`HEAD`/`POST`、请求头、响应提取与 `diff`/`match` 判定 |
| `command_probe` | 受控子进程命令探针，按退出码或标准输出判定                                       |

所有来源共用同一组策略字段：`max_fires`、`expires_at` 与 `on_expire`、`cooldown_seconds`、
`debounce_ms`，以及可选的 `active_window`（`start`/`end`/`timezone`/`days`/`outside_policy`）。
高权限来源默认开启，可用 `TRIGGER__ENABLE_WEBHOOK`、`TRIGGER__ENABLE_HTTP_POLL` 与
`TRIGGER__ENABLE_COMMAND_PROBE` 关闭；`TRIGGER__*` 还限制单运行时活跃触发器数量、最小轮询
间隔、探针超时与连续失败熔断、上下文截断长度和请求体上限。Webhook Token 只在创建时返回一次，
磁盘仅保存 `sha256` 摘要；`http_poll` 的 `${ENV_VAR}` 请求头在读取和日志中保持占位符原样，
静态敏感值显示为 `***`；`file` 触发器只能观察所属工作区，并拒绝 `alarms.json`、运行日志等
自身高频写入路径。

主线记录持久化在 `data/memory/alarms.json`，精灵记录在 `data/sprites/<id>/alarms.json`。文件
格式为 v2 `{ "schema_version": 2, "triggers": [...] }`；启动时会无损水合旧版顶层数组，并把每条
旧记录视为 `trigger.kind = "time"`。每次实际启动时，主线和所有精灵（包括已归档精灵）的文件都会在
任何存储打开前自动迁移为 v2；无法解析的文件会隔离为 `alarms.json.corrupt.<timestamp>` 而不是被
覆盖，原始数据不会静默丢失。旧字段 `trigger_at`、`fire_at`、`repeat_seconds` 与 `fired`
仍作为只读投影保留，因此旧客户端和旧测试不需要同时升级。重启时，过期的时间触发器会补发并标注
迟到时长；Cron 跳过停机期间错过的 tick；`no_reply` 继续等到截止时间；消息、空闲、文件与
Webhook 监听自动重挂；探针恢复持久化的基线，避免重启造成误报。

模型仍使用既有的三个工具名：`set_alarm` 接受旧的 `trigger_at`/`repeat_seconds` 快捷参数，也
接受 `trigger`、`policy` 与 `tags`；`list_alarms` 支持 `status`（`active`/`paused`/`all`）与
`kind` 过滤；`cancel_alarm` 新增 `action: "cancel" | "pause" | "resume"`，默认仍为取消。管理端
`/api/admin/alarms` 提供同样的列表、创建、暂停/恢复、手动测试与删除能力，并支持 `?sprite=<id>`
切换主线或精灵。

## 目录结构

```text
coworker/
├── .coworker/skills/          # 技能知识库
├── .coworker/palaces/         # 记忆宫殿（领域速记卡）
├── examples/                  # API 与 WebSocket 示例
├── scripts/                   # TypeScript 维护与发布脚本
├── pnpm-workspace.yaml        # pnpm workspace 定义：packages/*、plugins/* 与 apps/*
├── packages/
│   ├── plugin-sdk/            # 零依赖、运行时无关的插件 SDK 契约（@coworker/plugin-sdk，API v2）
│   ├── plugin-host/           # Cordis 4 同构运行时适配（./node 与 ./browser）、生命周期、扩展点与事件总线
│   ├── server-contracts/      # Server 跨包契约（路由、宿主环境路径、状态、网络候选、诊断令牌）
│   ├── contracts/             # 共享类型与 Zod schema
│   ├── i18n/                  # TOML catalog（en / zh-CN）与翻译工具
│   ├── logging/               # 共享日志工具（@coworker/logging）
│   ├── memory/                # 短期记忆、文件/Chroma 长期记忆后端、SQLite 与索引
│   ├── core/                  # Agent 主循环、多 Provider LLM、工具作用域、身份与潜意识
│   ├── migrate/               # 历史持久化迁移工具
│   ├── channels/              # 信道共享层（shared/* 状态与访问策略、desktop/*）
│   ├── conformance/           # TypeScript 一致性测试夹具
│   └── server/                # Hono HTTP/WS API、管理后端路由、SPA 静态产物与 CLI
├── plugins/                   # 业务插件（builtin:*，四层插件架构第四层）
│   ├── channel-weixin/        # 微信 Claw 信道插件
│   ├── channel-telegram/      # Telegram 信道插件
│   ├── channel-wecom/         # 企业微信信道插件
│   ├── channel-openai-compat/ # OpenAI 兼容 /v1 端点与 call_client_tool
│   ├── im/                    # IM 协议、房间与 Attention 桥接
│   ├── net-relay/             # 出站 E2EE Relay 客户端
│   ├── net-tunnel/            # Cloudflare Tunnel 监管
│   ├── net-tailscale/         # Tailscale 端点发现
│   └── tool-*/                # 浏览器、代码执行与联网搜索工具插件
├── apps/
│   ├── web/                   # Web 管理端源码，pnpm workspace 项目 @coworker/web（构建至 packages/server/public/）
│   └── coworker-relay/        # Relay（Go）
└── data/                      # 运行时数据，启动后自动创建或写入
    ├── inbox/                 # 文件消息输入
    ├── outbox/                # 文件消息输出
    ├── memory/                # long_term Markdown / entities 实体卡片 / ChromaDB 持久化 + short_term_snapshot.json + persons.json
    ├── identity/              # name.txt、personality.md 等
    ├── logs/                  # 日志和 interactions*.jsonl 分片
    ├── sprites/               # 精灵独立目录：manifest、身份、记忆、任务、触发器、直聊与泡泡日志
    └── tasks.json               # 任务工具使用的文件
```

## 精灵（Sprite）持久化搭档

精灵不是新的模型供应商，也不是主线的副本，而是主线在长期协作中培养出的持久化搭档。它和
Bubble 的区别在于：Bubble 通常服务于一次并行任务，结束后成为历史；精灵拥有独立目录、身份
和跨任务的记忆，可以在多次唤醒之间持续成长。

### 诞生路径与能力边界

- **从泡泡升格**（`sprite(action='promote')`，或管理端 `POST /api/admin/bubbles/:bubble_id/promote`）：
  继承泡泡的上下文与成果作为初始短期记忆，可合并泡泡已挂载的宫殿，并接管其独立工作区。
  原泡泡标记为 `promoted` 并关联 `sprite_id`。
- **直接创建**（`sprite(action='create')`，或管理端 `POST /api/admin/sprites`）：跳过试用期，直接指定
  名字、职责、专属提示词层、模型、宫殿、工作区和外部通信白名单。
- 只有主线与人类照看者可以创建、升格、归档、唤醒或授权精灵。精灵禁止创建二级精灵，也
  禁止使用 `restart_self`、宿主控制通道（如 `openai:control`、`weixin:control`）和全局
  管理员配置；活跃精灵数量受 `AGENT__MAX_ACTIVE_SPRITES` 约束。

### 独立目录与记忆分域

```text
data/sprites/<sprite_id>/
├── manifest.json              # 身份、状态、模型、授权、工作区与升格来源
├── identity/                  # 精灵专属名字与人格片段
├── thinking.md                # 精灵自己维护的思维框架
├── short_term_snapshot.json   # 独立短期记忆、固定项与记忆树
├── tasks.json                 # 独立任务板
├── alarms.json                # 独立统一触发器（v2，兼容旧数组）
├── web_chat_participants.json # 记住的前台直聊参与者，重启后仍可回复
└── logs/                      # 交互日志与精灵派生的泡泡
```

短期记忆、记忆树、任务、触发器、日志与 `thinking.md` 完全独立，重启后从各自目录恢复，不与
主线互相覆盖。长期记忆共享底层 `MemoryEngine`，但每条记忆带 `owner` 命名空间：主线为
`main`，精灵为 `sprite:<sprite_id>`，跨搭档事实可写入 `shared`。精灵自动回忆默认读取自己
的域，以及认领宫殿对应的共享标签；主线仍可按需检索精灵的记忆域，以保持透明协同。`file`
后端把这些命名空间映射为 `long_term/main/`、`long_term/shared/`、`long_term/sprite_<id>/`
等独立目录，并禁用搜索型自动回忆，精灵视图只会拿到自己的目录与 `shared`。Skills 与
Palaces 共享 `.coworker/skills` 与 `.coworker/palaces` 基座。

### 默认事件驱动与零空转

精灵默认不接收主线的 `<tick>`，也不启用周期性的 `explore`、`meta` 等自由发散潜意识模式。
它只在以下事件发生时被唤醒：收到主线、同伴精灵、已授权外部对象或人类照看者的消息，
自己的触发器命中，或者自己的任务板发生变化。事务处理完毕后精灵调用 `sleep` 回到休眠，
空闲期间不产生模型调用。默认保留
的潜意识能力只有压缩前的 `summarize`，用于在短期记忆压缩前沉淀经验；需要周期反思的单个
精灵可以在管理端显式开启 `enable_periodic_subconscious`。

### 通信、直聊与外部署名

- **内部协作**复用 `communicate`：主线地址为 `main`，每个精灵的规范地址为 `sprite:<id>`。
  主线↔精灵、精灵↔精灵的消息复用现有收发件箱、附件与交互日志，不新增重复通信工具。
- **前台直聊**：Web 控制台使用 `POST /messages` 的 `target: "sprite:<id>"` 直接与
  任意精灵对话。照看者消息会唤醒休眠精灵并投递到它的 inbox；直聊参与者记录在
  `web_chat_participants.json`，重启后仍可回复。这是第一方前台通道，不受外部 IM 白名单限制。
- **外部 IM**：默认处于幕后模式，精灵不能直接对外发声，需经主线转达；只有主线或人类照看者
  显式授予指定 `participant_id` / 会话 / 群聊白名单后，精灵才可直接回复该对象。出站消息强制
  添加精灵身份署名，并在信道支持时附带结构化 `sprite` 元数据，绝不冒充主线本人。
- **永久拒绝**：任何以 `:control` 结尾的宿主控制地址，即使出现在白名单或 manifest 中，也会
  在发送前被拒绝。

### 管理接口与搭档界面

`/api/admin/sprites` 提供精灵列表、创建、详情、归档/唤醒、外部通信授权与近期日志查询；`POST /api/admin/bubbles/:bubble_id/promote` 提供管理端升格入口。所有接口沿用
管理员令牌，非法格式返回 `400`，未知精灵或泡泡返回 `404`，归档态发消息、重复归档等状态冲突
返回 `409`。Web 管理端的「精灵」页面沿用通信录的“目录 + 详情”工作台：左栏是搜索、精灵列表和新建入口，
右侧在概览（授权与接手的会话）、记忆、任务与触发器、泡泡和日志之间切换，身份与提示词在「身份档案」
页按对象切换编辑；Bubbles 面板也为可升格的普通泡泡提供升格表单。

## 记忆系统

短期记忆分为 Agent 自身思考流和按参与者隔离的对话线程。当最近一次完整模型输入达到 `MEMORY__SHORT_TERM_MAX_TOKENS` 预算时，系统按 `MEMORY__COMPRESS_RATIO` 压缩最旧的一段消息——压缩走下文的**多分辨率记忆树**，同时触发 MODE 中到期的压缩前潜意识任务。`summarize` 只接收即将离开原始尾部的切片以提取长期记忆；`audit`、`introspect` 等完整上下文模式接收压缩前的完整主线。该预算是压缩触发点，允许模型输入短暂超过。压缩在独立的后台任务中执行，主循环继续接收和处理新消息；同一时间只跑一次压缩，摘要完成后下一轮 cycle 才渲染新的短期上下文。记忆树按摘要**正文**计体量：Provider 单列思考 token 时从输出中扣除思考 token，避免思考消耗虚高节点预算；不单列思考的 Provider 仍按总输出计。

### 多分辨率记忆树（短期记忆 LOD）

> 注意：这与下文的「记忆宫殿（Memory Block Tree）」是两个不同的东西，只是名字都带 block tree——这里是**短期记忆内部**的时间尺度脊柱，宫殿是领域**组合层**。

借鉴游戏 LOD/mipmap（近处全细节、越远越粗）的思路映射到时间轴：短期记忆压缩不再把最老一段塌缩成**单条**摘要，而是把它提升为一片**树叶**，按时间尺度做**二进制级联合并**（两个同级节点合并成更粗的上一层），形成一座多分辨率脊柱——近期是原始消息（全细节），越久的历史用越来越粗的摘要表示。喂给模型的上下文 = `每个时间尺度各一条带时间标签的摘要 + 原始尾部`，规模 O(log N)，让 Agent 对「上周在做什么 / 这一整天的主线」这类**更大时间尺度**保持把握。合并时优先**从原始日志按时间区间重新摘要**（而非摘要叠摘要），避免逐层退化。

- **时间窗回忆 / 综合搜索**：`query_memory(start=..., end=...)` 优先使用短期记忆树摘要回忆某段历史；没有摘要时回退原始日志并生成摘要。`query_memory(query=...)` 检索长期记忆，默认返回 5 条；`query_memory(query=..., start=..., end=...)` 会在指定时间窗内做语义聚焦搜索。`file` 后端没有搜索接口，此时不返回长期记忆命中，而是返回当前 owner 可读的目录和 Markdown 格式说明（同时提供 start/end 时仍保留时间窗聚焦摘要）。查询内联结果硬限制为 3000 字符，完整冻结结果会写入临时 Markdown，并提供 `read_file` 路径和章节行号供稳定分页、展开。无参数调用会报错，需提供 `query` 或同时提供 `start/end`。
- **手动全量压缩**：`clear_short_term_memory` 会把当前 `primary` 中尚未压缩的实时消息整体压进记忆树，释放上下文空间但不删除记忆；压缩前同样会触发 MODE 中到期的潜意识任务，其中 `summarize` 提炼长期记忆；正在执行工具时会保留末尾 `tool_use` 以维持消息结构。压缩在独立后台任务中执行，工具立即返回，压缩后的上下文从下一轮生效；已有压缩任务在跑时不会重复触发，而是返回稍后再试。压缩成功后系统会向 inbox 推送一条完成通知（压缩条数与耗时），模型在下一轮得知新上下文已生效。
- **历史回溯**（升级迁移）：升级后默认不回溯，记忆树从新压缩开始往后长。要把**已有历史**也建成多尺度树，读取全部 `interactions*.jsonl` 分片、按时间分块逐块摘要成叶子、级联重建脊柱（生成叶子数受 `MEMORY__TREE_BACKFILL_MAX_LEAVES` 封顶）。两种方式：
  - **离线**（进程未运行时）：`node packages/server/dist/cli.js --backfill-tree`（或 `pnpm start -- --backfill-tree`），重建后写回快照退出。
  - **在线**（运行中）：`POST /backfill_tree`（请求体可带 `{"max_leaves": 64}`）。运维触发、对模型零 token 成本；后台异步重建、不阻塞，逐块打进度日志，可用 `GET /backfill_tree` 轮询进度（`{running, done, total}`），完成后记日志并向 inbox 推送系统消息（重复触发返回 409）。安全性由「临时树构建 + 压缩锁内原子替换」保证：全程不碰活树，替换时保留构建期间新压缩的节点。⚠️ 进程运行时跑离线 CLI 会与在线流程争用快照文件。

- **回退**：设 `MEMORY__TREE_ENABLED=false` 即回退到旧的「单条压缩摘要锚点」行为。

**软归档、取代与恢复**：长期记忆记录带有 `status`（`active` / `superseded` / `archived`，缺省视为 `active`）。`delete` 默认是**软归档**：`file` 后端把 Markdown 移入 `<owner>/archive/` 并在 frontmatter 写入状态，Chroma 只更新元数据、不动向量，内存后端直接改状态；`hard: true` 才物理删除。默认的 `search`/`list`/`findByHash` 只看 active 记录，显式传 `include_archived: true`（管理端 `?include_archived=true`）才展示归档记录。`restore` 把归档/被取代记录恢复为 active 并清除 `superseded_by`；写入时的 `supersedes: [旧id]` 会把旧记录标记为被新记录取代。精灵作用域仍受可写命名空间限制，不能归档或取代主线记忆。

**Chroma 过滤下推与精确余弦评分**：Chroma 后端在每条记录上写入 `created_at_ms`、`updated_at_ms`、`status` 以及最多 20 个确定性的 `tag__*` 布尔键（同时保留 `tags` JSON 以便无损回读），并把 `status`、时间窗和标签条件下推为 `where` 子句，只在客户端复核无法下推的字段。集合的 `hnsw:space` 从 `ensureCollection` 响应读取（默认 `l2`）；所有写入和查询向量都归一化为单位向量，距离按真实空间还原为余弦相似度：`cosine` 用 `1-d`，`ip` 用 `1-d`，平方 L2 用 `1-d/2`，并裁剪到 `[0,1]`。修复索引时还会做一次不调用 embedding 模型的无损回填：补齐缺失的标量元数据并原地归一化旧向量，未迁移的旧记录在回填完成前由客户端过滤的兜底查询保证仍可召回。

**时序实体关系图**：`manage_memory` 的 `relations` 字段是标准对象数组，每项为 `{ subject, predicate, object, op }`：`op` 省略时默认为 `add`（新增或确认有效关系），`invalidate` 使匹配的旧关系失效并移入历史。它可在写入或更新记忆时随记忆一并记录；需要单独维护关系时调用 `manage_memory(action='relate', relations=[...])`，可选 `memory_id` 关联来源记忆。字段本身是静态 schema，主线与 `full` 泡泡完全一致，不破坏前缀缓存。`file` 后端把它写成 Obsidian 双向链接：`entities/<owner>/<entity>.md`（默认与 `long_term/` 同级，可用 `FileMemoryStoreOptions.entitiesDirectory` 覆盖），frontmatter 保存 `id`、`name`、`owner`、`aliases`、`updated_at`，正文分 `## Current Relations` 与 `## Historical Relations`，当前关系使用 `[[<objectSlug>|<objectName>]]` 并附 `source:` 指向来源记忆文件的相对路径；写入只触碰本次 subject 卡片，使用 `.tmp` + `renameSync` 原子替换，Node 进程不保留边图。关系有效区间由 `valid_from` / `valid_to` 表示，默认查询只看 active 关系，提供时间窗时按区间重叠匹配。Chroma 后端使用独立的 `graph_edges` 集合（新集合请求 `cosine` 空间），元数据保存 `subject_id` / `object_id`、`valid_from_ms` / `valid_to_ms` 和 `source_memory_id`；查询时先用轻量实体别名字典匹配查询中的实体名（长名优先），再用向量引导的两跳 beam search 扩展（每跳 5 个候选、第二跳最多 3 个新实体），距离按集合空间还原为余弦相似度并去重排序。内存只保留每个 owner 的实体别名字典，不保留边文档或向量。`query_memory` 在有搜索能力的后端会把 `[实体关系]` 证据与最多 3 条由 `source_memory_id` 水合且仍为 active 的记忆一并返回，`[自动回忆]` 则把单跳 active 关系追加到消息尾部，避免推翻前缀缓存。精灵作用域视图只能查询自己与 `shared` 的实体目录和关系图。

**增量去重预筛**：背景园丁在进入模型之前先用 `findDuplicateClusters` 做毫秒级确定性预筛：可搜索后端（Chroma/内存）对最近更新记录做相似度检索并按连通分量聚类，`file` 后端用 CJK/Latin token Jaccard 与共享标签找候选。预筛时钟 `last_global_garden_wall` 随潜意识调度状态持久化；只有确实发现候选簇时才派生一个 `fresh_start` 园丁泡泡，上下文直接列出簇内记录的 id、分类、标签和正文，并要求它合并改写后用软归档或 `supersedes` 停用冗余/矛盾条目，拿不准时保留。没有候选时不会产生任何模型调用。

**Pin 消息**：通过 `manage_pinned_context` 工具，模型可以将重要文本或文件内容"pin"住。Pin 的消息以真实消息形式存在于对话流中；当短期记忆压缩将其压掉后，下一个 cycle 会自动检测到缺失，把它重新 append 到 primary 末尾作为最新输入，起到保留缓存命中和定期强调的作用。文件 pin 在每次重注入时重新读取文件，始终保持最新内容。Pin 状态随快照持久化，重启后自动恢复。

**上下文预算提醒**：记忆脊柱有结构性上限（`MEMORY__TREE_SPINE_CAP_FRACTION`），pin 有 5k/15k 写入闸门，但模型自己维护的 `data/thinking.md` 没有任何上限，也没有反馈告诉它"你正在占用多少窗口"。Coworker 在**每次上下文重建后**（启动首轮、以及每次压缩后的首轮）把**模型自己能改的那部分**——模型 pin + `thinking.md`——算成占 `MEMORY__SHORT_TERM_MAX_TOKENS` 的比例，与 `MEMORY__CONTEXT_BUDGET_WARN_THRESHOLD`（默认 `0.19`，120k 窗口下约 22.8k）比较。这个上限给 pin 留 15k、给 `thinking.md` 留约 7.8k，pin 单靠自己越不过去。脊柱、系统 pin、工具定义不是模型能改的，完全不参与计量。越过上限时，它通过 inbound 系统消息把自写部分的具体数字、可执行动作（优化 pin、精简 thinking.md）以及内部 token 估算函数的位置发给模型；同一段上下文只提示一次。它**只提醒不拦截**：硬约束仍是脊柱的 K 进位和 pin 的 5k/15k 上限。最近一次采样可从 `get_context` 和管理端 `/memory/short-term` 的 `context_budget` 字段读出。

长期记忆后端可通过 `MEMORY__BACKEND` 选择：本机源码默认使用轻量的 **`file`** 后端，位于 `data/memory/long_term/`，按 owner 命名空间分目录（`main/`、`shared/`、`sprite_<id>/`；其他自定义 owner 落入安全的 `user_<safe>/`）。每个记忆是一个 Obsidian 风格的 Markdown 文件，文件名为 `<YYYY-MM-DD>_<category>_<shortId>.md`：以 `---` 包围的 YAML frontmatter 保存 `id`、`user_id`、`category`、`tags`、`hash`、`created_at`、`updated_at` 与 `metadata`，随后是一个空行和未转义的 Markdown 正文；写入使用临时文件加原子重命名。该后端不建立倒排索引，`supportsSearch=false`，`query_memory(query=...)` 会引导模型用 `grep_files`、`find_files`、`read_file` 直接检查可读目录。启动时会把根目录遗留的 Python/TypeScript JSON 记忆（支持 `timestamp`、`created_at`/`updated_at` 与 `coworker` 别名）无损迁移为上述 Markdown：先写新文件并解析校验，再把原 JSON 移入 `_legacy_json_backup/`，因此可重复执行且不会静默丢弃备份。标准容器镜像（`WITH_MEM0=true`）通过 `MEMORY_DEFAULT_BACKEND=mem0` 与内置 Chroma 默认启用 **`mem0`**（持久化到 `MEMORY__DB_PATH`，或指向 `COWORKER_CHROMA_URL`）。本机若需使用离线向量语义检索，需自行安装 Chroma（如 `uv sync --extra chroma` 或独立 Chroma 服务）。`manage_memory(write)` 等显式写入接收的是模型已经提炼好的最终记忆，因此跳过第二次 LLM 抽取，直接保存；显式写入会先检索并跳过正文完全相同的已有记忆。语义近似但正文不同的内容会保留为独立记忆，直到后续记忆整理显式合并。

**自动回忆**：每次收到用户消息，系统会用消息文本语义检索长期记忆，将相关度高于阈值的结果以 `[自动回忆]` 消息注入上下文；对于可搜索后端，还会额外做一次 1 跳的 active-only 关系查询，把紧凑的实体关系块追加在同一条 `[自动回忆]` 的尾部（因此不会改变上下文前缀，前缀缓存保持不变）。`file` 后端没有搜索接口（`supportsSearch=false`），因此跳过自动回忆，改由模型在需要时调用 `query_memory(query=...)` 获取可读长期记忆与实体卡片目录及文件格式说明，再用文件工具检查。已回忆或已通过 `manage_memory(action="write")` 写入的记忆 ID 存储在 `Message.recalled_memory_ids` 中，随快照持久化，同一会话（包括重启后）不会重复注入。

**数据迁移**：首次升级到 mem0 版本前，旧 ChromaDB 数据格式与 mem0 不兼容，需清空旧数据：

```bash
rm -rf data/memory/
# 或在 .env 中修改 MEMORY__DB_PATH=data/memory_v2
```

### 重启状态继承

短期记忆每个 cycle 结束后自动快照到 `data/memory/short_term_snapshot.json`，关闭时再做一次补充保存。下次启动时若快照存在，会自动恢复对话历史，并清理末尾未完成的工具调用残缺链。同时向 Agent 注入一条系统重启通知，告知当前时间及恢复的触发器数量。

Agent 可通过 `restart_self` 工具主动触发安全重启（例如在更新自身代码后）。重启流程：先用 `--check` 模式校验代码环境，通过后保存快照并原地重启进程，新进程启动后短期记忆完整恢复，`restart_self` 的工具调用结果会被替换为真实的重启成功消息（含恢复消息数和触发器数）。

环境变化里区分“当前运行代码版本”（构建印章记录的提交）和“工作区代码版本”（`git HEAD`），只有前者变化才表示新代码已生效；两者不一致时，系统提示词的环境段会给出构建状态说明。

触发器状态按所属运行时持久化到 `data/memory/alarms.json` 与 `data/sprites/<id>/alarms.json`（v2 格式，旧版顶层数组会在启动时自动迁移），重启后自动恢复调度。过期的时间触发器会立即补发，消息中标注迟到时长；循环时间触发器仅补发一次，之后按原间隔继续。Cron 跳过停机期间错过的历史 tick；`no_reply` 在截止时间前未收到回复时补发；消息、空闲、文件与 Webhook 监听自动重新挂载；探针恢复上一次持久化基线，只有真实状态翻转才再次触发。

如需全新启动，删除快照文件即可：

```bash
rm data/memory/short_term_snapshot.json
rm data/memory/alarms.json  # 同时清除触发器状态（可选）
```

## 记忆宫殿（Memory Block Tree）

记忆宫殿用来把「专业任务执行」的领域上下文从「长期运行」的对话流里隔离出去，避免两者互相污染。一个宫殿不是新的存储，而是一个**组合层**：把领域速记卡、关键 skill、相关长期记忆组装成一个可挂载的单元。

宫殿放在 `.coworker/palaces/<name>/PALACE.md`，结构与 skill 类似：

```markdown
---
name: product-bug
when_to_attach: 用户反馈示例产品的缺陷/异常，需要核实并走问题提交流程创建 bug 单
critical_skills: [bug-create] # 派生泡泡时强加载完整 body
related_skills: [issue-tracker, product-config] # 卡片里列名，泡泡按需 get_skill
memory_tags: [product, bug] # 按标签召回相关长期记忆
---

# 领域速记卡（薄，≤ ~800 token）

# 只放 orientation：领域心智模型、易错点、指针、何时反问。

# 操作步骤进 skill，具体事实进 mem0——卡片只让模型知道在干什么、该去哪拿其余的。
```

**工作方式**：

- 系统提示中只常驻 `[PALACES]` 注册表（名字 + `when_to_attach`），保持前缀缓存稳定。
- 主线遇到匹配某宫殿的专项任务时，用 `bubble_spawn(palaces=[...])` 派生泡泡执行（专项执行通常设置 `fresh_start=true`，得到干净的领域上下文），可同时挂多个宫殿。
- 泡泡启动时注入：关键 skill 的完整 body、宫殿速记卡、按 `memory_tags` 过滤召回的长期记忆。
- 泡泡成功收尾时，其结论按宫殿 `memory_tags` 自动写回 mem0（确定性钩子），下次挂同一宫殿时由标签召回自动捞回——宫殿因此随任务执行持续「生长」。
- 潜意识里有个**宫殿园丁**（subconscious `garden` 模式）：巡检某个宫殿的领域记忆，剪除过期/矛盾/冗余、整合补写。更新主频由 `garden/MODE.md` 里的 `use_threshold`、`every_seconds`、`min_interval_seconds` 控制。园丁串行执行、卡片只读（要改卡片只向主线提建议）。

宫殿目录可通过 `AGENT__PALACES_DIR` 配置（默认 `.coworker/palaces`）。

> 注：`.coworker/palaces/` 当前不纳入版本管理（卡片由模型自维护，形态尚在观察期）。仓库不附带示例宫殿，本节示例仅作格式说明。
