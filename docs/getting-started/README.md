# 首次运行

中文 · [English](README.en.md)

[← 返回文档索引](../README.md)

本页把安装运行时、完成管理端初始化、验证服务和选择客户端串成一条完整路径。完成后你会
得到一个只监听本机、已经配置模型且可以接收消息的 Coworker 实例。

## 1. 选择运行方式

| 方式 | 适合 | 主要要求 |
|---|---|---|
| 直接运行 Docker 镜像 | 最快完成首次体验 | Docker；镜像已内置源码、Node.js 24、Chroma 与运行依赖 |
| 源码运行 | 开发和修改代码 | Node.js 24+、pnpm 10.19+；浏览器工具需要 Chromium |
| Docker Compose + 当前 checkout | 在镜像执行环境中运行本地源码 | Docker；需要先克隆仓库并构建或使用内置卷 |
| Desktop | 本机协作工作台 | 仍需先有独立运行的 Coworker 服务 |

完整操作系统、CPU 架构、Desktop 制品和协议说明见
[平台支持与组件兼容](platform-support.md)。

Coworker Desktop 不是 Coworker 服务的安装器。它连接已经运行的实例，并把 Local、Codex
和 Claude Code 会话接入 Coworker。

容器镜像已内置 `mem0`/Chroma 与 Linux CPU PyTorch 栈；若本机源码环境需在 Intel macOS 等不提供 PyTorch wheel 的平台启用本地离线向量记忆，请通过
[Dev Container](../development/development.md#dev-container) 或 Docker 运行。
Desktop 本身仍可使用与 Intel macOS 匹配的安装包。

## 2. 启动 Coworker

下面三种服务启动方式选择一种即可。

### 直接运行 Docker 镜像（推荐首次使用）

```bash
docker run --name coworker \
  -p 127.0.0.1:8000:8000 \
  -e API__HOST=0.0.0.0 \
  ghcr.io/virtualbeingsresearch/coworker:offline
```

不需要克隆仓库。镜像已经包含构建好的 CoWorker TypeScript 运行时、Node.js 24、内置 Chroma、Chromium、FFmpeg 和
embedding 模型，Docker 会自动为 Git 工作区、运行状态和模型缓存创建数据卷。命令会留在
前台显示管理员令牌与日志，按 `Ctrl+C` 停止后可用 `docker start -a coworker` 再次启动
同一个容器。在记录卷名或完成备份前，工作区、运行状态和模型缓存只存在于这个容器挂载的
数据卷中，`docker rm -v` 会连同卷内容一起删除；直接 Docker 的[卷检查与备份方法](../operations/backup-and-restore.md#直接运行-docker-镜像)
见运维文档。准备长期运行时，可迁移到
[长期运行与部署](../operations/deployment.md#docker-compose-当前-checkout)
中的 Compose 配置，以便明确管理卷、重启策略和备份。

### 从源码运行

```bash
git clone https://github.com/VirtualBeingsResearch/CoWorker.git
cd CoWorker
pnpm install --frozen-lockfile
pnpm run build
pnpm exec playwright install chromium
pnpm start
```

需要 **Node.js 24+** 与 **pnpm 10.19+**；首次体验不需要预先创建 `.env`。本机源码运行默认使用 `file` 记忆后端，如需本地离线 Chroma 向量记忆请自行安装 Chroma（如 `uv sync --extra chroma` 或配置 `COWORKER_CHROMA_URL`）。

### 在镜像执行环境中运行当前 checkout

```bash
git clone https://github.com/VirtualBeingsResearch/CoWorker.git
cd CoWorker
docker compose up --pull always --no-build
```

发布镜像提供 Linux、Node.js 24、内置 Chroma、Chromium、FFmpeg 和预置 embedding 模型，当前 checkout
直接挂载到 `/app`，同时作为工作区与服务目录（宿主机需先运行 `pnpm install && pnpm run build`，或改用 `COWORKER_WORKSPACE_SOURCE=coworker-workspace`）。运行状态和模型缓存保存在独立命名卷中；源码修改后重启
容器即可，依赖或锁文件变化时再参考[开发指南](../development/development.md#使用-offline-镜像开发)
重建执行环境。

> [!WARNING]
> Compose 启动时会把 `/app/data` 指向独立状态卷。如果当前 checkout 的 `data/`
> 已有源码运行产生的内容，入口脚本会拒绝覆盖并退出。这些内容通过
> [迁移现有-data](../operations/upgrading.md#迁移-checkout-中现有的-data)
> 保存并转移；直接删除会丢弃源码运行产生的数据。

`offline` 镜像会阻止自动下载缺失的 Hugging Face 内容，并拒绝启动初始化器从 Git
远端克隆工作区，但它不是网络沙箱：你配置的模型服务，以及你明确让 Agent 执行的 Git、搜索、
浏览器或集成任务仍可能联网。卷承载运行状态与模型缓存，删除它们不会排除引发启动问题的
原因。

启动完成后，默认管理地址为 <http://127.0.0.1:8000/admin>。以上 Docker 命令只把宿主机
入口绑定到 `127.0.0.1:8000`，源码运行时 API 默认也只监听 `127.0.0.1`；直接映射到公网
会绕过这层回环绑定保护。

## 3. 取得管理员令牌

如果还没有管理员令牌，第一次启动会：

1. 生成一个随机令牌；
2. 在终端显示当前有效令牌；
3. 将它保存到 `data/admin_config.json`。

打开管理地址并输入该令牌。它可以读取和修改运行设置，进入聊天、Git 历史或共享文档即等同于
泄露管理员凭据。配置文件中的令牌和模型 API Key 依赖操作系统权限与磁盘加密保护。

## 4. 完成初始化向导

初始化未完成时，Coworker 只启动管理 HTTP 服务，不启动 Agent 主循环、消息轮询或外部
Channel。按向导完成：

1. 选择 Provider 类型与启动模型；
2. 输入对应 API Key；
3. 需要时填写自定义 Base URL；
4. 可选：给新搭档取一个名字；
5. 确认页面显示的运行时区（由服务器环境决定）；
6. 选择主动模式或 Passive mode。

运行语言与单次输出 Token 上限等完整参数在“高级初始化”中调整。

![Coworker 首次初始化向导](../assets/screenshots/admin-first-run-zh.png)

<p align="center"><sub>首次初始化向导 · 配置 Provider、启动模型与启动模式。</sub></p>

推荐模型目录中的模型已经声明工具调用能力。手动输入目录外模型时，需要确认模型和 API
网关支持 tool/function calling；向导不会发起可能计费的能力探测。

保存后 Coworker 会进行一次干净重启。页面短暂断开是正常现象；等待它重新连接，不要连续
重复保存或启动多个进程。

## 5. 确认实例可用

初始化完成并等待页面重新连接后，打开 <http://127.0.0.1:8000/>。在身份主页右下角打开
“与搭档对话”：

1. 首次使用时填写你的显示名称，点击“开始对话”；
2. 发送“你好，你是谁？”；
3. 收到搭档的回复，即可确认前端、消息信道和当前模型都已正常工作。

显示名称用于建立本次浏览器中的连接身份，并不是管理员认证。Web 对话记录只保存在当前
浏览器中；清理浏览器数据或换用其他设备后不会自动同步。

还可以进入[管理后台](../guides/README.md)补充检查：

- “生命总览”不再显示首次设置状态；
- 当前模型和运行状态正确；
- “诊断与审计”没有持续增长的异常任务；
- 终端没有反复出现相同启动错误。

<details>
<summary>无界面环境或排障时，通过 API 验证</summary>

先请求状态：

```bash
# 已配置令牌时：无 Bearer 只返回基础状态，携带有效令牌返回完整快照
curl http://127.0.0.1:8000/status \
  -H "Authorization: Bearer <API__COMMUNICATION_TOKEN>"
```

再发送一条消息：

```bash
# 配置通信令牌后必须携带；<API__COMMUNICATION_TOKEN> 可替换为管理员令牌
curl -X POST http://127.0.0.1:8000/messages \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <API__COMMUNICATION_TOKEN>" \
  -d '{"sender_id": "alice", "content": "你好，你是谁？"}'
```

如果返回鉴权错误，先确认当前接口是否要求通信 token；暴露服务或关闭生产鉴权只是移除
认证层，并不修正令牌配置。

</details>

## 6. 完善身份与日常设置

进入[管理后台](../guides/README.md)：

- 在“身份档案”设置姓名、现居地和人格；
- 在“模型编排”检查主线、摘要、视觉和 fallback；
- 在“运行设置”确认记忆、Agent、API 和 Channel 参数；
- 在“能力内容”查看或创建 Skill、Palace 和潜意识模式；
- 在“运行中心”查看任务、闹钟、日志、备份与安全重启。

更改运行时语言、Provider 或某些底层参数后可能需要重启。页面会区分即时生效、需要保存
以及需要重启的设置。

## 7. 选择进入方式

- 日常照看和配置：继续使用 Web 身份主页与管理后台。
- 本机协作 Codex/Claude Code：安装并配置
  [Coworker Desktop](../channels/desktop.md)。
- 程序或自动化接入：使用 [API 与通信入口](../channels/api-and-channels.md)。
- 个人微信接入：使用[微信 Claw](../channels/weixin-claw.md)。
- 公网远程 Desktop：先部署[自托管 Relay](../operations/relay.md)。

## 下一步与恢复

源码运行时，运行数据默认保存在 `data/`，用户能力内容默认保存在 `.coworker/`；
容器运行时，它们位于对应工作区和状态卷中。开始长期使用前先阅读
[数据与信任边界](../architecture/data-boundaries.md)与
[备份与恢复](../operations/backup-and-restore.md)；长期使用的备份策略需要覆盖工作区和
运行数据。

若启动、初始化、模型调用或客户端连接失败，先查
[故障排查](../operations/troubleshooting.md)；`data/`、配置和 Docker 卷保存身份、记忆与
运行状态，直接删除会同时丢弃这些数据。

[← 返回项目首页](../../README.md)
