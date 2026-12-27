# 长期运行与部署

中文 · [English](deployment.en.md)

[← 返回配置与运维](README.md)

Coworker v0.x 适合单机或可信小团队环境，不是公网多租户服务。默认拓扑中 API 只监听
回环地址；公网 Desktop 通过 Relay 访问，而不是直接公开 `8000` 端口。

```mermaid
flowchart LR
    local["本机浏览器 / Desktop"] --> api["Coworker :8000<br/>回环或可信网络"]
    api --> model["模型 Provider"]
    api --> tools["文件 · 命令 · 浏览器"]
    remote["远程 Desktop"] --> relay["自托管 Relay<br/>公网 TLS/WSS"]
    relay --> api
```

## 选择运行方式

| 方式 | 适合 | 责任 |
|---|---|---|
| Docker Compose + 当前 checkout | 长期单机运行、在镜像执行环境中维护源码 | 管理 checkout、卷、镜像版本和宿主机备份 |
| 源码 + 进程管理器 | 开发或需要直接维护 checkout | 管理 Node.js 24 / pnpm 环境、可选 Chroma、工作目录和进程权限 |
| Dev Container | 开发与验证 | 不作为无人值守生产服务 |

## Docker Compose + 当前 checkout

已经克隆仓库时，常见做法是把发布镜像作为执行环境，将当前 checkout 挂载为实际运行目录与
Agent 工作区。仓库内 `docker-compose.yaml` 会：

- 将宿主机端口绑定到 `127.0.0.1:8000`；
- 使用 `restart: unless-stopped`；
- 每 30 秒请求 `/status` 进行健康检查；
- 将运行状态和模型缓存保存在独立命名卷中；
- 使用预置 Chroma 与 embedding 模型的 `offline` 发布镜像提供 Linux、Node.js 24、内置向量库和浏览器依赖。

```bash
git clone https://github.com/VirtualBeingsResearch/CoWorker.git
cd CoWorker
pnpm install --frozen-lockfile && pnpm run build
docker compose up --pull always --no-build -d
docker compose ps
docker compose logs --tail 100 coworker
```

Compose 默认启用 `init: true`，由容器内的 init 进程回收已退出的孤儿子进程。
已有容器可用 `docker compose up -d --no-deps coworker` 应用这项配置并重新创建服务容器。
普通重启会沿用原容器配置。

首次启动时，如果 checkout 中的 `data/` 是源码运行留下的非空目录，
入口脚本会拒绝覆盖；需先按[升级与迁移](upgrading.md#迁移-checkout-中现有的-data)
将其转移到 `coworker-state` 卷。

修改 TypeScript 源码后在宿主机执行 `pnpm run build` 并重启容器即可（若使用 `COWORKER_WORKSPACE_SOURCE=coworker-workspace` 命名卷，入口脚本会在源码变化后于启动前自动重新构建）。只有修改 `package.json`、`pnpm-lock.yaml`、`pyproject.toml`、`uv.lock` 或镜像中的系统依赖时，
才需要按[开发指南](../development/development.md#使用-offline-镜像开发)重建执行环境。
常见做法是将 `.env` 权限限制为运行账户可读。长期运行可继续使用默认的 `offline`
发布标签；要求可重现升级或精确回滚的部署会将 `COWORKER_IMAGE` 固定到版本标签或
digest，并保留升级前的数据备份。

## 源码进程管理

源码部署通常使用专用低权限系统账户和固定工作目录。进程管理器至少需要设置：

- `WorkingDirectory` 为 Coworker checkout（已完成 `pnpm install --frozen-lockfile && pnpm run build`）；
- 启动命令为 `node --enable-source-maps packages/server/dist/cli.js`（或 `pnpm start`）；
- 如需本地离线 Chroma 向量记忆（本机默认使用 `file` 后端），请确保已安装 Chroma（如 `uv sync --extra chroma` 后注入 `/path/to/.venv/bin` 或设置 `COWORKER_CHROMA_BIN` / `COWORKER_CHROMA_URL`）；
- `Restart` 仅在异常退出时生效，避免配置错误形成高速重启循环；
- 环境和密钥来自权限受控的文件或系统密钥服务；
- 停止时给进程时间保存短期快照并优雅退出。

Coworker 进程不需要 root 权限，也不需要工作区之外的文件权限。先手动执行
`pnpm run check`（等价于 `node packages/server/dist/cli.js --check`），再交给 systemd、launchd 或其他管理器。

镜像的默认 `CMD` 和 `pnpm start` 都带 `--enable-source-maps`。运行时执行的是编译后的 `dist/*.js`，这个参数让未捕获异常和日志里的堆栈指向对应的 `src/*.ts` 行号；自行改写启动命令时保留它，堆栈才会继续指向源码。

## 网络与远程访问

- 默认 `API__HOST=127.0.0.1`；容器内部可监听 `0.0.0.0`，宿主机映射默认仍只绑定回环。
- 若在可信内网前置反向代理，代理层终止 TLS，`API__CORS_ORIGINS` 设为精确值、
  `API__COMMUNICATION_TOKEN` 使用强随机值，并限制来源网络。`API__PUBLIC_URL` 为浏览器
  实际访问的公开 origin，初始化和重启因此始终返回反向代理地址，而不是内部监听端口。
- 公网 Desktop 通过[自托管 Relay](relay.md)访问。Relay 不是通用 HTTP/TCP 代理。
- 需要临时从公网打开值守台或调用 `/v1` 时，可使用可选的[公网访问（Cloudflare Tunnel）](tunnel.md)。
  它由本机主动建立出站连接；Cloudflare 在边缘能看到明文，且启用前必须显式配置
  `API__COMMUNICATION_TOKEN`。

## 健康、日志与容量

`/status` 反映进程和 Agent 状态；管理员配置通信令牌后，未携带令牌时它只返回基础生命周期
信息。管理后台“诊断与审计”显示后台任务是否持续失败。完整观测方法见
[可观测性与日常运维](observability.md)。

容量没有统一固定值，主要由以下因素决定：

- `data/logs`、附件与收发件箱的增长；
- 长期记忆数据库和 embedding 模型缓存；
- 浏览器、视频分析和并行 Bubble 的峰值内存；
- 模型调用速率、Token 和外部 Provider 限制。

常见做法是为工作区和状态卷设置磁盘监控与独立备份；日志轮转会删除旧日志，其中可能
包含仍需回溯记忆树的原始交互日志。

## 上线检查

- [ ] 使用专用低权限账户；
- [ ] API 未直接暴露公网；
- [ ] 管理员令牌与通信令牌分离并安全保存；
- [ ] 配置了可信 CORS、TLS 或 Relay；
- [ ] 工作区、状态和外部组件已纳入备份；
- [ ] `/status`、测试消息和安全重启已验证；
- [ ] 记录了版本、镜像/提交、卷名和恢复步骤；
- [ ] 阅读[数据与信任边界](../architecture/data-boundaries.md)与[安全策略](../../SECURITY.md)。

[← 返回项目首页](../../README.md)
