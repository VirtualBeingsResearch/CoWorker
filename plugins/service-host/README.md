# `builtin:service-host`（`plugins/service-host`）

中文 · [English](README.en.md)

[← 返回运行时插件系统](../../docs/development/plugins.md)

默认关闭的服务托管插件，让 Agent 通过 `hosted_service` 工具部署和管理静态站点、受管本机进程与获准的外部 HTTP 上游，并在管理端提供“托管服务”管理页与参数配置表单。

## 基本信息

| 项目 | 值 |
| :--- | :--- |
| 插件 ID | `builtin:service-host` |
| 工作区包名 | `@coworker/plugin-service-host` |
| 默认状态 | **默认关闭**（`defaultEnabled: false`，需在插件管理中显式启用） |
| 前端形态 | **Tier 1** 声明式配置表单 + **Tier 2** 动态 ESM 管理面板（`src/web/` + `locales/{zh-CN,en}.json`） |
| 依赖服务（`requires`） | `core:tools`、`server:host_env`、`server:http`、`server:admin`、`server:host_http`、`server:host_upgrades`、`server:upgrades`、`server:runtime_info`（共 8 个硬依赖令牌） |
| 提供服务（`providesServices`） | 无 |
| 运行时依赖 | 仅使用 Node.js 内置模块（`node:http`、`node:net`、`node:fs`、`node:child_process` 等）与 `@coworker/*` 工作区契约；HTTP 服务、反向代理、WebSocket 转发与静态文件服务均为插件内实现 |

## 托管模式与访问路由

`builtin:service-host` 是默认关闭的 Node 端内置插件。启用后，Agent 可通过 `hosted_service` 工具（按 `action` 路由）管理静态站点、受管本机进程与获准的 HTTP 上游。它使用通用 Host HTTP 与 Upgrade 分发能力，支持 `<slug>.localhost:<port>`、配置的服务子域名和 `/apps/<slug>/` 路径回退。管理端可查看服务状态与日志、启停或重启受管进程、调整访问级别、创建静态或外部服务并删除记录。

三种托管模式（`mode`）：
- **`static`（静态站点）**：托管一个已存在的目录（`root_dir`），支持 `spa_fallback`（默认 `true`，找不到文件时回退到入口 HTML）。静态根目录默认为 `<pluginDataDir>/sites/<slug>`（`roots[1]`）。
- **`managed`（受管进程）**：启动并监督本机命令（`command` + `cwd`），由监督器从端口池分配端口并做健康探测。默认工作目录为 `<workspaceRoot>/services/<slug>`。
- **`external`（外部上游代理）**：把流量反向代理到 `target_url` 指定的外部 HTTP 源站，只支持无凭据、无子路径（pathname 必须为 `/`，无 query/hash）的 `http:` origin。

服务地址按配置生成（`urlsFor`）：
1. **独立服务子域名**：配置 `appsDomain`（如 `apps.example.com`）时生成 `https://<prefix><slug>.<appsDomain>/`（`<prefix>` 为可选 `subdomainPrefix`），通过 `server:host_http` 与 `server:host_upgrades` 按 `hostSuffix` 匹配。
2. **localhost 子域名**：`enableLocalhostSubdomains` 为 `true` 时生成 `http://<slug>.localhost:<serverPort>/`，同样经 Host HTTP / Host Upgrade 分发。
3. **子路径回退**：`allowSubpathFallback` 为 `true` 时通过 `server:http` 注册 `ALL /apps/:slug` 与 `ALL /apps/:slug/*`，并通过 `server:upgrades` 注册 `pathPrefix: '/apps'` 的 WebSocket Upgrade 处理（非 `/apps/<slug>` 规范路径或静态模式 Upgrade 返回 `false` 交回宿主）。

## 配置与默认值

管理配置通过插件声明式设置项热更新。服务清单保存在插件数据目录的 `services.json`，删除服务不会删除工作区源码。插件停用会撤销路由并停止受管进程。

