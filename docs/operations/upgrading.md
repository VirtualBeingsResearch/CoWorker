# 升级与迁移

中文 · [English](upgrading.en.md)

[← 返回配置与运维](README.md)

本页适用于已经保存身份、记忆、任务或客户端连接的实例。升级包含的不只是代码更新：记录
版本、备份状态，并检查本次版本是否包含数据格式或协议变化，都是升级流程的一部分。

## 升级前检查

1. 阅读 [CHANGELOG](../../CHANGELOG.md)，重点检查迁移、兼容性和已知限制。
2. 在管理后台确认没有持续失败的任务、正在进行的记忆回溯或关键工具调用。
3. 记录 Coworker、Desktop 和 Relay 版本以及当前运行方式。
4. 按[备份与恢复](backup-and-restore.md)备份 `data/`、`.coworker/`、配置和外部组件。
5. 保留当前可启动的提交或镜像标签；浮动标签会随发布移动，不能作为固定回滚点。

> [!WARNING]
> 强制同步、重置或覆盖代码会丢弃工作区中未确认的修改，包括 Coworker 自己在当前
> checkout 中留下的分支和提交。

## 模型 ID 迁移

如果升级前的配置在 OpenCode Go 下使用 `deepseek-flash`、`deepseek-v4-flash` 或
`deepseek-v4-flash-vision-exp`，启动时会自动迁移为 `deepseek-v4.1-flash`。迁移覆盖启动
模型、summary、vision、fallback 和命名 Provider 的 `default_model`，并写回管理配置与
运行态模型配置中已有的对应字段；`.env` 和 `providers.json` 中的旧值只在内存中生效。
官方 `deepseek` Provider 的 `deepseek-flash` 不受影响。短期记忆快照中的活动模型会在加载
时迁移，下一次正常保存时写回。迁移前仍建议按[备份与恢复](backup-and-restore.md)保留
`data/` 和配置。

## 将工作区关联到自己的仓库

无论是源码、Compose 还是直接 Docker 运行，Coworker 使用的工作区都是完整 Git
仓库。直接 Docker 的 `/app` 及其 remote 配置保存在工作区卷中，不需要先进入
容器手动配置。想用自己的仓库管理后续修改时，常见做法是将它设为 `origin`，将
Coworker 官方仓库或其他上游设为 `upstream`。如果你只跟踪一个仓库，保留
`origin` 即可。

可以直接把仓库地址和目标分支告诉 Coworker：

> 检查当前工作区、分支和 remote。把 `<我的仓库 URL>` 配置为 `origin`；如果现有
> `origin` 指向 Coworker 官方仓库，将它保留为 `upstream`。获取两边的更新，保留
> 所有本地提交和修改，把 `upstream/main` 安全集成到当前分支，运行相关检查，
> 然后把当前分支推送到 `origin`。任何需要强制推送、丢弃、覆盖或无法明确解决的
> 冲突先询问我。

手动检查时，先确认工作区和现有远端，再按实际仓库调整：

```bash
git status --short
git branch --show-current
git remote -v
git remote add upstream <上游仓库 URL>
git fetch upstream
git merge upstream/main
```

如果默认分支不是 `main`，请替换为实际分支名；对已存在的同名 remote 执行
`git remote add` 会直接报错。仓库 URL 不包含 Token、密码或私钥。公开仓库拉取无需额外
凭据；私有仓库或推送操作需要事先在容器或运行账户中配置专用、最小权限的
Git 凭据，发送到聊天中的凭据会留在会话记录里。

定期同步的指令通常会写明频率、要维护的本地分支、上游分支和是否推送；缺少这些信息时，
任务触发时使用的是当时的当前分支。

## 让搭档升级自己

对于源码 checkout，常见做法是先让 Coworker 自己检查并执行升级。她可以使用文件、代码和命令
工具检查工作区与远端，审阅上游变更，处理能够明确判断的冲突，运行相关检查，并在代码
更新完成后单独调用 `restart_self`。

可以这样提出任务：

> 检查当前仓库和运行状态，备份升级会影响的数据，然后安全地把上游更新集成到当前分支。
> 保留本地提交和修改，审阅迁移与依赖变化，运行相关检查；任何需要丢弃、覆盖或无法明确
> 解决的冲突先询问我。全部通过后单独调用 `restart_self` 完成升级，并在恢复后汇报版本和
> 验证结果。

`restart_self` 的保护流程是：

1. 在当前环境运行 `node packages/server/dist/cli.js --check`，最长等待 30 秒；
2. 校验失败或超时时返回错误，保持当前进程运行；
3. 校验通过后保存包含悬空工具调用的短期记忆快照；
4. 请求主循环退出，并由启动器原地替换进程；Windows 由父进程重新拉起 worker；
5. 新进程恢复短期记忆和闹钟，把悬空调用补成真实的重启成功结果。

