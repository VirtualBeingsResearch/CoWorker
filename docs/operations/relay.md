# 自托管中继（Relay）

中文 · [English](relay.en.md)

Coworker 中继让内网中的 Coworker 主动建立出站连接，并让新版 Desktop（以及 Relay 协议客户端上的 OpenAI 兼容 `/v1`）通过同一个公网
入口访问状态、注册、消息、SSE、桌面更新与 OpenAI 兼容接口：

```text
http://relay.example.com:8443/i/{instance_id}
```

外层可以是普通 HTTP/WebSocket，因为 Desktop 与 Coworker 会在中继转发的字节流内建立
固定公钥的 TLS 1.3 连接。中继只能看到来源 IP、实例、连接时间、流量大小和时序，不能
读取或伪造 Token、路径、Header、消息、附件、SSE 或更新制品。中继仍能丢弃、延迟和
限速流量，因此可用性仍取决于中继。

旧版 Desktop 不支持此协议，继续使用 Coworker 直连地址。中继没有旧式 HTTP 代理门面；
访问 `/i/{instance_id}/status` 等普通路径会返回 `404`。

## 初始化与部署

`apps/coworker-relay/` 提供单一的 `coworker-relay` 服务与管理工具。Release 同时提供
Relay 镜像和各平台二进制。首次运行 `init` 时，向导会询问是否使用容器。

选择容器部署（默认）后运行：

```bash
mkdir coworker-relay-deploy
cd coworker-relay-deploy
coworker-relay init
docker compose up -d
```

选择原生部署后，生成的配置会使用宿主机数据路径和仅监听回环地址的管理端口：

```bash
mkdir coworker-relay-deploy
cd coworker-relay-deploy
coworker-relay init --deployment native \
  --public-url http://203.0.113.10:8443
coworker-relay serve
```

向导会显示公网地址样例并要求显式输入公网 origin；输入省略端口时才使用默认端口
`8443`。无需域名、证书、ACME 或公网 80 端口；也可以使用 `--deployment container|native` 非交互初始化：

```bash
coworker-relay init \
  --public-url http://203.0.113.10:8443 \
  --deployment native
```

`coworker-relay --help` 和每个子命令的 `--help` 都可直接查看。生成的 `.env` 权限为
`0600`，包含随机管理员 Token；服务与 CLI 默认读取当前目录的 `.env`，也可用
`--config` 或 `RELAY_CONFIG` 指定其他文件。现有文件不会被静默覆盖。
`init` 默认把部署文件写入当前目录；也可用 `--dir` 指定其他目录。

原生模式把数据库和 Relay 签名密钥保存在部署目录的 `data/` 下。Compose 模式则默认将
公网 `8443` 映射到容器，并仅把管理端口映射到宿主机回环地址：

```text
0.0.0.0:8443 -> relay:8443
127.0.0.1:8444 -> relay:8444
```

管理端口不面向公网：Compose 与原生部署都只把它绑定到宿主机回环地址（如
`127.0.0.1:8444`）；管理操作通过 SSH 登录 Relay 主机后在主机上运行 CLI 完成。最低配置为：

```text
RELAY_PUBLIC_URL=http://relay.example.com:8443
RELAY_LISTEN=:8443
RELAY_ADMIN_LISTEN=127.0.0.1:8444
RELAY_DATABASE=/var/lib/coworker-relay/relay.db
RELAY_SIGNING_KEY=/var/lib/coworker-relay/relay-signing.key
RELAY_ADMIN_TOKEN=<至少 24 个字符的随机值>
```

可以在前方部署 HTTPS/WSS 反向代理；此时 `RELAY_PUBLIC_URL` 使用公开的 HTTPS origin，
代理必须支持 WebSocket。内层端到端加密始终存在。只有
`RELAY_TRUSTED_PROXY_CIDRS` 中的代理可提供来源 IP。

## 配对与 Desktop

在部署目录中创建十分钟有效、仅使用一次的配对码：

```bash
coworker-relay instance create --name home-coworker
```

在 Coworker 管理后台的“远程访问”页面填写 Relay 地址和配对码。配对使用挑战-HMAC，
配对码不以明文发送；Coworker 会生成实例密钥并固定 Relay 签名公钥。完成后把页面显示的
Base URL 和现有 communication token 填入新版 Desktop：

```text
Base URL: http://relay.example.com:8443/i/cw_xxx
Bearer Token: cwct_v1_...
```

如果十分钟内没有完成配对，Relay 会在下一次每分钟运行的垃圾回收中自动删除这个未配对
实例。已经完成配对的实例不会因配对码记录过期而删除。

Desktop 不需要 transport、证书或公钥字段。它会从精确的实例路径识别 Relay，显示
“Relay / 端到端加密”，并且在连接失败、身份不匹配或协议不兼容时不会回退到明文 HTTP。

Relay 要求 communication token 使用 `cwct_v1_<32-byte-base64url>` 格式。没有 Token 时，
启用 Relay 会自动生成并写入受保护配置；已有弱格式 Token 时必须显式轮换，避免静默破坏
现有直连 Desktop。轮换后所有 Desktop 都需要更新 Token。

