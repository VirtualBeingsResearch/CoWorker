# Desktop/Workbench 协议

中文 · [English](desktop.en.md)

[← 返回开发与协作](README.md)

> 本页记录 Coworker IM 的 DSH 插件，以及独立的服务端工作台协议、本地托管和发布说明。

## 在 DSH 中使用 搭档协作空间

**搭档协作空间**在 DSH 侧栏提供一个入口，打开的是协作空间：Space 的概览、文档、工作项、群聊和频道，以及统一收件箱和账号与节点设置。资源列底部、统一收件箱旁边的**全部会话**打开会话面板，私聊、独立房间和语音房都在那里；会话面板底部有回到协作空间的一行。会话列表分为**私聊**、**空间**和**独立房间**。Space 下显示已加入且可见的群聊、频道和语音房，点名称打开空间，点箭头展开或折叠子房间。搜索匹配到子房间时，会一同显示其所属空间。折叠时，空间会提示子房间有未读动态。
DSH 作为独立人类节点，可与 CoWorker 的 `main` 和已公开的精灵 Actor 私聊。**节点与管理**（打开「节点与治理设置」页）和 **CoWorker 工作台**位于会话栏底部，也可从 DSH 的 **插件 → 搭档协作空间**详情页直达。
群聊和频道的消息、附件、搜索和详情入口位于相同位置。打开**群聊详情**或**频道详情**可查看公告、成员和按权限开放的管理操作。频道保留帖子和评论结构，打开评论时焦点移到评论区，关闭后回到原帖。
点击语音房会先打开以语音为中心的房间视图；通用消息搜索和输入框默认收起。加入卡片展示麦克风、摄像头和屏幕共享的初始关闭状态。选择**加入并收听**后，可在主区域查看通话状态和成员，再按需开启麦克风、摄像头或屏幕共享。选择**打开房间聊天**可查看和发送文字；返回语音房时通话继续，未发送草稿保留。会话栏对应房间行和底部通话控制在切换会话或窄屏返回列表时仍可用。通话由插件持有：在协作空间里，资源列底部的通话条可以开关麦克风、摄像头和共享屏幕，或挂断；在协作空间和会话面板之间切换，通话继续，插件停用或页面关闭时才结束。
私信和房间的未读圆点保存在当前浏览器。消息在前台持续可见 350 毫秒后记为本地已读。群聊关闭已读回执后仍可使用本地提醒。
点击会话行的 **⋯**、右键或触屏长按，可修改本地备注、置顶、设置免打扰和标记已读。免打扰会淡化消息的未读圆点，房间事件仍会提醒。手动标为已读只更新本地消息状态。房间和 Space 的菜单也可直接打开邀请或设置，退出和删除需要在设置中确认。
需要处理的邀请和异步失败显示在 **系统消息**。已有会话的加入和迁移通知优先在会话列表提醒。打开相关房间或在系统消息中标为已读后，提醒消失，记录仍可查看。
点击消息作者或成员名单中的名字可以查看资料卡。资料卡按房间权限显示角色和 Tag，并可打开已配对成员的现有私信。关闭成员名单后，普通成员可查看自己、管理员和群聊或频道中实际发言的成员，已读回执只显示人数。
房间允许成员私聊且 Host 支持转发时，也可从资料卡发起房间私聊。房间私聊会单独出现在会话列表，显示来源房间。点击聊天标题下的房间名可查看该房间的私聊列表。

Space 的房主和管理员可以在 **子房间**里预览指定标签组合能看到哪些房间。预览只显示匹配结果，不会改变实际权限。在 **成员 → 批量编辑标签** 中可选中成员，一次最多为 64 人添加或移除一个标签。现有的其他标签会保留。成员的子房间权限按更新后的标签规则计算。
你自己的标签或可见子房间发生变化时，Space 会话会提醒。通知列出新增和移除的标签，以及可见房间的增减数量。在 Space 内或系统消息中标为已读，会同步清除会话提示。

```bash
pnpm install --frozen-lockfile
pnpm run build
pnpm --dir packages/dsh-plugin run build:standalone
```

