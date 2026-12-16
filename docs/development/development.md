# 开发指南

中文 · [English](development.en.md)

[← 返回开发与协作](README.md)

提交代码前请阅读 [贡献指南](../../CONTRIBUTING.md)；安全问题请按
[安全策略](../../SECURITY.md) 私下报告。

```bash
# 安装工作区依赖并构建全部 TypeScript 包
pnpm install --frozen-lockfile
pnpm run build

# 安装 browser 工具使用的 Chromium（只需一次）
pnpm run browser:install chromium

# 类型检查
pnpm run typecheck

# Lint 与格式检查
pnpm run lint
pnpm run format:check

# 单元测试与 E2E 集成测试
pnpm test

# API 一致性测试
pnpm run conformance

# 本地开发如需离线 Chroma 向量记忆（容器镜像已默认内置）
uv sync --extra chroma
```

测试默认设置 `COWORKER_IGNORE_DOTENV=1`，因此不会读取仓库根目录的 `.env`。
要验证进程会加载 dotenv 时，在该测试里去掉这个变量。

仓库统一使用 **Node.js 24+** 与 **pnpm 10.19+**；`node:sqlite` 等内置能力要求 Node 24 及以上。
管理界面的构建结果写入 `packages/server/public/`，随服务作为静态资源提供：

```bash
npm ci --prefix web
npm --prefix web run build
git status --short -- packages/server/public
```

Debian/Ubuntu 如果缺少浏览器系统库，使用
`pnpm run browser:install --with-deps chromium`。

### 协作平台

平台分在 `packages/platform-core`（内核与 `im | doc | work | drive` 四个模块）、
`packages/platform-storage-sqlite` 与 `packages/platform-storage-pg`（两套存储适配器）、
`packages/platform-server`（独立服务器）和 `packages/platform-ui`（界面）里，都在 `pnpm test` 之内。
其中要对着真实服务跑的用例（PostgreSQL、S3 兼容存储，以及宿主的 Space 迁移套件里 PostgreSQL 的那一半）
在本机默认跳过。要真的跑一遍：

```bash
docker compose -f docker-compose.storage-test.yaml up -d --wait
PLATFORM_TEST_DATABASE_URL=postgres://platform:platform_test_only@127.0.0.1:55432/coworker_platform \
PLATFORM_TEST_S3_ENDPOINT=http://127.0.0.1:59000 \
pnpm test packages/platform-storage-sqlite packages/platform-storage-pg packages/platform-server \
  packages/platform-core packages/platform-ui packages/server/test/platformHost.test.ts
docker compose -f docker-compose.storage-test.yaml down --volumes
```

`PLATFORM_TEST_REQUIRED=1` 把「跳过」变成失败：什么都没验证的一轮不算通过。CI 的 `platform_storage`
作业就是这样跑的。`Dockerfile.platform` 构建出的镜像、连同 `docker-compose.platform.yaml` 起的
PostgreSQL 与 S3，另有一组对着 HTTP 发问的黑盒用例（先 `export` 该文件开头注释列出的变量）。`-p`
给这套服务起名：它与上面的测试栈有同名的服务，不命名会互相接管：

```bash
docker compose -p coworker-platform -f docker-compose.platform.yaml --profile s3 up -d --build --wait
PLATFORM_TEST_SERVER_URL=http://127.0.0.1:3000 PLATFORM_TEST_BOOTSTRAP_TOKEN=<启动时给的那个令牌> \
pnpm test packages/platform-server/test/container.test.ts
docker compose -p coworker-platform -f docker-compose.platform.yaml --profile s3 down --volumes
```

界面测试分两层。日常改动可先跑快速回归；浏览器验收启用必需模式，缺少 Chromium 时失败而非跳过。CI 的 `ts_runtime` 同样启用必需模式。

```bash
pnpm test packages/ui/test
pnpm test packages/platform-ui/test --exclude '**/*.browser.test.ts'
pnpm run browser:install chromium
PLATFORM_UI_BROWSER_REQUIRED=1 pnpm test packages/platform-ui/test/browser
```

共享 UI、平台领域视图、Markdown/Search 与 Adapter 纯测试位于 `packages/ui/test`；
共享组件的浏览器回归位于 `packages/ui/test/browser`。
`packages/platform-ui/test` 保留账号、传输、schema 装配等宿主测试与 `test/browser/` 全链路验收。

PowerShell 中对应的验收命令为：

```powershell
$env:PLATFORM_UI_BROWSER_REQUIRED = '1'
pnpm test packages/platform-ui/test/browser
Remove-Item Env:PLATFORM_UI_BROWSER_REQUIRED
```

浏览器用例按外壳、聊天、协作、多账号和 Web 授权回跳分组，可用 Vitest 的路径过滤和 `-t` 单独运行。
每条用例使用独立的浏览器上下文；结束时关闭页面并就地报告意外浏览器错误。
HTTP、WebSocket 和持久化由本机测试宿主提供；授权回跳用真实 Web 入口和 Chromium 导航、测试替身提供授权码和令牌。
设置 `PLATFORM_UI_SHOTS` 指向本地目录可保存失败截图和用例显式采集的截图。

### v2 单机验收

先按上面的说明安装 Chromium 并构建工作区。仅验收源码和本机浏览器时，运行：

```bash
pnpm run acceptance:single-machine --software-only
```

