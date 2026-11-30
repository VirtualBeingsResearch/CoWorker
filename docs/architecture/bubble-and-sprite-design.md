# Bubble 演进与精灵（Sprite）机制设计提案

中文 · [English](bubble-and-sprite-design.en.md)

[← 返回架构与核心概念](README.md)

> 状态：**已实现（架构设计参考）**。本文记录 Coworker 将 Bubble 补齐至标准 Subagent 能力并引入「精灵（Sprite）」持久化搭档机制的设计依据、边界约束与分阶段实施记录。面向用户的最新行为说明请以[核心概念与能力](concepts.md)、[虚拟生命理念与生命架构](lifeform-philosophy.md)和[API 参考](../channels/api-reference.md)为准。

## 1. 背景与设计目标

Coworker 当前的泡泡（Bubble）机制已经具备上下文分叉、独立 `Brain` 克隆、记忆宫殿（Palace）挂载与确定性回写、`participant_id/conversation_id` 透明转交、阶段检查点（checkpoint）续期以及潜意识 `MODE.md` 调度等能力。

但对照成熟的 Subagent 体系，当前泡泡仍存在明显短板：

- **边界与资源回收不完整**：普通泡泡默认未拦截部分会修改主线全局状态的工具（如 `set_alarm`/`cancel_alarm`、`persona`、`bubble_cancel`），`call_client_tool` 缺少通道绑定校验；泡泡退出时不会关闭其在 `BrowserSessionStore` 中打开的浏览器会话；泡泡内调用 `bubble_spawn` 会误用主线的 `shortTerm` 和 `inbox`。
- **长程稳定性与续跑受限**：泡泡内部 `ShortTermMemory` 尚无自动压缩与超长工具输出折叠；缺少 wall-clock 超时、`thinking_effort` 细粒度控制和 token 预算；泡泡状态纯内存（`MAX_HISTORY = 20`），重启即丢失活跃泡泡，且仅允许在宽限期内续跑 `timeout` 状态的泡泡。
- **编排原语与隔离能力不足**：纯异步推送，缺少同步等待/汇聚（`bubble_wait`）与零轮次消耗的 `waiting` 挂起态；缺少工作区隔离（如 `git worktree`）、结构化交付契约、按需下钻日志以及同轮只读工具并发。
- **缺乏“长期驻留搭档”层**：如果为了扮演专职角色而给泡泡硬塞大量静态 Profile 和精简 System Prompt，既会破坏 fork 场景的 Prompt Prefix Cache，也不符合[虚拟生命理念与生命架构](lifeform-philosophy.md)的演进方向。

本提案确立四条核心设计原则：

1. **缓存优先的工具可见性**：`fresh_start=false`（从主线 fork）的泡泡保留完整 System Prompt 与工具定义以复用主线 KV Prefix Cache，通过运行时拦截控制边界；仅在 `fresh_start=true`（全新上下文，本无前缀缓存可复用）时从 schema 中隐藏被禁工具。
2. **用「泡泡 → 精灵」双层模型替代静态 Subagent Profile**：泡泡保持轻量、统一的任务级并行思维形态；当某项工作需要专属身份、独立 System Prompt 与长期持续存在时，将泡泡**升格**为完全持久化的**精灵（Sprite）**。
3. **持久化、重启通告与通用 Resume 打通**：将泡泡快照持久化、进程重启中断通告和任意终态/中断态可续跑合并为统一生命周期闭环。
4. **明确边界、按小步 PR 演进**：先稳固 Bubble 工程底座，再推进编排与隔离，最后独立落地 Sprite 机制。

---

## 2. 三层认知模型：主线、泡泡与精灵

```mermaid
flowchart TB
    main["主线 Main (核心生命体)"]
    bubble["泡泡 Bubble (临时并行思维分支)"]
    sprite["精灵 Sprite (持久化协作者/新搭档)"]
    sbubble["精灵泡泡 (精灵的并行思维分支)"]
    palace["记忆宫殿 Palace (静态领域工作台)"]

    main -->|"bubble_spawn (fork / fresh)"| bubble
    bubble -->|"bubble_done / bubble_send"| main
    bubble -->|"bubble_promote (升格)"| sprite
    main -->|"直接孵化 / communicate"| sprite
    sprite -->|"communicate (sprite:id)"| main
    sprite -->|"bubble_spawn"| sbubble
    sbubble -->|"结果回传所属精灵"| sprite
    palace -.挂载/回写.-> bubble
    palace -.认领/常驻.-> sprite
```

