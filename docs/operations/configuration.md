# 配置与模型

中文 · [English](configuration.en.md)

[← 返回配置与运维](README.md)

## 基础配置

当前只支持从源码 checkout 运行。常用配置可以通过首次初始化向导、
`.env` 或环境变量提供，变量名使用双下划线分组；需要无人值守配置时可从
仓库根目录的 `.env.example` 开始。

配置优先级为：管理端保存的 `data/admin_config.json` 高于 `.env`，`.env` 高于
操作系统环境变量。`data/model_runtime_config.json` 只覆盖在线修改的 summary、
fallbacks 和 vision 设置。容器或服务管理器注入环境变量时，工作目录中的同名 `.env`
优先级更高，会覆盖注入值。管理端只向 `admin_config.json` 写入相对继承配置实际改变的
字段；保存时会移除已经恢复为 `.env` 或产品默认值的覆盖项。显式空列表若不同于继承值，
仍作为有效覆盖保留。因此未修改的默认字段会随版本演进，不会因打开或保存整个设置分组而
固定在旧值。启动时也会以原子写入自动规范化已有覆盖文件：旧快照中的继承值会被清理，
自定义值、密钥和显式覆盖保持不变。运行设置页会列出当前分组中的管理端覆盖，并允许将
单个字段恢复为继承配置；每个分组独立保留未保存草稿和密钥，只会提交当前分组。

未完成首次初始化时，Coworker 只启动管理 HTTP 服务，不启动 Agent 主循环、消息接收轮询或企业微信等外部信道。命令行每次启动都会显示当前有效的管理员令牌，浏览器访问 `/admin` 之外的页面或普通 API 会被引导到 `/admin`；管理页静态资源、登录校验和 bootstrap 接口仍正常放行。首次初始化向导会只读显示服务器当前时区，并检测浏览器时区来推荐相应的 `TZ` 环境变量，但快速体验不会自动修改服务器或容器时区；向导也可以设置运行时语言、单次输出 Token 上限，并从推荐目录选择或手动输入启动模型。保存后通过一次干净重启进入正常运行，不恢复首设阶段的短期快照，也不生成普通重启通知。

### 运行时语言与系统时区

| 变量 | 默认值 | 说明 |
|---|---|---|
| `I18N__LOCALE` | `zh-CN` | 实例级模型与运行时语言；支持 `zh-CN`、`en` 及常见别名（如 `zh`、`zh_CN`、`en-US`），规范化后重启生效 |
| `TZ` | 跟随操作系统；Docker Compose 默认为 `Asia/Shanghai` | 进程或容器的 IANA 时区（如 `Asia/Shanghai`）；Coworker 只读取该系统环境，不会在运行时修改 |

运行时 locale 独立于 Web/Desktop 界面语言，也可以在管理页「运行语言」中修改。
它控制 Coworker 自有的 system prompt、工具 schema/结果包装、摘要/记忆框架、Bubble、
潜意识、视觉请求、API 错误/响应说明、纳入 catalog 的运维警告与通知，以及参与者系统通知。Agent 对参与者的回复默认跟随当前消息语言；参与者
明确指定语言时优先；没有当前用户消息的自主输出回退到运行时 locale。切换 locale 不会
翻译用户内容、历史数据、第三方原文或已有 Identity/Skill/Palace/任务/记忆，因此新旧语言
混合属于兼容行为；重启检测到变化后会注入一条语言切换系统通知。

系统时区控制 system prompt 和 `get_context` 中的当前时间、消息时间前缀、触发器对无偏移
时间的解释，以及任务等界面的日期边界。Coworker 没有独立的时区覆盖配置，管理员界面也
不会修改时区；`TZ` 来自操作系统、容器或服务启动环境，修改后重启进程生效。首次初始化界面
只读显示进程当前时区作为对照，并通过 `Intl.DateTimeFormat` 检测浏览器的 IANA
时区，仅显示相应的 `TZ` 建议，不会写入配置。
反向代理不会改变检测结果，因为检测发生在管理员浏览器中，而不是代理或服务器上。

### LLM