要同时验收独立安装包，先运行 `pnpm --dir packages/dsh-plugin run build:standalone`，然后传入本机 DSH 自带 Node 的可执行文件，以及当前构建产物的**解包目录**（包含 `dist/`、`runtime/`，不是 `.tgz` 本身）。只使用可信的 Node 和安装包：

```bash
pnpm run acceptance:single-machine --dsh-node "/path/to/DSH/node" --dsh-bundle "/path/to/unpacked-bundle"
```

入口串行运行各组，显示通过、失败、未运行及耗时。必跑用例缺失、被跳过或失败时退出非零。`--software-only` 会明确标记独立包未运行。真实 OIDC 和 WebRTC 环回新增用例只在此入口启用；日常测试不用运行它们。测试使用本机端口、临时数据库和独立浏览器上下文，不读取日常 DSH profile。

| v2 验收项 | 单机可验证的行为 |
| --- | --- |
| Web 多账号与协作 | 两个本机宿主的空间切换、消息和审批归属；文档、看板、权限、丢回执和断线恢复由 Chromium 验证。 |
| Web 登录 | 真实本机 OIDC 提供方完成引导账号、PKCE 交换、令牌续期及轮换；另有错误回跳 `state` 的拒绝用例。 |
| DSH 与 CoWorker 互通 | 真实节点配对、频道与成员权限、封装私聊、附件、房间状态同步及迁移。 |
| DSH 通话 | Chromium 验证通话控件跨面板保留；两个真实节点转发信令，媒体用 WebRTC 实际收发，检查音频能量、解码的摄像头与可辨识的共享画面。音视频输入是合成的。 |
| DSH 独立包 | 用 DSH 自带的 Node 运行同一独立包中的两个本地实例，验证身份和凭据隔离、卸载后恢复配对。运行的是插件宿主测试夹具，不是 DSH 客户端。 |

正式 DSH 客户端及其系统权限、物理麦克风/摄像头/系统屏幕选择器、外部 IdP 配置、公网 NAT/TURN 不在单机入口的通过范围。媒体和网络按[双设备语音房验收](desktop.md#双设备语音房验收)实测。记录提交、客户端/插件版本、实际经过的宿主或设备和结果；未运行的项目记为未验收。

### Dev Container

在 Intel macOS 上，部分 PyTorch 版本不再提供 `macosx_x86_64` wheel。仓库内的
[`.devcontainer`](../../.devcontainer/devcontainer.json) 配置会把开发环境运行在
Linux 容器中，因此容器内需要可选 Python/Chroma 栈时可使用 Linux 环境；Apple
Silicon 则使用原生 `linux/arm64`，不需要强制模拟 x86。

先安装 Docker Desktop（或兼容的容器运行时）以及 VS Code 的 Dev Containers
扩展，然后在仓库目录执行 **Dev Containers: Reopen in Container**。首次构建会：

- 安装 Python 3.13/uv、Node.js 24、pnpm 10.19.0 和 FFmpeg；
- 预装可选 Chroma 依赖以及 `@coworker/core` 所需的 Playwright Chromium 和 Linux 系统库；
- Dev Container 默认不配置端口转发；需要从宿主机浏览器访问时，在 VS Code 的 Ports 视图手动转发 `8000`（CoWorker API），VS Code 检测到容器内监听端口时也可能自动转发。

源码仍由宿主机目录挂载，容器创建完成后会执行 `pnpm install --frozen-lockfile && pnpm run build`，
随后可直接运行本文中的 `pnpm ...`、`npm ...` 和测试命令。依赖或锁文件发生变化后，
执行 **Dev Containers: Rebuild Container** 以刷新缓存层。

Dev Container 是 Linux 环境，适合 TypeScript 服务、Web、Relay 与 DSH 插件测试。仓库不再包含
Tauri/Rust 桌面客户端或 macOS 专属打包步骤。

### 使用 offline 镜像开发

如果只需要运行和调试 Coworker 服务，可以复用已发布的严格离线镜像，将当前 checkout
直接挂载到容器的 `/app`：

```bash
COWORKER_IMAGE=ghcr.io/virtualbeingsresearch/coworker:offline \
docker compose up --pull always --no-build
```

`/app` 同时是工作区根目录与服务运行目录，确保挂载前本机已完成构建或使用命名卷 `coworker-workspace`。
镜像提供 Node.js 24、Chromium、FFmpeg、内置 Chroma + 预置 embedding 模型，以及
`vim-tiny`、`nano`、`less`、`jq` 和 `ripgrep` 等轻量命令行工具；修改 TypeScript 源码后需先在本机执行
`pnpm run build` 再重启容器。若修改了 `package.json`、`pnpm-lock.yaml`、`pyproject.toml` 或 `uv.lock`，
使用 `docker compose up --build` 重新构建依赖环境。

如需更精简、不含 `mem0`/Chroma 可选依赖与预置 embedding 模型、默认使用 `file` 记忆后端的镜像，可
本地构建 `lite-offline` target：

```bash
docker build --target lite-offline --build-arg WITH_MEM0=false -t coworker:lite-offline .
# 或通过 Compose 使用发布镜像
COWORKER_IMAGE=ghcr.io/virtualbeingsresearch/coworker:lite-offline \
docker compose up --pull always --no-build
```

清理运行时缓存和数据可参考：

```bash
pnpm run cleanup -- status
```

[← 返回项目首页](../../README.md)