该工具必须由主线单独调用，Bubble 不能触发它。它只验证“新代码能够加载配置并完成
Provider 注册”，不能证明所有集成测试、数据迁移或外部服务都正常；备份、差异审阅和
相关测试在它的覆盖范围之外。

如果 Coworker 由不支持进程自替换的外部包装器运行，或本次升级改变了容器镜像、系统依赖、
启动命令或 Node.js 环境，仍需由宿主机或编排系统完成外层升级；`restart_self` 只能重启当前
运行环境。

### 判断升级是否生效

`pnpm run build` 在全部包构建成功后写入构建印章 `packages/server/dist/.coworker-build.json`，
记录这次构建对应的代码版本和全部构建输入的指纹。构建开始前旧印章会被删除，失败或中断的构建
不会留下印章。

Coworker 启动时读取印章并与工作区源码比对，系统提示词的环境段据此显示两个版本：

- **当前运行代码版本**：运行中的构建是从哪个提交构建的；
- **工作区代码版本**：工作区的 `git HEAD`。

两者不一致时另有一行“构建状态”说明原因和后果。拉取代码后没有重新构建就重启，当前运行代码版本
保持不变，只有工作区代码版本前进；重启后的环境变化使用同样的名称，只有当前运行代码版本发生变化
才表示新代码已经生效。

两个版本都只显示提交，不反映未提交的修改。容器镜像在构建时没有 Git 元数据，镜像内的印章不记录
代码版本；这种构建与源码一致时，当前运行代码版本显示工作区代码版本。

## 人工升级源码 checkout

先停止 Coworker，再检查当前分支和远端：

```bash
git status --short
git branch --show-current
git remote -v
```

确认要集成的上游后，使用普通 Git 工作流获取并审阅更新。依赖或构建发生变化时运行：

```bash
pnpm install --frozen-lockfile
pnpm run build
pnpm run browser:install chromium
pnpm run check
```

`node packages/server/dist/cli.js --check` 只验证启动环境，读取的是已构建的 `dist`，不进入持续 Agent 循环。根目录的 `pnpm run check` 做同样的检查，但通过 tsx 运行的是源码，校验对象不同。验证通过后再正常启动
`pnpm start`（或 `node --enable-source-maps packages/server/dist/cli.js`），并检查 `/status` 和管理后台诊断。

## 直接 Docker 升级

