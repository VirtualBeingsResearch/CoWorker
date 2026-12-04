# 故障排查

中文 · [English](troubleshooting.en.md)

[← 返回配置与运维](README.md)

本页提供 Coworker 服务、管理后台、模型、Desktop、Relay 和容器部署的统一排查顺序：先收集
证据，再改变状态。删除 `data/`、配置文件、Docker 卷或重装应用属于破坏性动作，会让待排查
的状态在取证前消失。

## 通用检查顺序

1. **缩小范围**：服务没启动、管理页不可用、模型调用失败，还是只有某个 Channel/actor
   失败？
2. **记录时间和版本**：记下问题发生时间、Coworker/Desktop 版本、运行方式和最近改动。
3. **检查状态**：查看终端、管理后台“诊断与审计”、Desktop“状态”或 Relay 健康信息。
4. **对齐日志**：同一时间段最早出现的 ERROR/WARN 标记问题起点，其后的条目是连锁结果。
5. **验证配置来源**：确认当前进程实际读取的配置文件、环境和工作目录。
6. **做最小恢复**：重试单个连接或安全重启；恢复、清理或迁移会改写运行数据，通常以
   先行的备份为前提。

问题报告中可能出现的敏感信息包括 Bearer token、API Key、Relay 私钥、二维码内容、完整
消息正文和未经检查的配置导出包。

## Coworker 无法启动

先确认：

```bash
node --version
pnpm --version
pnpm run version:check
```

- Node.js 版本满足项目要求（≥ 24.0.0）与 pnpm 10.19+；
- 依赖来自当前 checkout 的锁文件并已运行 `pnpm run build`；
- 同一工作目录同时只运行一个 Coworker 进程；
- 检查 `data/` 是否可写、磁盘是否已满；
- 检查 `8000` 端口是否已被其他进程使用；
- 若在 Intel macOS 等不支持 PyTorch wheel 的平台需要 `mem0`/嵌入模型，通过 Dev Container 或 Docker 运行。

浏览器工具单独失败但 Agent 能启动时，通常只需安装 Chromium：

```bash
pnpm run browser:install chromium
```

Debian/Ubuntu 缺少系统库时：

```bash
pnpm run browser:install --with-deps chromium
```

浏览器依赖失败与记忆、身份数据无关。

## 管理页面打不开或无法登录

### 页面完全不可达

- 确认 Coworker 进程仍在运行；
- 默认地址是 <http://127.0.0.1:8000/admin>；
- 容器部署确认端口映射和容器健康；
- 从另一台设备访问时，直接公开 `8000` 会失去回环绑定这层保护；受控反向代理或项目支持
  的 Relay 场景是常见的跨设备接入方式。

### 令牌被拒绝

- 有效管理员令牌由当前启动终端显示；
- 检查进程是否读取预期工作目录下的 `data/admin_config.json`；
- Desktop 通信 token、Relay token 和管理员 token 是三种互不通用的令牌；
- 浏览器保存了旧 token 时，退出管理会话后重新输入。

首次设置未完成时，普通页面和 API 会被引导到 `/admin`，Agent 主循环和外部 Channel 不会
启动。这是 setup mode，不是运行故障。

## 模型或 Provider 调用失败

依次检查：

1. 管理后台“模型编排”中的当前 Provider、模型 ID 和 fallback；
2. “运行设置”中 Provider API Key、Base URL 和 TLS 配置是否已保存；
3. 模型或网关是否支持 tool/function calling；
4. 账号配额、速率限制和网络访问；
5. 摘要、视觉和主线模型是否错误地指向不同或已失效的 Provider；
6. 日志中的第一个上游响应状态，而不是后续的恢复错误。

手动输入的模型没有经过在线能力探测。普通文本生成成功并不代表它能执行工具调用。

主模型失败后 fallback 会接管；备用模型成功接管后，系统会在后台用真实请求输入探测主模型并自动切回。
如果长时间停在备用模型，检查第 6 项和 `LLM__FALLBACK_RECOVERY_SECONDS`（负数会关闭自动恢复），
或直接手动切换回去。

