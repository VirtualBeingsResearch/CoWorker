# Desktop/Workbench 协议与 DSH 插件

中文 · [English](desktop.en.md)

[← 返回开发与协作](README.md)

> 旧的 Coworker Desktop（Tauri/Rust 桌面安装包、自动更新与 `apps/coworker-desktop`）已在
> Phase 4.2 移除。当前官方入口是
> [`@virtualbeings/dsh-plugin-coworker`](../../packages/dsh-plugin/README.md)，使用说明见
> [DSH 插件](../channels/dsh-plugin.md)。本页保留 DSH 插件复用的工作台协议、本地托管和发布说明。

## 协议概览

工作台协议仍由 `packages/channels` 与 `packages/server` 提供，DSH 插件复用同一套注册、Actor
快照、SSE/WebSocket 与审批语义。身份前缀仍然有两种：

- `coworker-desktop:<desktop_id>:<actor>:<rand>`：历史 Desktop/Bridge actor 的地址格式；
- `coworker-dsh:<desktop_id>:<actor>:<rand>`：DSH 插件使用的动态 Actor 地址格式。

两者都按 `desktop` 信道访问策略和通信 Bearer 鉴权，不会回退到普通 participant 的匿名规则。
`actor_id` 必须匹配 `^[a-z0-9][a-z0-9._:-]{0,63}$`，且不能包含 `..`、`/` 或 `\`。

## 注册与认证

注册通过 `POST /api/communicate/register`：

```json
{
  "kind": "coworker-dsh",
  "client_id": "desk-dsh:dsh:standard",
  "display_name": "DSH Standard",
  "metadata": {
    "protocol_versions": [1],
    "desktop_id": "desk-dsh",
    "client_kind": "dsh",
    "display_label": "DSH Desktop",
    "capabilities": ["actor_snapshot", "approval_review"]
  }
}
```

- `kind` 只接受 `coworker-desktop` 或 `coworker-dsh`；
- `metadata.protocol_versions` 必须包含 `1`，响应会返回 `negotiated_protocol_version: 1`；
- 注册、列表和删除分别使用 `POST /api/communicate/register`、`GET /api/communicate/register`
  与 `DELETE /api/communicate/register/{registration_id}`；
- 所有注册接口以及 `coworker-desktop:*` / `coworker-dsh:*` 的 `/messages`、`/sse/*`、
  `/ws/*` 都要求 `Authorization: Bearer <communication token>`。未显式配置通信令牌时回退
  管理员令牌；两者都没有时返回 `503`。

同一 `participant_id` 同时只允许一个 SSE 或 WebSocket 长连接，后来的连接会被拒绝。桌面身份
通过 WebSocket 发送的原始文本会作为协议帧消费，不会进入普通聊天收件队列。

## 消息、SSE 与 Actor 快照

- `POST /messages` 接收普通聊天消息；工作台协议消息使用 `message_id` 做有界去重。
- `GET /sse/{participant_id}` 只承载出站事件；入站仍通过 `POST /messages` 提交。
- `desktop.actor.snapshot` 描述某个工作台的 Actor、项目与近期会话。快照只主动展示
  `projects[].recent_conversations`，不提供扁平的完整会话数组；完整列表通过
  `communicate(..., extra={"operation": "list_conversations"})` 查询。
- Coworker 把紧凑索引写入模型可见上下文：同一工作台的身份会合并，精确的
  `participant_id`、项目与会话标识会保留，每个身份最多展示最新四个会话。
- 快照可以携带 `client_kind`、`display_label` 与 `capabilities`；相同快照不会重复发布，
  恢复心跳最多五分钟一次。

## 审批与用户输入

工作台通过事件请求 Coworker 审批或补充输入：

- `desktop.approval.requested`：命令、文件或权限审批；
- `desktop.user_input.requested`：`item/tool/requestUserInput` 或 MCP elicitation。

回复使用 `communicate(..., extra={"operation": "resolve_request", ...})`。请求字段通过
`request_id_field` 声明，只接受 `request_id`、`server_request_id` 或 `approval_id`。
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

- [`packages/channels/src/desktopRegistry.ts`](../../packages/channels/src/desktopRegistry.ts)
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