| 变量 | 默认值 | 说明 |
|---|---|---|
| `LLM__DEFAULT_PROVIDER` | `deepseek` | 默认 LLM Provider |
| `LLM__DEFAULT_MODEL` | `deepseek-v4-pro` | 默认模型 |
| `LLM__MAX_TOKENS` | `8192` | 单次 LLM 响应的最大输出 token 数 |
| `LLM__THINKING_EFFORT` | 空（Provider 默认） | 主线思考强度，取值 `none`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`；由各 Provider 映射到原生档位 |
| `LLM__SUMMARY_PROVIDER` | 空 | 摘要/压缩专用 provider；留空则沿用当前主线 provider |
| `LLM__SUMMARY_MODEL` | 空 | 摘要/压缩专用模型；只填它会复用当前 provider，留空且已配置 `SUMMARY_PROVIDER` 时使用该 provider 的 `default_model` |
| `LLM__SUMMARY_THINKING` | `false` | 摘要/压缩调用是否启用 thinking，默认关闭以降低延迟和成本 |
| `LLM__SUMMARY_THINKING_EFFORT` | 空（Provider 默认） | 摘要/压缩思考强度，档位同 `LLM__THINKING_EFFORT` |
| `LLM__FALLBACKS` | `[]` | 主模型失败后的有序降级链，使用 JSON 数组，每项为 `providerName` 或 `providerName/modelId` |
| `LLM__FALLBACK_RECOVERY_SECONDS` | `300` | 降级后首次后台探测主模型的等待秒数；`0` 表示下一轮主循环请求后立即探测，负数关闭自动恢复。探测使用真实请求输入、只保留很小的输出预算，失败按指数退避，单次间隔最长 30 分钟 |
| `LLM__MODEL_PRICES` | `[]` | 模型定价 JSON 数组，按 Provider 注册名和模型 ID 精确匹配；修改后热生效并按当前价格重算历史消费估算 |
| `LLM__ANTHROPIC_API_KEY` | 空 | Anthropic API Key |
| `LLM__ANTHROPIC_BASE_URL` | 空 | Anthropic 自定义 Base URL |
| `LLM__OPENAI_API_KEY` | 空 | OpenAI API Key |
| `LLM__OPENAI_BASE_URL` | 空 | OpenAI 自定义 Base URL |
| `LLM__DEEPSEEK_API_KEY` | 空 | DeepSeek API Key |
| `LLM__DEEPSEEK_BASE_URL` | 空（未配置时使用 `https://api.deepseek.com`） | DeepSeek 自定义 Base URL |
| `LLM__QWEN_API_KEY` | 空 | Qwen / DashScope API Key |
| `LLM__QWEN_BASE_URL` | 空（未配置时使用 DashScope 兼容模式地址） | Qwen 自定义 Base URL |
| `LLM__ZHIPU_API_KEY` | 空 | 智谱 API Key |
| `LLM__ZHIPU_BASE_URL` | 空（未配置时使用智谱 OpenAI 兼容地址） | 智谱自定义 Base URL |
| `LLM__MINIMAX_API_KEY` | 空 | MiniMax API Key |
| `LLM__MINIMAX_BASE_URL` | 空（未配置时使用 MiniMax OpenAI 兼容地址） | MiniMax 自定义 Base URL |
| `LLM__OPENCODE_GO_API_KEY` | 空（未设置时回退读取官方 `OPENCODE_API_KEY`） | OpenCode Go 订阅 API Key |
| `LLM__OPENCODE_GO_BASE_URL` | 空（未配置时使用 `https://opencode.ai/zen/go/v1`） | OpenCode Go 自定义 Base URL |
| `LLM__PROVIDERS_FILE` | `providers.json` | 命名 Provider 列表文件（见下方「多实例 Provider」）；文件不存在则忽略 |
| `LLM__RUNTIME_CONFIG_FILE` | `data/model_runtime_config.json` | 在线修改 thinking / summary / fallbacks / vision 后写入的运行态覆盖文件；启动时覆盖 `.env` 中同名模型配置 |
| `LLM__VISION_PROVIDER` | 空 | 视觉分析工具使用的 provider；留空时 `visual_analyze` 会提示先配置 |
| `LLM__VISION_MODEL` | 空 | 视觉分析工具使用的模型；分析视频时还需 Provider 声明原生视频能力 |
| `LLM__VISION_THINKING` | `true` | 视觉分析调用是否启用 thinking；设为 `false` 可使用支持的 Provider 的非思考模式，降低延迟和成本 |
| `LLM__VISION_THINKING_EFFORT` | 空（Provider 默认） | 视觉分析思考强度，档位同 `LLM__THINKING_EFFORT` |

`LLM__MODEL_PRICES` 的每项包含 `provider`、`model`、三个大写字母的 `currency`，以及
`input_per_million`、`output_per_million` 和可选的 `cached_input_per_million`。价格必须是
有限非负数；同一 Provider/模型只能出现一次。缓存输入价留空时使用普通输入价。例如：

```json
[
  {
    "provider": "openai",
    "model": "gpt-5.2",
    "currency": "USD",
    "input_per_million": 1.75,
    "output_per_million": 14,
    "cached_input_per_million": 0.175
  }
]
```

定价与连接来源相互独立，因此也能为 `.env` 或 `providers.json` 提供的只读连接补充价格。
管理后台保存定价不重建 Provider、无需重启；历史 Token 始终按当前价格实时重算。不同币种
分别汇总，不做汇率换算。管理后台会建议常用的 ISO 4217 三字母币种代码，同时保留其他
三字母代码的手动输入；金额符号由浏览器根据币种代码和界面语言生成，没有专用符号时显示
币种代码。

### 记忆

