# Desktop/Workbench 协议与 DSH 插件

中文 · [English](desktop.en.md)

[← 返回开发与协作](README.md)

> 旧的 Coworker Desktop（Tauri/Rust 桌面安装包、自动更新与 `apps/coworker-desktop`）已在
> Phase 4.2 移除。当前官方入口是
> [`@virtualbeings/dsh-plugin-coworker`](../../packages/dsh-plugin/README.md)，使用说明见
> [DSH 插件](../channels/dsh-plugin.md)。本页保留 DSH 插件复用的工作台协议、本地托管和发布说明。

## 协议概览

工作台协议仍由 `packages/channels` 与 `packages/server` 提供，DSH 插件复用同一套注册、命令
RPC、SSE/WebSocket 与审批语义。唯一保留的身份前缀是：

- `coworker-dsh:<desktop_id>:<actor>:<rand>`：DSH 插件使用的动态 Actor 地址格式。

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
pnpm --filter @virtualbeings/dsh-plugin-coworker run build:dist
pnpm test packages/channels/test/desktopBridge.test.ts packages/server/test/streamInbound.test.ts
pnpm test packages/dsh-plugin/test/
```

相关实现与说明：

- [`packages/channels/src/workbenchProtocol.ts`](../../packages/channels/src/workbenchProtocol.ts)
- [`packages/channels/src/desktopDispatcher.ts`](../../packages/channels/src/desktopDispatcher.ts)
- [`packages/server/src/streamHub.ts`](../../packages/server/src/streamHub.ts)
- [DSH 插件使用说明](../channels/dsh-plugin.md)
- [Relay 协议](../operations/relay-protocol.md)

## 版本与发布

根目录 `VERSION` 是唯一产品版本源。根 `package.json`、`packages/*/package.json`
（包括 `packages/dsh-plugin/package.json`）、`pyproject.toml`、`uv.lock`、`web/package.json`
与 `web/package-lock.json` 必须与它一致。仓库不再包含 Rust workspace、Tauri 配置或桌面
安装包。

```bash
pnpm run version:bump -- 0.2.0
pnpm run version:check
```

发布流程：

1. 从默认分支运行 `Prepare CoWorker Release`，合入版本准备 PR；
2. 运行 `Build CoWorker Release Draft`，用 `release-candidate-vX.Y.Z` 草稿审核发布说明；
3. 运行 `Publish CoWorker Release`，创建正式 tag 并公开草稿；
4. 正式 tag 触发 [`dsh-plugin-release.yml`](../../.github/workflows/dsh-plugin-release.yml)
   发布 npm 包与预构建分支；发布流程同时启动
   [`container-release.yml`](../../.github/workflows/container-release.yml) 与
   [`relay-release.yml`](../../.github/workflows/relay-release.yml)。

桌面安装包、Tauri updater 签名、公证和 `/api/desktop-updates/*` 服务端更新分发均已移除，
不再属于发布流程。

[← 返回项目首页](../../README.md)