管理端的“托管服务”页面提供服务地址的打开与复制、权限调整、进程控制和日志抽屉。配置页提供 `appsDomain`、`subdomainPrefix`、`enableLocalhostSubdomains`、`allowSubpathFallback`、`defaultAccess`、`allowPublicExposure`、`subpathOriginPolicy`、`allowedUpstreamHosts`、服务数、进程数和端口范围。默认最多保存 20 个服务、运行 5 个受管进程，端口池为 19100–19999。服务子域名的 DNS、泛域名 TLS 和隧道入口需由部署环境配置，插件不会自动修改 Cloudflare 设置。临时隧道可使用 `/apps/<slug>/` 回退。

### 声明式绑定与热更新机制

- 配置持久化在 `plugins.config['builtin:service-host']`：`declarativeConfig.binding` 为 `{ mode: 'plugin_config', pluginId: 'builtin:service-host' }`，挂载于 `settingsGroup: 'network'`，`navId: 'service-host-config'`（`order: 90`），全部字段 `hotReload: true`。设置表单文案来自 `src/plugin.ts` 内联的 `service_host.settings.*` 双语 `locales`，管理面板文案来自 `locales/{zh-CN,en}.json`。
- 分为三张声明式卡片：`routing`（域名与子路径）、`accessSecurity`（访问与安全）、`limits`（资源上限）。
- `ctx.config.onUpdate` 就地生效：关闭现有活跃连接（`connections.close()`），合并新配置到 `runtimeConfig`，调用 `supervisor.reconfigure` 更新端口池范围，并重新注册 Host/子路径路由（无需重启 Fiber）。

### 全部配置项（12 项）

| 配置键 | 默认值 | 类型与合法值 | 说明 |
| :--- | :--- | :--- | :--- |
| `appsDomain` | `''` | string，空字符串或小写合法域名（不带协议/端口） | 独立服务域名后缀，留空不启用 `appsDomain` 子域名路由 |
| `subdomainPrefix` | `''` | string，`''` 或匹配 `^[a-z0-9][a-z0-9-]{0,30}$` | 子域名标签前缀（如 `dev-`） |
| `enableLocalhostSubdomains` | `true` | boolean | 是否启用 `<slug>.localhost:<port>` 访问 |
| `allowSubpathFallback` | `true` | boolean | 是否启用 `/apps/<slug>/` 子路径回退 |
| `allowPublicExposure` | `false` | boolean | 全局匿名公开访问开关；为 `false` 时任何 `public` 级别服务在部署时拒绝（`400`/`422`）且访问时拒绝（`403`） |
| `defaultAccess` | `'authenticated'` | `'authenticated'` \| `'admin'` \| `'local_only'` \| `'public'` | 部署时未显式指定 `access` 的默认访问级别 |
| `subpathOriginPolicy` | `'sandbox'` | `'sandbox'` \| `'trusted'` | 子路径与静态响应的隔离策略（见安全边界） |
| `allowedUpstreamHosts` | `[]` | string 数组（小写比较） | 除回环地址外，允许 `external` 模式代理的目标主机名白名单 |
| `maxServices` | `20` | 整数 `1–200` | 最多保存的服务记录数 |
| `maxRunningProcesses` | `5` | 整数 `0–50` | 同时运行的受管进程数上限（`0` 表示不允许运行受管进程） |
| `portRangeStart` | `19100` | 整数 `1024–65535` 且 `<= portRangeEnd` | 受管进程端口池起始端口（schema 总会补全默认值） |
| `portRangeEnd` | `19999` | 整数 `1024–65535` 且 `>= portRangeStart` | 受管进程端口池结束端口 |

运行时配置按 `{ ...defaults, ...ctx.config.get() }` 合并。

## `hosted_service` 工具与参数