“测试连接”会验证真实的配对或控制连接；它不请求公开 `/status`。

### 本地 Go Relay 互通验收

在一次性测试部署中启动仓库的 Go Relay，将管理端口绑定到 `127.0.0.1`。在运行测试的进程中设定 `COWORKER_DSH_TEST_RELAY_ADMIN`（例如 `http://127.0.0.1:8444`）和 `COWORKER_DSH_TEST_RELAY_TOKEN`（测试部署的管理令牌），然后在仓库根目录运行：

```bash
pnpm test packages/dsh-plugin/test/relay.test.ts
```

测试会创建一个临时实例，通过实际 Relay 完成 CoWorker 注册、DSH 内层 TLS 连接和私信投递，结束时撤销该实例。测试模拟送达后的确认失败，验证 DSH 重启后重试同一帧，以及 CoWorker 只交付一次。回环部署覆盖 Go 服务与客户端的协议互通。跨网络验收还需在不同网络的设备上连接实际公网部署，验证公网入口和反向代理是否能维持 WebSocket 连接。

### 公网部署验收

1. 使用独立的测试实例，将 CoWorker 与 DSH 放在不同网络。两端分别访问公网 `/healthz`，确认入口可达。使用部署的公网 origin 和新配对码在 CoWorker 的「远程访问」中注册，确认控制连接已建立。HTTPS 部署需确认反向代理为控制连接和实例连接完成 WebSocket 升级。
2. 完成 IM 配对。在 DSH 的「节点配对 → 基础设施中继」选择该 CoWorker，保存页面提供的实例 Base URL 和 communication token。发送一条唯一的测试私信并在 CoWorker 收件端确认收到一次。DSH 的发送状态表示传输已受理，收件端记录用于确认实际交付。
3. 断开测试 CoWorker 的出站 Relay 连接，待恢复后再发一条测试私信，核对控制连接重新建立和新消息实际交付。如需验证 CoWorker 回复 DSH，另行确认 CoWorker 能访问 DSH 配对包公布的入站 `/a2a` 端点，再双向验证。
4. 记录 UTC 时间、DSH 和 CoWorker 版本、Relay 版本或镜像摘要、公网入口类型（HTTP/WS 或 HTTPS/WSS）、代理版本及首次投递和重连后的收件结果。使用测试消息编号关联收发记录。提交验收记录前移除配对码、令牌和请求认证头。测试结束后撤销临时实例。

## 管理、封禁、备份与恢复

```bash
coworker-relay health
coworker-relay version
coworker-relay instance list
coworker-relay instance revoke cw_xxx
coworker-relay bans list --instance cw_xxx
coworker-relay bans remove --instance cw_xxx --ip 203.0.113.8 --reason "误封"
coworker-relay metrics
coworker-relay gc
coworker-relay backup --output relay-backup.db
```

Relay 对入口挑战签名失败按 `instance_id + 来源 IP` 计数；十分钟内五次失败会封禁一小时，
重启后仍有效。解禁必须记录原因。验签前还有连接频率、帧大小和全局验签并发限制。Relay
只转发有上限的二进制块，不理解内部请求或路由。

常见做法是升级前备份数据库、`.env` 和 Relay 签名密钥。检测到非 E2EE Relay v1 的数据库
schema 时，进程会停止并要求先备份，再删除旧数据并重新初始化，不会猜测迁移。

### 恢复

停止 Relay 服务后，从备份恢复数据库：

```bash
coworker-relay restore --from <backup.db> --database <relay.db>
```

目标数据库已存在时需要显式加 `--force`，原有文件会被保留为
`<relay.db>.before-restore-<UTC 时间戳>`。恢复完成后启动 Relay 并用
`coworker-relay health` 验证。

Relay v1 是单节点服务：多个副本共享同一个 bbolt 数据卷、或把同一实例随机分配到多个
副本，均不受支持。SIGTERM 会停止新连接、关闭隧道并进行有界退出。

## 数据与安全边界

- 公网只开放 `GET /healthz`、配对 WebSocket、Coworker 控制 WebSocket 和实例 Desktop
  WebSocket。
- Relay 持久化实例公钥、认证 epoch、配对状态、来源 IP 封禁、审计和聚合流量统计；不缓存
  更新或业务内容。
- Relay 日志、数据库、指标、错误响应和崩溃信息不包含原始 Token、Authorization、请求
  路径、Header、正文、消息、附件和更新内容。
- Coworker 解密后只允许工作台（DSH 插件）通信、OpenAI 兼容 `/v1/models` 与
  `/v1/chat/completions`；管理、日志、备份、发布和任意 HTTP/TCP 代理路径不会开放。
- 原始 Bearer 位于密文请求中，并继续由 Coworker 现有接口认证。
- v1 不提供 P2P、WebRTC、WireGuard、离线消息、多设备独立授权或多节点高可用。

协议字节、密钥域和兼容规则见 [Relay v1 协议](relay-protocol.md)。
