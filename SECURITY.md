# 安全策略

中文 · [English](SECURITY.en.md)

## 支持的版本

安全修复会提交到默认分支并随最新版本发布。除非发布说明另有声明，否则旧版本不再维护。

## 报告漏洞

请通过 GitHub 的 **Security → Report a vulnerability** 流程私下报告漏洞，并提供受影响版本、影响、复现步骤和可能的缓解建议。

如果无法使用私有漏洞报告，只能创建一个公开 issue 请求私下联系渠道。不要在公开 issue 中包含利用细节、凭据、个人数据或可能带有密钥的日志。

公开披露前，请给维护者留出确认和修复问题的时间。我们会按报告者意愿进行致谢。

## 安全模型

Coworker 是自主 Agent，不是安全沙箱。它的工具可以用运行进程的操作系统用户权限执行命令和读写文件。因此，模型输出以及网页、消息、附件、技能和记忆中的内容都必须视为不可信输入。

[数据与信任边界](docs/architecture/data-boundaries.md) 说明了哪些数据保存在本机、哪些数据可能离开设备，以及清理脚本会移除和不会移除的内容。

对于当前 v0.x 版本：

- 使用专用的最小权限用户运行 Coworker，或将它放在隔离的容器或虚拟机中。
- 只授予它访问可丢弃或已备份工作区的权限。
- 除非部署环境已专门进行隔离，否则不要提供生产凭据。
- API 默认绑定 `127.0.0.1`；显式设置 `API__COMMUNICATION_TOKEN` 后，REST 消息、状态完整快照、身份档案、运行日志流与 Desktop 通信都要求 Bearer token；此时未携带有效令牌的 `GET /status` 只返回基础生命周期信息，未显式设置令牌时这些接口保持旧行为。通过反向代理暴露服务时，应在代理层终止 TLS，显式设置 `API__HOST`，将 `API__CORS_ORIGINS` 配置为可信浏览器来源，并设置强 `API__COMMUNICATION_TOKEN`。
- Desktop 侧的 `security.development_mode` 只允许本机 `http://` 明文调试，绝不应用于共享或公开监听地址。
- 不要把 8000 端口直接暴露到公网或不可信网络。管理员令牌会保护管理 API，但它并不是每个路由的完整授权边界。
- 公网 Desktop 访问应使用[自托管中继（Relay）](docs/operations/relay.md)。新版 Desktop
  与 Coworker 在 Relay 字节流内建立固定公钥的 TLS 1.3；Relay只能观察连接元数据，不能
  解密或伪造业务请求。仍应使用非 root 容器、固定版本镜像、强本地管理员 Token、备份和
  最小化的 `RELAY_TRUSTED_PROXY_CIDRS`。
- Relay v1 只支持单节点。不要让多个副本共享 bbolt数据卷；不要通过负载均衡器把同一
  实例的隧道和请求分配到不同副本。
- 可选的[公网访问（Cloudflare Tunnel）](docs/operations/tunnel.md)不替代 Relay：cloudflared
  在 Cloudflare 边缘终止 TLS，Cloudflare 能读取明文。启用前必须显式设置
  `API__COMMUNICATION_TOKEN`；建议在值守台域名前启用 Cloudflare Access 并对
  `/api/admin/*` 限速。Desktop 不能携带 Access 凭据，桌面使用的域名不应启用 Access。
- 不要把 `.env`、`providers.json`、运行时数据、日志、导出的配置和桌面端凭据提交到仓库或附在漏洞报告中。
- **可选服务托管插件**：`builtin:service-host` 默认关闭。受管子进程与 Coworker 共享同一操作系统用户权限，部署环境应采用最小权限容器或独立用户。静态目录和受管工作目录限定在工作区或插件 `sites` 目录。外部代理默认仅允许回环地址，管理员显式允许的上游属于可信依赖。匿名公开访问全局默认关闭。`/apps/<slug>/` 响应默认使用 CSP sandbox。代理移除请求中的插件会话 Cookie 和用于 CoWorker 鉴权的 Authorization。子路径代理移除上游 Set-Cookie，独立子域名保留应用 Cookie 并移除 Domain 属性。`subpathOriginPolicy: "trusted"` 会允许托管代码访问管理端同源资源，仅适用于完全可信的代码。
- **插件前端信任边界与隔离策略**（详见[运行时插件系统](docs/development/plugins.md)）：
  - **外部本地插件（Node + 浏览器同源信任）**：外部插件默认关闭，必须同时设置 `COWORKER_ALLOW_EXTERNAL_PLUGINS=1`（或 `PLUGINS__ALLOW_EXTERNAL=true`）并在 `plugins.external` 显式列出本地绝对路径或已安装包名。Tier 2 嵌入式动态 ESM 插件与宿主 SPA 运行在**同一浏览器源**下，拥有与宿主前端同等的 DOM、存储与管理端接口访问权限，与服务端同进程信任边界完全对称。
  - **双表面 `surface × principal` 隔离**：服务端根据请求表面（`public` / `admin`）和访问者身份（`anonymous` / `authenticated` / `admin`）严格过滤 UI 清单；`GET /api/public/plugins/ui-manifest` 绝不返回 `admin` 专属插件的 ID、Schema 或资产令牌。面向公开表面的 Tier 2 前端产物可被匿名访客直接下载，严禁内嵌任何密钥或内部私密信息。
  - **Capability Path 资产保护（`/api/plugin-assets/:token/*`）**：服务端按 `(pluginId, surface, rev)` 签发 192-bit 高熵内存随机令牌，插件停用、重载或退出 `active` 状态后立即吊销并返回 `404`；静态路径解析同时通过词法校验（`path.resolve`）与物理路径校验（`realpathSync`），阻断路径穿越与符号链接逃逸；Tier 2 严格限制 MIME 白名单并禁止返回 `.html`（防止同源 HTML XSS），同时附带 `X-Content-Type-Options: nosniff` 与 `Referrer-Policy: no-referrer`。
  - **Tier 3 独立整页与 CSP（`/p/:slug/*`）**：独立 HTML 响应默认下发严格 `Content-Security-Policy`（`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ws: wss:; frame-ancestors 'none'`）；若插件自定义覆盖 CSP，应避免放宽 `script-src` 或移除 `frame-ancestors 'none'`。
  - **版本错配防护**：当检测到服务端 `release` 指纹发生变化时，浏览器宿主拒绝混跑新旧版本的动态 ESM 模块并提示用户刷新页面。

我们尤其欢迎报告身份验证绕过、命令或路径遍历、密钥泄露、不安全的更新处理、Relay
跨实例访问、Header边界混淆、封禁绕过，以及逃逸已记录权限边界的问题。