| 变量 | 默认值 | 说明 |
|---|---|---|
| `MEMORY__DB_PATH` | `data/memory` | Coworker 记忆数据目录（短期快照、状态文件，以及默认 mem0 后端数据） |
| `MEMORY__BACKEND` | 容器默认 `mem0`，本机默认 `file` | 长期记忆后端：`file`（本机默认，Obsidian 风格 Markdown，按 owner 命名空间分目录，不建立搜索索引）或 `mem0`（语义记忆，搭配内置/外部 Chroma 向量库）。容器镜像构建（`WITH_MEM0=true`）通过 `MEMORY_DEFAULT_BACKEND=mem0` 与内置 Chroma 默认启用 `mem0`；本机运行若想使用离线 Chroma 向量记忆，需自行安装 Chroma（如 `uv sync --extra chroma` 或配置 `COWORKER_CHROMA_URL` / `MEMORY__CHROMA_URL`） |
| `MEMORY_DEFAULT_BACKEND` | 未设置时本机回退 `file`，容器镜像设为 `mem0` | 未显式设置 `MEMORY__BACKEND` 时采用的默认记忆后端（`mem0` 或 `file`）。如 `runtime`/`offline` 镜像设为 `mem0`，`lite-offline` 设为 `file`；显式配置的 `MEMORY__BACKEND`（或已配置 `COWORKER_CHROMA_URL`）永远优先 |
| `COWORKER_CHROMA_URL` / `MEMORY__CHROMA_URL` | 空（自动托管本地 Chroma 子进程） | 可选外部 Chroma HTTP 服务地址（例如 `http://127.0.0.1:8001`），服务端需为 Chroma 1.5 及以上；未设置且 `MEMORY__BACKEND=mem0` 时由本地或容器内置 Chroma 进程托管；设置 `COWORKER_CHROMA_BIN` 可指定本地 `chroma` 可执行文件路径 |
| `MEMORY__CHROMA_AUTOFIX` | `true` | 每次启动后在后台检查 Chroma 向量索引是否缺少记忆（表现为日志出现 `Error finding id`、向量检索退回词法匹配），发现后按原内容补写；不阻塞启动，设为 `false` 关闭 |
| `MEMORY__SHORT_TERM_MAX_TOKENS` | `120000` | 最近一次完整模型输入达到该预算后触发一次短期记忆压缩；允许短暂超过 |
| `MEMORY__COMPRESS_RATIO` | `0.30` | 每次压缩处理当前 primary 中最旧消息的 token 比例；tree/legacy 共用 |
| `MEMORY__TREE_ENABLED` | `true` | 启用多分辨率记忆树（关闭则回退旧的单锚点压缩） |
| `MEMORY__TREE_SPINE_CAP_FRACTION` | `0.30` | 记忆树脊柱 token 上限占比 |
| `MEMORY__CONTEXT_BUDGET_WARN_THRESHOLD` | `0.19` | 上下文预算提醒的上限：**模型自写部分**（模型 pin + `thinking.md`）占 `SHORT_TERM_MAX_TOKENS` 的比例。脊柱、系统 pin、工具定义不由模型控制，不计入。120k 窗口下 0.19 ≈ 22.8k：pin 满仓（15k）后仍给 `thinking.md` 留约 7.8k，两者都写满就会越线，pin 单靠自己越不过去。每次压缩后检查一次，同一段上下文只提示一次 |
| `MEMORY__TREE_BACKFILL_MAX_LEAVES` | `64` | `--backfill-tree` 一次性回溯历史生成的叶子数上限 |
| `MEMORY__TREE_BACKFILL_CONCURRENCY` | `5` | 回溯时叶子摘要/归约合并的并发上限 |
| `MEMORY__TREE_MERGE_REACH_DEPTH` | `2` | 高层合并向下读取的细节层数；`2` 表示低两层 |
| `MEMORY__SUMMARY_BUDGET_RETRIES` | `3` | 压缩摘要首次超出节点预算后的重试上限（不含首次）；仍不达标才按达标上限（预算 × (1 + 容差)）截断 |
| `MEMORY__SUMMARY_BUDGET_TOLERANCE` | `0.10` | 摘要预算容差：摘要 token ≤ 节点预算 × (1 + 容差) 即视为达标，不重试、不截断 |
| `MEMORY__AUTO_RECALL_ENABLED` | `true` | 是否在收到消息时自动检索长期记忆 |
| `MEMORY__AUTO_RECALL_RELEVANCE_THRESHOLD` | `0.5` | mem0 查询结果的最低相关度分数（0-1）；自动回忆、`query_memory` 和管理端搜索统一使用，修改后热生效 |
| `MEMORY__AUTO_RECALL_LIMIT` | `5` | 每次自动回忆最多注入条数 |
| `MEMORY__MEM0_LLM_PROVIDER` | `""`（跟随主线） | mem0 记忆提取的独立 provider；留空跟随运行态主线 provider（包括手动切换与失败降级），也可显式指定 Brain provider 名称或类型，复用匹配实例的凭据和有效 `base_url`。修改后热生效，无需重启 |
| `MEMORY__MEM0_LLM_MODEL` | `""`（跟随主线） | mem0 记忆提取的独立模型 ID；provider 也留空时跟随运行态主线模型。显式指定 provider 但留空模型时，使用该 provider 的 `default_model`（无则 `LLM__DEFAULT_MODEL`）。模型 ID 原样传给对应 API 方言；修改后热生效，无需重启 |
| `MEMORY__MEM0_LLM_THINKING` | `false` | mem0 抽取 LLM 的 thinking 开关；对已知思考模型注入对应参数（抽取是结构化 JSON 任务，默认关闭避免思考占用 token）。修改后热生效，无需重启 |
| `MEMORY__MEM0_EMBEDDER_MODEL` | `sentence-transformers/paraphrase-multilingual-mpnet-base-v2` | mem0 使用的嵌入模型；已有 Chroma 数据时切换模型会自动降级检索并暂存新写入，需在管理后台“记忆中心 → 长期记忆”或通过 `--memory-migrate` 显式执行在线迁移与热切换 |
| `MEMORY__EMBEDDER` | mem0 后端为 `local`，其余为 `noop` | 嵌入方式：`local`（复用容器记忆栈打包的 sentence-transformers 模型，需要 Python 运行时）、`openai_compat`（通过 `MEMORY__EMBED_BASE_URL` / `MEMORY__EMBED_API_KEY` / `MEMORY__EMBED_MODEL` 调用嵌入 API）或 `noop`（不产生向量）。没有嵌入模型时检索退化为词法排序，并保留排序内的全部结果直到条数上限；更换模型或切换 `file` ↔ `mem0` 存储后端时，可通过管理后台在线迁移热切换，或在命令行运行 `--memory-migrate-check` / `--memory-migrate [--to file\|mem0]` |
| `COWORKER_EMBED_PYTHON` | 空（跟随 `COWORKER_PYTHON`） | 可选，仅覆盖 `MEMORY__EMBEDDER=local` 使用的 Python 解释器，优先于 `COWORKER_PYTHON`；该解释器需安装 sentence-transformers |

### Agent