直接 `docker run` 会为 `/app`、`/var/lib/coworker` 和 `/opt/huggingface`
创建挂载。升级前先按[备份与恢复](backup-and-restore.md#直接运行-docker-镜像)
记录卷名并备份工作区和状态。然后保留旧容器，让新容器复用其挂载：

```bash
docker stop coworker
docker rename coworker coworker-before-upgrade
docker pull ghcr.io/virtualbeingsresearch/coworker:offline
docker run --init --name coworker \
  --volumes-from coworker-before-upgrade \
  -p 127.0.0.1:8000:8000 \
  -e API__HOST=0.0.0.0 \
  ghcr.io/virtualbeingsresearch/coworker:offline
```

工作区处于镜像托管的默认分支、没有本地改动且可快进时，新镜像会从内置
Git bundle 快进它；本地修改、提交、其他分支和分叉历史都会保留。`coworker-before-upgrade`
与备份构成回滚路径，在新容器验证通过前是仅有的回退手段；两个容器共用同一状态卷，
旧镜像回退的前提是数据格式兼容，必要时恢复升级前备份。

工作区源码发生变化后（快进到新镜像、显式仓库重置或容器内的修改），入口脚本会在启动前
执行 `pnpm install --frozen-lockfile` 与 `pnpm run build`，让运行时与工作区源码保持一致；
构建失败时容器拒绝启动。构建状态记录在状态卷的 `.ts-build-stamp`，`package.json`、
`pnpm-lock.yaml`、`packages/`、`scripts/` 未变化时不会重复构建。挂载宿主机 checkout 的
部署仍在宿主机完成构建。

### 从直接 Docker 迁移到 Compose

迁移前先用备份文档中的命令生成 `workspace.tgz` 和 `state.tgz`。将工作区
解压到新的宿主机目录，保留旧容器，再创建 Compose 容器并恢复状态：

```bash
mkdir coworker-compose
tar -xzf /absolute/path/to/coworker-backup/workspace.tgz -C coworker-compose
docker stop coworker
docker rename coworker coworker-direct-backup
cd coworker-compose
docker compose pull
docker compose create --no-build
docker run --rm \
  --volumes-from coworker \
  --mount type=bind,src=/absolute/path/to/coworker-backup,dst=/backup,readonly \
  --entrypoint sh \
  ghcr.io/virtualbeingsresearch/coworker:offline \
  -ec 'tar -C /var/lib/coworker -xzf /backup/state.tgz'
docker compose up --no-build -d
docker compose ps
```

`workspace.tgz` 中已包含 Git 历史、`.coworker/` 和工作区配置，`state.tgz` 则恢复到
Compose 的独立状态卷。确认身份、记忆、任务和消息都正常后，再决定是否保留
`coworker-direct-backup` 和密文备份。自定义模型缓存如果不能从镜像重建，还需单独备份
`/opt/huggingface`。

## Docker Compose 升级

Compose 默认用当前 checkout 作为工作区，用发布镜像提供执行环境。停止写入并保存备份后，
先把 `COWORKER_IMAGE` 固定到准备验证的版本标签或 digest，再执行：

```bash
docker compose stop
docker compose pull
docker compose up --no-build -d
docker compose ps
```

如果 checkout 包含尚未进入所用发布镜像的 `package.json`、`pnpm-lock.yaml`、`pyproject.toml`、`uv.lock` 或系统依赖修改，
需要执行 `docker compose build` 和 `docker compose up -d`，而不是继续复用旧执行环境。
`coworker-state` 和 `coworker-models` 是独立卷；更新或重建容器不会自动迁移、备份或
删除它们。

### 迁移 checkout 中现有的 `data/`

Compose 入口脚本只会将不存在或空的 `/app/data` 替换为状态卷链接。如果你曾在
同一 checkout 中直接通过 `pnpm start` 从源码启动并运行，`data/` 可能已非空；此时启动会拒绝覆盖，
而不是静默丢失数据。

停止源码进程，将原目录移到 checkout 之外的受保护位置，再在 Compose 创建的
状态卷中恢复内容：

```bash
mv data ../coworker-data-before-compose
docker compose pull
docker compose create --no-build
docker run --rm \
  --volumes-from coworker \
  --mount type=bind,src="$PWD/../coworker-data-before-compose",dst=/backup,readonly \
  --entrypoint sh \
  ghcr.io/virtualbeingsresearch/coworker:offline \
  -ec 'cp -a /backup/. /var/lib/coworker/'
docker compose up --no-build -d
```

迁移目录包含管理员令牌、模型密钥、对话和附件，与这份敏感度匹配的位置是只有运行账户
可读的目录。验证新容器完整后再处理 `../coworker-data-before-compose`；在此之前它是
数据的唯一副本。

旧版本的 Compose 默认使用 `coworker-workspace` 命名卷。首次升级到以当前 checkout 为
默认工作区的版本时，该旧卷不会被删除，但会被新的 bind mount 遮住。启动前先通过
[备份与恢复](backup-and-restore.md)确认实际卷名，并备份其中的分支、提交和修改。若要暂时
继续使用旧工作区，在 `.env` 中设置 `COWORKER_WORKSPACE_SOURCE=coworker-workspace`；
确认内容已经安全迁移后，再移除此覆盖项并切换到当前 checkout。

## 数据与记忆迁移

- 降级版本不能假定能够读取新版本写入的数据。
- 从 Python 版升级且旧实例使用默认 `mem0` 后端时，首次启动会把记忆后端显式设置为 `mem0`
  并继续使用原有 Chroma 数据目录；`node packages/server/dist/cli.js --migrate-check` 只读地
  列出迁移预检结果，`--migrate` 备份继承的文件。
- 记忆树升级后默认只从新的压缩事件继续增长；若需要把历史日志回填为多分辨率树，
  在管理后台运行回溯，或使用 `POST /backfill_tree`。回溯会产生模型调用。
- 更换 embedding 模型会改变长期记忆向量空间。对已有记忆的实例，版本说明没有提供明确
  重建流程时，直接切换会让旧数据与新向量空间不匹配。
- Identity、Skill、Palace、潜意识模式、任务和历史内容不会因切换运行时语言而自动翻译。

记忆内部机制和特定旧格式说明见[核心概念与能力](../architecture/concepts.md)。

## 组件兼容

- Relay v1 的 Go Relay、Coworker 服务和 Rust Desktop 使用协议版本 `1`。协议或密钥
  派生变化后三者需要协同升级，详见 [Relay v1 协议](relay-protocol.md)。
- Desktop 与 Coworker 连接会协商协议版本；旧客户端可能继续本地工作，但无法连接不兼容
  的 Coworker 或 Relay。
- Desktop 自动更新失败不会删除当前安装版本。签名或平台资产不完整的更新会让旧版本保持安装状态。

## 升级后验证

- 携带通信 Bearer 的 `/status` 返回运行状态、预期 Provider 和模型；
- 管理后台没有持续增长的失败任务；
- 发送一条测试消息并确认回复路径；
- 检查长期记忆、任务、闹钟和最近交互仍可读取；
- 使用 Desktop 或 Relay 时分别验证本地和远程连接；
- 记录升级时间、目标版本、备份和验证结果。

## 回滚

代码回滚和数据恢复是两件事。只有确认旧版本兼容当前数据时，才能只切回旧提交或镜像。
若新版本已经写入不兼容数据，恢复路径是停止服务、保留故障现场，再恢复升级前的完整
备份；删除 `data/` 或 Docker 卷会永久移除运行数据，不属于回滚路径。

[← 返回项目首页](../../README.md)
