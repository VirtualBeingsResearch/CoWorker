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
- **泡泡思考**（可选）：设置 `AGENT__BUBBLE_THINKING=true` 后，模型可主动从当前上下文分叉出独立子任务并发执行，完成后自动合并结论；支持主线与泡泡之间双向通信。创建时绑定 `participant_id`（可同时绑定 `conversation_id`）后，匹配且无歧义的后续通信会直接交给该活跃泡泡处理；泡泡只能直接回复其绑定对象。普通泡泡默认不操作主线闹钟与人物资料，只能在有界嵌套树内等待或取消自己的后代泡泡；未绑定对象时不能调用 `call_client_tool`，已绑定时只能为该对象及其会话派发客户端工具。为复用 Prompt Prefix Cache，从主线分叉的泡泡仍保留主线完整的工具定义，只在运行时拦截这些调用；`fresh_start=true` 的全新泡泡则直接从工具定义中隐藏它们。泡泡结束（完成、超时、出错或取消）时，它在 `BrowserSessionStore` 中打开的浏览器会话会被自动关闭。泡泡拥有独立但继承主线预算的短期记忆：执行中达到 token 水位后会在泡泡内部自动压缩并维护记忆树脊柱，泡泡身份与目标会被锚定并在压缩后回注；单次超长的纯文本工具输出会落盘折叠为带完整路径的头部预览，模型可按需用 `read_file` 分页读取。泡泡内压缩不会触发或修改主线潜意识与主线短期记忆。可用 `AGENT__BUBBLE_HANDOFF_TRANSPARENCY_PARTICIPANT_MATCHES` 通过整串 glob 为指定通信 ID 启用外显提示；在线 WebSocket/SSE 会话默认也会按传输层启用，可通过 `AGENT__BUBBLE_HANDOFF_TRANSPARENCY_STREAM_TRANSPORTS` 调整或关闭。默认 participant glob 匹配企微、微信 Claw、Telegram 与 Desktop `local` actor，不匹配 Claude 或 Codex actor。接管提示延迟到首次真实收发，直接回复会标明来自泡泡，且只有已公告接管的会话才发送结束提示。当滑动窗口内未被泡泡接管的活跃会话数上穿阈值时，系统还会向模型注入一条并行提示，提示用泡泡并发处理这些会话；窗口时长、阈值与两次提示的冷却间隔分别由 `AGENT__CONCURRENCY_HINT_WINDOW_SECONDS`、`AGENT__CONCURRENCY_HINT_THRESHOLD`、`AGENT__CONCURRENCY_HINT_COOLDOWN_SECONDS` 控制（默认 180 秒 / 2 / 600 秒），已被活跃泡泡接管的会话不计入，因此会话被分派后提示会自行停止。泡泡会以版本化快照持久化到运行日志目录下的 `bubbles/state`（创建、每轮结束、续跑与终态时原子写入，默认保留最近 200 个终态快照），因此可查询与可续跑的泡泡历史不再受内存中最近 20 个的限制。进程重启时，仍处于 `running` 的普通泡泡会被标记为 `interrupted`，悬空未配对的 `tool_calls` 链会被清理，并向主线推送一条带 ID、目标、已用/最大轮次、绑定对象与最后活动的本地化中断通告；主线可随时通过 `bubble_spawn(bubble_id=...)` 续跑已完成、超时、出错或中断的泡泡，恢复其完整上下文（包括压缩后的记忆树），原 provider 已移除时会自动回退到当前激活的 provider/model。静默潜意识泡泡不写续跑快照，也不会产生重启中断通告。主线可用 `bubble_wait(bubble_ids, mode, timeout_seconds)` 事件驱动地汇聚一批泡泡（`all` 等全部结束、`any` 等任一结束），也可用 `bubble_spawn(..., wait=true)` 同步等待本次新建或续跑的泡泡；等待超时会返回仍在运行的 ID 与各自进度，泡泡随后仍会异步合并。泡泡内可调用 `bubble_wait_input(reason, timeout_seconds)` 以零轮次消耗进入 `waiting` 挂起态，被绑定对象入站消息或 `bubble_send` 瞬间唤醒，等待超时后恢复运行；`waiting` 不是终态，仍留在活跃集合中并参与消息路由与取消，进程重启时与遗留的 `running` 一样转为 `interrupted`。`bubble_spawn` 还支持 `timeout_seconds` wall-clock 硬超时、`thinking_effort` 细粒度思考档位（续跑时从快照恢复）与 `max_input_tokens` 累计输入软预算；硬超时或触达预算会中断在途调用、以 `timeout` 收尾并在独立短超时信号下生成摘要，非取消类执行异常则保留原始错误并尽力从已有进展抢救结论，之后仍可 `resume`。泡泡还支持选择性上下文装配：`bubble_spawn(context_mode=...)` 提供 `full`（默认，完整继承主线并兼顾前缀缓存）、`participant`（仅保留与绑定对象及会话相关的消息切片，并自动清理悬空工具链）与 `fresh`（仅保留 pinned，并隐藏被拦截工具），明确不提供按轮次硬截断的 `recent` 模式；`context_files` 可将工作区内文件以 system 消息注入泡泡末尾。最终交付可通过 `bubble_done(artifacts=[...])` 声明路径、类型与说明，并用 `bubble_spawn(output_schema=...)` 声明 JSON Schema；不合规结果会收到一次带明细的错误反馈用于自纠，再次失败则以 `error` 收尾并保留原始结果。主线可用 `bubble_inspect(bubble_id, offset, limit)` 分页下钻完整交互日志，核查 `bubble_check` 500 字符预览之外的证据。同轮连续的只读工具（如 `read_file`、`search_web`、`query_memory`、`bubble_inspect`）会并发执行，写工具与泡泡控制工具仍保持串行屏障，所有工具结果始终按原始调用顺序写回上下文。`bubble_spawn(workspace=...)` 支持工作区隔离：`shared`（默认，沿用父级工作区）、`worktree`（在 Git 仓库中创建 `bubble/<id>` 分支与独立工作树，文件读写搜索和代码执行全部绑定到该工作树，收尾时采集 `git status --short`、`git diff --stat HEAD` 与新增提交摘要写入合并消息供主线审阅；空工作树或取消时自动移除工作树并删除空分支，有实质改动时保留供审阅）与 `tempdir`（独立临时目录，取消或空目录时自动清理，有产物时在合并消息中给出路径）。泡泡还支持受控嵌套树：每个泡泡记录 `parent_id`、`root_id` 与 `depth`，硬上限 `BUBBLE_MAX_DEPTH = 2`；一级泡泡可派生最多再一层子泡泡，子泡泡 fork 父泡泡自身的短期记忆与工作区，其合并消息、检查点与 `bubble_send(target='main')` 会回传到父泡泡的收件箱而不是主线；父泡泡只能等待或取消自己的后代，达到深度上限后 `bubble_spawn`/`bubble_wait`/`bubble_cancel` 会返回本地化的深度上限提示（`fresh`/`participant` 上下文会直接从工具定义中隐藏）；取消父泡泡会级联取消所有未终结子孙，父泡泡提前结束时其活跃子孙也会被自动回收。管理端「思维 / Bubbles」面板通过 `GET /api/admin/bubbles/events` 的 SSE 事件流实时接收 `spawned`、`activity`、`checkpoint`、`waiting`、`resumed` 与终态事件，事件快照同时携带累计 token 用量、当前活动步骤与 `parent_id`/`root_id`/`depth` 拓扑，无需轮询刷新。
- **潜意识思考**（可选）：设置 `AGENT__SUBCONSCIOUS_THINKING=true` 后，系统自动在后台触发多类反省——**自我审计**、**经验总结**（仅在短期记忆压缩前提炼经验写入长期记忆）、自由发散、技能库审视、宫殿园丁等。各模式的周期触发和压缩前触发节奏都写在 `.coworker/subconscious/*/MODE.md`；内置模式让 `summarize` 在每次压缩前处理即将离开的切片，让 `audit` 在每次压缩前审视完整主线，让 `introspect` 每 3 次压缩运行一次；`explore` 每 6 小时最多向主线发送一份三点摘要。`meta` 和 `garden` 的时机不变。环境变量只保留总开关、压缩前总结开关和通用 `max_cycles` 上限。整个过程默认静默运行。
- **技能系统**：从 `.coworker/skills` 加载 `SKILL.md` 风格的自然语言操作指南。
- **记忆宫殿（Memory Block Tree）**：从 `.coworker/palaces` 加载 `PALACE.md` 领域包。每个宫殿是一个领域的「组合层」——一张薄薄的领域速记卡，加上指向 skill（程序）和长期记忆（事实）的指针。系统提示中只常驻薄注册表（名字 + 何时挂载），完整宫殿在执行任务的「泡泡」里按需注入：关键 skill 强加载、相关 skill 列名待按需加载、按 `memory_tags` 召回相关长期记忆。泡泡成功收尾时，其结论会按宫殿标签自动写回长期记忆，使宫殿随任务执行持续「生长」。
- **身份系统**：从 `data/identity` 加载名字和人格；首次启动时可以处于未命名的新生状态。
- **精灵（Sprite）持久化搭档**：主线或人类照看者可通过 `bubble_promote` 把泡泡升格为精灵，或通过 `sprite_create` 直接创建。每个精灵拥有独立目录、身份、模型、短期与长期记忆域、任务板、闹钟、日志和泡泡，默认事件驱动休眠，空闲时不产生模型调用；管理端提供列表、直聊、归档/唤醒、外部通信授权、记忆/任务/泡泡/日志查看与泡泡升格入口。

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
记忆、任务、闹钟、日志或用户资产。重启检测到 locale 变化时会注入一条语言切换系统通知；
新的 Coworker 自有 API 错误、响应说明，以及纳入 catalog 的运维警告与通知使用新 locale。mem0 只接收本地化的
Coworker 包装和要求保留源语言的 custom instructions；mem0、模型 Provider 等第三方库内部
prompt 不复制、不 monkey-patch。

