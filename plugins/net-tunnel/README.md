# `builtin:net-tunnel`（`plugins/net-tunnel`）

中文 · [English](README.en.md)

[← 返回运行时插件系统](../../docs/development/plugins.md)

托管 `cloudflared` 子进程监督器，提供 Cloudflare Quick Tunnel 与 Named Tunnel 连接、重连、测试、二维码端点分享及独立的管理界面。

## 基本信息

| 项目 | 值 |
| :--- | :--- |
| 插件 ID | `builtin:net-tunnel` |
| 工作区包名 | `@coworker/plugin-net-tunnel` |
| 默认状态 | 默认启用（隧道模式默认 `off`，未配置时不启动 `cloudflared`） |
| 前端形态 | Tier 2 动态 ESM（`src/web/` + `locales/{zh-CN,en}.json`） |
| 依赖服务（`requires`） | `server:admin` |
| 提供服务（`providesServices`） | `server:tunnel_status`（`TUNNEL_STATUS_SERVICE`）、`builtin:net-tunnel.manager`（`TUNNEL_MANAGER_SERVICE`，`TunnelManager` 实例） |
| 外部二进制依赖 | `cloudflared`（需安装在本机；`config.tunnel.binary` 可指定路径，留空时从 `PATH` 查找） |

## 提供的能力

- **进程监督器**：`TunnelManager`（`src/tunnelManager.ts`）监督 `cloudflared` 子进程，支持 `quick`（快速隧道）与 `named`（命名隧道）两种模式及 `off`（关闭）。启动命令参数以 `['tunnel', '--no-autoupdate', '--protocol', protocol]` 为基础；`quick` 模式追加 `--url http://127.0.0.1:<port>` 以及每个允许邮箱的 `--allowed-mail <email>`；`named` 模式追加 `run` 并通过子进程环境变量 `TUNNEL_TOKEN` 传入令牌（不写入命令行参数）。
- **管理路由**（`ADMIN_HTTP_SERVICE`，位于 `/api/admin` 下，保留前缀 `/tunnel`）：

| 方法与路径 | 说明 |
| :--- | :--- |
| `GET /api/admin/tunnel` | 刷新二进制探测并返回运行快照与前提条件 `{ communication_token, setup_complete }` |
| `POST /api/admin/tunnel/connect` | 连接隧道，请求体 `{ mode: 'quick' \| 'named', token?, public_url?, allowed_emails? }`；前提不满足返回 `409`，非法 `mode` 返回 `422`，`TunnelError` 返回 `409`；成功后持久化配置并审计 `tunnel.connect` |
| `POST /api/admin/tunnel/reconnect` | 重连隧道，返回 `202` `{ accepted: true, ... }`；同样检查前提条件，审计 `tunnel.reconnect` |
| `POST /api/admin/tunnel/test` | 对目标 URL 做 HTTP 探测（超时 10 秒），返回 `{ url, reachable, status, latency_ms }`，审计 `tunnel.test` |
| `DELETE /api/admin/tunnel` | 停止隧道并持久化 `mode: 'off'`，审计 `tunnel.disconnect`，返回 `204` |
| `GET /api/admin/tunnel/qr`、`GET /api/admin/tunnel/qr.png` | 将当前隧道 URL（无隧道 URL 时回退到装配层 `getQrEndpoint` 提供的公开 A2A 端点）编码为二维码 PNG；无可用 URL 时返回 `404`。请求 `?format=json` 或 `Accept: application/json` 时返回 `{ data_url }`（均带 `cache-control: no-store`） |

- **服务与扩展点**：
  - `server:tunnel_status` 提供 `snapshot()`（`mode`、`configured`、`phase`、`url`、`public_url`、`token_configured`、`protocol`），供 `builtin:im` 等按需读取。
  - `server:runtime.diagnostics`：`id: 'cloudflare-tunnel'`、`category: 'tunnel'`。
  - `server:network.endpoint_candidates`（key `builtin:net-tunnel`）：仅当隧道 `url` 非空且 `phase` 为 `'running'` 或 `'starting'` 时发布 `{ kind: 'tunnel', label: 'Cloudflare Tunnel', url }`。
- **前端槽位**（`src/web/index.tsx`，`target: 'browser'`）：
  - `web:admin.settings.panel`（key `tunnel`）：`group: 'tunnel'`、`settingsGroup: 'network'`、`order: 20`、`priority: -10`。
  - `web:admin.route`（key `net-tunnel`）：`pathPattern: '/admin/p/net-tunnel/*'`。

