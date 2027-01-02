# 托管服务（Service Host）

中文 · [English](service-host.en.md)

[← 返回配置与运维](README.md)

`builtin:service-host` 是默认关闭的内置插件。启用后，Agent 可以通过 `hosted_service` 工具部署
静态站点、受管本机进程和获准的外部 HTTP 上游代理；管理端提供「托管服务」页面和 12 项声明式
参数配置。托管服务与 Coworker 运行在同一台机器上，安全性依赖访问级别、路径校验和部署环境。

## 启用与访问

在管理端打开「设置 → 插件扩展 → 插件管理」，启用 `builtin:service-host`（默认关闭，需要
`core:tools`、`server:host_env` 及各 HTTP/升级路由服务）。启用后侧栏出现「托管服务」入口，
`POST /api/admin/service-host/services` 等管理 API 也可用。停用插件会撤销所有托管路由并停止
受管进程，服务清单保存在 `<pluginDataDir>/services.json`，删除服务记录不会删除工作区源码。

服务有三种模式：

| 模式 | 用途 | 需要的配置 |
| :--- | :--- | :--- |
| `static` | 托管已有静态目录 | `root_dir`（相对工作区或允许根目录） |
| `managed` | 启动并监督本机命令，自动分配端口 | `command`、`cwd`，可选 `health_path`、`startup_timeout_ms`、`restart_policy` |
| `external` | 反向代理到获准的 HTTP 上游 | `target_url`（无凭据、无子路径的 `http:` origin） |

服务可通过以下 URL 访问：配置 `appsDomain` 时使用独立子域名；默认还支持
`http://<slug>.localhost:<port>/` 以及在允许时通过 `/apps/<slug>/` 子路径回退。

## 配置

配置保存在 `plugins.config['builtin:service-host']`，声明式表单挂载在「设置 → 网络 → 托管参数」：

| 配置键 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `appsDomain` | `''` | 独立服务域名后缀，留空不启用子域名路由 |
| `subdomainPrefix` | `''` | 子域名标签前缀（如 `dev-`） |
| `enableLocalhostSubdomains` | `true` | 是否启用 `<slug>.localhost:<port>` |
| `allowSubpathFallback` | `true` | 是否启用 `/apps/<slug>/` 回退 |
| `allowPublicExposure` | `false` | 是否允许匿名 `public` 服务（默认拒绝且拒绝访问） |
| `defaultAccess` | `'authenticated'` | 未显式指定访问级别时的默认值（`authenticated` / `admin` / `local_only` / `public`） |
| `subpathOriginPolicy` | `'sandbox'` | 子路径与静态响应隔离策略（`sandbox` / `trusted`） |
| `allowedUpstreamHosts` | `[]` | 外部上游允许的非回环主机名白名单 |
| `maxServices` | `20` | 最多保存的服务记录数（1–200） |
| `maxRunningProcesses` | `5` | 同时运行的受管进程上限（0–50） |
| `portRangeStart` | `19100` | 受管进程端口池起始端口（1024–65535） |
| `portRangeEnd` | `19999` | 受管进程端口池结束端口（≤65535） |

所有字段支持 `hotReload: true`；保存后插件就地关闭现有活跃连接、更新端口池并重新注册路由，
无需重启 Coworker。

## 使用方式

Agent 通过 `hosted_service` 工具按 `action` 操作，常见流程：

```json
{"action":"deploy","slug":"demo","name":"Demo","mode":"static","root_dir":"public/demo","access":"authenticated","ttl_seconds":3600}
```

- `deploy`：创建静态、受管或外部服务；`list` 可按 `mode` / `status` 筛选；`logs` 读取内存中的
  最近 500 行日志；`start` / `stop` / `restart`、`set_access`、`delete` 控制已有服务。
- 受管进程工作目录默认 `<workspaceRoot>/services/<slug>`，静态根目录默认
  `<pluginDataDir>/sites/<slug>`；两者都必须在允许根目录内并通过真实路径校验。
- 管理页面提供地址复制、访问级别调整、进程控制、日志抽屉和参数配置；管理 API 位于
  `/api/admin/service-host/*`，受管理员 Bearer 令牌保护。

## 安全边界

- 受管进程与 Coworker 使用同一操作系统用户权限，环境变量仅保留白名单并注入 `PORT`、`HOST`
  等固定变量；不要在 `env` 中放入生产凭据。
- 匿名公开访问默认关闭；即使 Agent 请求 `public`，也需要管理员开启 `allowPublicExposure`。
- 子路径响应默认使用不含 `allow-same-origin` 的 CSP sandbox；切换
  `subpathOriginPolicy: "trusted"` 会解除隔离，仅适用于完全可信的代码。
- 外部代理默认限制在回环地址；额外主机必须加入 `allowedUpstreamHosts`。代理会剥离服务会话
  Cookie 和不属于服务的 `Authorization`。
- 停用插件时先撤销配置、提示词、界面、诊断与工具工厂贡献，再关闭活跃代理连接并注销路由，最后停止全部受管进程。
  启动器通过 IPC 在宿主断开连接时回收进程树，避免历史 PID 误杀。

## 排障

- 无法部署静态站点或受管进程：检查 `root_dir` / `cwd` 是否位于工作区或
  `<pluginDataDir>/sites` 内、是否真实存在，以及是否已启用插件。
- 访问返回 403/404/503：确认服务访问级别、`allowPublicExposure`、服务是否启用、生成的 URL
  是否正在监听，并查看托管服务页面的进程状态与日志。
- 受管进程反复重启：查看日志和 `restart_policy`；60 秒内达到五次失败后监督器会停止自动重试，
  需要修复命令后手动启动或重新部署。
- 端口耗尽：调整 `portRangeStart` / `portRangeEnd`，并确认没有其他服务占用同一端口。

## 相关文档

- [Service Host 插件技术与配置手册](../../plugins/service-host/README.md)
- [安全策略（含可选服务托管边界）](../../SECURITY.md)
- [公网访问（Cloudflare Tunnel，临时隧道回退）](tunnel.md)
- [运行时插件系统](../development/plugins.md)