在 DSH `0.3.0-rc.1` 打开 **插件 → 添加插件**，选择最后一条命令输出的 `.tgz`。安装包包含本地 CoWorker 运行时。构建机器与目标 DSH Host 的操作系统和 CPU 架构须一致。
若要链接同一工作区进行开发，可以选择 `packages/dsh-plugin/dist/bundle` 目录。
安装后，在配对页与 CoWorker 管理台的 **IM 网络与好友** 交换并导入双方的配对包。配对包应来自可信渠道。
首次打开插件会直接显示配对步骤。导入后可从结果卡打开聊天，并确认对端已导入本机配对包。已有配对的节点可以重新交换配对包，以更新端点和托管能力。
「节点与治理设置」页的导航分区（身份与网络、托管房间运维、中继与 Outbox 队列、安全与 E2EE 密钥）分别提供配对、托管房间、中继与节点路由以及身份备份。

### 托管卸任

在 **搭档协作空间 → 节点与管理 → 托管房间运维** 查看本机托管状态，即使本机没有加入这些房间也可以管理。发起卸任需要确认，宽限期为七天。房间 Owner 会在会话和系统消息中看到截止时间，并可从通知打开迁移表单。远程 Owner 可以把房间迁到自己的 DSH 或选择其他支持托管的节点。当前 Host 需要与目标节点完成配对。目标节点确认后才会切换托管。若目标节点确认已有同 ID 的房间，源 Host 会结束本次迁移，Owner 可从系统消息打开房间并重新提交。目标暂时离线时，迁移继续等待确认。到期后，房间保留历史并转为只读。

### 连接与附件

- 同机部署默认使用 `127.0.0.1`。跨机器时，为 DSH Host 设置 `COWORKER_DSH_IM_PORT`（固定本机端口）和
  `COWORKER_DSH_IM_ENDPOINT`（例如 `https://im.example.com/a2a`），重启 DSH。反向代理只需将这一条
  `POST /a2a` 转发到该端口的 `/a2a`，保留请求体及签名请求头，并允许最多 20 MiB。交换新的配对包后，双方使用
  对方公布的端点。
- 若 CoWorker 已配置基础设施中继，在 **节点与治理设置 → 中继与 Outbox 队列** 选择该节点并填写 CoWorker 远程访问页面的 Base URL 和通信令牌。
  此设置用于从 DSH 发往该节点的帧。反向消息仍需要可达的 DSH 入站端点。
- 「节点转发路由」用于已配对的 IM 节点。每个转发者需为来源与目标明确配置下一跳。消息仍通过原始来源签名验证，
  转发者只接触转发所需的元数据和密文。私信经中继发送时，送达状态表示下一跳已接收该帧。
  房间 Owner 可以在设置中关闭节点多跳。关闭后，已知房间的消息使用直连或基础设施中继。
  迁移后，已配对的原成员会优先直达新的 Host。房间允许多跳且直连不可用时，可以使用已配置的节点转发路由。
  旧 Host 仍在线时，也可通过迁移通知授权的旧 Host 路径加密收发。请在迁移前与旧 Host 重新交换配对包以公布这项能力。
  DSH 会逐个同步已加入的房间。旧 Host 无法同步时，DSH 会逐个查询已配对、支持托管的节点。新 Host 支持迁移发现时，
  成员可在核对旧 Host 的签名并补齐历史后自动接续。也可以在旧房间的管理页选择「接续已迁移房间」，输入新 Host
  提供的房间 ID。若成员与新 Host 无法直连，需配置双向转发路由。路由上的转发节点需与成员和新 Host 配对。
