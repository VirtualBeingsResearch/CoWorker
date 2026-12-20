# 泡泡（Bubble）与精灵（Sprite）运行机制

中文 · [English](bubbles-and-sprites.en.md)

[← 返回架构与核心概念](README.md)

Coworker 用**主线（Main）**、**泡泡（Bubble）**与**精灵（Sprite）**三层结构组织并行任务与长期协作者：泡泡承担任务级并行思维分支，精灵承担需要独立身份与长期驻留的持久化搭档。

---

## 1. 三层认知模型

```mermaid
flowchart TB
    main["主线 Main (核心生命体)"]
    bubble["泡泡 Bubble (任务级并行思维分支)"]
    sprite["精灵 Sprite (持久化搭档)"]
    sbubble["精灵泡泡 (精灵的并行思维分支)"]
    palace["记忆宫殿 Palace (领域知识包)"]

    main -->|"bubble_spawn (full / participant / fresh)"| bubble
    bubble -->|"bubble_done / communicate"| main
    main -->|"communicate (bubble:id)"| bubble
    bubble -->"sprite: promote" sprite
    main -->"sprite: create / communicate" sprite
    main -->"sprite: transfer / release" sprite
    sprite -->|"communicate (sprite:id)"| main
    sprite -->|"bubble_spawn"| sbubble
    sbubble -->|"结果回传所属精灵"| sprite
    palace -.挂载与回写.-> bubble
    palace -.认领与检索.-> sprite
```

| 维度 | 主线（Main） | 泡泡（Bubble） | 精灵（Sprite） |
|---|---|---|---|
| **定位** | 唯一核心生命体（“我”） | 同一自我的任务级并行思维分支 | 主线或照看者升格/创建的持久化搭档 |
| **身份与提示词** | 唯一核心身份，含主动生存本能与 `<tick>` | 继承父级身份与提示词（`full` 模式保前缀缓存） | 共享协议底座 + 精灵独立名字、职责、专属提示词层与 `thinking.md` |
| **持久化** | 永久持久化（`data/`） | 快照持久化（`bubbles/state/`），跨重启可续跑，以完成任务为终点 | 完全持久化（`data/sprites/<id>/`），含独立记忆树、任务、统一触发器、直聊参与者与日志 |
| **自主性** | 主动生存型（接收 `<tick>` 与全套潜意识） | 有轮次/时间/Token 预算的目标驱动型 | 默认事件/触发器驱动，无事 `sleep` 零调用，不接收 `<tick>` |
| **对外通信** | 默认承接全部外部渠道 | 仅可回复显式绑定的 `participant_id/conversation_id`；对内用 `communicate` 向所属运行时汇报 | Web Chat 可直聊（`target: "sprite:<id>"`）；外部 IM 默认幕后，显式授权后强制署名发言；可接手主线交来的会话并直接回复 |
| **派生子分支** | 可派生泡泡、可升格/创建精灵 | 有界嵌套子泡泡（`depth <= 2`），不可创建精灵 | 可派生属于自己的泡泡，禁止创建二级精灵 |

---

## 2. 泡泡（Bubble）运行机制

### 2.1 缓存感知的工具可见性与边界收口

- **前缀缓存优先**：`context_mode='full'`（默认，`fresh_start=false`）的泡泡保持与主线逐字节一致的 `systemPrompt` 与工具定义，复用主线的 Prompt Prefix Cache，仅在运行时拦截禁调工具；`context_mode='fresh'` 或 `'participant'` 本身不复用主线前缀，直接通过 `ToolRegistry.scoped({ hideIntercepted: true })` 从工具定义中隐藏被拦截工具。
- **默认作用域边界**：
  - 普通泡泡默认拦截 `set_alarm`、`cancel_alarm`、`persona` 以及 `sprite` 工具（精灵的创建、升格、修改、归档、唤醒与授权）；
  - `communicate` 在泡泡内按作用域执行而不是拦截：只能联系所属运行时（`main`、`sprite:<id>`，嵌套泡泡为 `bubble:<父泡泡>`）、任意精灵（`sprite:<id>`，消息带泡泡出处送达，精灵可就此回复该泡泡）与自己派生的子泡泡（`bubble:<id>`），已绑定 `participant_id` 时还可回复该对象（及可选 `conversation_id`）；未绑定时拦截 `call_client_tool`，已绑定时将其锁定到该对象，并在 `prepareBatch` 阶段过滤被拒调用；
  - 潜意识模式泡泡（`MODE.md` 驱动）默认被拦截 `communicate`，结束时以 `bubble_done` 收尾（结论仅留档，不直达主线）；模式可在 frontmatter 用 `allow_communicate:` 开放受信任目标（当前支持所属运行时主线 `main` 以及受信任的内部服务地址 `attention:control`），开放后也仅能访问声明的这些目标——其余内部地址、用户与外部信道照常拒绝，加载时非法条目丢弃并告警；
  - 泡泡结束（`done`、`timeout`、`error`、`cancelled`、`promoted`）时自动调用 `BrowserSessionStore.closeByOwner(bubble.id)` 关闭该泡泡打开的浏览器会话，不影响主线与其他泡泡。