| 维度 | 主线（Main） | 泡泡（Bubble） | 精灵（Sprite） |
|---|---|---|---|
| **定位** | 唯一核心生命体（“我”） | 同一自我的临时并行思维分支 | 搭档招来或升格出的持久化“新搭档” |
| **身份与提示词** | 唯一核心身份，含主动生存本能与 `<tick>` | 继承父级身份与提示词（fork 时保前缀缓存） | 独立名字、角色定位、专属 System Prompt 片段与 `thinking.md` |
| **持久化** | 永久持久化（`data/`） | 快照持久化、重启通告、跨重启可续跑，但以完成任务为终点 | 完全持久化（`data/sprites/<id>/`），含独立记忆树、任务、闹钟与日志 |
| **自主性** | 主动生存型（接收 `<tick>` 与全套潜意识） | 有轮次/时间预算的目标驱动型 | 默认事件/闹钟驱动，无事 `sleep` 零消耗，不接收 `<tick>` |
| **对外通信** | 默认承接全部外部渠道 | 仅可回复显式绑定的 `participant_id/conversation_id` | 本机 Web/Desktop 可直聊；外部 IM 默认幕后，显式授权后署名发言 |
| **派生子分支** | 可派生泡泡、可升格/孵化精灵 | 有界嵌套子泡泡（`depth <= 2`），不可创建精灵 | 可派生属于自己的泡泡，不可再繁殖二级精灵 |

---

## 3. Bubble 能力补齐详细设计

### 3.1 缓存感知的工具可见性、权限收口与资源回收

1. **缓存感知隐藏（`ToolRegistry.scoped()`）**：
   - 新增 `hideIntercepted?: boolean` 选项。
   - `fresh_start=false` 时保持 `hideIntercepted=false`，确保 `systemPrompt` 与 `tools` 定义与主线逐字节一致，最大化 Prompt Prefix Cache 命中率，通过运行时 intercept 阻断禁调工具。
   - `fresh_start=true` 时启用 `hideIntercepted=true`，直接从 `definitions()` 中移除被拦截工具，减少 schema token 消耗并降低误调概率。
2. **默认工具权限收口**：
   - 普通泡泡默认拦截：`set_alarm`、`cancel_alarm`、`persona`、`bubble_cancel`（避免误取消兄弟泡泡）。
   - `call_client_tool` 增加与 `communicate` 一致的 `participant_id` / `conversation_id` 绑定校验；未绑定目标时拦截。
   - 在有界嵌套泡泡树落地前，普通泡泡默认拦截 `bubble_spawn`，避免闭包误 fork 主线上下文与结果错投。
3. **浏览器会话确定性回收**：
   - 在 `BrowserSessionStore` 增加 `closeByOwner(owner: string): Promise<number>`。
   - 在 `BubbleMiniLoop.cleanupScope()` 中调用 `closeByOwner(bubble.id)`，确保泡泡完成、超时、出错或取消时释放所有由该泡泡创建的浏览器实例。
4. **单泡泡用量与实时活动**：
   - 在 `Bubble` 记录累计 `token_usage`（`input_tokens`、`output_tokens`、`cached_tokens`、`reasoning_tokens`）以及实时 `activity`（如 `thinking`、`tool:<name>`、`waiting`）。
   - 将上述信息透出到 `bubble_check`、`buildMergeMessage`、日志 `__meta__` 以及 `/bubbles` 管理接口。

### 3.2 泡泡内部上下文自动压缩

- 为泡泡的 `ShortTermMemory` 接入与主线一致的 token 水位检测、比例压缩与记忆树脊柱，并对超长工具输出实施落盘折叠（保留头部预览与 `read_file` 路径）。
- 关键约束：
  - 将 `bubble.identity` 与核心目标标记为锚定内容，压缩后保持可见。
  - 仅在泡泡自身达到上下文水位预算时触发压缩，不破坏 `fork` 初期的前缀缓存。
  - 泡泡内部压缩**不触发**主线的潜意识 `summarize` 或修改主线短期记忆快照。

### 3.3 泡泡持久化、通用 Resume 与重启自然续跑