- 同一 Host 上的 Space 子房间由 Host 按 Tag 分配成员。重新获得访问权时，从重新加入后的消息开始接收。
  跨 Host 链接默认沿用子房间权限。子房间 Owner 可在设置里生成授权码，Space 管理者可用它接管 Tag 授权。
  两台 Host 和相关节点需要配对。Space 页面会显示子房间 Host 的确认状态。解除子房间绑定立即撤权，Space 停止续约后，
  原授权在 60 秒租约到期时失效。删除 Space 或最后一位成员退出导致 Space 删除时，同 Host 子房间会随 Space 一并删除，
  跨 Host 绑定子房间会收到主动解绑并保留给原 Owner；对端暂时离线时 Space 宿主会补发解绑，持续失联则由 60 秒租约到期兜底。
  迁移目前以单个房间为单位。涉及同 Host 的子房间或跨 Host 的 Tag 授权时，插件会保留原有托管关系并拒绝单独迁移。
- 房间文件上限为 20 MiB，使用 IM 协议加密传输。下载会显示已缓存的分块，暂停后可以利用缓存继续。
  DSH 房间迁移后可从此前的 Host 取回尚未缓存的附件。连续迁移时，恢复仍依赖参与迁移的各台旧 Host 在线且已配对。
  语音房使用最多 6 人的 WebRTC 直连，成员之间需互相配对且媒体网络可达。
  加入默认只收听，麦克风、摄像头和屏幕共享均需在通话中手动开启。展开「通话设备」可为当前通话选择麦克风和摄像头。
  支持扬声器切换的浏览器也可在此切换通话声音的输出。浏览器授权前，部分设备可能不会出现在列表中。
  可选的 `COWORKER_DSH_ICE_SERVERS` 接受 WebRTC `RTCIceServer[]` 的 JSON 配置，用于配置你自己的 STUN 或 TURN 服务。
- 房间允许成员私聊时，可以从 DSH 房间内打开「私聊」并发送纯文本。DSH 与 CoWorker 成员都可参与，房间 Host 可以运行任一种。
  两位成员需分别与 Host 双向配对，且双方都能在各自的房间视图中看到对方。更新前已有的配对需重新导入对方的新配对码。
  房间 Host 核对权限并转发密文，收件端确认后才显示已发送。收件端离线时，DSH 保留草稿供重试。

CoWorker 信箱中的 `room_dm:` 回复地址包含房间 ID、Host 及双方的节点与 Actor。旧版地址只包含双方的 Actor。若旧版地址的目标 Actor 名对应多个可见节点，用 `extra.target_node_id` 指定节点。旧版发来的成员私聊若未携带 Host，只有双方身份能唯一匹配一间房且该房间允许成员私聊时才接收。

### 工作台

- 在工作台的 **实例** 列表选择本地或远程 CoWorker。使用 **添加实例** 创建更多实例，在 **实例设置** 中修改名称、指定本地 CLI 路径或移除实例。已有运行进程应先停止再修改本地配置。CLI 路径留空时自动发现，界面显示发现来源和实际路径。
- 首次启动时，工作台在当前 DSH profile 中准备随包提供的运行时副本并重建依赖链接。随后启动会复用这份副本，停用插件时会清理它。
  开发目录安装也能自动发现同一工作区的 CoWorker。工作台以独立子进程启动 CoWorker，每个实例使用独立的数据目录和管理令牌。
  本地启动可以留空管理令牌。工作台首次启动时为该实例生成令牌，保存在 DSH Credentials 中供后续启动复用。输入新令牌可替换已保存的令牌。实例运行后可用 **复制管理令牌** 登录 CoWorker 管理页。
  工作台托管的子进程在启动时使用工作台提供的管理和通信令牌，已有配置文件中的令牌不参与这次启动。
  如需使用其他 CoWorker 版本，可以在实例设置中指定已构建的 `cli.js` 绝对路径。`COWORKER_DSH_LOCAL_ENTRY` 仍可作为整个 DSH Host 的路径配置。
  可选用 DSH 模型，或在 CoWorker 管理页面完成模型配置。模型可用后，工作台可完成双向配对。
- 若要绑定自己管理的远程 CoWorker，在工作台输入它的 HTTPS 源地址和管理令牌。跨机器的双向配对要求远程 CoWorker
  能访问上述 DSH 入站端点。移除管理授权后，保留已有的 IM 配对。