- **统一内部地址**：主线、精灵、泡泡共用 `communicate` 一套地址：`main`（主线）、`sprite:<id>`（精灵）、`bubble:<id>`（所属运行时内的泡泡，兼容裸 `bbl_…`）。主线给泡泡发消息即 `communicate(participant_id='bubble:<id>', ...)`，消息在泡泡下一轮作为普通沟通注入（见 2.2）；泡泡的汇报与合并消息以 `bubble:<id>` 为 `participant_id` 到达，主线照抄即可回复。精灵给泡泡发消息同样用 `bubble:<id>`，且不限于自己的泡泡库——泡泡跨运行时主动发起对话时精灵可就地回复，消息一律作为普通沟通送达；解析不到的 id 直接报错，不会漏入外部信道。`bubble_check` 省略 `bubble_id` 时列出活跃泡泡及其地址。
- **单泡泡用量与活动**：每个泡泡独立累计 `token_usage`（`input_tokens`、`output_tokens`、`cached_tokens`、`reasoning_tokens`），并记录实时 `activity` 与终态保留的 `last_activity`，透出至 `bubble_check`、合并消息、日志 `__meta__`、v3 `bubble_index.json` 与 `/api/admin/bubbles`。

### 2.2 内部上下文自动压缩与工具输出折叠

- 泡泡拥有独立的 `ShortTermMemory` 实例，继承主线的 token 水位、压缩比例与记忆树参数（`maxTokens`、`compressRatio`、`treeEnabled` 等）。
- **首轮不抢跑**：`full` 模式首轮调用前不提前压缩；每轮工具执行后若观测到输入 token 达到预算，则在泡泡内部压缩并维护记忆树脊柱，记录到该泡泡自己的交互日志，不触发主线潜意识也不修改主线短期记忆。
- **身份锚定**：初始身份消息携带系统管理的 `bubble_identity` pin，压缩后自动回注；检查点或结构化自纠延长轮次预算后，pin 与上下文中的身份消息同步更新为当前预算。压缩失败保留原记忆并短暂冷却重试。
- **指示锚定**：只有 spawn 时的初始指示被锚定——目标与身份一起由系统管理的 `bubble_identity` pin 携带，压缩或续跑后自动回注。运行期间由主线、父泡泡或宿主精灵下发的后续消息一律是普通沟通，随上下文自然压缩，不单独 pin；普通气泡消息的期限就是对话本身的期限。
- **超长工具输出折叠**：单次纯文本工具结果超过阈值（默认 16,000 字符）时，原子写入 `<logsDir>/bubbles/tool-results/<bubble_id>/<call_id>.txt`，向模型返回带路径的头部预览供 `read_file` 分页读取；`read_file`、`bubble_done`、`bubble_wait`、`bubble_wait_input`、`bubble_inspect`、`bubble_control` 永不折叠。

### 2.3 生命周期、持久化快照与跨重启自然续跑

```mermaid
stateDiagram-v2
    [*] --> running
    running --> waiting : bubble_wait_input
    waiting --> running : 收到消息或等待超时
    running --> done : bubble_done
    running --> timeout : 轮次 / 时间 / Token 预算耗尽
    running --> error : 执行异常
    running --> cancelled : 手动或级联取消
    running --> interrupted : 进程重启中断
    waiting --> interrupted : 进程重启中断
    done --> running : resume
    timeout --> running : resume
    error --> running : resume
    interrupted --> running : resume
    done --> promoted : sprite(promote)
    running --> promoted : sprite(promote)
    waiting --> promoted : sprite(promote)
```