启用插件后，可通过 `hosted_service` 的 `action="deploy"` 提供以下参数。`root_dir` 和 `cwd` 可使用工作区相对路径，静态目录和受管工作目录必须已存在。

```json
{"action":"deploy","slug":"demo","name":"Demo","mode":"static","root_dir":"public/demo","access":"authenticated","ttl_seconds":3600}
```

受管模式使用 `mode: "managed"`、`command` 和 `cwd`，可选 `env`、`preferred_port`、`health_path`、`startup_timeout_ms`（默认 `15000` ms，范围 `1000–120000`）、`restart_policy`（默认 `'on-failure'`，可选 `'always'` / `'on-failure'` / `'never'`）和 `auto_start`（默认 `true`）。`health_path` 若提供须以单个 `/` 开头（不能以 `//` 开头且不含换行）。命令从 `PORT`、`HOST`、`COWORKER_BASE_PATH`、`COWORKER_PUBLIC_URL` 与 `COWORKER_SERVICE_SLUG` 读取运行信息。显式传入的 `env` 会交给子进程，应避免在此放入生产凭据。`auto_start` 控制插件重新启用时的自动启动，首次部署仍会启动并探测服务。外部模式使用 `mode: "external"` 和 `target_url`，仅支持无凭据、无子路径的 HTTP origin。

`hosted_service` 按 `action` 路由：`start`、`stop`、`restart`、`delete`、`set_access` 控制已有服务，其中 `set_access` 需提供 `access`。停止会持久化禁用状态，删除只移除服务记录。`action="list"` 支持 `mode` 和 `status` 筛选，`action="logs"` 支持 `tail` 与 `stream`，且服务不存在时返回错误。可选的 `ttl_seconds` 到期后会阻止 HTTP 和 WebSocket 新连接，并在后台停止进程、断开连接和持久化禁用状态。

工具 schema（`HOSTED_SERVICE_TOOL_NAME = 'hosted_service'`，描述来自 i18n `tool_schema.description.hosted_service`）：

- 必填参数：`action`（枚举 `deploy`、`list`、`logs`、`start`、`stop`、`restart`、`delete`、`set_access`）。
- `deploy` 兼容 snake_case 与 camelCase 参数别名（如 `root_dir`/`rootDir`、`target_url`/`targetUrl`、`spa_fallback`/`spaFallback`、`health_path`/`healthPath`、`restart_policy`/`restartPolicy`、`auto_start`/`autoStart`、`startup_timeout_ms`/`startupTimeoutMs`、`preferred_port`/`preferredPort`、`strip_prefix`/`stripPrefix`、`ttl_seconds`/`ttlSeconds`）。
- `slug` 规则：先 `.trim().toLowerCase()`，须匹配 `^[a-z0-9](?:[a-z0-9-]{0,47}[a-z0-9])?$`（1–49 位小写字母、数字或连字符，首尾须为字母/数字），且不能是保留字 `admin`、`api`、`assets`、`apps`、`health`、`status`、`www`。
- `name` 在 `deploy` 时必填非空。
- `ttl_seconds` 范围 `1–31536000`（最长 1 年），插件内 1 秒周期定时器扫描过期服务。
- `startup_timeout_ms` 范围 `1000–120000`；`tail` 范围 `1–500`（默认 `100`）；`stream` 可选 `'all'`（默认）、`'stdout'`、`'stderr'`；`status` 筛选可选 `'stopped'`、`'starting'`、`'running'`、`'failed'`。

## 管理 API 与前端界面

管理路由均挂在 `ADMIN_HTTP_SERVICE`（`/api/admin`）下并受管理员 Bearer 令牌保护：