- 启动本地 CoWorker 后，可以启用「本地 Agent 协同」。CoWorker 通过工作台协议请求启动、继续、取消或读取协同会话，
  每次操作均需 CoWorker 与 DSH 用户分别确认。协同会话禁用工具。读取请求会先展示即将分享的文本。
  **工作台**按钮会显示待你审批的数量，请求卡片会标明两分钟有效期的截止时间。关闭协同会清除待审核请求并停止这些 Agent。

工作台 Host 的实例注册表保存在当前 profile 下的 `coworker-workbench/instances.json`。首次加载会为原有本地实例和远程绑定分配稳定的默认 ID，保留原数据目录与授权记录。新增本地实例使用 `coworker-workbench/instances/<id>`，远程管理令牌按实例保存在 Credentials 中。移除实例保留本地数据和 IM 配对。

远程绑定会记录已验证的 IM 节点标识和公钥。重启后，若保存的好友与这两项都匹配，工作台显示「DSH 已保存此 IM 节点」。这是 DSH 本地好友记录的状态。选择「重新配对即时消息节点」可再次交换配对信息。更新管理令牌或重新配对时，工作台会检查远端身份是否一致。旧绑定在首次成功验证时补记身份。要更换节点，请先断开远程管理连接，再连接新节点。断开后仍保留 IM 配对。

在「节点与治理设置 → 安全与 E2EE 密钥」可导出加密身份文件。恢复只允许写入缺少身份的配置，且已有聊天记录时必须匹配原节点。
如需将身份恢复到新配置，在启动 DSH 前设置 `COWORKER_DSH_IM_RECOVERY=1`，让插件等待导入。身份备份文件不含聊天记录。

DSH 将私钥和令牌保存在 Credentials 中，将配对关系和聊天记录保存在当前 profile 的 `coworker-im/messages.sqlite`。
停用插件停止收发，保留这些数据。私信在临时连接故障时最多重试 23 小时。发送成功表示对端接收了消息帧。
卸载或停用插件时，插件会主动注销侧栏入口、主面板和插件设置页；即使 DSH 保留了旧的客户端标签页，入口也会在数秒内自动消失，聊天数据保留。

## 协议概览

工作台协议仍由 `packages/channels` 与 `packages/server` 提供，可供工作台客户端复用注册、命令
RPC、SSE/WebSocket 与审批语义。唯一保留的身份前缀是：

- `coworker-dsh:<desktop_id>:<actor>:<rand>`：工作台注册使用的动态 Actor 地址格式。

旧版 `coworker-desktop:` 前缀及其 Actor 快照注册表已随 Desktop 客户端一并停用；带此前缀的
身份不再被当作工作台 participant，`desktop.actor.snapshot` 也不再是协议的一部分（未知或已废弃的
`desktop.*` 事件只记录服务端日志并静默丢弃，不会进入模型收件箱）。