- **版本化快照**：普通泡泡在创建、每轮结束、进入 `waiting`、续跑与终态时原子写入 `<logsDir>/bubbles/state/<id>.state.json`（默认保留最近 200 个终态快照），按 ID 查询时支持从磁盘水合。潜意识泡泡不写续跑快照。
- **重启恢复与中断通告**：启动时扫描快照目录，将遗留的 `running` 和 `waiting` 泡泡标记为 `interrupted`，清理末尾悬空未配对的 `assistant[tool_calls]` 链，并向主线推送一条本地化中断清单通知（遵循 `passive_mode` 与 `setup_mode`）。已告知对方由泡泡接手的泡泡（`handoff_notice_active` 随快照持久化）会在清单里标出「对方仍在等待回复」，续跑后仍会补发转交结束通知。
- **转交时的占位**：开启透明转交且对方正看着信道的「正在思考中…」占位时，泡泡接手会把这条占位原地改为「已转交给泡泡处理，泡泡正在思考…」而不是另发一条转交通知；占位保持打开，直到泡泡的回复覆盖它（见[信道说明](../channels/api-and-channels.md)）。
- **通用 `resume`**：`bubble_spawn(bubble_id=...)` 支持续跑 `done`、`timeout`、`error` 与 `interrupted` 泡泡（拒绝 `running`、`cancelled` 与已 `promoted` 泡泡），自动恢复完整上下文（含压缩后的记忆树）并按需重建 `Brain`；原 Provider 移除时自动回退到主线当前激活的 Provider/模型。

### 2.4 编排原语、挂起态与多维预算

- **同步等待与汇聚**：
  - `bubble_wait(bubble_ids, mode='all' | 'any', timeout_seconds)` 事件驱动等待一组泡泡完成，超时时返回仍在运行的 ID 与各自进度；
  - `bubble_spawn(..., wait=true, wait_timeout_seconds?)` 同步等待单次新建或续跑的泡泡。
- **零轮次 `waiting` 态**：泡泡内调用 `bubble_wait_input(reason?, timeout_seconds?)` 进入 `waiting` 挂起态，不消耗轮次；所有投递入口通过 `enqueueInbox()` 即时唤醒，支持绑定参与者消息、所属运行时经 `communicate` 下达的指示与等待超时恢复。
- **多维预算与异常抢救**：
  - `timeout_seconds`：wall-clock 硬超时，到期中断在途调用并以独立短超时信号执行 `autoSummarize()`（状态记为 `timeout`，与手动 `cancelled` 明确区分）。到期前按平均单轮耗时（泡泡自己的历史，其次该模型在 bubble 作用域的统计，最后按 60 秒）各提醒一次：剩约两轮时提示开始收尾，只剩一轮时要求立即 `bubble_done`；`bubble_wait_input` 的等待不会吃掉最后两轮；管理端暂停期间墙钟冻结。主线可用 `bubble_control(bubble_id, timeout_seconds?, max_cycles?)` 在运行中重新设定时间预算（`0` 取消）与轮次上限，延长后两次提醒重新计算；
  - `thinking_effort`：细粒度思考档位（透传至 `cloneForBubble` 并写入快照）；
  - `max_input_tokens`：单泡泡累计输入 token 软预算，触达后优雅停机并摘要；
  - 非取消异常时保留原始 `bubble.error`，并在已有实质进展时尽力做短超时摘要或回退至 `partial_results`，仍可后续 `resume`。

### 2.5 上下文装配、结构化交付、下钻与只读并发

- **选择性上下文装配**：`bubble_spawn(context_mode=...)` 支持 `full`（默认）、`participant`（仅保留绑定对象与会话相关消息并修复工具链）与 `fresh`（仅保留 pinned），不提供界限模糊的 `recent` 截断；`context_files` 将工作区内的指定文件注入上下文尾部（受工作区路径边界约束）。
- **结构化交付**：`bubble_done(artifacts=[...])` 声明产出路径、类型与说明；`bubble_spawn(output_schema=...)` 声明 JSON Schema 契约，最终结论首次校验不通过时给予一次带明细的自纠机会，再次失败则以 `error` 收尾并保留原始结果。
- **分页下钻**：`bubble_inspect(bubble_id, offset?, limit?)` 分页阅读完整交互日志（支持回退到活跃内存记录），突破 `bubble_check` 的 500 字符预览上限。
- **同轮只读并发**：标注 `concurrencySafe: true` 的连续只读工具（`read_file`、`list_directory`、`find_files`、`grep_files`、`search_web`、`fetch_url`、`query_memory`、`get_skill`、`bubble_inspect`、`bubble_check`）在同轮内并发执行，写工具与泡泡控制工具保持串行屏障，结果严格按原始调用顺序回填上下文。