## 主要工具

启动时默认注册：

- 文件工具：`read_file`、`write_file`、`list_directory`、`find_files`、`grep_files`
- Web 工具：`search_web`（DDGS、博查、智谱、智谱套餐、千帆、DeepSeek、LinkAI、AnySearch、Serply、Tavily、SearXNG、Keenable，可在管理端切换）、`fetch_url`（单次调用最多占用主线 1 秒；未返回时转入后台继续，完成后以异步消息回到主线，不重复发起同一请求；泡泡没有可投递的收件箱，两个工具在泡泡里都会等到结果再返回）
- 浏览器工具：`browser_open`、`browser_screenshot`、`browser_action`、`browser_get_content`、`browser_close`、`browser_list_sessions`（会话属于打开它的线程：泡泡不能操作主线或其他泡泡的会话，`browser_list_sessions` 只列出自己的）
- 代码工具：`execute_code`、`get_code_result`、`kill_code_job`（`execute_code` 默认最多等 2 秒；`block=true` 仅泡泡上下文生效，主线传入会被忽略。`get_code_result` 只返回当前状态，不负责等待；需要等待时先调用 `sleep` 再重试。Windows 上 shell 任务在 PowerShell 中执行，装有 PowerShell 7 时优先使用，否则使用 Windows PowerShell 5.1（不支持 `&&` 和 `||`）；PowerShell 以 UTF-8 输出，需要 `cmd` 语法时可以用 `cmd /c`。Python 任务以 UTF-8 模式启动，中文输出不会乱码；按系统代码页（如 GBK）保存的批处理文件会因此被读错，需要转存为 UTF-8）
- 记忆工具：`query_memory`（综合搜索：query 检索长期记忆；start/end 回忆或过滤时间窗；query 可与 start/end 同用）、`manage_memory`、`clear_short_term_memory`（手动全量压缩 primary，不删除记忆）、`manage_pinned_context`
- 系统工具：`sleep`、`breathe`、`switch_model`、`get_context`、`restart_self`
- 闹钟工具：`set_alarm`、`list_alarms`、`cancel_alarm`
- 通信工具：`communicate`、`list_connections`
- 人物工具（可选子机制，`MEMORY__PERSONA_ENABLED=false` 关闭）：`persona`（`bind` 把通信地址绑定到已知或新建人物并记地址备注、`note` 记录人物级个性化备注、`card` 读渲染的画像框架、`merge` 合并重复人物）
- 技能与任务：`get_skill`、`task_create`、`task_get`、`task_list`、`task_update`