`coworker-dsh:*` 按 `desktop` 信道访问策略和通信 Bearer 鉴权，不会回退到普通 participant 的
匿名规则。`actor_id` 必须匹配 `^[a-z0-9][a-z0-9._:-]{0,63}$`，且不能包含 `..`、`/` 或 `\`。

## 注册与认证

注册通过 `POST /api/communicate/register`：

```json
{
  "kind": "coworker-dsh",
  "client_id": "desk-dsh:dsh:standard",
  "display_name": "DSH Standard",
  "metadata": {
    "protocol_versions": [2],
    "desktop_id": "desk-dsh",
    "actor_id": "dsh:standard"
  }
}
```

- `kind` 只接受 `coworker-dsh`；旧版 `coworker-desktop` 注册返回 422；
- `metadata.protocol_versions` 必须包含 `2`，响应会返回 `negotiated_protocol_version: 2`（只支持 v1 的旧插件会在注册阶段直接收到 422 协议不兼容）；
- 注册、列表和删除分别使用 `POST /api/communicate/register`、`GET /api/communicate/register`
  与 `DELETE /api/communicate/register/{registration_id}`；
- 所有注册接口以及 `coworker-dsh:*` 的 `/messages`、`/sse/*`、`/ws/*` 都要求
  `Authorization: Bearer <communication token>`。未显式配置通信令牌时回退管理员令牌；
  两者都没有时返回 `503`。

同一 `participant_id` 同时只允许一个 SSE 或 WebSocket 长连接，后来的连接会被拒绝。桌面身份
通过 WebSocket 发送的原始文本会作为协议帧消费，不会进入普通聊天收件队列。

## 消息、命令 RPC 与 SSE

- `POST /messages` 接收普通聊天消息；工作台协议消息使用 `message_id` 做有界去重。
- `GET /sse/{participant_id}` 只承载出站事件；入站仍通过 `POST /messages` 提交。
- 工作台连接会直接出现在 `list_connections()` 中（`channel: "desktop"`，注册了
  `metadata.actor_id` 时 `kind: "desktop:actor:<actor_id>"`）。不再有固定注册表 pin，也不再
  需要 `desktop.actor.snapshot` 来让连接可见。
- 按需查询使用 `communicate(participant_id="coworker-dsh:...", extra={"operation": ...})`：
  - `list_projects`、`list_conversations`、`get_capabilities`、`read_conversation`、`status`；
  - `start_local_agent`、`resume_local_agent`、`cancel_local_agent`；
  - `resolve_request`。
  `StreamChannelAdapter` 为带 `operation` 的命令注册 request_id waiter，2 秒内完成的
  `desktop.command.result` 直接作为 `communicate` 结果返回；超时后返回 pending 提示，迟到的
  结果以 `channel.desktop.command_async_result` 异步送入收件箱。连接断开时 waiter 立即失败，
  不会空等 2 秒。

## 审批与用户输入

工作台通过事件请求 Coworker 审批或补充输入：

- `desktop.approval.requested`：命令、文件或权限审批；
- `desktop.user_input.requested`：`item/tool/requestUserInput` 或 MCP elicitation。

回复使用 `communicate(..., extra={"operation": "resolve_request", ...})`。请求字段通过
`request_id_field` 声明，只接受 `request_id`、`server_request_id`、`approval_id` 或
`user_input_request_id`，其余字段名会回退到 `request_id`。
`permissions_mode` 描述权限边界（`read-only`、`workspace-write`、`danger-full-access`），
`approvals_reviewer` 描述审批者（`none` 或 `coworker`）。`approvals_reviewer=none` 时，
只读/工作区模式立即拒绝，完全访问模式直接批准；`approvals_reviewer=coworker` 时等待回复，
超时 fail closed。

## DSH 本地托管

Node.js 宿主可以调用 `@coworker/server` 导出的 `launchLocalCoworker()` 启动隔离子进程：

- 默认使用独立的 `COWORKER_DATA_DIR`；
- 绑定 `127.0.0.1:0`，自动生成通信令牌；
- 通过 IPC 的 `coworker:ready` / `coworker:restart` 完成就绪与平滑重启。

宿主若想复用自身的 OpenAI 兼容模型端点，可设置 `COWORKER_UPSTREAM_LLM_URL` 与
`COWORKER_UPSTREAM_LLM_TOKEN`（可选 `..._MODEL`、`..._PROVIDER`）；默认只接受
`127.0.0.1`、`localhost`、`[::1]`，远程地址必须显式设置
`COWORKER_UPSTREAM_LLM_ALLOW_REMOTE=1`。未显式配置主模型时服务会自动启用 `dsh-bridge`，
已有的 `default_provider` 配置不会被覆盖。

本地 HTTP 调试时，Coworker API 仍要求通信令牌；它不再提供 development mode 鉴权绕过。
不要把免鉴权 HTTP 用于共享网络。

## 开发与验证

```bash
pnpm install --frozen-lockfile
pnpm run build
pnpm test packages/channels/test/desktopBridge.test.ts packages/server/test/streamInbound.test.ts
```

相关实现与说明：

- [`packages/channels/src/workbenchProtocol.ts`](../../packages/channels/src/workbenchProtocol.ts)
- [`packages/channels/src/desktopDispatcher.ts`](../../packages/channels/src/desktopDispatcher.ts)
- [`packages/server/src/streamHub.ts`](../../packages/server/src/streamHub.ts)
- [Relay 协议](../operations/relay-protocol.md)

### 通信验收

| 场景 | 自动化覆盖 | 现场验收 |
| --- | --- | --- |
| 语音房 | 两个 IM 节点之间的定向信令，以及替身媒体设备的输入切换、失败回退和音频输出。 | 两台设备使用独立 DSH 配置，在不同网络入房。先以只听模式加入，再逐项开启麦克风、摄像头和屏幕共享，由对端确认实际声音和画面。切换输入设备，确认失败时保留原输入。离房后确认浏览器释放采集设备。记录浏览器版本、连接方式和各项结果。 |
| 基础设施 Relay | 本机 Go Relay 注册、内层 TLS，以及 DSH 重启后重试同一帧并只交付一次。 | 在部署的公网地址完成注册和私信投递。若使用 HTTPS 反向代理，验证 WSS 和断线重连。向 DSH 回消息时另行核对 DSH 入站端点。记录部署版本和投递结果。 |
| Space 托管迁移 | 同 Host 子房间及跨 Host 的 Tag 授权均受单房间迁移保护。跨 Host 回归检查两端托管状态、成员视图和租约，并模拟网络分区与撤权。 | 现有版本支持独立房间迁移。整套 Space 托管迁移的验收条件见下文。 |

```bash
pnpm test packages/im-proto/test/spaceGrants.test.ts packages/im-proto/test/remoteMigration.test.ts packages/dsh-plugin/test/roomsInterop.test.ts
pnpm test packages/dsh-plugin/test/voice-input-switch.browser.test.ts packages/dsh-plugin/test/voice-audio-output.browser.test.ts
```

本机 Go Relay 和公网部署的验收步骤见 [Relay 运维指南](../operations/relay.md)。

#### 独立安装包双实例回归

从仓库根目录执行以下命令。`COWORKER_DSH_TEST_BUNDLE` 指向解压产物中包含 `dist` 和 `runtime` 的 `package` 目录，也可指向当前已安装的插件包目录。`$dshNode` 指向 DSH 自带的 Node 可执行文件。

```powershell
$dshNode = 'C:\path\to\DSH\node.exe'
$env:COWORKER_DSH_TEST_BUNDLE = 'C:\path\to\package'
$env:COWORKER_DSH_LOCAL_ENTRY = $null
& $dshNode node_modules/vitest/vitest.mjs run packages/dsh-plugin/test/workbench.test.ts -t 'restores two local IM pairings'
```

测试使用临时 profile，检查两个实例都使用随包运行时，重载后各自保留节点身份、配对和管理令牌。停止第二个实例后，第一个实例的管理端点仍可用。

#### 工作台页面验收

在已安装插件的 DSH 中打开「搭档协作空间 → 工作台」，使用测试实例完成以下检查。

1. 添加两个本地实例。分别查看「实例设置」中的 CLI 路径，清空路径后确认恢复自动发现。选择一个实例启动或停止时，核对另一个实例的状态和操作按钮。
2. 使用两个测试用 CoWorker HTTPS 地址验证远程绑定。切换实例时核对地址和节点标识。重新加载后，已保存的好友显示「DSH 已保存此 IM 节点」。移除其中一个实例的管理权限后，在「节点与治理设置 → 身份与网络」确认好友仍在。
3. 在窄窗口和浅色、深色主题中检查长实例名、CLI 路径和节点 ID。用键盘操作启动、停止和取消断开确认，核对焦点位置。用读屏工具核对启动结果和绑定错误的播报。

记录 DSH 和插件版本、窗口宽度、主题和各项结果。侧栏注册可通过 Cordis 检查。页面布局、键盘焦点和读屏播报需在实际页面验证。

#### 双设备语音房验收

1. 在两台真实设备上分别启动带 Coworker IM 的 DSH，使用独立 profile 和独立网络，例如宽带与手机热点。通过双方可达的 IM 端点互相配对。先互发一条测试私信，确认双向信令路径可用。创建语音房并邀请另一端，确保两位测试成员均有发言权限。
2. 两端选择「加入并收听」，确认没有采集提示。双向逐项测试麦克风、摄像头和屏幕共享，每项在收端确认实际声音或画面。展开「通话设备」，验证过程中切换输入。条件允许时复现第二输入启动失败，确认原输入继续工作。离房后确认两端都释放采集设备。
3. 记录选中的 ICE 候选对类型。如果部署使用 TURN，在需要 TURN 的网络重复测试，并确认至少一端的选中候选类型为 `relay`。在各自 DSH Host 上设置 `COWORKER_DSH_ICE_SERVERS` 并重启 Host 后生效。记录候选类型即可，无需记录 IP 地址或 TURN 凭据。

每次保留 UTC 时间、两端 DSH 与插件版本、浏览器或 WebView 版本、网络类型、信令结果、双方收到的媒体、输入切换和离房释放结果。无法复现的步骤标为未验收。基础设施 Relay 的私信验收独立记录。

#### Space 托管拓扑切换条件

受管理的 Space 和子房间发起单房间迁移时返回 `migration_requires_space_topology`。如果目标 Host 已托管 Space 链接的外部子房间，单独迁移 Space 也会被拒绝，因为这会把外部链接变成同 Host 关系。
拒绝发生在发送导入请求前，原托管关系和成员租约继续有效，直到正常撤销或过期。仍在第三台 Host 上且未委托 Tag 授权的链接可以随 Space 保留。回归覆盖了目标已导入、确认丢失且源和目标 Host 均重启的场景。重试沿用同一份迁移证明，切换后仍可看到外部子房间，第三台 Host 上的房间记录保持原样。

单房间迁移的回归测试还模拟了源 Host 两次写入失败。迁移意图未保存时，原房间仍可写。收到目标确认但切换未保存时，迁移保持待确认，Owner 可用相同的目标 Host 和房间 ID 重试。

整套迁移需要协调 Space Host、同 Host 子房间和接受 Tag 授权的跨 Host 子房间。验收时应使用一处本地子房间、一处远程子房间，以及有 Tag、无 Tag 和离线的成员，并验证以下条件。

- 目标 Host 先保存完整拓扑和历史，准备期间不接受写入。源 Host 持久化冻结后才能签发切换证明。目标 Host 校验证明并持久化激活后，才接续消息顺序和托管。若确认丢失，源 Host 仍保持冻结，并用原事务恢复切换。
- 远程子房间凭切换证明持久化更换租约签发方。换签后，拒绝旧 Host 的续租和迟到的授权更新。无法确认签发方时，现有准入随原租约到期失效。续租写入失败的回归验证了这条到期边界。
- 保留 Tag、Owner、历史读取起点和附件权限。离线成员重连后要验证切换证明，并只补齐其有权读取的历史。模拟部分导入、确认丢失、重启和网络分区。签发切换证明前可撤销准备，签发后应恢复同一事务。

## 版本与发布

根目录 `VERSION` 是唯一产品版本源。根 `package.json`、`packages/*/package.json`、
`pyproject.toml`、`uv.lock`、`web/package.json` 与 `web/package-lock.json` 必须与它一致。
仓库不再包含 Rust workspace、Tauri 配置或桌面安装包。

```bash
pnpm run version:bump -- 0.2.0
pnpm run version:check
```

发布流程：

1. 从默认分支运行 `Prepare CoWorker Release`，合入版本准备 PR；
2. 运行 `Build CoWorker Release Draft`，用 `release-candidate-vX.Y.Z` 草稿审核发布说明；
3. 运行 `Publish CoWorker Release`，创建正式 tag 并公开草稿；
4. 发布流程同时启动
   [`container-release.yml`](../../.github/workflows/container-release.yml) 与
   [`relay-release.yml`](../../.github/workflows/relay-release.yml)。

桌面安装包、Tauri updater 签名、公证和 `/api/desktop-updates/*` 服务端更新分发均已移除，
不再属于发布流程。

[← 返回项目首页](../../README.md)