1. **状态机扩展**：
   ```mermaid
   stateDiagram-v2
       [*] --> running
       running --> waiting : bubble_wait_input
       waiting --> running : 收到消息 / 唤醒
       running --> done : bubble_done
       running --> timeout : 轮次或时间耗尽
       running --> error : 执行异常
       running --> cancelled : 手动或级联取消
       running --> interrupted : 进程重启中断
       waiting --> interrupted : 进程重启中断
       done --> running : resume (追问续跑)
       timeout --> running : resume
       error --> running : resume
       interrupted --> running : resume (重启后自然续跑)
       done --> promoted : bubble_promote (升格为精灵)
       running --> promoted : bubble_promote (升格为精灵)
   ```
2. **快照持久化**：
   - 每个泡泡在关键边界（创建、每轮结束、进入 `waiting`、终止）原子写入状态快照（例如 `data/logs/bubbles/<id>.state.json` 或独立快照目录），保存元信息、`stm` 序列化状态（`primary`、`pinned_items`、`tree`）、绑定对象、挂载宫殿、workspace 元数据与阶段结论。
   - 移除纯内存 `MAX_HISTORY = 20` 对可查询/可续跑历史的硬截断，改为基于磁盘索引与保留期/条数清理策略管理。
3. **重启检测与中断通告**：
   - 启动时扫描持久化的泡泡快照，将仍处于 `running` 或 `waiting` 的泡泡标记为 `interrupted`（同时清理残留的悬空 `tool_calls` 链）。
   - 向主线 `inbox` 推送一条「重启前中断的泡泡清单」系统通知（含 ID、目标、已用轮次、绑定对象与续跑提示），由主线决定是否自然续跑或放弃。
4. **通用 Resume**：
   - 放开 `store.resume()` 仅限 `timeout` 且在 300 秒内存窗口内的限制，统一支持 `done`、`timeout`、`error`、`interrupted` 状态的泡泡按 `bubble_id` 携带新指令续跑，从持久化快照恢复完整内部上下文。

### 3.4 编排原语、等待态与多维预算

- **同步等待与汇聚（`bubble_wait`）**：
  - 新增 `bubble_wait(bubble_ids: string[], mode?: 'all' | 'any', timeout_seconds?: number)`；同时可选在 `bubble_spawn` 上提供 `wait?: boolean`（单次短子任务便捷等待）。
  - 支持主线一次性扇出多个并发泡泡后原子等待收齐结果，避免反复 `sleep`/唤醒。
- **零轮次挂起态（`waiting`）**：
  - 新增泡泡内工具 `bubble_wait_input(reason?: string, timeout_seconds?: number)`。调用后泡泡进入 `waiting` 态并暂停消耗轮次，直到收到绑定 `participant_id` 的新消息、主线/兄弟泡泡的 `bubble_send` 或等待超时才自动唤醒继续循环。
- **多维预算与异常降级**：
  - `bubble_spawn` 支持 `timeout_seconds`（wall-clock 硬超时）、`thinking_effort`（细粒度思考档位，透传至 `cloneForBubble`）以及可选 `max_input_tokens` 软上限。
  - 捕获非取消类异常时，保留已提交的 `partial_results`，若已有实质执行过程则尝试执行一次低成本降级摘要并允许后续 `resume`。

### 3.5 选择性上下文装配、结构化交付、下钻与只读并发

- **选择性上下文装配**：
  - `bubble_spawn` 增加 `context_mode: 'full' | 'participant' | 'fresh'`（兼容已有 `fresh_start` 布尔参数）：
    - `full`（默认）：完整继承主线短期上下文，优先命中前缀缓存；
    - `participant`：仅提取与指定 `participant_id`（及可选 `conversation_id`）相关的消息与 pinned items；
    - `fresh`：全新开始，仅保留 pinned items，并自动隐藏被禁工具。
  - 明确不引入边界模糊的 `recent` 按轮次硬截断模式。
  - 支持可选 `context_files?: string[]`，在泡泡启动时注入指定文件列表或内容引用。
- **结构化交付与按需下钻**：
  - `bubble_done` 增加可选 `artifacts?: Array<{ path: string; kind?: string; description?: string }>` 与可选 `output_schema`（在 `bubble_spawn` 声明时，对最终 `result` 做 JSON Schema 校验，不通过则反馈给泡泡修正一次）。
  - 新增主线只读工具 `bubble_inspect(bubble_id, offset?, limit?)`，分页读取泡泡交互日志中的思考摘要、工具调用与输出，解除 `bubble_check` 500 字符截断对核查证据的限制。