更换长期记忆 embedding 模型或切换 `file` ↔ `mem0` 存储后端时，Coworker 默认不会在启动时自动重写历史数据（避免误改配置产生意外开销）：维度或模型指纹不匹配时，长期记忆与关系图检索会自动降级为词法匹配，新写入会暂存到辅助集合（`memories_lexical` / `graph_edges_lexical`）保证不丢数据。确认目标配置后，在管理后台“记忆中心 → 长期记忆”的迁移面板中点击在线重建向量或跨后端热切换（或执行 `node packages/server/dist/cli.js --memory-migrate-check` / `--memory-migrate [--to file|mem0]`），服务运行期间即可完成全量搬运与增量追平并原地热切换生效；旧集合或旧目录会以备份形式保留，待确认召回正常后再由你确认清理。面板的“探测模型并刷新”（以及 `--memory-migrate-check`）会实际加载目标 embedding 模型，并检查目标 Chroma 是否可达（本地托管时验证 `chroma` CLI 能否执行），首次加载可能需要数十秒到数分钟；普通刷新不会触发加载。

## 记忆、任务或上下文异常

- 短期上下文过大：常见做法是先在“记忆中心”检查消息尾部和记忆树，再决定是否全量压缩。
- 回溯一直运行：进度见 `GET /backfill_tree` 或管理页；同时执行离线回溯会重复处理相同
  历史。
- 长期记忆搜不到：确认 mem0 Provider、embedding 模型和数据库路径没有改变。
- 长期记忆只能靠关键词命中、日志出现 `Error finding id`：Chroma 向量索引缺少部分记忆，带过滤的
  向量查询因此失败。每次启动后 Coworker 会在后台检查并补写这些记录
  （`MEMORY__CHROMA_AUTOFIX=false` 可关闭），并把结果写入日志。若提示未能全部修复：原因是
  embedding 不可用、维度不一致或请求失败时，处理后重启即可重试；原因是“向量索引没有接收写入的
  记录”时，服务端已无法重建索引，记忆内容完好，但向量检索保持不可用。同一数据目录被第二个进程
  写入会再次造成这种情况。
- 重启后缺少近期状态：检查短期快照和 `data/logs`，再查看“运行中心”的应急备份。
- 模型请求持续报错或处于异常退避态：查看管理后台“生命总览”顶部的故障横幅（或已鉴权的
  `GET /status` 中的 `error_state`）。瞬时网络/限流/5xx 错误会保留上下文并自动退避重试（上限
  60 秒）；鉴权、额度耗尽或模型配置错误也会保留上下文并以长退避探活（上限 5 分钟），切换模型、
  热更新密钥或点击“立即重试”会立刻唤醒重试；上下文溢出则会先尝试紧急压缩，仅压缩仍无法恢复时才
  保存应急备份并重置上下文。外部发消息的用户也会收到脱敏后的当前故障说明。
- 任务或闹钟不触发：确认时区、Passive mode、Agent 是否正在运行，以及任务是否已被取消。

应急备份恢复分两种：

- 先用摘要恢复把历史重新注入当前上下文；
- 只有需要完整替换当前短期上下文时才使用完整恢复。

常见做法是在恢复前记录当前版本、备份文件名和消息数量。应急短期备份不能替代整个运行
目录的备份。

## Desktop 无法连接

在 Desktop 中保存所有修改，选择目标 Coworker，然后在“状态”运行诊断。

### Coworker 诊断失败

- 地址是否属于当前目标实例；
- 直连生产地址是否使用 HTTPS；
- Bearer token 是否是管理员或独立 Desktop 通信 token；
- Coworker 是否已经完成首次设置；
- Coworker 的 Desktop Channel runtime 是否正在启动或重启；
- 使用 Relay 时，地址是否精确包含正确实例路径。

身份、协议或端到端加密失败不会降级为明文直连。把 Relay URL 改成公开的 Coworker 端口
规避不了这类失败，身份与加密校验依旧不通过。

### Codex 或 Claude 不可用