| 方法与路径 | 说明 |
| :--- | :--- |
| `GET /api/admin/service-host/overview` | 返回生效配置、全部服务及监督器快照（含生成 URLs）与当前运行进程数 |
| `POST /api/admin/service-host/services` | 创建/部署服务（成功返回 `201`，参数/策略错误返回 `400` 或 `422`） |
| `PUT /api/admin/service-host/services/:slug` | 更新指定服务（路径 `:slug` 覆盖请求体中的 `slug`） |
| `GET /api/admin/service-host/services/:slug/logs` | 查询日志（`tail` 默认 100、最大 500；`stream` 默认 `all`），不存在返回 `404` |
| `POST /api/admin/service-host/services/:slug/:action` | 进程控制，仅支持 `start`、`stop`、`restart`（其他动作返回 `400`） |
| `PATCH /api/admin/service-host/services/:slug/access` | 修改 `access` 和/或 `enabled`；设为 `public` 需 `allowPublicExposure` 为真；关闭 `enabled` 同时停止进程并断开连接 |
| `DELETE /api/admin/service-host/services/:slug` | 删除服务记录（不删除工作区文件） |

前端界面（`src/web/index.tsx`）：

- 浏览器 manifest：`target: 'browser'`，`requires: ['web:i18n', 'web:slots', 'web:router', 'web:api', 'web:format']`（浏览器 manifest 的 `defaultEnabled` 为 `true`，但仅在服务端插件启用并下发 `clientBundle` 时才会被宿主加载）。
- `web:admin.nav`（`registerList`）：`id: 'service-host'`、`workspace: 'secondary'`、`path: '/admin/p/service-host/'`、`order: 90`。
- `web:admin.command`（`registerList`）：命令面板入口 `id: 'service-host'`，跳转到 `/admin/p/service-host/`。
- `web:admin.settings.panel`（`registerKeyed`，key `service-host`）：`group: 'service-host'`、`settingsGroup: 'network'`、`order: 89`，渲染服务列表/管理页 `ServicesPage`（与上述 `navId: 'service-host-config'` 的声明式参数表单分开呈现）。
- `web:admin.route`（`registerKeyed`，key `service-host`）：`pathPattern: '/admin/p/service-host/*'`。

## 安全与运行边界

安全边界需要明确说明。受管进程与 Coworker 以同一操作系统用户运行，工作目录限定在工作区或插件站点目录，基础环境变量通过白名单筛选。托管代码具有该操作系统用户的完整进程权限。不要为 Agent 提供生产凭据。外部代理默认限制到回环地址，额外上游主机需要管理员显式允许。匿名公开访问默认关闭，即使 Agent 请求 `public` 访问级别，也必须由管理员启用全局开关。子路径响应默认使用不含 `allow-same-origin` 的 CSP sandbox。代理会剥离请求中的服务会话 Cookie 与用于 CoWorker 鉴权的 Authorization。子路径代理移除上游 Set-Cookie，独立子域名保留应用 Cookie 并移除 Domain 属性。管理员可设置 `subpathOriginPolicy: "trusted"` 解除子路径隔离，此时托管代码能够访问管理端同源资源，仅适用于完全可信的代码。需要浏览器持久存储的应用应优先使用独立服务子域名。

进程监督器通过 IPC 连接到专用启动器，连接断开后启动器回收自己的进程树。此机制替代根据历史 PID 文件盲目结束进程，避免 PID 被其他程序复用时误杀。异常退出使用退避重启，60 秒内达到五次失败后停止自动重试，日志仅在内存中保留最近 500 行。

补充实现细节（`src/supervisor.ts`、`src/auth.ts`、`src/proxy.ts`、`src/staticServer.ts`、`src/managedLauncher.ts`）：