- **同轮只读工具并发**：
  - 在 `Tool` 接口上增加可选元字段 `concurrencySafe?: boolean`（标注只读、无共享写副作用的工具，如 `read_file`、`list_directory`、`find_files`、`grep_files`、`search_web`、`fetch_url`、`query_memory`、`get_skill`）。
  - `BubbleMiniLoop.executeTools()` 对同一轮连续的 `concurrencySafe` 调用并发执行，并严格按原调用顺序回填 `tool` 结果消息。

### 3.6 Workspace 隔离与有界嵌套泡泡树

- **Workspace 隔离**：
  - `bubble_spawn` 支持 `workspace?: 'shared' | 'worktree' | 'tempdir'`（默认 `shared`）。
  - `worktree` 模式在 Git 仓库下为该泡泡自动创建独立分支与工作树（如 `.coworker/worktrees/<bubble_id>`），将该泡泡的 `fileTools` 与 `codeTools` 根目录绑定到该工作树；收尾时在合并结果中附带分支名与 `git diff --stat` 摘要供主线审阅合并；清理或显式回收时安全移除 worktree。
  - `tempdir` 模式分配独立临时目录用于脚本实验或临时产物处理。
- **有界嵌套泡泡树**：
  - `Bubble` 增加 `parent_id: string | null`、`root_id: string`、`depth: number`，硬上限 `depth <= 2`（主线为 0，一级泡泡为 1，二级子泡泡为 2；达到上限时隐藏/拦截 `bubble_spawn`）。
  - 泡泡内部重建作用域化的 `bubble_spawn` / `bubble_wait` / `bubble_cancel`：fork 当前父泡泡的 `stm`，结果 `autoMerge` 回推到父泡泡的 `inbox` 而非主线；取消父泡泡时级联取消所有活跃子孙泡泡。

### 3.7 管理端实时事件流

- 扩展管理端 SSE/WS 事件流，实时推送泡泡生命周期变化（`spawned`、`activity`、`checkpoint`、`waiting`、`resumed`、`done`/`error`/`timeout`/`cancelled`）、实时累计 token 消耗与 `parent_id` 父子拓扑，替换纯轮询查看体验。

---

## 4. 精灵（Sprite）机制详细设计

### 4.1 概念定位与诞生路径

精灵不是死板的角色模板，而是主线在持续协作过程中主动“招来或培养出的新搭档”——它拥有与主线同级的运行时能力、独立的身份与 System Prompt、以及完全持久化的数据目录。

两种诞生路径：

1. **从泡泡升格（`bubble_promote`，核心路径）**：
   - 主线（或人类照看者）对一个运行中或已完成的泡泡发起升格，指定 `name`（名字）、`role`（一句话职责）、`system_prompt_overlay`（专属定位、工作风格与边界），可选指定默认 `provider/model/thinking_effort`、认领的 `palaces` 以及默认 `workspace`。
   - 系统创建持久化目录 `data/sprites/<sprite_id>/`，将该泡泡的上下文与成果沉淀为精灵的初始短期记忆与 `identity/`，可选接管原泡泡绑定的 `participant_id/conversation_id` 或 `worktree`，原泡泡标记为 `promoted` 并关联 `sprite_id`。
2. **直接孵化（`sprite_create`，补充路径）**：
   - 主线或人类照看者直接创建新精灵，跳过泡泡试用期。

**权力边界**：只有**主线**与**人类照看者**有权创建、升格、暂停、归档或解散精灵；精灵**禁止**自行创建二级精灵（防止自我繁殖失控），并受全局最大活跃精灵数配置约束。

### 4.2 状态机与自主性边界（防空转原则）

- **状态机**：`active`（运行中） ↔ `sleeping`（空闲休眠，零 token 消耗） ↔ `archived`（归档封存，卸载运行态仅留磁盘档案，随时可唤醒）。
- **事件/契约驱动（与主线的核心差异）**：
  - 主线保留主动生存本能与 `<tick>` 周期唤醒。
  - 精灵默认**不接收 `<tick>`**，仅由显式事件唤醒：收到主线消息、同伴精灵消息、被授权外部对象的消息、人类直聊消息、或精灵自己设定的闹钟。
  - 事务处理完毕后，精灵调用 `sleep` 进入深度休眠，空闲期间零模型调用。
  - 精灵默认潜意识策略仅启用**压缩前 `summarize`**（沉淀经验防丢失），默认关闭自由发散 `explore`、`meta` 等周期反思模式（可按单个精灵在管理端显式开启）。