## 配置与默认值

本插件声明 SDK v2 `configSchema`（字段与顶层 `tunnel.*` 同名 snake_case）与 `secretConfigPaths: ['token']`，无 `declarativeConfig`；`src/legacyBridge.ts` 导出 `createLegacyBridge()`（含 `TUNNEL__*` env 折叠与顶层段映射），由服务端 `channelConfigBridges.ts` 纯聚合。当前仍直接读写兼容的 `RuntimeConfig.tunnel`，并通过 `ctx.config.onUpdate` 将新配置同步回该结构。

| `config.tunnel` 字段 | 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `mode` | `TUNNEL__MODE` | `'off'` | `'off'` / `'quick'` / `'named'` |
| `token` | `TUNNEL__TOKEN` | `''` | Named Tunnel 令牌（在顶层配置快照中作为 `tunnel.token` 脱敏） |
| `publicUrl` | `TUNNEL__PUBLIC_URL` | `''` | Named Tunnel 的公开基础 URL（去除末尾斜杠） |
| `protocol` | `TUNNEL__PROTOCOL` | `'http2'` | `'auto'` / `'http2'` / `'quic'` |
| `binary` | `TUNNEL__BINARY` | `''` | `cloudflared` 可执行文件路径（留空时自动从 `PATH` 查找） |
| `quickAllowedEmails` | `TUNNEL__QUICK_ALLOWED_EMAILS` | `[]` | Quick Tunnel 允许访问的邮箱列表（映射为 `--allowed-mail`） |

- **持久化方式**：`/tunnel/connect` 与 `DELETE /tunnel` 通过 `persistTunnelSettings` 将 `mode`、`quick_allowed_emails`（`named` 模式另写 `public_url` 与 `token`；非 `named` 模式清空 `public_url` 并删除 `token`）写入 `admin_config.json` 的 `tunnel` 段，同时就地更新 `options.config.tunnel` 字段。
- **生效时机**：每次插件激活时通过 `ctx.task(..., 'net-tunnel:start')` 调用 `tunnelManager.startFromConfig()`（`off` 或未配置时自动跳过，失败只记日志不阻塞插件启动）。`protocol` 与 `binary` 等未在连接请求中更新的字段在下次启动子进程时读取。
- **监督常量**：健康检查间隔 `60` 秒、连续失败 `2` 次判定不健康；异常退出重连退避基数 `5` 秒、上限 `60` 秒；停止进程先发 `SIGTERM`，`5` 秒未退出再发 `SIGKILL`；就绪/URL 等待超时各 `30` 秒。

## 安全与运行边界

- **前置条件门控**：`connect` 与 `reconnect` 要求实例已完成首次设置（`setup_complete`）且已显式配置通信令牌（`isCommunicationTokenExplicit()`），否则返回 `409`。全部管理路由位于 `/api/admin` 管理员 Bearer 鉴权之后。
- **TLS 终止边界**：Cloudflare 边缘节点终止 HTTPS/TLS，Cloudflare 可以看到转发明文（详见安全策略）；本隧道不替代端到端加密的 Relay 会话。
- **令牌与子进程清理**：`named` 模式令牌通过 `TUNNEL_TOKEN` 环境变量传入，并在捕获的 stderr 日志尾部中将令牌替换为 `***`；快照只暴露 `token_configured` 布尔值。子进程记录通过 `NODE_HOST_ENV_SERVICE` 写入 `<pluginDataDir>/tunnel_child.json`（显式 `options.dataDir` 覆盖或旧路径 `<dataDir>/tunnel_child.json` 用于兼容测试），停止/清理时同时检测并删除旧路径记录。`ctx.effect(..., 'net-tunnel:manager')` 在插件停用时调用 `tunnelManager.stop()`，停止健康检查与重连定时器并终止当前托管的 `cloudflared` 进程树，同时撤回所有管理路由和服务。

## 相关文档

- [公网访问（Cloudflare Tunnel）运维指南](../../docs/operations/tunnel.md)
- [安全策略](../../SECURITY.md)
- [运行时插件系统](../../docs/development/plugins.md)

## 验证命令

```bash
pnpm test plugins/net-tunnel/
```
