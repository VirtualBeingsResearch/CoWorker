# `builtin:channel-openai-compat`（`plugins/channel-openai-compat`）

中文 · [English](README.en.md)

[← 返回运行时插件系统](../../docs/development/plugins.md)

提供兼容 OpenAI Chat Completions 协议的 `/v1/*` 公开端点，并向主线与精灵作用域提供把工具调用桥接回 HTTP 客户端的 `call_client_tool` 工具。

## 基本信息

| 项目 | 值 |
| :--- | :--- |
| 插件 ID | `builtin:channel-openai-compat` |
| 工作区包名 | `@coworker/plugin-channel-openai-compat` |
| 默认状态 | 默认启用 |
| 前端形态 | Tier 1 声明式配置 + `channelMeta`（无独立前端 bundle） |
| 依赖服务（`requires`） | `channels:registry`、`core:tools`、`server:http` |
| 可选依赖服务（`optionalRequires`） | `server:host_env`、`server:runtime_info` |
| 提供信道 | `openai`（参与者前缀 `openai:`，控制面 `openai:control`，`requiresKnownParticipant: true`） |

## 提供的能力

- **公开路由**：在 `PUBLIC_HTTP_SERVICE`（`server:http`）注册 `ALL /v1/*`（`allowBeforeSetup: true`）。内部 Hono 路由器提供 `GET /v1/models` 与 `POST /v1/chat/completions`（含流式与非流式响应、图片输入、客户端工具目录与工具结果回填），使用通信令牌（`Authorization: Bearer`）鉴权。
- **初始化门控**：当可选服务 `server:runtime_info` 存在且实例处于首次设置模式（`isSetupMode() === true`）时，非 `OPTIONS` 请求返回 `503` JSON 错误 `{ error: { code: 'setup_required', type: 'invalid_request_error', ... } }`，避免宿主把 API 请求重定向到管理控制台 HTML。
- **工具**：通过 `TOOL_SERVICE.registerScopedFactory` 注册 `call_client_tool`。`main` 与 `sprite` 作用域各自创建绑定当前作用域原生工具名守卫的实例；工厂对 `bubble` 返回 `null`，泡泡继承主线的 `call_client_tool` 并由宿主包装为固定会话归属的调用或拦截规则。
- **提示词**：信道注册（`channels.register`）向 `core:prompt.instructions` 贡献 `prompt.channel.openai`（key 为 `channel:openai`），随信道启停装配。

## `call_client_tool` 参数与派发语义

| 参数 | 类型 | 必填 | 说明 |
| :--- | :--- | :--- | :--- |
| `participant_id` | string | 是 | 目标参与者，必须以 `openai:` 开头 |
| `name` | string | 是 | 客户端请求中声明的工具名；不得与当前作用域原生工具同名 |
| `conversation_id` | string | 否 | 会话 ID；当该参与者只有一个在途轮次时可省略，否则必须显式提供 |
| `arguments` | object | 否 | 传给客户端工具的参数对象 |

- 调用立即返回派发确认，不等待客户端执行结果；客户端结果作为后续入站消息回到会话。
- 同一轮中的多个 `call_client_tool` 可通过 `prepareBatch` 按 `(participant_id, conversation_id)` 合并为一次响应中的批量 `tool_calls`。
- 原生工具名与客户端工具名冲突时原生工具优先；不在该请求工具目录中的名称会被拒绝。
- 泡泡运行期间若停用本插件导致继承的 `call_client_tool` 不可用，模型会收到本地化提示 `bubble.client_tool_unavailable`。

## 配置与默认值

插件运行时配置（`plugins.config['builtin:channel-openai-compat']`，经 `configSchema` 校验）：

| 配置键 | 默认值 | 合法范围 | 说明 |
| :--- | :--- | :--- | :--- |
| `timeoutSeconds` | `180` | 1–3600（向下取整） | 单次 `/v1` 兼容请求等待完成的最长秒数 |
| `toolResultFoldChars` | `2000` | 1–1,000,000（向下取整） | 单个工具结果超过该字符数时折叠为详情文件 |

- **Tier 1 声明式绑定**：`server:web.ui` 的 `declarativeConfig` 使用 `binding: { mode: 'plugin_config', pluginId: 'builtin:channel-openai-compat' }`，字段键为 `timeoutSeconds` 与 `toolResultFoldChars`，挂载在 `settingsGroup: 'channels'`（`navId: 'openai-compat'`），同时贡献 `channelMeta`（`channelId: 'openai'`，图标 `Plug`）。
- **旧顶层配置兼容**：旧键 `api.compat_timeout_seconds` 与 `api.compat_tool_result_fold_chars` 仍可读写。启动种子优先级为 `plugins.config['builtin:channel-openai-compat']` > 旧 `api.compat_*` > 环境变量 > 默认值（服务端装配先用 `openaiCompatConfigFromApiSection` 生成旧段种子，再叠加已持久化的 `plugins.config`）；运行期旧 `PATCH /api/admin/config` 写入 `api.compat_*` 经插件 `src/legacyBridge.ts` 导出的 `createOpenAiCompatLegacyBridge()`（由服务端 `channelConfigBridges.ts` 纯聚合）转发到插件配置。
- **环境变量**：`API__COMPAT_TIMEOUT_SECONDS`（默认 `180`）、`API__COMPAT_TOOL_RESULT_FOLD_CHARS`（默认 `2000`）。
- **热更新**：插件注册了 `ctx.config.onUpdate`，保存后立即调用 `channel.setTimeoutSeconds` 与 `channel.setToolResultFoldChars` 生效，不重启插件 Fiber。

## 安全与运行边界

- **鉴权与参与者**：`/v1` 请求使用 `CommunicationTokenRegistry` 通信令牌鉴权；信道 `requiresKnownParticipant: true`，控制参与者为 `openai:control`。
- **数据落盘位置**：通过 `NODE_HOST_ENV_SERVICE` 解析存储目录，空白新实例默认写入 `<pluginDataDir>/attachments` 与 `<pluginDataDir>/openai_details`；升级老实例仅当旧 `<stateDir>/openai_details`（`stateDir` 未指定时为 `<dataDir>/memory`）已有数据时沿用原详情与附件目录并在日志说明；共享的 `<dataDir>/attachments` 本身不单独触发老实例判定。测试/嵌入方可显式传 `options.dataDir`/`stateDir` 覆盖。
- **停用回收**：信道注册、`/v1/*` 路由与作用域工具工厂均绑定在插件上下文的生命周期上；停用插件会注销 `/v1/*` 路由、停止 `openai` 信道并从所有工具作用域移除 `call_client_tool` 工厂，不会移除宿主核心通信工具。

## 相关文档

- [API 与消息信道](../../docs/channels/api-and-channels.md)
- [API 参考](../../docs/channels/api-reference.md)
- [运行时插件系统](../../docs/development/plugins.md)

## 验证命令

```bash
pnpm test plugins/channel-openai-compat/
```
