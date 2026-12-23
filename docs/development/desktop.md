# Desktop 协议、DSH 插件与版本维护

中文 · [English](desktop.en.md)

[← 返回开发与协作](README.md)

> 历史 Tauri 桌面客户端、Rust workspace 与 `/api/desktop-updates/*` 更新服务已经退役。本页记录面向 DeepSeek Harness（DSH）的 Coworker IM 插件、服务端保留的 Desktop Stream 协议以及仓库的版本管理与发布流程。

## DSH IM 插件（`@virtualbeings/dsh-plugin-coworker-im`）

`packages/dsh-plugin/` 为 DeepSeek Harness（`0.3.x`）提供独立的点对点 IM 节点插件，在 DSH 侧栏注册「搭档 IM（`coworker-im`）」会话面板，并在 **Plugins → 搭档 IM** 中提供节点设置页：

- **会话与房间**：支持与 CoWorker 主线、已暴露精灵及其他人类 DSH 节点进行私聊（DM），支持群聊、频道、空间（Space）及其子房间、回复与线程、房间内成员私信、附件收发、消息搜索与系统收件箱。
- **删除私聊**：会话菜单可删除本机的私聊记录（含房间内私聊）。删除只影响当前 DSH profile 的本地记录，对方保留自己的副本；收到新消息后会话会重新出现在列表中。
- **节点治理与运维**：在插件设置页管理节点配对、加密身份备份/恢复、基础设施中继（Relay）、显式多跳路由，以及本机托管房间的卸任与删除。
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