`visual_analyze` 默认注册，仅对无视觉能力的主模型可见；有视觉能力的主模型改用 `view_image` 直接查看。配置 `LLM__VISION_PROVIDER` + `LLM__VISION_MODEL` 后可用：

- `visual_analyze`：对图片或视频进行视觉分析与推理，支持本地路径和 HTTP(S) URL；视频要求视觉模型支持原生视频输入，Base64 Data URL 必须小于 10 MiB，超限时尝试用 FFmpeg 压缩

仅对有视觉能力的模型可见：

- `view_image`：主动加载本地路径或 URL 图片直接查看，支持 `full_resolution` 参数
- `browser_view`：对浏览器当前页面截图并直接查看，支持 `full_resolution` 参数

## 目录结构

```text
coworker/
├── .coworker/skills/          # 技能知识库
├── .coworker/palaces/         # 记忆宫殿（领域速记卡）
├── examples/                  # API 与 WebSocket 示例
├── scripts/                   # TypeScript 维护与发布脚本
├── packages/
│   ├── contracts/             # 共享类型与 Zod schema
│   ├── i18n/                  # TOML catalog（en / zh-CN）与翻译工具
│   ├── memory/                # 短期记忆、文件/Chroma 长期记忆后端、SQLite 与索引
│   ├── core/                  # Agent 主循环、多 Provider LLM、工具、身份与潜意识
│   ├── migrate/               # 历史持久化迁移工具
│   ├── channels/              # Telegram / WeCom / Weixin / OpenAI / Desktop Bridge 信道
│   ├── conformance/           # TypeScript 一致性测试夹具
│   └── server/                # Hono HTTP/WS API、管理后端路由、SPA 静态产物与 CLI
├── web/                       # Web 管理端源码（构建至 packages/server/public/）
├── apps/                      # Coworker Desktop 与 Relay（Rust/Go）
└── data/                      # 运行时数据，启动后自动创建或写入
    ├── inbox/                 # 文件消息输入
    ├── outbox/                # 文件消息输出
    ├── memory/                # long_term JSON / ChromaDB 持久化 + short_term_snapshot.json + persons.json
    ├── identity/              # name.txt、personality.md 等
    ├── logs/                  # 日志和 interactions*.jsonl 分片
    ├── sprites/               # 精灵独立目录：manifest、身份、记忆、任务、闹钟、直聊与泡泡日志
    └── tasks.json               # 任务工具使用的文件
```