### 2.6 Workspace 隔离、有界嵌套树与实时事件流

- **Workspace 隔离（`bubble_spawn(workspace=...)`）**：
  - `shared`（默认）：共享父级工作区；
  - `worktree`：在 Git 仓库下以纯参数数组执行 `git worktree add` 在 `<logsDir>/bubbles/worktrees/<id>` 创建独立分支 `bubble/<id>` 与工作树，并将该泡泡的 `fileTools` 与 `codeTools` 根目录绑定到该工作树；收尾采集 `git status --short`、`git diff --stat HEAD` 与新增提交写入合并消息；空工作树或取消时自动清理，有实质改动时保留供审阅，启动与快照裁剪时自动清扫孤儿工作树；
  - `tempdir`：在 `<logsDir>/bubbles/tmp/<id>` 分配隔离临时目录，取消或空目录时自动清理。
- **有界嵌套泡泡树**：每个泡泡记录 `parent_id`、`root_id` 与 `depth`，硬上限 `BUBBLE_MAX_DEPTH = 2`。一级泡泡通过与主线同 schema 的父作用域包装调用 `bubble_spawn`/`bubble_wait`/`bubble_cancel`/`bubble_control`，fork 自身 `stm` 与工作区；子泡泡通过 `communicate(participant_id='bubble:<父泡泡>')` 汇报，结果回传父泡泡 inbox；父泡泡仅能管理自身后代；取消或提前结束父泡泡会级联取消所有未终结子孙；深度达到 2 时拦截继续派生。
- **管理端 SSE 实时事件流**：`BubbleStore` 发布 `spawned`、`activity`、`checkpoint`、`waiting`、`resumed`、`promoted` 与终态事件；`GET /api/admin/bubbles/events` 以 SSE 向管理端首帧推送活跃快照并实时转发更新（支持 `scope` 与 `bubble_id` 过滤），Web 面板实时展示活动徽章、累计 token、`workspace_mode` 与父子深度缩进。

---

## 3. 精灵（Sprite）运行机制

### 3.1 诞生路径与权力边界

- **泡泡升格**（`sprite(action='promote')` 或管理端 `POST /api/admin/bubbles/:bubble_id/promote`）：将 `running`、`waiting`、`done`、`timeout`、`error` 或 `interrupted` 状态的普通泡泡升格为精灵，沉淀其上下文与结果作为初始短期记忆（泡泡自己的 `[BUBBLE MODE]` 身份不带入），合并宫殿并可选继承其独立工作区；`transfer_participant=true` 时把泡泡正在处理的参与者会话真正交给精灵（见 3.4）。原泡泡标记为 `promoted` 并关联 `promoted_sprite_id`（保留 worktree 不被清理，禁止再次 `resume`）。潜意识泡泡与 `cancelled` 泡泡不可升格。
- **直接创建**（`sprite(action='create')` 或管理端 `POST /api/admin/sprites`）：跳过泡泡试用期直接创建精灵。
- **权力边界**：仅主线与人类照看者有权创建、升格、修改、归档、唤醒或授权精灵。精灵运行时过滤固定黑名单 `restart_self`、`sprite` 及旧名 `sprite_delete` / `sprite_spawn` / `sprite_sleep` / `sprite_wake`，其余宿主启用的工具都会装入：包括 `execute_code` 等代码工具、Web、视觉、浏览器、人物，以及宿主注入的 `call_client_tool`。需要运行时上下文的工具按精灵自身作用域构造：代码任务绑定精灵的工作区，浏览器会话绑定精灵的会话所有者；Web 工具读取宿主的实时搜索配置。精灵因此不能二级繁殖；浏览器会话在归档时关闭，代码任务在归档时终止。活跃精灵数量受 `AGENT__MAX_ACTIVE_SPRITES`（默认 `5`）约束。
- **一个 `sprite` 工具**：`list` / `create` / `promote` / `update` / `archive` / `unarchive` / `authorize` / `transfer` / `release` 都是同一个工具的 `action`，描述里讲清各自适用场景；该工具只在主线运行时注册，精灵的工具表不包含它，直接调用也会被拦截。`full` 模式泡泡为了复用提示词前缀缓存仍保留它的 schema，但调用会被拒绝；`fresh` / `participant` 模式会隐藏被拦截的工具。
- **命名规则**：显示名像给真实生命取名一样对待——不与现有精灵重名（忽略大小写与空白），不与主线自己的名字相同，不能是地址或保留字（`main`、`*:control`、`sprite:*`、`bubble:*`），最长 32 个字符；可附 `name_meaning` 记下名字的寓意，写进精灵的身份认知。主线与精灵的沟通一律走 `communicate`，地址为 `sprite:<id>`。

