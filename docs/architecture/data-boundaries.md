# 数据与信任边界

中文 · [English](data-boundaries.en.md)

[← 返回架构与核心概念](README.md)

Coworker 是本地运行的自主 Agent，但“本地运行”不等于“数据永不离开设备”。它会按任务
需要调用你配置的模型与工具。本页说明默认边界；具体模型服务和第三方集成仍受各自的
隐私政策、日志策略与部署配置约束。

## 默认保存在本机的数据

下列路径都相对于 Coworker 的工作目录，部分路径可以通过配置修改：

| 路径 | 主要内容 |
|---|---|
| `.env`、`providers.json` | Provider 地址、模型和 API Key 等外部配置 |
| `data/admin_config.json` | 管理员令牌及管理页面保存的配置，可能包含 API Key 和自定义 System Prompt 模板 |
| `data/` | 身份、记忆库（`data/memory/long_term/` 与实体关系卡片 `data/memory/entities/`）、任务、收发件箱、附件、运行状态、泡泡快照/隔离工作区（`data/logs/bubbles/`）、精灵独立运行目录（`data/sprites/`）和日志 |
| `data/plugins/<sanitized-plugin-id>/` | 各内置有状态插件的隔离目录：IM 身份与 SQLite、微信 Claw 状态、OpenAI 兼容详情/请求附件、浏览器截图与 Tunnel 子进程记录；旧版本写入 `data/` 或 `data/memory/` 的 IM、微信、OpenAI 兼容及 Tunnel 状态/详情/记录在检测到后继续沿用，旧版浏览器截图保留在原路径，新数据写入隔离目录 |
| `.coworker/` | 技能、记忆宫殿、潜意识模式及其用户修改 |
| Coworker 管理配置中的 `relay` 字段 | 自托管中继（Relay）地址、实例 ID、实例私钥和固定的 Relay 公钥 |
| Relay 的独立数据卷 | 实例公钥、认证 epoch、配对状态、来源 IP 封禁/失败记录、审计和聚合流量统计 |

这些文件可能包含对话、提示词、工具参数与结果、网页内容、文件内容和个人信息。
`.env`、`providers.json` 与管理配置是普通本地文件，Coworker 核心不会替你加密它们；
它们的安全性由操作系统权限、磁盘加密和最小权限账户决定。配置导出包会包含运行数据和密钥，
等同凭据文件。

长期记忆的**时序实体关系图**也是本机数据：`file` 后端把它写成 `data/memory/entities/<owner>/`
下的 Obsidian Markdown 实体卡片（含 `[[...]]` 双向链接与指向来源记忆文件的相对路径），
Chroma 后端把它写入同一数据库的 `graph_edges` 集合（元数据含实体 id、有效区间与
`source_memory_id`）。关系内容同样可能包含人名、项目名和业务事实，并和记忆正文一样在模型
召回时进入上下文；`file` 后端的精灵视图只能读取自己的 `entities/sprite_<id>/` 与
`entities/shared/`，Chroma 查询也按 owner 过滤。

默认配置不会把整个 `data/` 或 `.coworker/` 自动同步到项目方服务器，并会显式关闭 mem0
与 Chroma 的匿名遥测；在进程环境中显式设置 `MEM0_TELEMETRY=true` 或
`ANONYMIZED_TELEMETRY=true` 会重新启用对应遥测。但第三方依赖的下载、模型服务和下述工具
仍会产生网络请求。

Compose 默认把宿主机的 Git checkout 挂载为工作区，并把运行数据和模型缓存分别保存在
`coworker-state` 与 `coworker-models` 卷。直接运行镜像或显式设置
`COWORKER_WORKSPACE_SOURCE=coworker-workspace` 时，`offline` 镜像会从内置 Git bundle
初始化工作区卷，启动初始化器不会联系仓库远端，运行时也不会自动下载缺失的
Hugging Face 内容。这不是容器级网络隔离：模型 Provider，以及用户明确授权的
Agent Git、搜索、浏览器和集成任务仍可能访问网络。
删除卷或宿主机 checkout 会删除对应的代码历史、状态或模型缓存。

## 可能离开本机的数据

- 模型调用会发送系统提示词，以及完成当前任务所需的对话、记忆、工具结果和附件内容。
  Coworker 不会无条件上传整个工作目录，但 Agent 读取的文件内容可能随后进入模型上下文。
