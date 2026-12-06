# DeepSeek Harness (DSH) 插件

中文 · [English](dsh-plugin.en.md)

[← 返回通信与客户端](README.md)

`@virtualbeings/dsh-plugin-coworker` 是面向 **DeepSeek Harness（DSH Desktop 与 DSH Web）** 的官方双端插件（Host + Client UI）。它将搭档（主线、精灵、泡泡）、主动发起对话与通知、群聊房间（Rooms）、自进化注意力面板以及本地多智能体协同整合进同一个 DSH 工作台。

## 核心能力

- **远程搭档连接（直连与 E2EE Relay）**：支持 HTTPS 生产直连与 `coworker-relay` 端到端加密隧道（`http(s)://<relay>/i/{instance_id}`，内层固定公钥 TLS 1.3 + Ed25519 客户端证明，验证失败绝不降级明文）。
- **本地搭档子进程 + DSH 模型桥接**：可在插件设置中一键启用本机独立子进程托管的 `@coworker/server`（数据隔离在 `$DSH_HOME/coworker/<id>`），并通过仅监听 `127.0.0.1`、带随机 32 字节一次性 Token 的回环代理复用 DSH 已配置的 `ctx.llm` 模型与账号，无需重复填写 API Key；也保留 CoWorker 独立覆盖 Provider 的能力。
- **主动发起对话与非阻塞交互**：Host 侧维持到各搭档的常驻 SSE 长连接；当搭档因闹钟、任务完成、潜意识反思或泡泡回复而主动发起消息时，插件立即更新侧边栏未读角标并通过 `shell.overlay` Toast 与可选桌面通知提醒，点击直达会话。思考或泡泡接管期间输入框保持可随时追发。
- **本地多智能体与 Subagent 协同**：自动发现 DSH 已注册的 Agent Presets（如 `standard`、`ptc`、`minimal`、`cordis`）及按需安装的 Subagent Providers（如 Codex、Claude Code 插件），作为动态 `coworker-dsh:` Actor 出现在搭档的 `list_connections()` 中；按需响应 `communicate(..., extra={"operation": ...})` 的工作台命令（项目/会话查询、能力与状态、本地会话创建/续跑/取消），并支持 `conversation_id=<session_id>` 的双向本地会话对话。向本地智能体注入 `list_coworkers` / `send_to_coworker` 工具，并桥接 `approval/request` 与 `user-questions/request`（支持按 `permissions_mode` × `approvals_reviewer` 控制本机审批或搭档代审，超时 fail-closed）。
- **平等节点多跳 E2EE IM 网络（`@virtualbeings/im-proto`）与自进化注意力**：DSH Host 内置独立的人类 IM 节点（`HumanImNode`，独立 Ed25519 + X25519 `im_<12>` 身份），与所有 CoWorker 节点平等通信并自动与本地/自有搭档建立配对。原生支持 `group` 群聊、`channel` 频道、`voice` 实时音视频房（含角落淡出弹幕）、`space` 多房间空间（Tag 字典、子房间 `access_tags` 与 E2EE 密钥隔离）、10 MB 分块加密附件、Owner 与 Host 解耦迁移、7 天限时邀请收件箱与视口已读回执；CoWorker 侧配套统一有序 `Mailbox`、`max_auto_hops`（默认 `0` 无限制）、4 级注意力投递（`immediate` / `digest` / `badge` / `mention_or_badge`）、`[未读消息托盘]` Pin 及压缩感知的 `attention:control` 负反馈闭环。

## 安装方式

### 方式 A：通过 npm 安装（推荐，支持 DSH 自动检测更新）

```bash
dsh plugin --profile web add @virtualbeings/dsh-plugin-coworker
```

发布到 npm 的版本包含完整的 `engines.dsh` 与语义化版本号，可由 DSH 插件管理器与自动更新器自动检测新版本。

### 方式 B：直接通过 GitHub 预构建分支安装

CI 发版时会自动将消除 `workspace:*` 后的独立构建产物推送到本仓库的 `dsh-plugin` 分支：

```bash
dsh plugin --profile web add github:VirtualBeingsResearch/CoWorker#dsh-plugin
```

### 方式 C：本地源码开发联调

在仓库根目录先构建插件与独立分发目录，再以绝对路径链接到目标 profile：

```bash
pnpm install --frozen-lockfile
pnpm run build
pnpm --filter @virtualbeings/dsh-plugin-coworker run build:dist
dsh plugin --profile web add link:/absolute/path/to/CoWorker/packages/dsh-plugin/dist-pkg
```

> [!NOTE]
> DSH Desktop 的 `desktop` profile 由 Electron 客户端自行管理（CLI 直接操作 `desktop` profile 会被拒绝），请在 DSH Desktop 的「设置 → 插件」中安装同一 npm 包或预构建产物。

## 群聊与自进化注意力

- **统一信箱与游标**：服务端使用内置 `node:sqlite` 将房间与通道消息按单调递增 `seq` 持久落盘，主线与每个精灵独立维护 `last_read_seq` 与关注模式。
- **4 级注意力投递**：
  - `immediate`：立即写入上下文并唤醒；
  - `digest`：按时间窗口/条数合并成紧凑摘要批量送达；
  - `badge`：不灌入正文、不打断当前思考，仅静默更新系统管理 Pin `[未读消息托盘]`；
  - `mention_or_badge`（精灵群聊默认）：平时走 `badge` 保持休眠零消耗，被 `@` 时立即唤醒。
- **房间唤醒边界**：`@all` 广播、以及没有 `@` 到具体成员的线程回复（评论），都只刷新未读托盘，不唤醒任何成员；`default_unmentioned_policy=main_only` 的「主线即时」规则只作用于房间主时间线的新发言。
- **`attention:control` 负反馈闭环**：主线和精灵无需新增工具，直接通过现有 `communicate(participant_id="attention:control", ...)` 执行 `list_unread`、`read_unread`、`set_attention`、`feedback`、`inspect` 与 `rollback`。回访调度严格绑定短期记忆 `compressGeneration`，记忆压缩后自动放弃旧回访，避免逼迫模型回忆已压缩内容；人类在管理端设置的 L0 锁定规则永远不可被自进化覆盖。

## 安全与凭据边界

- 搭档通信 Token 与人类 IM 节点双密钥分别存储在 DSH `ctx.credentials`（键 `coworker/dsh-tokens` 与人类 IM 身份凭据），不会明文写入 `cordis.patch.yml`。
- `packages/core/src/relay/policy.ts` 仅通过 Relay E2EE 放行通信令牌鉴权的必要端点与平等节点 IM 端点（`/status`、`/profile`、`/messages`、`/sse/*`、`/api/communicate/register*`、`/api/chat/sprites`、`/api/mailbox/unread`、`/api/attention/snapshot`、`/.well-known/agent-card.json`、`/a2a` 等），管理面 `/api/admin/*` 仍禁止经 Relay 暴露。
- 本地搭档模型桥接服务仅绑定 `127.0.0.1` 随机端口并校验随机一次性 Bearer Token；`packages/core` 中的 `playwright` 与 `sharp` 已拆为 `optionalDependencies`，缺失时优雅降级。

更多开发、构建和验证细节见 [`packages/dsh-plugin/README.md`](../../packages/dsh-plugin/README.md) 与 [Desktop/Workbench 协议](../development/desktop.md)。