- 确认对应 CLI 已安装并能在普通终端运行；
- 确认已经完成登录；
- 仅在自动发现失败时填写绝对命令路径；
- 修改命令后保存配置并重新运行诊断；
- 一个 actor 失败不会阻止 Local 或另一个健康 actor。

### 会话无法继续

- 锁图标表示只读历史；
- 原生 App/CLI 会话要先由相应 app-server 验证才能恢复；
- 已删除或过期的原生会话 ID 会在写入前被拒绝；
- actor 活跃 turn 中可以追加输入，但不能在同一消息中切换模式；
- Bridge 停止时不能新建或写入会话。

### 消息没有发送给 Coworker

普通 Codex/Claude `final` 只留在本机会话。需要显式使用“发送给 Coworker”或
`send_to_coworker`。确认：

- 选择了正确 Coworker；
- Bridge 正在运行；
- 目标仍是已知 participant；
- 附件路径仍可读取；
- 日志中没有 outbox/ACK 错误。

### 更新失败

- 确认更新 URL 与当前 Coworker/Relay 实例一致；
- 检查客户端版本与目标架构；
- 签名缺失或与内置公钥不匹配的安装包会被拒绝；
- Relay 临时更新适配器只允许当前实例固定路径，不接受任意 URL 或跨实例重定向。

更新失败不影响继续使用当前已安装版本。保留日志后再联系发布维护者。

## Relay 连接失败

先判断故障位于：

`Desktop → Relay`、`Coworker → Relay`，还是 Relay 自身。

- 在 Coworker 管理后台“远程访问”运行连接测试；
- 检查 Relay 服务健康、DNS、证书、系统时间和实例状态；
- 检查 token 是否已轮换或实例是否被撤销；
- 检查来源 IP 是否因连续失败进入封禁；
- Relay 日志中的连接元数据不代表能够解密消息内容。

部署命令、配对、封禁、备份和恢复见[自托管 Relay](relay.md)。协议或证书身份失败不会
自动降级；这是安全边界的一部分。

## Docker 与 offline 镜像

- 代码、状态和模型缓存可能在不同卷中，先确认实际挂载；
- `offline` 镜像会阻止自动下载缺失的 Hugging Face 内容，并拒绝启动初始化器从 Git
  远端克隆工作区；但它不是网络沙箱，模型服务和用户授权的 Agent 网络工具仍可能联网；
- 预置 embedding 模型必须与运行时配置一致；
- 修改 `package.json`、`pnpm-lock.yaml`、`pyproject.toml` 或 `uv.lock` 后，容器依赖环境不会自动更新，需要重新构建；
- 挂载 checkout 模式下，宿主机与 Agent 看到同一个 Git 工作区，源码修改后需在本机先 `pnpm run build`。

检查数据范围：

```bash
pnpm run cleanup -- status
```

需要备份后清理运行数据时：

```bash
pnpm run cleanup -- backup-delete
```

`backup-delete` 只处理 `data/` 范围，仍保留 `data/_backups/`，也不会删除 `.env`、
`providers.json`、`.coworker/`、Desktop 数据或 Docker 卷；详细影响范围见
[数据与信任边界](../architecture/data-boundaries.md#查看备份与清理)。

## 收集可共享的诊断信息

典型的诊断信息包括：

- Coworker/Desktop/Relay 版本；
- 操作系统、CPU 架构和运行方式；
- 问题发生时间与时区；
- 最小复现步骤；
- 第一个相关错误及前后少量日志；
- 是否只影响一个 actor、Channel 或实例；
- 最近一次成功操作；
- 已尝试的恢复动作及结果。

以下内容带有凭据或个人信息：

- Authorization Header、token、API Key 和私钥；
- 完整配置导出包；
- 用户消息、附件和文件内容；
- Relay 配对材料和微信二维码；
- 不相关的个人路径与身份信息。

安全漏洞或可能泄露凭据的问题属于[安全策略](../../SECURITY.md)定义的私下报告渠道，
公开 issue 不适用于这类内容。

[← 返回项目首页](../../README.md)