- 自定义 System Prompt 正文属于管理员信任输入，会原样进入系统提示词并发送给模型 Provider；
  粘贴进模板的外部内容和秘密同样会以原文离开本机。
- `visual_analyze` 会把选中的图片或视频发送给配置的视觉模型服务。
- 搜索工具会发送查询词；浏览器工具会访问目标网站，并受到该网站的日志、Cookie 和会话
  策略约束。
- 企业微信、微信 Claw、Telegram、外部 Stream 客户端及其他通信或 MCP 集成会向对应服务传输消息、附件和协议元数据。
- 启用自托管中继后，来源 IP、实例、连接时间、流量大小和时序对 Relay 可见。Bearer、
  Header、路径、消息正文、附件与 SSE 位于客户端与 Coworker 的内层 TLS 1.3
  信道中，Relay 无法解密或生成有效客户端请求；Relay 仍可中断、延迟或限速连接。
- 安装依赖、Playwright 浏览器或本地嵌入模型时，会连接软件源、浏览器下载源或模型仓库。

若数据不能交给某个外部服务，为 Coworker 配置该服务或让 Agent 读取相关文件都会把数据
送出这条边界。使用自托管模型只能改变模型这一条边界，不会自动限制搜索、浏览器或其他集成。

## 执行与网络边界

- Coworker 不是安全沙箱。命令、文件和浏览器工具以启动进程的系统用户权限运行；这些工具
  能触及的范围由运行账户的权限和挂载的目录决定。
- `tool_script` 的 JS 与 Python 子进程和 `execute_code` 一样，以运行 Coworker 的系统用户权限
  执行。通过 `tools.*` 发起的调用使用当前作用域的工具注册表，并遵守该工具的权限和拦截规则。
  脚本直接调用语言原生文件 API（如 Node.js 的 `fs` 或 Python 的 `open`）时，访问范围由
  系统用户权限决定。
- `tool_script` 输出超过 `output_limit` 时，完整输出会按流拆分为时间戳短目录（含 `meta.json`
  与非空输出文件）写入脚本工作区的 `.coworker/tool_script/` 目录（按创建进程的默认文件权限写入，
  随该工作区生效）。这些目录和文件是运行时数据，可能包含脚本处理过的敏感内容；工具会尽力按数量和
  时长清理（默认保留最近 50 份、7 天），也可以直接删除该目录。
- 网页、消息、附件、技能、记忆和模型输出都属于不可信输入，可能包含提示注入或恶意内容。
- API 默认绑定 `127.0.0.1`。管理员令牌保护管理 API，但当前 v0.x 并非每个路由都具备完整的
  多租户授权边界；直接暴露 8000 端口会绕过这层回环绑定保护。远程部署要求 TLS、可信 CORS
  来源、强通信令牌和额外的网络访问控制。详见 [安全策略](../../SECURITY.md)。
- 从公网进行端到端加密访问的路径是[自托管中继（Relay）](../operations/relay.md)，而不是直接公开的
  Coworker 8000 端口。Relay v1 是单节点公网安全边界，不是多租户隔离平台或通用代理。

## 查看、备份与清理

先停止 Coworker，避免清理时仍有文件写入。在源码仓库中可以先查看 `data/` 的范围：

```bash
pnpm run cleanup -- status
```

重置运行数据时按先备份再删除的顺序进行：

```bash
pnpm run cleanup -- backup-delete
```

`scripts/cleanup.ts` 只处理 `data/` 中的运行时文件，并保留 `data/_backups/`；因此
`backup-delete` 不是彻底擦除。它也不会删除 `.env`、`providers.json`、`.coworker/`、
`credentials/` 或 Docker 卷。完整移除因此意味着逐项处理这些位置及
`data/_backups/`，并在删除前确认不再需要恢复。容器删除不会移除绑定目录和命名卷。

Relay数据不在 `scripts/cleanup.ts` 范围内。删除前先用 `coworker-relay backup` 创建一致快照；撤销单个
实例使用 `coworker-relay instance revoke`，它会级联清理实例公钥、认证 epoch、配对和
失败/封禁状态。完整退役还需移除 Relay部署目录中的 `.env`、签名密钥、备份文件和独立 Docker卷。

[← 返回项目首页](../../README.md)