### 3.2 状态机、事件驱动与分层提示词

- **状态机**：`active`（运行中） ↔ `sleeping`（空闲休眠，零模型调用） ↔ `archived`（归档封存，停循环、取消其泡泡、保存快照并释放内存，随时可 `unarchive` 恢复）。归档时它接手的会话全部交还主线，唤醒后不会自动收回。
- **防空转原则**：精灵默认 `allow_tick=false`、`passiveMode=true`，不接收主线 `<tick>`，仅由主线消息、同伴精灵消息、本机照看者直聊、已接手会话的外部消息、精灵自己的触发器命中，或照看者在精灵详情页点击“继续运行”（手动补一次心跳）来唤醒。潜意识默认仅启用压缩前 `summarize`。
- **分层 System Prompt**：`SpriteSystemPromptBuilder` 组合共享底座（工具协议、`LANGUAGE_POLICY`、环境、信道说明 `[CHANNELS]`、Skills/Palaces 注册表）与精灵专属层（名字与寓意、「由宿主所取」、职责、性格、`system_prompt_overlay`、搭档关系说明、授权范围、自有文件路径、独立 `thinking.md`），默认不注入主动 `<tick>` 生存本能。身份段末尾有一行不可删的锚定（自己的地址 `sprite:<id>` 与宿主地址），无论模板如何调整都成立；准则沿用主线里同样适用的纪律（思考完直接行动、回复前核对焦点、按人建立认知、任务工具）。精灵与主线共用同一套工具协议，只输出正文同样会收到「必须调用工具」的纠正（连续 5 次后休息），而不是让回复无声丢失。
- **提示词模板**：每个精灵可以有自己的模板（清单字段 `prompt_template`，空串为默认布局）。模板每行一个 `{{变量}}`，变量取 `OVERLAY`、`IDENTITY`、`PARTNERSHIP`、`GUIDELINES`、`AUTHORIZATION`、`THINKING`、`ENVIRONMENT`、`LANGUAGE_POLICY`、`SKILLS`、`PALACES`（也可用 `{{变量_CONTENT}}` 只取正文），规则与主线模板相同：变量单独占一行、只出现一次；此外必须包含 `IDENTITY`、`GUIDELINES`、`LANGUAGE_POLICY`。默认布局把 `OVERLAY`（主线为它写的专属定位）放在最前面；自定义模板若没有给 `OVERLAY` 留位置，这段文字并入身份段而不是丢失。模板可经 `sprite(action='update', prompt_template=...)`、`PATCH /api/admin/sprites/:id` 或 `PUT /api/admin/sprites/:id/system-prompt` 修改，从精灵的下一轮开始生效。

### 3.3 独立持久化目录与长期记忆分域

```text
data/sprites/<sprite_id>/
├── manifest.json              # 版本化元数据（v2：身份与名字寓意、状态、模型、宫殿、工作区、授权白名单、提示词模板、来源泡泡）
├── identity/                  # 精灵专属身份文件
├── thinking.md                # 精灵独立维护的思维框架
├── short_term_snapshot.json   # 独立短期记忆、pinned items 与多分辨率记忆树
├── tasks.json                 # 精灵独立任务板
├── alarms.json                # 精灵独立统一触发器（v2，兼容旧版数组）
├── web_chat_participants.json # 记住的前台直聊参与者，重启后仍可回复
└── logs/                      # 精灵交互日志与其派生泡泡的日志/状态
```