### 4.3 身份与 System Prompt 分层

精灵的 System Prompt 采用“共享底座 + 精灵专属层”拼装，不复制维护两套协议：

1. **共享底座**：工具调用协议、语言策略（`LANGUAGE_POLICY`）、数据与安全边界、环境信息。
2. **精灵专属层**：
   - 精灵自身身份（`data/sprites/<id>/identity/`：名字、角色定位、专属行为准则与性格）；
   - 与主线的搭档关系说明（明确自己是谁、主线是谁、如何协作与汇报）；
   - 精灵自主维护的思维框架 `data/sprites/<id>/thinking.md`；
   - 精灵专属授权说明（可访问的工作目录、已授权的通信对象、认领的记忆宫殿）。

### 4.4 记忆与资产边界

每个精灵拥有完全独立的运行时目录 `data/sprites/<sprite_id>/`：

```text
data/sprites/<sprite_id>/
├── manifest.json              # 元数据：id、name、role、status、model、auth、workspace、promoted_from
├── identity/                  # 精灵专属身份与 system prompt 片段
├── thinking.md                # 精灵自己维护的思维框架
├── short_term_snapshot.json   # 独立短期记忆、pinned items 与多分辨率记忆树
├── tasks.json                 # 精灵独立任务板
├── alarms.json                # 精灵独立闹钟
└── logs/                      # 精灵交互日志与其派生的泡泡日志
```

- **短期记忆、记忆树与 `thinking.md`**：100% 独立，重启完整恢复，不与主线互相污染。
- **长期记忆（同库分域）**：共享底层 `MemoryEngine`（file / mem0 + Chroma），每条记忆增加 `owner` 命名空间（`main`、`sprite:<id>`、`shared`）：
  - 精灵自动回忆默认检索「自己域 + 认领宫殿对应的共享域」；
  - 精灵显式写入默认落入自己域，跨搭档通用事实或宫殿沉淀可写入 `shared` 域；
  - 主线可按需检索任意精灵的记忆域，实现透明协同。
- **Skills 与 Palaces**：共享 `.coworker/skills` 与 `.coworker/palaces` 基座；精灵可认领一个或多个宫殿作为长期职责领域。

### 4.5 通信与对外信任边界

- **内部协作复用 `communicate`**：
  - 每个精灵注册规范内部地址 `sprite:<sprite_id>`（主线地址 `main`）。
  - 主线 ↔ 精灵、精灵 ↔ 精灵统一使用 `communicate` 异步交流，复用已有的收发件箱、附件传递与交互日志模型，不向模型额外堆叠重复通信工具。
- **对外通信双轨权限**：
  - **本机前台直聊（Web / Desktop）**：人类照看者可在界面搭档列表中直接查看并与任意精灵对话。
  - **外部 IM 信道（企微 / 微信 Claw / Telegram 等）**：默认**幕后模式**（禁止精灵直接对外发声，需经主线转达）；仅当主线或人类照看者显式授予指定 `participant_id` / 会话 / 群聊白名单后，该精灵才可直接回复对应对象，且出站消息**必须显式标识精灵身份**，绝不冒充主线本人。

### 4.6 工具、模型、工程承载与产品形态

- **独立模型与泡泡能力**：每个精灵可独立配置默认 `provider` / `model` / `thinking_effort`；精灵可以调用 `bubble_spawn` 派生属于自己的并行泡泡（结果回传给该精灵，不干扰主线）。
- **宿主级权限收敛**：精灵默认禁止 `restart_self`、禁止调用宿主控制通道（如 `openai:control`、`weixin:control`）、禁止修改全局管理员配置。
- **同进程多实例承载**：在现有单进程内通过 `SpriteManager` 管理多个轻量 `AgentRuntime` 实例，共享 Provider 池、Channel 总线、Server、Browser 与 Memory 底层引擎；处于 `sleeping` / `archived` 态的精灵仅占极少量内存或完全卸载至磁盘。
- **前端与管理端产品形态**：
  - 侧边栏在主线下方展示「搭档（Sprites）」列表（名字、一句话职责、活跃/休眠/归档状态灯、未读数、今日 token 消耗）；
  - 点击进入单个精灵可直聊并查看其独立的记忆树、任务板、闹钟、日志及它派生的泡泡；
  - 泡泡依然挂载在各自父级（主线或具体精灵）下作为瞬态执行记录呈现。