## 精灵（Sprite）持久化搭档

精灵不是新的模型供应商，也不是主线的副本，而是主线在长期协作中培养出的持久化搭档。它和
Bubble 的区别在于：Bubble 通常服务于一次并行任务，结束后成为历史；精灵拥有独立目录、身份
和跨任务的记忆，可以在多次唤醒之间持续成长。

### 诞生路径与能力边界

- **从泡泡升格**（`bubble_promote`，或管理端 `POST /api/admin/bubbles/:bubble_id/promote`）：
  继承泡泡的上下文与成果作为初始短期记忆，可合并泡泡已挂载的宫殿，并接管其独立工作区。
  原泡泡标记为 `promoted` 并关联 `sprite_id`。
- **直接创建**（`sprite_create`，或管理端 `POST /api/admin/sprites`）：跳过试用期，直接指定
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
├── alarms.json                # 独立闹钟
├── direct_chat.jsonl          # 本机照看者直聊历史（重启后可读）
└── logs/                      # 交互日志与精灵派生的泡泡
```

短期记忆、记忆树、任务、闹钟、日志与 `thinking.md` 完全独立，重启后从各自目录恢复，不与
主线互相覆盖。长期记忆共享底层 `MemoryEngine`，但每条记忆带 `owner` 命名空间：主线为
`main`，精灵为 `sprite:<sprite_id>`，跨搭档事实可写入 `shared`。精灵自动回忆默认读取自己
的域，以及认领宫殿对应的共享标签；主线仍可按需检索精灵的记忆域，以保持透明协同。Skills 与
Palaces 共享 `.coworker/skills` 与 `.coworker/palaces` 基座。

### 默认事件驱动与零空转

精灵默认不接收主线的 `<tick>`，也不启用周期性的 `explore`、`meta` 等自由发散潜意识模式。
它只在以下事件发生时被唤醒：收到主线、同伴精灵、已授权外部对象或人类照看者的消息，或者
自己的闹钟到期。事务处理完毕后精灵调用 `sleep` 回到休眠，空闲期间不产生模型调用。默认保留
的潜意识能力只有压缩前的 `summarize`，用于在短期记忆压缩前沉淀经验；需要周期反思的单个
精灵可以在管理端显式开启 `enable_periodic_subconscious`。

### 通信、直聊与外部署名

- **内部协作**复用 `communicate`：主线地址为 `main`，每个精灵的规范地址为 `sprite:<id>`。
  主线↔精灵、精灵↔精灵的消息复用现有收发件箱、附件与交互日志，不新增重复通信工具。
- **本机前台直聊**：Web/Desktop 照看者使用 `admin:direct` 直接与任意精灵对话。照看者消息会
  唤醒休眠精灵并投递到它的 inbox，双方的对话追加到 `direct_chat.jsonl`，因此重启后历史仍可
  读取。该通道只存在于本机管理端，不受外部 IM 白名单限制。
- **外部 IM**：默认处于幕后模式，精灵不能直接对外发声，需经主线转达；只有主线或人类照看者
  显式授予指定 `participant_id` / 会话 / 群聊白名单后，精灵才可直接回复该对象。出站消息强制
  添加精灵身份署名，并在信道支持时附带结构化 `sprite` 元数据，绝不冒充主线本人。
- **永久拒绝**：任何以 `:control` 结尾的宿主控制地址，即使出现在白名单或 manifest 中，也会
  在发送前被拒绝。

### 管理接口与搭档界面

`/api/admin/sprites` 提供精灵列表、创建、详情、归档/唤醒、外部通信授权、直聊历史与发送、
近期日志查询；`POST /api/admin/bubbles/:bubble_id/promote` 提供管理端升格入口。所有接口沿用
管理员令牌，非法格式返回 `400`，未知精灵或泡泡返回 `404`，归档态发消息、重复归档等状态冲突
返回 `409`。Web 管理端的「搭档（Sprites）」页面左侧展示精灵列表与新建表单，右侧可切换直聊、
概览与授权、记忆、任务与闹钟、泡泡和日志；Bubbles 面板也为可升格的普通泡泡提供升格表单。

## 记忆系统

短期记忆分为 Agent 自身思考流和按参与者隔离的对话线程。当最近一次完整模型输入达到 `MEMORY__SHORT_TERM_MAX_TOKENS` 预算时，系统按 `MEMORY__COMPRESS_RATIO` 压缩最旧的一段消息——压缩走下文的**多分辨率记忆树**，同时触发 MODE 中到期的压缩前潜意识任务。`summarize` 只接收即将离开原始尾部的切片以提取长期记忆；`audit`、`introspect` 等完整上下文模式接收压缩前的完整主线。该预算是压缩触发点，允许模型输入短暂超过。压缩在独立的后台任务中执行，主循环继续接收和处理新消息；同一时间只跑一次压缩，摘要完成后下一轮 cycle 才渲染新的短期上下文。记忆树按摘要**正文**计体量：Provider 单列思考 token 时从输出中扣除思考 token，避免思考消耗虚高节点预算；不单列思考的 Provider 仍按总输出计。

### 多分辨率记忆树（短期记忆 LOD）

> 注意：这与下文的「记忆宫殿（Memory Block Tree）」是两个不同的东西，只是名字都带 block tree——这里是**短期记忆内部**的时间尺度脊柱，宫殿是领域**组合层**。

借鉴游戏 LOD/mipmap（近处全细节、越远越粗）的思路映射到时间轴：短期记忆压缩不再把最老一段塌缩成**单条**摘要，而是把它提升为一片**树叶**，按时间尺度做**二进制级联合并**（两个同级节点合并成更粗的上一层），形成一座多分辨率脊柱——近期是原始消息（全细节），越久的历史用越来越粗的摘要表示。喂给模型的上下文 = `每个时间尺度各一条带时间标签的摘要 + 原始尾部`，规模 O(log N)，让 Agent 对「上周在做什么 / 这一整天的主线」这类**更大时间尺度**保持把握。合并时优先**从原始日志按时间区间重新摘要**（而非摘要叠摘要），避免逐层退化。

- **时间窗回忆 / 综合搜索**：`query_memory(start=..., end=...)` 优先使用短期记忆树摘要回忆某段历史；没有摘要时回退原始日志并生成摘要。`query_memory(query=...)` 检索 mem0 长期记忆，默认返回 5 条；`query_memory(query=..., start=..., end=...)` 会在指定时间窗内做语义聚焦搜索。查询内联结果硬限制为 3000 字符，完整冻结结果会写入临时 Markdown，并提供 `read_file` 路径和章节行号供稳定分页、展开。无参数调用会报错，需提供 `query` 或同时提供 `start/end`。
- **手动全量压缩**：`clear_short_term_memory` 会把当前 `primary` 中尚未压缩的实时消息整体压进记忆树，释放上下文空间但不删除记忆；压缩前同样会触发 MODE 中到期的潜意识任务，其中 `summarize` 提炼长期记忆；正在执行工具时会保留末尾 `tool_use` 以维持消息结构。压缩在独立后台任务中执行，工具立即返回，压缩后的上下文从下一轮生效；已有压缩任务在跑时不会重复触发，而是返回稍后再试。压缩成功后系统会向 inbox 推送一条完成通知（压缩条数与耗时），模型在下一轮得知新上下文已生效。
- **历史回溯**（升级迁移）：升级后默认不回溯，记忆树从新压缩开始往后长。要把**已有历史**也建成多尺度树，读取全部 `interactions*.jsonl` 分片、按时间分块逐块摘要成叶子、级联重建脊柱（生成叶子数受 `MEMORY__TREE_BACKFILL_MAX_LEAVES` 封顶）。两种方式：
  - **离线**（进程未运行时）：`node packages/server/dist/cli.js --backfill-tree`（或 `pnpm start -- --backfill-tree`），重建后写回快照退出。
  - **在线**（运行中）：`POST /backfill_tree`（请求体可带 `{"max_leaves": 64}`）。运维触发、对模型零 token 成本；后台异步重建、不阻塞，逐块打进度日志，可用 `GET /backfill_tree` 轮询进度（`{running, done, total}`），完成后记日志并向 inbox 推送系统消息（重复触发返回 409）。安全性由「临时树构建 + 压缩锁内原子替换」保证：全程不碰活树，替换时保留构建期间新压缩的节点。⚠️ 进程运行时跑离线 CLI 会与在线流程争用快照文件。

- **回退**：设 `MEMORY__TREE_ENABLED=false` 即回退到旧的「单条压缩摘要锚点」行为。

**Pin 消息**：通过 `manage_pinned_context` 工具，模型可以将重要文本或文件内容"pin"住。Pin 的消息以真实消息形式存在于对话流中；当短期记忆压缩将其压掉后，下一个 cycle 会自动检测到缺失，把它重新 append 到 primary 末尾作为最新输入，起到保留缓存命中和定期强调的作用。文件 pin 在每次重注入时重新读取文件，始终保持最新内容。Pin 状态随快照持久化，重启后自动恢复。

**上下文预算提醒**：记忆脊柱有结构性上限（`MEMORY__TREE_SPINE_CAP_FRACTION`），pin 有 5k/15k 写入闸门，但模型自己维护的 `data/thinking.md` 没有任何上限，也没有反馈告诉它"你正在占用多少窗口"。Coworker 在**每次上下文重建后**（启动首轮、以及每次压缩后的首轮）把**模型自己能改的那部分**——模型 pin + `thinking.md`——算成占 `MEMORY__SHORT_TERM_MAX_TOKENS` 的比例，与 `MEMORY__CONTEXT_BUDGET_WARN_THRESHOLD`（默认 `0.19`，120k 窗口下约 22.8k）比较。这个上限给 pin 留 15k、给 `thinking.md` 留约 7.8k，pin 单靠自己越不过去。脊柱、系统 pin、工具定义不是模型能改的，完全不参与计量。越过上限时，它通过 inbound 系统消息把自写部分的具体数字、可执行动作（优化 pin、精简 thinking.md）以及内部 token 估算函数的位置发给模型；同一段上下文只提示一次。它**只提醒不拦截**：硬约束仍是脊柱的 K 进位和 pin 的 5k/15k 上限。最近一次采样可从 `get_context` 和管理端 `/memory/short-term` 的 `context_budget` 字段读出。

长期记忆后端可通过 `MEMORY__BACKEND` 选择：本机源码默认使用轻量的 **`file`** 后端（每个记忆一个可读 JSON 文件，位于 `data/memory/long_term/`，查询使用词项倒排索引）；标准容器镜像（`WITH_MEM0=true`）通过 `MEMORY_DEFAULT_BACKEND=mem0` 与内置 Chroma 默认启用 **`mem0`**（持久化到 `MEMORY__DB_PATH`，或指向 `COWORKER_CHROMA_URL`）。本机若需使用离线向量语义检索，需自行安装 Chroma（如 `uv sync --extra chroma` 或独立 Chroma 服务）。`manage_memory(write)` 等显式写入接收的是模型已经提炼好的最终记忆，因此跳过第二次 LLM 抽取，直接保存；显式写入会先检索并跳过正文完全相同的已有记忆。语义近似但正文不同的内容会保留为独立记忆，直到后续记忆整理显式合并。

**自动回忆**：每次收到用户消息，系统会用消息文本语义检索长期记忆，将相关度高于阈值的结果以 `[自动回忆]` 消息注入上下文。已回忆或已通过 `manage_memory(action="write")` 写入的记忆 ID 存储在 `Message.recalled_memory_ids` 中，随快照持久化，同一会话（包括重启后）不会重复注入。

**数据迁移**：首次升级到 mem0 版本前，旧 ChromaDB 数据格式与 mem0 不兼容，需清空旧数据：
```bash
rm -rf data/memory/
# 或在 .env 中修改 MEMORY__DB_PATH=data/memory_v2
```

### 重启状态继承

短期记忆每个 cycle 结束后自动快照到 `data/memory/short_term_snapshot.json`，关闭时再做一次补充保存。下次启动时若快照存在，会自动恢复对话历史，并清理末尾未完成的工具调用残缺链。同时向 Agent 注入一条系统重启通知，告知当前时间及恢复的闹钟数量。

Agent 可通过 `restart_self` 工具主动触发安全重启（例如在更新自身代码后）。重启流程：先用 `--check` 模式校验代码环境，通过后保存快照并原地重启进程，新进程启动后短期记忆完整恢复，`restart_self` 的工具调用结果会被替换为真实的重启成功消息（含恢复消息数和闹钟数）。

环境变化里区分“当前运行代码版本”（构建印章记录的提交）和“工作区代码版本”（`git HEAD`），只有前者变化才表示新代码已生效；两者不一致时，系统提示词的环境段会给出构建状态说明。

闹钟状态持久化到 `data/memory/alarms.json`，重启后自动恢复调度。错过触发时间的闹钟会立即补发，消息中标注迟到时长；循环闹钟仅补发一次，之后按原间隔继续运行。

如需全新启动，删除快照文件即可：

```bash
rm data/memory/short_term_snapshot.json
rm data/memory/alarms.json  # 同时清除闹钟状态（可选）
```

## 记忆宫殿（Memory Block Tree）

记忆宫殿用来把「专业任务执行」的领域上下文从「长期运行」的对话流里隔离出去，避免两者互相污染。一个宫殿不是新的存储，而是一个**组合层**：把领域速记卡、关键 skill、相关长期记忆组装成一个可挂载的单元。

宫殿放在 `.coworker/palaces/<name>/PALACE.md`，结构与 skill 类似：

```markdown
---
name: product-bug
when_to_attach: 用户反馈示例产品的缺陷/异常，需要核实并走问题提交流程创建 bug 单
critical_skills: [bug-create]             # 派生泡泡时强加载完整 body
related_skills: [issue-tracker, product-config]  # 卡片里列名，泡泡按需 get_skill
memory_tags: [product, bug]                # 按标签召回相关长期记忆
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