- **短期记忆、记忆树、`thinking.md`、任务、触发器与泡泡**：100% 独立持久化，互不污染。精灵的 `workspace_path` 只是建议工作目录、相对路径基点和系统提示中的工作起点，不是文件操作的硬边界：`read_file`、`write_file` 等文件工具按运行进程用户的权限访问任意路径，提示词会建议精灵优先维护自己的 `thinking.md` 与身份目录、尽量不改写宿主的身份/记忆/任务/闹钟和其他精灵的目录，但不再因此拒绝写入。这是行为提示，不是安全边界；隔离依靠运行进程的最小权限账户或容器。
- **长期记忆同库分域**：共享底层 `MemoryEngine`（file / sqlite / chroma），通过 `owner` 命名空间隔离（主线沿用 `AGENT_USER_ID`，共享域为 `shared`，精灵为 `sprite:<id>`）：
  - 精灵通过 `createScopedView` 默认读写自身域，可显式写入 `shared` 域，自动回忆覆盖自身域与认领宫殿对应的共享域；
  - 主线可通过 `query_memory` / `manage_memory` 的可选 `owner` / `scope` 参数按需检索精灵域或读写共享域。

### 3.4 通信与对外信任边界

- **内部协作复用 `communicate`**：主线地址为 `main`，精灵地址为 `sprite:<id>`。主线 ↔ 精灵与精灵 ↔ 精灵统一经 `spriteMessaging.ts` 进程内直投并唤醒目标，主线入站标注 `source='sprite'`，主线的 `list_connections` 同步展示活跃/休眠精灵。每个精灵的 `list_connections` 只展示它实际能联系的对象：`main`、其他未归档精灵，以及命中其通信白名单、接手会话或已记住的 Web 直聊对象的外部连接；不展示自身、归档精灵、未授权联系人或宿主控制地址。
- **Web Chat 前台直聊**：网页端通过 `GET /api/chat/sprites` 列出全部非归档精灵，并用统一的 `POST /messages`（`target: "sprite:<id>"`）与 `GET /sse/:participant_id` 直接对话。这是与 `/profile`、`/messages`、`/sse` 相同的第一方前台通道，按通信令牌鉴权（本地未配置实例保持开放），不占用、也不污染 `authorized_participants` / `bound_participants`。直聊参与者记录在精灵目录的 `web_chat_participants.json`（最多 200 个最近的 ID），重启后仍可回复。
- **出站归属协议**：顶层 `actor` / `actor_name` 说明“谁在说话”（`main`、`sprite:<id>`、`bubble:<id>` 及显示名），顶层 `conversation_id` 说明“属于哪个会话”（主线为 `null`，精灵直聊为 `sprite:<id>`）。`extra` 只承载信道级事件或元数据（`handoff`、`connection_status`、桌面 `request_id`），不再注入 `extra.sprite`；Web Chat 前端只按顶层 `conversation_id` 分流，并从顶层 `actor` / `actor_name` 读取说话者。
- **外部 IM 默认幕后 + 授权署名**：
  - 宿主控制地址（`*:control`，如 `openai:control`、`weixin:control`）对精灵永久拒绝；
  - 既不在 `authorized_participants` 白名单、也不属于精灵接手会话或已记录直聊对象的外部对象一律拒绝（引导精灵联系 `main` 转达）；
  - 经 `sprite(action='authorize')` 或管理端授权后对外发声时，强制附加本地化精灵署名头；只有真正的直聊回复才使用专属线程、省略署名，并以顶层 `actor` / `actor_name` 标注身份，绝不冒充主线。
- **接手会话（转交）**：主线用 `sprite(action='transfer', sprite_id, participant_id, conversation_id?, handover_note?)`（或管理端 `POST /api/admin/sprites/:id/transfer`）把某个参与者的会话交给精灵，记录在清单的 `bound_participants` 里：
  - 交接后该会话的入站消息在主线 inbox 里被精灵路由优先认领，直接进入精灵并唤醒它，消息保留原信道 `source`；精灵可直接回复该参与者，无需白名单。`conversation_id` 可只交接一个会话，省略则交接该参与者的全部会话（整参与者绑定吞并它已有的单会话绑定）；
  - 同一个 `w:<clientId>` 既可能被主线转交、也可能直接与精灵对话；精灵在内存中记录 `(spriteId, participantId)` 最近的入站模式（`direct` / `handover`），模型省略 `conversation_id` 时据此判断该回复属于直聊线程还是接手会话；
  - 宿主控制通道与内部地址不能交接；该会话正由活跃泡泡处理、或已交给别的精灵时拒绝并指明是谁；主线也不能再把已交接的会话绑定给泡泡；
  - `handover_note` 把对方当前的来龙去脉立刻转告精灵并唤醒它；
  - 对外表现：对方正看着信道的「正在思考中…」占位时原地改为「已转交给 X，X 正在思考…」；否则对符合透明转交规则的参与者发一条开始通知；
  - `sprite(action='release', ...)`（或 `POST /api/admin/sprites/:id/release`）把会话收回主线，并通知对方精灵已处理完；归档精灵时自动交还其全部会话。