---

## 5. 分阶段实施计划与 PR 切分

遵循“每个分支与 PR 只包含一个逻辑改动”的贡献规范，整体拆分为 4 个里程碑、10 个聚焦 PR：

| 里程碑 | PR | 主题 | 核心改动范围与验收要点 |
|---|---|---|---|
| **Milestone A**<br/>边界与资源底座 | **PR 1** | 泡泡作用域收口、缓存感知隐藏与资源回收 | `ToolRegistry.scoped({ hideIntercepted })`（`fresh_start` 隐藏、`fork` 保缓存）；补全默认拦截与 `call_client_tool` 校验；`BrowserSessionStore.closeByOwner` 回收；`Bubble` 累计 `token_usage` 与实时 `activity` 透出 |
| **Milestone B**<br/>稳定性与自然续跑 | **PR 2** | 泡泡内部上下文自动压缩 | `BubbleMiniLoop` 接入水位检测、自动压缩与超长工具输出折叠；锚定 `bubble.identity`；不触发主线潜意识 |
| | **PR 3** | 泡泡持久化、通用 Resume 与重启通告 | 泡泡快照落盘与磁盘索引；新增 `interrupted` 状态与启动扫描通告主线；`resume` 统一支持 `done`/`timeout`/`error`/`interrupted` |
| **Milestone C**<br/>标准 Subagent 编排 | **PR 4** | 编排原语、等待态与多维预算 | `bubble_wait`（all/any）；`waiting` 零轮次挂起（`bubble_wait_input`）；`timeout_seconds` / `thinking_effort` / token 预算；异常降级摘要 |
| | **PR 5** | 上下文装配、结构化交付、下钻与只读并发 | `context_mode: full \| participant \| fresh` + `context_files`；`artifacts` 与 `output_schema`；`bubble_inspect` 分页下钻；`concurrencySafe` 同轮并发 |
| | **PR 6** | Workspace 隔离与有界嵌套泡泡树 | `workspace: shared \| worktree \| tempdir` 及自动清理；`parent_id`/`depth <= 2`、子泡泡绑定父 `stm`/`inbox` 与级联取消 |
| | **PR 7** | 管理端泡泡实时事件流 | SSE/WS 实时推送泡泡状态、活动步骤、token 消耗与父子拓扑；Web 管理端接入展示 |
| **Milestone D**<br/>精灵（Sprite）系统 | **PR 8** | 精灵运行时底座与长期记忆分域 | `data/sprites/<id>/` 持久化、`SpriteManager` 同进程多 `AgentRuntime`、默认事件驱动休眠、`MemoryEngine` 增加 `owner` 命名空间分域 |
| | **PR 9** | 泡泡升格、内部通信与对外授权边界 | `bubble_promote` / `sprite_create` / `sprite_archive`；`sprite:<id>` 内部 `communicate` 路由；外部 IM 白名单授权与署名标识；宿主级权限收口 |
| | **PR 10** | 精灵管理 API 与前端搭档界面 | `/sprites` 管理与直聊接口；Web / Desktop 侧边栏搭档列表、独立聊天窗与记忆/任务/泡泡视图；同步更新[虚拟生命理念与生命架构](lifeform-philosophy.md)与[核心概念与能力](concepts.md) |

---

## 6. 风险与后续验证要点

- **前缀缓存回归验证**：PR 1 与 PR 2 必须通过测试验证 `fresh_start=false` 泡泡首轮请求的 `systemPrompt` 与 `tools` 定义与主线一致，确保不误伤 KV Cache 命中率。
- **并发资源与锁安全**：PR 6 的 `git worktree` 生命周期需处理异常中断后的孤立 worktree 回收；PR 8 的同进程多实例共享 `MemoryEngine` / `BrowserSessionStore` 需确保无状态串写。
- **成本失控防护**：精灵默认关闭 `<tick>` 与周期 `explore`，并提供全局活跃精灵数上限与单泡泡/单精灵 token 预算观测。
- **本地化与双语同步**：每个 PR 新增的工具 schema、运行提示、API 错误文案须同步更新 `packages/i18n/catalogs/zh-CN/` 与 `packages/i18n/catalogs/en/`，并在功能合入时把对应能力从提案同步沉淀至[核心概念与能力](concepts.md)与[术语表](../glossary.md)。

[← 返回项目首页](../../README.md)
