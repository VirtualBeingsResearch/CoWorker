# 平台支持与组件兼容

中文 · [English](platform-support.en.md)

[← 返回首次运行](README.md)

本页说明当前源码和构建流程覆盖的平台，不代表每个平台都提供官方预编译安装包。版本号以
仓库的 `VERSION`、manifest 和发布说明为准。

## 运行要求

| 组件 | 最低开发要求 | 平台说明 |
|---|---|---|
| Coworker 服务 | Node.js 24+、pnpm 10.19+ | macOS Apple Silicon、Windows、Linux；Intel macOS 使用 Dev Container 或 Docker |
| browser 工具 | Playwright Chromium | Debian/Ubuntu 可能需要 `--with-deps` 安装系统库 |
| DSH 插件 | Node.js 24+ 与 DSH Desktop/Web | 通过 npm 或预构建 `dsh-plugin` 分支安装 |
| Relay | Go 1.27.4+（构建）或 Docker | 当前 v1 为单节点，不共享 bbolt 卷 |

DSH 插件不包含 Coworker 服务、Codex CLI 或 Claude Code CLI；它连接独立运行的 Coworker
服务，并按需使用 DSH 已注册的本地智能体。

## CPU 与模型

可选的本地向量记忆需要 Python 3.13+ 与 uv（`uv sync --extra chroma`），Chroma 与本地 embedding
使用的 sentence-transformers 模型都由它安装。仓库默认在所有平台使用 PyTorch CPU 索引。Windows/Linux 的 NVIDIA CUDA 13.0 需要按
`pyproject.toml` 注释切换 `torch` source，再重新生成锁和同步依赖。不同平台生成的虚拟
环境和本地 wheel 缓存包含架构相关的二进制，复制到另一架构后无法使用。

Docker offline 镜像预置 embedding 模型；配置的 embedding 模型必须与缓存一致。对话模型
通常来自外部 Provider，不因镜像“offline”而自动离线。

## 客户端与发布制品

| 入口 | 常用方式 |
|---|---|
| DSH Desktop/Web | npm 包 `@virtualbeings/dsh-plugin-coworker`，或预构建 `dsh-plugin` 分支 |
| Coworker 服务 | Docker/GHCR 容器镜像，或源码运行 |
| Relay | `relay-release.yml` 发布的平台二进制或容器镜像 |

各组件在对应平台构建；DSH 插件随 DSH 自身更新，仓库不再提供桌面安装包或 Tauri 更新器。

## 协议兼容

- 工作台（Desktop/Workbench）注册协议和消息信封当前使用版本 `1`；
- Relay v1 需要 Coworker、DSH 插件和 Relay 使用兼容协议；
- API v0.x 允许响应增加字段，忽略未知字段的客户端保持兼容；
- `/api/admin/*` 属于同版本 Web 管理端实现契约，不作为独立稳定 SDK；
- 旧版本默认不持续获得安全修复，见[安全策略](../../SECURITY.md)。

升级组合前阅读[升级与迁移](../operations/upgrading.md)和发布说明。

[← 返回项目首页](../../README.md)