### 3.5 精灵模型切换

- 每个精灵可在清单里独立配置 `provider` / `model` / `thinking_effort`，留空继承主线；未配置时与主线共用当前模型与思考强度。
- `SpriteManager.updateModel()` 负责校验 provider、计算继承后的有效模型、热切换已加载精灵的 brain 并同步 `runtime.state`，同时把结果写回 `manifest.json`；已加载精灵的在途可中断调用会随模型切换中止。
- 主线可通过 `switch_model(sprite_id=...)`（支持裸 `spr_...` 或 `sprite:spr_...`，`provider=""` 表示恢复继承主线）、`POST /switch_model`（带 `sprite_id`）、`POST /api/admin/model/switch?sprite=<id>`、`PATCH /api/admin/model?sprite=<id>`、`PATCH /api/admin/sprites/:id` 与 `sprite(action='update', provider=..., model=..., thinking_effort=...)` 调整精灵模型。精灵自己的 `switch_model` 不能指定 `sprite_id`，其自身切换会同步回清单。
- 管理端「模型设置」页通过共享对象切换器（`?subject=<spriteId>`）在主线与精灵之间切换；精灵面板只覆盖主模型与思考强度，摘要、视觉、记忆 LLM 与失败降级链继续继承主线。

### 3.6 同进程承载与管理界面

- `SpriteManager` 在现有单进程内托管多个轻量 `AgentRuntime`，共享宿主 Provider 池、Channel 总线、Server、`MemoryEngine`、`BrowserSessionStore` 与 Skills/Palaces 加载器；随主进程统一启动恢复、暂停/恢复与优雅停机。
- 管理端提供 `/api/admin/sprites` 系列接口与 `POST /api/admin/bubbles/:bubble_id/promote`（详见 [API 参考](../channels/api-reference.md)），以及 Web 后台「关系 → 搭档（Sprites）」独立页面（详见 [Web 管理后台](../guides/README.md)）。精灵页只负责管理、观测与授权；对话统一入口是 Web Chat 的 `/?chat=sprite:<id>`，不再嵌入控制台聊天面板。

### 3.7 独立统一触发器

- **独立存储与引擎**：每个精灵在 `data/sprites/<id>/alarms.json` 维护自己的统一触发器（v2 格式，启动时兼容旧版顶层数组）。加载精灵时创建独立的 `TriggerStore` 与 `TriggerEngine`；主线与各精灵的 `set_alarm`、`list_alarms`、`cancel_alarm` 以及 `/api/admin/alarms?sprite=<id>` 只作用于该对象，互不覆盖。
- **转交会话的消息观察隔离**：消息、未回复与静默触发器通过所属运行时的 `InboxWatcher` 只读观察入站事件。已转交给精灵的会话由精灵接收，因此只会唤醒精灵自己的触发器；主线和其他精灵看不到这条消息，也不会误撤防自己的 `no_reply`。
- **工作区与路径提示**：`file` 触发器相对该精灵的建议工作目录解析路径，也允许指向该目录之外的绝对路径或 `..` 路径；宿主和同伴精灵目录不再被硬拦截。仍保留防止自触发循环的状态、日志、依赖目录保护；归档后不保留任何监听。
- **Webhook 与归档拆除**：Webhook 回调由接收路由按摘要匹配到所属运行时的引擎，只有活跃精灵参与路由。归档精灵会停止循环、取消其泡泡、关闭 watcher/Webhook 源并释放运行态，原回调地址随即返回 `404`；唤醒后从 `alarms.json` 重新挂载。
- **策略与唤醒**：精灵触发器与主线共用同一策略门控（`max_fires`、`expires_at`/`on_expire`、`cooldown_seconds`、`debounce_ms`、`active_window`）和本地化唤醒格式。命中后消息进入精灵 inbox 并唤醒休眠精灵，沿用该精灵自己的上下文、记忆域与模型。

[← 返回项目首页](../../README.md)
