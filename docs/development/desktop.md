# Desktop 协议、DSH 插件与版本维护

中文 · [English](desktop.en.md)

[← 返回开发与协作](README.md)

> 历史 Tauri 桌面客户端、Rust workspace 与 `/api/desktop-updates/*` 更新服务已经退役。本页记录面向 DeepSeek Harness（DSH）的 Coworker IM 插件、服务端保留的 Desktop Stream 协议以及仓库的版本管理与发布流程。

## DSH IM 插件（`@virtualbeings/dsh-plugin-coworker-im`）

`packages/dsh-plugin/` 为 DeepSeek Harness（`0.3.x`/`0.4.x`）提供独立的点对点 IM 节点插件，在 DSH 侧栏注册「搭档 IM（`coworker-im`）」会话面板，并在 **Plugins → 搭档 IM** 中提供节点设置页：

- **会话与房间**：支持与 CoWorker 主线、已暴露精灵及其他人类 DSH 节点进行私聊（DM），支持群聊、频道、空间（Space）及其子房间、回复与线程、房间内成员私信、附件收发（含 1v1 点对点私聊与房间文件/图片端到端加密收发；经房间 Host 中转的房间内私信保持纯文本）、消息搜索与系统收件箱。私聊与群聊采用统一的浮卡输入框样式，并仅在排队重试或发送失败时显示消息状态。
- **删除私聊**：会话菜单可删除本机的私聊记录（含房间内私聊）。删除只影响当前 DSH profile 的本地记录，对方保留自己的副本；收到新消息后会话会重新出现在列表中。
- **节点治理与运维**：在插件设置页管理节点配对、加密身份备份/恢复、基础设施中继（Relay）、显式多跳路由，以及本机托管房间的卸任与删除。
- **已连接节点管理**：在「身份与网络」分栏集中列出已配对节点，支持按名称、角色或端点搜索，并按在线/受阻/停用状态筛选；每个角色旁可直接「发起私聊」。配对区在有节点时折叠收起，0 节点首次使用时自动展开；从会话侧栏点击「+ 发起私聊」或在清空私聊后点击空态入口会直接回到「身份与网络」并展开配对区。
- **一次性/限时好友邀请码与确认流程**：除静态配对码（`im-id:v1:`）外，双方均可按需生成带有效期的能力凭证邀请码（`im-pair:v1:`，默认 15 分钟、限用 1 次、需接收方确认，并可选 24 小时、多次或 15 分钟内单次免确认自动通过）。发起方在统一导入框粘贴时会先做零网络本地预检（显示节点名、`node_id`、公钥指纹、可达作用域与回环/过期提醒），提交后经现有 `/a2a` 通道（兼容直连与基础设施中继）发送端到端加密好友请求；接收方在 DSH 系统收件箱或 CoWorker Web 管理端核对 `node_id`、Ed25519 公钥指纹、端点或仅出站声明及邀请码本地备注后同意即可完成双向配对（拒绝默认静默并作废单次邀请码）。无有效邀请码的未知节点继续在入口静默 `401` 拒绝；未确认的好友请求绝不进入 CoWorker Agent 对话或记忆上下文。
- **跨设备免公网端点（仅出站反向流）与热网络配置**：NAT 后的 DSH 节点在连接远端 CoWorker 时默认以 `reachability: "outbound_only"` 声明身份，不再发送 `127.0.0.1` 触发回环警告，并自动建立经 Ed25519 签名的 `GET /a2a/stream`（SSE）反向通道与 `POST /a2a/ack` 显式确认（直连 HTTPS 与自托管 Relay 内层 TLS 1.3 均受支持），接收好友同意通知、私信与房间事件。CoWorker 侧启用 Cloudflare Tunnel 且未手动指定公网端点时，会自动将当前 Tunnel 的 `https://<host>/a2a` 通告为跨设备端点并随隧道同步更新；如需对外暴露自定义直连 HTTPS 端点或修改本地监听端口，可直接在配对区「配置跨设备连接」或 CoWorker Web 管理端实时修改生效（支持 Tailscale `https://*.ts.net` 自动候选探测、端口热重绑且占用自动回滚，以及 `network.probeSelf` 端到端自检），不再要求修改环境变量并重启 DSH；环境变量 `COWORKER_DSH_IM_ENDPOINT` / `COWORKER_DSH_IM_PORT` 保留作可选启动覆盖项。
- **Agent 与 CLI 诊断能力（AX）**：提供 `coworker im inspect <code>`、`coworker im status`、`coworker im doctor` 结构化 JSON 命令，以及管理端 `POST /api/admin/im/inspect`、`GET /api/admin/im/diagnose`、`GET/PATCH /api/admin/im/network` 与 DSH RPC `pairing.inspect`、`network.{get,update,probeSelf,diagnose}`；CoWorker 主线 `im:control` 同步新增只读 `node.status` 与 `peer.diagnose`（严格保持未审批好友请求与 Agent 上下文隔离）。
- **即时连通与双向配对检测**：新配对节点、更新直连端点或刷新配对码后，以及在节点行点击「检测连通」时，宿主通过 `probePeer` 发送瞬时、不落库、不入队的签名加密 `peer.room.ping` 控制帧，即时反馈连通正常、对端尚未导入本机配对码（401）、端点不可达、中继异常或拒绝状态，并同步更新节点健康度与私聊界面的投递受阻提示；首次配对后配对区保持展开以便完成双向配对并「重新检测」。
- **节点本地显示名（备注）**：可为节点设置本机备注并一键「恢复原名」；备注同步用于本机节点列表、私聊会话、中继、多跳路由、建房 Host 选择器与邀请列表，只影响本机显示，不改变对方的密码学身份。
- **启用与停用**：停用节点后立即拒绝其入站签名帧（401）并暂停出站投递，聊天记录、中继凭据与路由配置均保留；重新启用后积压消息恢复发送。停用期间私聊历史保持可读、发送栏只读，房间邀请与 Host 候选自动跳过该节点。
- **直连端点覆盖**：可为节点设置仅 `https://` 或本机回环 `http://` 的直连端点（不接受凭据、查询串与片段），保存时自动规范化为 `/a2a` 路径。
- **刷新配对信息**：再次导入同一 `node_id` 的配对码时先校验该节点 ID（`expectedNodeId`），匹配后以新配对包刷新端点与角色，且不覆盖本地备注与启停状态；其他节点的配对码会被拒绝（`peer_mismatch`）。
- **解绑与空态**：解绑会在撤销信任前先清理双方的房间关系：该节点会被移出你托管的房间，由你替它托管的房间（它担任房主）会被终止并删除，本机也会退出并移除由它托管的房间，相关邀请一并作废（确认弹窗会按房间影响逐项说明）；对在线节点会尽力发送即时移除通知（总时长有硬预算），离线节点不会阻塞解绑。解绑还会删除该节点相关的多跳路由与基础设施中继凭据、停止其房间待发帧重试，并把排队中的私聊标记为发送失败；本机与该节点的私聊历史默认保留（可在确认弹窗中选择同时删除），房间内私信随房间生命周期处理。0 节点时「中继与 Outbox 队列」分栏显示引导空态与「前往配对」入口。
- **房间退出与本地兜底**：退出本机托管的房间仍走常规流程（房主需先转让）。退出远端托管房间时，若托管节点已解绑、停用、拒绝鉴权或房间已归档，界面直接提供「从本机移除」（`force_local`），在不动远端数据的前提下立即清理本机视图与其 Space 子房间；托管节点可达但退群请求失败（排队、不可达、未知节点等）时，也会在常规退出按钮旁提供同样的兜底入口。收到托管节点签名的终态拒绝（房间已删、非成员等）后，失效的本地视图会自动收敛清理，系统收件箱同步记录一条 `room.removed` 通知。
- **Outbox 积压运维**：「中继与 Outbox 队列」分栏顶部汇总私聊排队、发送失败、房间待发与代转帧数量，可按节点「立即重试」或「清理失败」；清理只删除发送失败的外发私聊，已发送/已接收历史与排队消息不受影响。
- **数据边界**：插件仅面向已认证的 DSH Owner Principal 开放 RPC，聊天数据库与身份凭据按 DSH profile 隔离；卸载插件不会删除 profile 内的本地聊天数据。