| 变量 | 默认值 | 说明 |
|---|---|---|
| `AGENT__INBOX_DIR` | `data/inbox` | 文件消息输入目录 |
| `AGENT__OUTBOX_DIR` | `data/outbox` | 文件消息输出目录 |
| `AGENT__IDENTITY_DIR` | `data/identity` | 身份文件目录 |
| `AGENT__LOGS_DIR` | `data/logs` | 日志目录 |
| `COWORKER_LOG_LEVEL` | `info` | 控制台（stderr）日志的最低级别（`debug` / `info` / `warn` / `error`）。默认只输出启动与恢复、循环和信道的生命周期、模型与 Provider 切换、每条入站消息以及需要关注的失败；逐次工具调用、记忆写入与后台轮询这类高频细节只以 `debug` 写入文件。文件日志固定写入 `<AGENT__LOGS_DIR>/coworker.log`（debug 级别，10 MiB 轮转，保留 7 天），未捕获异常和未处理的 Promise 拒绝连同堆栈一并记录。日志走 stderr，stdout 只保留供程序读取的输出（`--check`、`--migrate-check`、`COWORKER_READY`） |
| `AGENT__SYSTEM_PROMPT_TEMPLATE` | 空 | System Prompt 模板；空值或纯空白使用产品标准模板，最长 100,000 字符。保存管理端覆盖后需安全重启 |
| `AGENT__INTERACTION_LOG_ROTATION_BYTES` | `52428800` | 单个交互日志分片的最大字节数；达到阈值后当前 `interactions.jsonl` 会归档为递增编号分片并继续写入新文件。设为 `0` 可关闭轮转。 |
| `AGENT__IDLE_SLEEP_SECONDS` | `30` | 空闲休眠秒数 |
| `AGENT__CHANNEL_PROGRESS_ENABLED` | `false` | 是否为已声明 `progress` 能力的私聊会话（当前为企业微信、Telegram 一对一会话；群聊不发）在入站后立即显示「正在思考中」占位，并由第一次 `communicate` 覆盖同一条。默认关闭；暂停或首次 setup 期间不发占位。 |
| `AGENT__CHANNEL_PROGRESS_REPLY_REMINDER_SECONDS` | `60` | 开启处理提示后，超过该秒数仍未对该对象 `communicate` 时向模型注入催促。`0` 表示只显示占位、不催促模型。未回复的占位记录在 `<dataDir>/channel_progress.json`，进程重启后会立即为每条补发一次催促。 |
| `AGENT__CHANNEL_PROGRESS_TIMEOUT_SECONDS` | `600` | 超过该秒数仍未回复的处理中占位会被换成一句中性说明并结束（不再停在「正在思考中…」），同时告知模型占位已不存在；进程退出前也会对存活占位做同样处理。`0` 表示不自动结束，占位一直保留到被覆盖。建议大于催促秒数。 |
| `AGENT__INBOX_POLL_INTERVAL` | `2.0` | inbox 轮询间隔 |
| `AGENT__TICK` | `true` | 是否启用无外部消息时的自主 tick |
| `AGENT__PASSIVE_MODE` | `false` | 是否启用 Passive 模式；启用后首次启动和重启都保持休息，启动通知静默保留到下一次真实唤醒，不再按空闲超时自唤醒 |
| `AGENT__CODE_HARD_TIMEOUT` | `300` | 代码执行工具硬超时秒数；主线与 Bubble 的代码作业都适用，修改后重启生效 |
| `COWORKER_PYTHON` | 空（自动查找） | `execute_code` 的 Python 任务与本地嵌入共用的 Python 解释器路径。留空时依次查找工作区根目录下的项目 `.venv`（Windows 为 `.venv\Scripts\python.exe`，其他平台为 `.venv/bin/python`）、容器镜像的 `/opt/venv/bin/python`，最后回退到 `PATH` 上的 `python`（Windows）或 `python3` |
| `AGENT__IMAGE_MAX_DIMENSION` | `960` | 图片发送给模型前的最大长边像素，超出则等比缩放 |
| `AGENT__MESSAGE_TIME_PREFIX` | `true` | 是否给发往模型的用户消息添加本地时间前缀 |
| `AGENT__BUBBLE_THINKING` | `true` | 是否启用泡泡并行思考 |
| `AGENT__BUBBLE_MAX_CONCURRENT` | `10` | 泡泡思考最大并发数 |
| `AGENT__CONCURRENCY_HINT_WINDOW_SECONDS` | `180.0` | 多会话并发提示的滑动窗口时长（秒）；窗口内出现过来信的会话视为同时活跃 |
| `AGENT__CONCURRENCY_HINT_THRESHOLD` | `2` | 窗口内未被泡泡接管的会话数上穿该阈值时，向模型注入泡泡并行提示；最小为 2 |
| `AGENT__CONCURRENCY_HINT_COOLDOWN_SECONDS` | `600.0` | 两次并发提示之间的最小间隔（秒） |
| `AGENT__BUBBLE_HANDOFF_TRANSPARENCY_PARTICIPANT_MATCHES` | `["wecom:*", "weixin:*", "tg:*", "coworker-desktop:*:local:*"]` | JSON glob 数组，按大小写敏感的整串 `participant_id` 匹配；不含通配符的条目表示精确匹配。命中对象在 Bubble 首次真实收发时收到带 ID 的接管或续跑提示，直接回复带来源；只有已公告的接管才发送结束提示。默认匹配企微、微信 Claw、Telegram 和 Desktop `local` actor；设为 `[]` 可关闭全部默认 participant 匹配。 |
| `AGENT__BUBBLE_HANDOFF_TRANSPARENCY_STREAM_TRANSPORTS` | `["websocket", "sse"]` | JSON 传输层数组，可填 `websocket`、`sse`；两者默认开启，因此在线通用长连接默认使用透明转交。任何未命中 participant glob 的 Desktop actor 都不会被此通用规则命中，因此仍排除 `claude` 与 `codex`。设为 `[]` 可关闭传输层匹配。 |
| `AGENT__BUBBLE_TIMEOUT_RESUME_SECONDS` | `300` | 控制超时泡泡续跑的兼容开关（大于 `0` 允许超时续跑；设为 `0` 禁用超时续跑）。已完成、出错或重启中断的普通泡泡均可从磁盘快照随时续跑。 |
| `AGENT__MAX_ACTIVE_SPRITES` | `5` | 同时处于活跃/休眠态的持久化精灵（Sprite）上限（已归档精灵不计入）。 |
| `AGENT__SUBCONSCIOUS_THINKING` | `true` | 是否启用潜意识后台思考 |
| `AGENT__SUBCONSCIOUS_SUMMARIZE_BEFORE_COMPRESS` | `true` | 压缩前是否触发潜意识总结 |
| `AGENT__SUBCONSCIOUS_MAX_CYCLES` | `5` | 单次潜意识任务最大 cycle 数 |

`AGENT__SYSTEM_PROMPT_TEMPLATE` 可以引用 `{{IDENTITY}}`、`{{ENVIRONMENT}}`、
`{{INSTINCTS}}`、`{{GUIDELINES}}`、`{{LANGUAGE_POLICY}}`、`{{THINKING}}`、
`{{CHANNELS}}`、`{{SKILLS}}` 和 `{{PALACES}}`。每个变量都包含区段标题和已渲染正文，
对应的 `{{IDENTITY_CONTENT}}`、`{{ENVIRONMENT_CONTENT}}` 等 `_CONTENT` 变量只包含正文，
可用于省略或自行定义 `[IDENTITY]` 之类的标题。变量必须独占一行且最多出现一次；同一区段的
完整变量和正文变量不能同时使用，未知、重复或冲突变量会导致配置校验失败。使用 `\{{NAME}}`
输出字面量占位符。变量可以重排或省略；模板不引用任何变量时会完全替换内置 Prompt。
方括号标题（包括 `[CUSTOM]`）只是普通正文，可自由改名、拆分或删除。工具 Schema 不属于模板，
仍由模型调用层提供。多行模板在管理页面“关系 → 身份档案”中编辑；保存后通过安全重启生效。
编辑器提供同步行号和空白行计数；每个变量卡片还可预览当前运行实例渲染出的完整区段与正文。

