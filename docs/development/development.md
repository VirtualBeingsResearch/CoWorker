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
pnpm exec playwright install chromium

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
`pnpm exec playwright install --with-deps chromium`。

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

Dev Container 是 Linux 环境，适合 TypeScript 服务、Web 和桌面前端测试，但不能生成或
验证 macOS 专属的 Tauri `.app`/`.dmg`、签名和公证；这些步骤仍需在 macOS 本机或
对应的 CI runner 上完成。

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