构建、安装与卸载（始终显式指定 `--profile`，默认不写入真实 `web` profile）：

```bash
# 构建开发包到 packages/dsh-plugin/dist/bundle（同时生成 dist/THIRD_PARTY_NOTICES.md）
pnpm run dsh:build

# 构建并以开发链接方式安装到指定 DSH profile（重新构建会自动生效）
pnpm run dsh:install -- --profile dev

# 仅演练计划、跳过构建或安装已有 .tgz 产物
pnpm run dsh:install -- --profile dev --dry-run
pnpm run dsh:install -- --profile dev --no-build
pnpm run dsh:install -- --profile dev --artifact /path/to/plugin.tgz

# 从指定 profile 卸载（保留本地聊天数据）
pnpm run dsh:uninstall -- --profile dev

# 运行插件单元、互通与浏览器测试
pnpm test packages/dsh-plugin/test
```

## Desktop Stream 协议

服务端在 `@coworker/channels` 与 `@coworker/server` 中保留了面向外部工作台客户端的 `coworker-desktop:*` Stream 协议，供客户端通过注册、快照、消息与审批事件与 Coworker 协作：

- **身份与寻址**：`coworker-desktop:<desktop_id>:<actor_id>:<instance>` 映射到独立的 `actor`（`local`、`codex`、`claude`），每个 `conversation_id` 在对应 `actor` 内寻址。
- **鉴权**：`coworker-desktop:*` 的注册、消息、SSE 与 WebSocket 连接始终要求 `Authorization: Bearer <API__COMMUNICATION_TOKEN>`（未显式配置通信令牌时回退使用管理员令牌；两者均未配置时返回 `503`）。
- **快照与列表**：外部客户端通过 `desktop.actor.snapshot` 上报按项目分组的近期会话，服务端将紧凑索引写入 pinned context（每个身份最多展示最近 4 个会话），并支持通过 `communicate(..., extra={"operation": "list_conversations"})` 被动查询完整列表。
- **审批与输入请求**：`desktop.approval.requested` 与 `desktop.user_input.requested` 事件交由 Coworker 感知，并通过 `communicate(..., extra={"operation": "resolve_request", ...})` 回传决定或答案。