### 触发器

统一触发器的运行时护栏在启动时从 `TRIGGER__*` 读取，修改后需要重启进程。布尔值接受
`1`/`true`/`yes`/`on` 与 `0`/`false`/`no`/`off`；正整数配置非法或为空时回退默认值。

| 变量 | 默认值 | 说明 |
|---|---|---|
| `TRIGGER__ENABLE_WEBHOOK` | `true` | 是否注册 Webhook 来源。设为 `false` 后，创建 `webhook` 触发器返回 `422`，`POST /api/triggers/webhook*` 与不存在的路由一样返回 `404` |
| `TRIGGER__ENABLE_HTTP_POLL` | `true` | 是否注册 HTTP 轮询来源；关闭后创建 `http_poll` 返回 `422` |
| `TRIGGER__ENABLE_COMMAND_PROBE` | `true` | 是否注册命令探针来源；关闭后创建 `command_probe` 返回 `422` |
| `TRIGGER__MAX_ACTIVE_PER_RUNTIME` | `50` | 主线或每个精灵各自允许的活跃、暂停或异常态触发器上限；超出时创建返回 `422` |
| `TRIGGER__MIN_POLL_INTERVAL_SECONDS` | `30` | `http_poll` 与 `command_probe` 允许的最小轮询间隔（秒）；更短的创建请求返回 `422` |
| `TRIGGER__PROBE_TIMEOUT_SECONDS` | `10` | 单次 HTTP 探测或命令探针的超时秒数；超时按一次失败记录 |
| `TRIGGER__PROBE_MAX_CONSECUTIVE_ERRORS` | `10` | 探针连续失败达到该次数后停止轮询、把触发器置为 `error`，并投递一条诊断提醒；暂停/恢复或手动测试后可重新开始 |
| `TRIGGER__CONTEXT_MAX_CHARS` | `2000` | 合并进唤醒消息的触发上下文（Webhook/文件/消息摘要等）最大字符数，超出部分截断 |
| `TRIGGER__WEBHOOK_MAX_BODY_BYTES` | `65536` | Webhook 回调请求体上限；超出返回 `413` |
| `TRIGGER__HTTP_POLL_MAX_BODY_BYTES` | `65536` | `http_poll` 的 `POST` 请求体上限；超出时创建返回 `422` |