- **目录真实路径校验**：`root_dir` 与 `cwd` 经 `path.resolve` 后再做 `realpath`，通过 `serviceCwdIsAllowed` 确认落在两个允许根目录之内——`workspaceRoot`（`roots[0]`）或 `<pluginDataDir>/sites`（`roots[1]`，插件启动时自动创建）。允许的环境变量白名单 `SAFE_ENV` 仅包含 `PATH`、`HOME`、`USERPROFILE`、`TEMP`、`TMP`、`SystemRoot`、`ComSpec`、`LANG`、`LC_ALL`、`NODE_ENV`、`VIRTUAL_ENV`、`PYTHONHOME`、`PYTHONPATH`、`APPDATA`、`LOCALAPPDATA`；注入子进程的运行变量固定为 `PORT`、`HOST: '127.0.0.1'`、`COWORKER_BASE_PATH: '/apps/<slug>'`、`COWORKER_PUBLIC_URL`、`COWORKER_SERVICE_SLUG`（显式 `env` 在其后合并）。
- **外部上游限制**：`validateExternalTarget` 仅允许 `http:` 协议，拒绝用户名/密码、`pathname !== '/'`、query、hash，端口不得等于 `serverPort`；主机必须是回环地址或列在 `allowedUpstreamHosts` 中。
- **子进程回收**：IPC 专用启动器监听 `process.once('disconnect', stopTree)`（以及 `SIGTERM`），通过 `taskkill /PID <pid> /T /F`（Windows）或进程组 `SIGKILL`（POSIX）回收整棵进程树；日志单行上限 4096 字符。
- **访问认证与 Cookie/Header 过滤**：`local_only` 检查请求来源为回环地址（hostname 为 `localhost`/`127.0.0.1` 或 `remoteAddress` 为回环）；`authenticated` 匹配通信令牌，`admin` 用 HMAC 常量时间比较管理令牌。未授权的非 `local_only` 请求收到 `303` 跳转到服务自身的登录端点（设置 `_cw_svc_session` Cookie）。代理转发时剥离 `_cw_svc_session`、非服务自身签发的 `Authorization`（`auth.ownsAuthorization`）与代理链路头，并添加防循环头 `x-coworker-service-hop`（若请求已带该头则返回 `508`）。子路径默认 CSP 为 `sandbox allow-scripts allow-forms allow-popups allow-downloads allow-modals; frame-ancestors 'none'`。
- **停用与重配清理**：`apply` 返回的清理函数在卸载时最先执行（宿主 LIFO），依次清除过期扫描定时器、注销 `ctx.config.onUpdate`、撤销 prompt 与 UI 贡献、注销工具工厂、关闭所有活跃代理连接（`connections.close()`）、注销管理路由与动态 Host/子路径路由，最后调用 `supervisor.dispose()` 停止全部受管进程。

## 模型可见说明

插件通过 `core:prompt.instructions` 的 `service-host:guide` 注入中英文对齐的托管指引，并注册单个 `hosted_service` 工具描述。指引在插件启用期间按扩展点既有顺序拼装，停用后移除，指导模型选择模式、使用分配的回环端口、返回托管 URL 和处理启动日志。托管代码与日志属于不可信输入，指引不会授予额外系统权限。

- 扩展点贡献细节：`PROMPT_INSTRUCTIONS_EXTENSION_POINT`（`core:prompt.instructions`），条目 `{ id: 'service-host-guide', resolve: () => tr('service_host.prompt.guide') }`，选项 `{ key: 'service-host:guide', priority: 0 }`。
- `service_host.prompt.guide`（`plugins/service-host/locales/runtime.{zh-CN,en}.json`）提示模型：建议把项目放在工作区的 `services/<slug>` 下；受管进程收到 `HOST=127.0.0.1` 和分配的 `PORT`；前端优先使用相对资源路径或 `COWORKER_BASE_PATH`；管理员启用公开访问前不能匿名访问；发布前先检查文件与接口。因指引进入 system prompt，启用/停用该插件会改变主线提示词内容。

## 相关文档

- [安全策略（含可选服务托管边界）](../../SECURITY.md)
- [托管服务运维指南](../../docs/operations/service-host.md)
- [公网访问（Cloudflare Tunnel，临时隧道回退）](../../docs/operations/tunnel.md)
- [运行时插件系统](../../docs/development/plugins.md)

## 验证命令

```bash
pnpm test plugins/service-host/
```