相关实现与测试：

- [`packages/channels/src/desktop/desktopDispatcher.ts`](../../packages/channels/src/desktop/desktopDispatcher.ts)
- [`packages/channels/src/desktop/desktopRegistry.ts`](../../packages/channels/src/desktop/desktopRegistry.ts)
- [`packages/server/src/streamHub.ts`](../../packages/server/src/streamHub.ts)
- [Relay v1 协议](../operations/relay-protocol.md)

验证协议行为：

```bash
pnpm test packages/channels/test/desktopBridge.test.ts packages/server/test/streamHub.test.ts
```

## 产品版本管理与发布流程

根目录 `VERSION` 是唯一产品版本源。根 `package.json`、每个 `packages/*/package.json`、`apps/web/package.json`、`pyproject.toml` 与 `uv.lock` 必须与它保持一致。仓库不再包含 Rust workspace、Tauri 配置或桌面安装包。

```bash
# 更新版本、同步各 manifest 顶层版本，并自动补充 changelog
pnpm run version:bump -- 0.7.0

# CI 同款校验；tag 构建时会额外校验 vX.Y.Z 与 VERSION 一致
pnpm run version:check
```

`bump_version.ts` 会优先使用最近的 `vX.Y.Z` tag 之后的提交补充 `CHANGELOG.md`（迁移期间也会识别历史 `coworker-desktop-vX.Y.Z` tag）。没有 release tag 时，退回到上一次修改 `VERSION` 的提交之后。通用 `## Unreleased` 中的人工内容会移动到目标版本的 `## X.Y.Z - Unreleased` 章节，顶部保留一个空的 `## Unreleased` 供后续开发继续填写；已有目标版本的人工内容不会被覆盖。

### 发布工作流

1. **准备版本 PR**：从默认分支手动运行 `.github/workflows/prepare-release.yml`（`Prepare CoWorker Release`），输入不带 `v` 的版本号。流程会运行 `bump_version.ts`、版本校验、构建、类型检查与相关测试，校验改动严格落在允许的版本文件清单内，并创建 `chore/release-vX.Y.Z` 分支与 PR。
   - 运行前需在 Actions secrets 中配置 `RELEASE_PR_TOKEN`（授予 **Pull requests: write**，仅用于创建 PR，不用于推送分支）。
2. **创建可修订草稿**：版本 PR 合并后，从默认分支运行 `.github/workflows/draft-release.yml`（`Build CoWorker Release Draft`），输入 `vX.Y.Z` tag。流程确认 tag 与 `VERSION` 一致且正式 tag 尚不存在后，使用 `release-candidate-vX.Y.Z` 临时候选 tag 创建可修订的 GitHub Release 草稿。审核期间如有修复，合入 `main` 后用同一 tag 重跑即可刷新草稿。
3. **正式发布**：草稿确认无误后，从默认分支运行 `.github/workflows/release.yml`（`Publish CoWorker Release`）。流程会创建不可变的正式 `vX.Y.Z` tag、公开 Release、删除临时候选 tag、通过 `scripts/finalize_changelog.ts` 发起 changelog 定稿 PR，并触发容器镜像（`container-release.yml`）与 Relay（`relay-release.yml`）发布。

[← 返回项目首页](../../README.md)