高权限来源默认开启，但仍受工作区边界、`${ENV_VAR}` 请求头解析与敏感头脱敏、Webhook 单
Token 限流、探针熔断及不可信上下文截断保护。完整字段与状态码见
[API 参考](../channels/api-reference.md#统一触发器接口)。

### 联网搜索

`search_web` 默认走无需密钥的 DDGS。在管理端“运行设置 → 联网搜索”或下面的环境变量里配置其他后端后立即生效，不必重启。`WEB_SEARCH__STRATEGY=auto` 时按 `WEB_SEARCH__PROVIDER_ORDER` 使用第一个已启用且已配置的后端，默认顺序是博查、千帆、智谱、智谱套餐、DeepSeek、LinkAI、AnySearch、Serply、Tavily、SearXNG、Keenable、DDGS。`WEB_SEARCH__DISABLED_PROVIDERS` 里的后端不会被自动模式、固定后端或模型指定使用。`fixed` 时使用 `WEB_SEARCH__PROVIDER`，该后端被禁用或未配置时改用自动顺序中的下一个。智谱、智谱套餐与 DeepSeek 默认只使用各自的搜索密钥；把 `WEB_SEARCH__ZHIPU_USE_LLM_KEY`、`WEB_SEARCH__ZHIPU_PRIME_USE_LLM_KEY` 或 `WEB_SEARCH__DEEPSEEK_USE_LLM_KEY` 设为 `true` 后，对应搜索密钥留空时才复用 `LLM__ZHIPU_API_KEY`、`LLM__DEEPSEEK_API_KEY`。已填写的搜索密钥仍然优先。智谱套餐搜索调用 GLM Coding Plan 的联网搜索 MCP（`webSearchPrime`），密钥用套餐 API Key，与开放平台 Web Search 密钥不通用。AnySearch 与 Keenable 可分别用 `WEB_SEARCH__ANYSEARCH_ANONYMOUS`、`WEB_SEARCH__KEENABLE_ANONYMOUS` 开启匿名额度。

| 变量 | 默认值 | 说明 |
|---|---|---|
| `WEB_SEARCH__STRATEGY` | `auto` | `auto` 或 `fixed` |
| `WEB_SEARCH__PROVIDER` | `ddgs` | `fixed` 时使用的后端：`ddgs`、`bocha`、`zhipu`、`zhipu_prime`、`qianfan`、`deepseek`、`linkai`、`anysearch`、`serply`、`tavily`、`searxng`、`keenable` |
| `WEB_SEARCH__PROVIDER_ORDER` | 见上文默认顺序 | 逗号或 JSON 数组。自动模式按此顺序选择；未写出的后端按默认顺序接在后面 |
| `WEB_SEARCH__DISABLED_PROVIDERS` | 空 | 逗号或 JSON 数组。这些后端不会被选用 |
| `WEB_SEARCH__TIMEOUT_SECONDS` | `30` | 单次请求超时，1–120 秒 |
| `WEB_SEARCH__DDGS_BACKEND` | `auto` | DDGS 内部引擎 |
| `WEB_SEARCH__BOCHA_API_KEY` | 空 | 博查 Web Search |
| `WEB_SEARCH__ZHIPU_API_KEY` | 空 | 智谱开放平台 Web Search |
| `WEB_SEARCH__ZHIPU_USE_LLM_KEY` | `false` | 为 `true` 且搜索密钥为空时，使用 `LLM__ZHIPU_API_KEY` |
| `WEB_SEARCH__ZHIPU_PRIME_API_KEY` | 空 | GLM Coding Plan 联网搜索 MCP 的 API Key |
| `WEB_SEARCH__ZHIPU_PRIME_USE_LLM_KEY` | `false` | 为 `true` 且套餐搜索密钥为空时，使用 `LLM__ZHIPU_API_KEY` |
| `WEB_SEARCH__ZHIPU_PRIME_API_BASE` | `https://open.bigmodel.cn/api/mcp/web_search_prime/mcp` | 套餐搜索 MCP 端点 |
| `WEB_SEARCH__ZHIPU_PRIME_CONTENT_SIZE` | 空 | `medium` 或 `high`；空表示服务端默认 |
| `WEB_SEARCH__ZHIPU_PRIME_LOCATION` | 空 | `cn` 或 `us`；空表示服务端默认 |
| `WEB_SEARCH__DEEPSEEK_API_KEY` | 空 | DeepSeek Search |
| `WEB_SEARCH__DEEPSEEK_USE_LLM_KEY` | `false` | 为 `true` 且搜索密钥为空时，使用 `LLM__DEEPSEEK_API_KEY` |
| `WEB_SEARCH__DEEPSEEK_API_BASE` | `https://api.deepseek.com` | DeepSeek API 根地址 |
| `WEB_SEARCH__ZHIPU_API_BASE` | `https://open.bigmodel.cn/api/paas/v4` | 智谱 API 根地址 |
| `WEB_SEARCH__ZHIPU_SEARCH_ENGINE` | `search_pro` | `search_std`、`search_pro`、`search_pro_sogou`、`search_pro_quark` |
| `WEB_SEARCH__QIANFAN_API_KEY` | 空 | 百度千帆 AI Search |
| `WEB_SEARCH__LINKAI_API_KEY` | 空 | LinkAI `web-search` 插件 |
| `WEB_SEARCH__ANYSEARCH_API_KEY` | 空 | AnySearch |
| `WEB_SEARCH__SERPLY_API_KEY` | 空 | Serply |
| `WEB_SEARCH__TAVILY_API_KEY` | 空 | Tavily |
| `WEB_SEARCH__SEARXNG_URL` | 空 | 自托管 SearXNG 根地址 |
| `WEB_SEARCH__KEENABLE_API_KEY` | 空 | Keenable |

### API、管理端与通信

| 变量 | 默认值 | 说明 |
|---|---|---|
| `API__HOST` | `127.0.0.1` | API 监听地址；默认仅回环可达，对外接入经由显式配置的反向代理/TLS 层 |
| `API__PORT` | `8000` | API 监听端口 |
| `API__PUBLIC_URL` | 空 | 反向代理后浏览器访问的公开 HTTP(S) 根地址，只能包含 scheme、host 和可选端口；首次初始化重连优先使用它，而不是内部监听地址 |
| `API__CORS_ORIGINS` | `["http://localhost:8000", "http://127.0.0.1:8000"]` | 允许访问 API 的浏览器来源 JSON 列表；空列表关闭跨域请求 |
| `API__COMMUNICATION_TOKEN` | 空（回退管理员令牌） | 生产通信 Bearer 令牌；显式设置后保护 Desktop 通信、普通 REST 消息、WebSocket/SSE 连接、运行日志流与 `/status` 完整快照。管理后台保存后立即生效，`.env` 修改需重启；需要与管理权限隔离时单独配置 |
| `API__COMMUNICATION_TOKENS` | `{}` | OpenAI 信道额外通信令牌：JSON 对象，短名 → 密钥。短名匹配 `[a-z][a-z0-9_-]{0,31}`；`api` 与 `control` 会被拒绝。签发路径是 `openai:control`；管理端可列出、复制、作废或新增。保存后立即刷新鉴权。Desktop 配对复制与 Relay 隧道身份仍使用主令牌；extras 可在直连与 Relay 内层 `/v1/*` 上鉴权 |
| `API__COMPAT_TIMEOUT_SECONDS` | `180` | OpenAI 兼容 `chat/completions` 等待 `communicate` 或客户端工具结果的超时秒数（1–3600） |
| `API__COMPAT_TOOL_RESULT_FOLD_CHARS` | `2000` | 单条客户端工具结果的内联字符上限（1–1000000）；超出后完整结果折叠到 `data/openai/detail/`，入站消息只保留预览与 `read_file` 路径 |
| `CHANNEL_ACCESS` | `{}` | 按信道设置 participant 入站/出站访问列表的 JSON 对象；每项可含 `inbound_allow`、`inbound_deny`、`outbound_allow`、`outbound_deny` |
| `ADMIN__TOKEN` | 首次启动自动生成 | `/admin` 管理控制台和 `/api/admin/*` 的 Bearer 令牌；自动值会保存到管理端配置文件 |
| `ADMIN__CONFIG_FILE` | `data/admin_config.json` | 管理页保存的 typed JSON 覆盖层，优先级高于 `.env`；非热更新配置重启后生效 |
| `DESKTOP_UPDATES__DIR` | `data/desktop_updates` | Desktop 自动更新 release 与 asset 的存储目录 |
| `DESKTOP_UPDATES__ADMIN_TOKEN` | 空 | Desktop 更新管理 API 的 Bearer 令牌 |
| `DESKTOP_UPDATES__SYNC_SOURCES` | `[]` | 上游来源 JSON 数组；每项都有稳定 `id`、`name` 和 `type`，支持多个 GitHub 仓库和多个 Coworker 实例 |
| `DESKTOP_UPDATES__SYNC_ACTIVE_SOURCE` | 空 | 当前活跃来源 UUID；空值表示关闭同步。只会运行一个活跃来源，不会并行同步多个来源 |
| `DESKTOP_UPDATES__FEED_TOKEN` | 空 | 允许其他 Coworker 实例同步本实例 published release feed 的独立 Token；空值表示 feed endpoint 关闭，不等同于管理员令牌 |
| `DESKTOP_UPDATES__SYNC_INTERVAL_SECONDS` | `21600` | 上游检测间隔，范围 300～604800 秒 |
| `DESKTOP_UPDATES__SYNC_ON_START` | `true` | 服务启动后是否立即检测一次 |
| `DESKTOP_UPDATES__SYNC_MAX_ASSET_BYTES` | `2147483648` | 单个制品允许下载的最大字节数 |
| `DESKTOP_UPDATES__SYNC_MAX_RUN_BYTES` | `4294967296` | 单次同步允许下载的最大总字节数 |
| `WECOM__BOTS` | `{}` | 按稳定 `instance_id` 配置多个企业微信 Bot 的 JSON 对象；每项支持 `enabled`、`bot_id`、`secret`、`ws_url`（留空使用 SDK 默认地址）和 `upload_timeout_seconds`（默认 60，范围 1–3600）。仍兼容旧版扁平写法（`WECOM__ENABLED` / `BOT_ID` / `SECRET` / `WS_URL`，会自动归为 `default` 实例） |
| `TELEGRAM__BOTS` | `{}` | 按稳定 `instance_id` 配置多个 Telegram Bot 的 JSON 对象；每项支持 `enabled`、`display_name`、`bot_token`、`api_base_url`、`local_mode`、`max_download_mb`、`max_upload_mb`、`upload_timeout_seconds`（默认 60，范围 1–3600）和 `poll_timeout_seconds` |
| `WEIXIN__ENABLED` | `true` | 是否启用个人微信 ClawBot 信道；无连接时不会产生网络轮询 |
| `WEIXIN__MAX_DOWNLOAD_MB` | `200` | 微信 Claw 入站图片/文件/视频单个附件的下载上限（MB），超过时跳过下载并在消息中标注附件大小与该上限；范围 1–10000 |
| `WEIXIN__MAX_UPLOAD_MB` | `200` | 微信 Claw 出站图片/视频/文件单个附件的上传上限（MB），超过时拒绝发送；范围 1–10000 |
| `WEIXIN__UPLOAD_TIMEOUT_SECONDS` | `300` | 微信 Claw 单个附件每次 CDN 上传的等待上限（秒）；传输失败最多重试 3 次，范围 1–3600 |
| `TUNNEL__MODE` | `off` | 可选公网访问：`off`、`quick`（临时 trycloudflare 域名）或 `named`（Cloudflare Tunnel 固定域名） |
| `TUNNEL__PROTOCOL` | `http2` | `http2`、`quic` 或 `auto`；受限网络保持 `http2` |

启用隧道前必须显式设置 `API__COMMUNICATION_TOKEN`；named 模式还需要 `TUNNEL__TOKEN` 与
`TUNNEL__PUBLIC_URL`。完整说明、能力边界和安全前提见
[公网访问（Cloudflare Tunnel）](tunnel.md)。

反向代理同时代理 `/admin`、`/api/*` 和静态资源时，`API__PUBLIC_URL` 对应浏览器
实际访问的 origin，例如 `https://coworker.example.com`。它不改变 `API__HOST` 或
`API__PORT` 的内部监听行为，只让首次初始化和重启后的管理员页面继续通过稳定的公开地址
连接；`/admin`、路径、查询参数或凭据都在 scheme、host 和可选端口之外。如果前端与 API
使用不同 origin，前端 origin 仍需精确加入 `API__CORS_ORIGINS`。修改内部端口时，
反向代理 upstream 指向新端口先于 Coworker 在新端口恢复。

`CHANNEL_ACCESS` 的键是信道名，四类规则都是大小写敏感的整串 participant ID glob。deny
优先；allow 非空时只允许命中项；未配置或四个列表都为空时允许全部。该配置可在管理端
“信道访问”中热更新。内置键、拦截时机和示例见[信道访问列表](../channels/api-and-channels.md#信道访问列表)。

主循环处于休息状态时，管理端「生命总览」会显示「继续运行」。该操作本身只发送内部
唤醒信号，不创建新的 inbox 消息；模型从现有上下文继续，之前已静默排队的启动通知或
其他事件仍会按正常顺序处理。对应的管理员 API 是 `POST /api/admin/resume`，返回的
`resumed` 表示本次请求是否确实唤醒了休息中的主循环。

管理端「生命总览」还提供「暂停」。暂停会热生效并持久化 `agent.paused` 配置，并立即中断
正在执行的主线模型调用（跟随主线的摘要调用也会中止）；主循环随即停靠：不再发出新的模型
调用、不再处理新消息、不再按空闲超时自唤醒，新消息保留在收件队列，恢复后从同一上下文继续
处理。被打断的回合不会重试，也不会重复消费消息。Bubble 并行思考与潜意识后台随之挂起：
每个 Bubble 在下一次模型调用或下一次工具调用之前停住，正在进行的那一次调用让它做完，恢复
运行后从停住处继续。
暂停状态在重启后保持，直到在管理端点击「恢复运行」或调用 `POST /api/admin/resume` 清除该
状态。

管理端保存企业微信配置后会立即启用、停用或重建 WebSocket 连接，不需要重启 Coworker。重连会清理仅属于旧连接的回复帧缓存，但保留已发现的联系人以及最近收发时间。连接断开、网络不可用或订阅鉴权失败后，运行时会按指数退避（从 1 秒起翻倍，最长 30 秒）一直自动重连，不设次数上限，也不需要重启进程；若连接被企业微信判定为由新连接接替，则改为等待下一次配置修改，而不会与新连接争抢重连。

Telegram 可以同时配置多个 Bot，并在管理端热新增、删除、启停或重建单个实例。每个实例
默认使用 `https://api.telegram.org`，也可以通过 `api_base_url` 指向代理或自托管机器人 API
服务器；仅当自托管服务器以 `--local` 启动并与 Coworker 共享文件路径时启用 `local_mode`。
participant ID 为
`tg:<instance_id>:<chat_id>`，token 在管理 API 中始终遮蔽。完整配置、Privacy Mode、附件
限制和排障见 [Telegram](../channels/telegram.md)。

微信 Claw 模块会同时注册 transport、管理接口和热设置应用器。扫码成功会把连接保存到
`MEMORY__DB_PATH/weixin_connections.json`，并立即启动一个
`weixin:<bot_instance_id>` participant；连接不是 `admin_config.json` 设置。一个 Bot 实例只能绑定一个微信账号。二维码查看者不会与该连接自动绑定，联系人关系仍由搭档组织。未结束的扫码会话在离开并返回管理页后可以恢复。详见[微信 Claw](../channels/weixin-claw.md)。

### 容器 Git 工作区

| 变量 | 默认值 | 说明 |
|---|---|---|
| `COWORKER_BUILD_TARGET` | `offline` | 使用 Compose 构建镜像时选择的 Dockerfile target：`offline`（默认）、`runtime`、`with-embedder` 或 `lite-offline` |
| `COWORKER_WITH_MEM0` | `true` | 使用 Compose 构建镜像时是否安装 mem0 可选依赖；`lite-offline` target 对应的取值是 `false` |
| `COWORKER_BUNDLE_REPOSITORY_URL` | 官方 Coworker 仓库 | 构建镜像时转换为 Git bundle 的兼容仓库 |
| `COWORKER_BUNDLE_REPOSITORY_REF` | 仓库 `HEAD` | 构建时写入 bundle 元数据的分支、tag 或 commit |
| `COWORKER_WORKSPACE_PATH` | `/app` | 容器内实际运行源码与 Agent 共用的 Git 工作区 |
| `COWORKER_WORKSPACE_SOURCE` | `.` | Compose 的 `/app` 挂载源；默认使用当前 checkout，设为 `coworker-workspace` 可复用镜像托管的命名卷 |
| `COWORKER_STATE_PATH` | `/var/lib/coworker` | 持久运行数据目录；工作区中的 `/app/data` 指向这里 |
| `COWORKER_REPOSITORY_URL` | 空 | 非严格离线镜像首次启动时改为在线克隆的仓库地址 |
| `COWORKER_REPOSITORY_REF` | bundle 固定提交或远端默认分支 | 首次初始化后检出的分支、tag 或 commit |
| `COWORKER_REPOSITORY_BUNDLE` | 镜像内 bundle | 显式挂载的自定义 bundle 路径 |

Compose 默认把当前本地 Git checkout 挂载到 `/app`，仓库初始化变量不会覆盖它；入口脚本
同时把 `/app/data` 链接到独立的 `coworker-state` 卷。若 checkout 中已有非空
`data/`，入口脚本会拒绝覆盖；导入状态卷的流程见
[升级与迁移](upgrading.md#迁移-checkout-中现有的-data)。设置
`COWORKER_WORKSPACE_SOURCE=coworker-workspace` 后，命名卷首次创建时会从镜像复制 `/app`
并从 bundle 补齐 Git 元数据。更新镜像时，入口脚本只自动快进干净、未分叉且仍位于镜像
默认分支的托管工作区；本地修改、提交、其他分支和分叉历史保持不变。其他仓库相关变量只在
工作区尚未初始化时生效。`offline` 镜像拒绝让启动初始化器从
`COWORKER_REPOSITORY_URL` 访问网络，但它不是网络沙箱，不会禁止用户明确授权的
Agent Git、搜索、浏览器或集成请求。自定义私有仓库的 bundle 在受控构建环境中生成；
凭据不出现在 URL 或镜像构建参数中。

## 支持的模型

内置 Provider 类型为 `anthropic`、`openai`、`deepseek`、`qwen`、`zhipu`、`minimax`
和 `opencode-go`；`openai_compatible` 是无内置目录的通用 OpenAI 兼容类型，模型需通过
`model_capabilities` 声明。推荐模型目录只包含对应 Provider 静态标记为支持工具调用的模型；
精确列表会随代码更新，以首次初始化向导和 [`packages/core/src/`](../../packages/core/src/)
中的 Provider 实现为准。首次初始化也可以手动输入目录外模型，并声明该连接上的模型是否
支持工具调用、图片和视频。向导不会发起可能计费的在线能力探测；主模型必须声明支持工具
调用。初始化后可在“运行设置 → 模型与 Provider”继续维护这些能力。

只有在对应 API Key 存在时，该 Provider 才会被注册。`LLM__DEFAULT_PROVIDER`
必须指向已注册的 Provider 实例名。

### 多实例 Provider（providers.json）

上面的扁平字段（`LLM__ZHIPU_API_KEY` 等）每种类型只能配一份。若需要**同一类型的多个实例**（例如多个智谱 Key 面向不同用户），在 `LLM__PROVIDERS_FILE` 指向的 JSON 文件里按 `name` 列举即可。每个 Provider 的「类型（API 方言/模型表）」与「注册名（注册表 key、`default_provider`/`switch_model` 引用的名字）」由此解耦：

```json
[
  { "name": "zhipu-userA", "type": "zhipu", "api_key": "...", "default_model": "glm-5.1", "model_capabilities": [{ "model": "custom-omni-model", "tools": true, "vision": true, "video": false }] },
  { "name": "zhipu-userB", "type": "zhipu", "api_key": "...", "base_url": "...", "default_model": "glm-4.7" }
]
```

字段：`name`（必填，注册名，需唯一）、`type`（必填，取内置 Provider 类型
`anthropic` / `openai` / `deepseek` / `qwen` / `zhipu` / `minimax` /
`opencode-go`，或通用 `openai_compatible`）、`api_key`、`base_url`（可选）、
`default_model`（可选，`switch_model` 切到该实例但不指定模型时使用），以及
`model_capabilities`（可选的模型能力声明列表）。
每条能力声明包含精确 `model` ID 和 `tools`、`vision`、`video` 布尔值；显式声明覆盖
Provider 类型的内置判断，未声明模型继续使用内置目录。视频能力要求同时启用视觉能力。
`openai_compatible` 没有内置目录，因此必须配置 `default_model`，并至少为它声明
`tools` 能力。

- 扁平字段仍然有效，会自动并入为 `name == type` 的默认实例；文件中的同名条目按 `name` 覆盖它。
- 文件不存在则忽略，老配置零改动照常运行。
- 完整示例见仓库根目录 `providers.json.example`。
