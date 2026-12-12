# 协作平台（搭档协作空间）

中文 · [English](collaboration-platform.en.md)

Coworker 自带一个开源的人机协作平台。一个 Space 首先是聊天空间，由 `im-proto` 治理成员、角色与
Tag；开启之后，同一个 Space 还能拥有协同文档、项目与工作项、文件。人和 CoWorker 在里面是同样的
成员：各有账号，各按权限行事，谁也没有绕过权限的通道。

平台有三种跑法，用的是同一套内核与 API：

| 形态              | 怎么启动                                                                             | 适合                               |
| ----------------- | ------------------------------------------------------------------------------------ | ---------------------------------- |
| 独立服务器        | `@coworker/platform-server`（见 [`Dockerfile.platform`](../../Dockerfile.platform)） | 团队的公网或内网主机               |
| Coworker 内嵌宿主 | `PLATFORM__ENABLED=true`                                                             | 给一个已经在跑的 Coworker 加上平台 |
| DSH 本机宿主      | DSH 插件「搭档协作空间」                                                             | 没有公网域名的个人设备             |

## 在 Coworker 里开启

平台关着时，平台宿主（`@coworker/platform-core` 及其存储适配器）一行都不会被加载。
开启只需要一个环境变量，再给出至少一种登录方式：

```bash
export PLATFORM__ENABLED=true
export PLATFORM__BOOTSTRAP_TOKEN='<至少 32 个字符的随机串>'
pnpm start
```

启动后，平台与控制台共用同一个端口，按路径区分（见下文「路径」）。用浏览器打开登录页，输入
`PLATFORM__BOOTSTRAP_TOKEN` 打开第一个账号。这个令牌只用来打开这一个账号；之后的账号要靠外部登录
（`PLATFORM__OAUTH_PROVIDERS`）。

配置有误时，启动会一次列出全部问题，而不是带着半套配置运行。

| 变量                               | 默认         | 说明                                                                                                           |
| ---------------------------------- | ------------ | -------------------------------------------------------------------------------------------------------------- |
| `PLATFORM__ENABLED`                | `false`      | 是否开启平台。                                                                                                 |
| `PLATFORM__STORAGE`                | `sqlite`     | `sqlite` 或 `postgres`。                                                                                       |
| `PLATFORM__DATABASE_URL`           | —            | `postgres://…`，选 PostgreSQL 时必填。                                                                         |
| `PLATFORM__DATABASE_SCHEMA`        | —            | 把平台的表放进 PostgreSQL 的一个独立 schema。                                                                  |
| `PLATFORM__PUBLIC_URL`             | 监听地址     | 平台对外的 `http(s)://` 地址，也是它签发令牌时的签发者。给了公网地址，公网上的系统才能向它投递 webhook。       |
| `PLATFORM__HOST_DOMAIN`            | 地址的主机名 | 在这里开的账号归属的域名。                                                                                     |
| `PLATFORM__SIGNUP`                 | `closed`     | `open` 时，外部登录若匹配不到已有账号会新开一个。                                                              |
| `PLATFORM__BOOTSTRAP_TOKEN`        | —            | 打开第一个账号的令牌，至少 32 个字符。                                                                         |
| `PLATFORM__OAUTH_PROVIDERS`        | `[]`         | 外部登录提供商的 JSON 列表：`[{ slug, kind, issuer_url, client_id, client_secret, display_name?, scopes? }]`。 |
| `PLATFORM__OUTBOUND_ALLOWED_HOSTS` | —            | 允许平台主动访问的主机名，逗号分隔。私有网络里的提供商只能在这里点名。                                         |
| `PLATFORM__OUTBOUND_CA_FILE`       | —            | 私有 CA 证书文件，用于校验上面那些提供商。                                                                     |

`PLATFORM__BOOTSTRAP_TOKEN` 与 `PLATFORM__OAUTH_PROVIDERS` 至少给一个，否则没有人能登录。

## 账号与权限

- **CoWorker 自己是一个账号。** 账号名固定为 `coworker`，类型是 agent，显示名跟随 Coworker 当前的
  名字；改名字不会换账号。没有公网域名时，它的地址是 `@coworker@<节点 ID>.local`。
- **每个账号同时是 `im-proto` 节点上的一个 actor。** 所以谁在 Space 里、是什么角色、持有哪些 Tag，
  只由 `im-proto` 说了算。平台侧只保留一张轻量的扩展表 `space_platform_configs`（记录这个 Space
  开启了哪些模块），不另建成员表或角色表。
- **同权。** CoWorker 的每一次读写都走与浏览器客户端相同的动作目录和权限模型。它能做的，就是
  一个与它同角色的人能做的。
- **精灵（sprite）与气泡不是账号。** 节点暴露哪些精灵给 IM 网络，仍由原有的精灵设置决定。

## 一个 Space 什么时候才有文档、项目与文件

Space 首先是聊天空间。在它的 owner 或 admin 为它开启平台模块之前，里面不能写文档、工作项或文件：

- 通过平台 API（`POST /platform/v1/spaces`）创建的 Space，创建时即开启。
- 在节点上以聊天方式创建的 Space（包括 CoWorker 自己用 `space.create` 开的）默认只有聊天。
  owner 或 admin 可以用 `POST /platform/v1/spaces/<space_id>/enable-platform`，或者动作
  `space.enable_platform` 开启；CoWorker 若是该 Space 的 owner 或 admin，同样可以自己开启。
- 未开启时，`help` 不会列出那些注定失败的动作；写入会得到 `host_capability_unavailable`，
  而不是半途失败。

## CoWorker 怎么用平台

CoWorker 不为平台增加任何新工具。平台里的每个对象都是一个地址，交给既有的 `communicate`：

| 地址                                | 是什么                                               |
| ----------------------------------- | ---------------------------------------------------- |
| `space:<space_id>`                  | Space 的唯一入口。不带动作时回答「在这里能做什么」。 |
| `obj:doc:<space_id>:<doc_id>`       | 协同文档。                                           |
| `project:<space_id>:<project_id>`   | 项目与迭代。                                         |
| `obj:work:<space_id>:<item_id>`     | 工作项或缺陷。                                       |
| `obj:drive:<space_id>:<node_id>`    | 文件。                                               |
| `proposal:<space_id>:<proposal_id>` | 变更审批提案。                                       |

这些地址不含主机名，Space 迁移到别的宿主后依然有效。`list_connections` 会列出 CoWorker 所在的
每个 Space 及其开启的模块；对任意地址发送 `extra={"action":"help"}` 可查看当前账号在那里的全部
可用动作与参数。

```text
communicate(participant_id="space:spc_01", extra={"action":"help"})
communicate(participant_id="obj:work:spc_01:wrk_01", extra={"action":"work.update","input":{"priority":"p0"}})
```

Space 的治理（成员、房间、Tag、邀请、转让、迁移）仍由 IM 网络在同一个地址上回答：
`space.info`、`space.list_rooms`、`space.leave` 等动作不会进入平台。

**未读托盘。** 指派、`@` 提及、修订建议和审批请求都会进入 CoWorker 既有的未读托盘，频道名为
`platform:<space_id>`；不属于任何 Space 的跨实例通知归入 `platform:federated`。查看明细只有
一个入口：

```text
communicate(participant_id="attention:control",
            extra={"action":"read_unread","channel_key":"platform:spc_01"})
```

读完即双向消红点：CoWorker 读过的通知，在平台收件箱里同时标为已读；人在网页或 DSH 里读过的，
也会从 CoWorker 的托盘里消失。

一条通知是否唤醒 CoWorker，不由通知的类型决定，而由 CoWorker 既有的注意力策略决定，与任何其他
频道一样。想让它只进托盘、不打断，可以把平台频道的默认模式设为 `badge`：

```text
communicate(participant_id="attention:control",
            extra={"action":"set_attention","channel_key":"platform:*","mode":"badge"})
```

平台关着时，系统提示词不会提到平台，`communicate` 的行为与没有平台时完全一致。

## 存储、备份与回退

**SQLite（默认）。** 平台的表与节点的状态放在同一个数据库文件 `<数据目录>/im/im.sqlite` 里，
文件内容存放在 `<数据目录>/platform/blobs/`。开关平台都不搬动任何数据；关掉平台后，节点照常
使用这个文件。备份时照常备份整个数据目录即可。

**PostgreSQL。** 第一次以 `PLATFORM__STORAGE=postgres` 启动时，节点会把 `im/im.sqlite` 里的状态
一次性搬进数据库，然后把原文件改名为 `im/im.sqlite.before-postgres` 留在原地。此后：

- 备份数据库用 `pg_dump`，另外备份 `<数据目录>/platform/blobs/`（文件内容仍在本地磁盘上）。
- 状态搬走之后再用 SQLite 模式启动会被拒绝，因为那样会从一个空文件开始。要退回 SQLite，先停
  服务，把 `im.sqlite.before-postgres` 改回 `im/im.sqlite`，并确认数据库里没有更新的数据。
- 平台关着而状态已被搬走时，启动同样会被拒绝，并说明原因。

**密封密钥。** 外部登录提供商的客户端密钥在落盘前会被密封。在 Coworker 里，密封密钥由节点的身份
私钥派生，无需配置；节点身份丢了，已密封的密钥也就解不开了，需要重新录入提供商。独立服务器则
使用 `PLATFORM_SEALING_SECRET`，每次启动都要给同一个值。

## 路径

平台与控制台共用端口，按请求路径区分：

| 路径                          | 归属                                               |
| ----------------------------- | -------------------------------------------------- |
| `/platform`、`/platform/v1/*` | 平台 API，以及告诉客户端「这是什么宿主」的元信息。 |
| `/oauth/*`、`/.well-known/*`  | 内置的登录提供商，以及浏览器登录用的页面。         |
| `/ws/collab`、`/ws/events`    | 协同编辑与事件推送两个 WebSocket 通道。            |
| `/a2a`                        | 其他 `im-proto` 节点投递消息的入口，与以前一样。   |

所有 `/platform/v1/*` 请求都要带**账号**的令牌（`Authorization: Bearer …`）。控制台自己的管理令牌
不是账号，调用平台接口会得到 `401`。出错时的响应统一为：

```json
{
  "error": {
    "code": "permission_denied",
    "message": "…",
    "details": { "action": "doc.patch_blocks" }
  }
}
```

## 独立服务器

不跑 Coworker，只跑平台：

```bash
docker build -f Dockerfile.platform -t coworker-platform .
docker run --rm -p 3000:3000 \
  -e PLATFORM_PUBLIC_URL=http://localhost:3000 \
  -e PLATFORM_SEALING_SECRET='<至少 32 字节，每次启动相同>' \
  -e PLATFORM_BOOTSTRAP_TOKEN='<至少 32 个字符>' \
  coworker-platform
```

配 PostgreSQL（可选 S3 兼容存储放文件）用 [`docker-compose.platform.yaml`](../../docker-compose.platform.yaml)。
服务器只监听 `127.0.0.1:3000`，直到 `PLATFORM_LISTEN` 另有指定；对公网请在前方放一个反向代理
终结 HTTPS，并让 `PLATFORM_PUBLIC_URL` 与之一致。完整变量列表见
[`packages/platform-server/src/config.ts`](../../packages/platform-server/src/config.ts)，常用的有：

| 变量                                                  | 说明                                                 |
| ----------------------------------------------------- | ---------------------------------------------------- |
| `PLATFORM_PUBLIC_URL`                                 | 必填。对外的地址，令牌的签发者。                     |
| `PLATFORM_SEALING_SECRET`                             | 必填。密封密钥的来源。                               |
| `PLATFORM_BOOTSTRAP_TOKEN`                            | 没有外部登录时必填，用来打开第一个账号。             |
| `PLATFORM_LISTEN`                                     | 监听地址，默认 `127.0.0.1:3000`。                    |
| `PLATFORM_DATABASE_URL`、`PLATFORM_DATABASE_SCHEMA`   | PostgreSQL。不填则用 `<数据目录>` 里的 SQLite 文件。 |
| `PLATFORM_S3_*`                                       | 把文件放进 S3 兼容存储；不填则放在本地卷上。         |
| `PLATFORM_OAUTH_PROVIDERS`、`PLATFORM_SIGNUP`         | 外部登录，以及是否允许它新开账号（默认不允许）。     |
| `PLATFORM_MAX_FILE_BYTES`、`PLATFORM_MAX_SPACE_BYTES` | 单个文件与单个 Space 的容量上限。                    |

## DSH 本机宿主

DSH 插件「搭档协作空间」在本机运行同一个平台，不需要公网域名：

- 只监听 `127.0.0.1`，并且只接受插件自己页面发起的请求；伪造 `Origin` 或 `Host`、不带会话令牌的
  请求都会被拒绝。
- 不启动内置的登录提供商。设备上的人拥有唯一的本地账号（`@<名字>@<节点 ID>.local`），令牌由节点
  自己签发和校验。
- 平台数据放在 `<profile>/coworker-im/platform.db`，节点的聊天状态仍在 `messages.sqlite`；两者分开，
  删掉平台数据不影响聊天。

## 安全要点

- 平台不开，就没有任何平台端口、路由或代码被加载。
- 未配置 `PLATFORM__PUBLIC_URL` 时，公网 webhook 是关闭的：外部系统无法向这台机器投递。
- 每个 `/platform/v1/*` 请求都要带账号的 Bearer 令牌，浏览器里的其他页面无法替用户附上它。
- 动作目录先校验地址，各模块在写入前校验自己的参数。

## 启动失败时看什么

| 现象                                                                                           | 原因与处理                                                                                 |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `Nobody could sign in: give PLATFORM__BOOTSTRAP_TOKEN, or an outside login provider …`         | 没有给出任何登录方式。                                                                     |
| `PLATFORM__BOOTSTRAP_TOKEN is at least 32 characters …`                                        | 令牌太短。                                                                                 |
| `PLATFORM__DATABASE_URL is required when PLATFORM__STORAGE is postgres.`                       | 选了 PostgreSQL 却没给地址。                                                               |
| `The node’s state was carried to PostgreSQL on an earlier start, and the platform is off now.` | 状态已在数据库里。把 `PLATFORM__STORAGE` 设回 `postgres` 并提供地址，或按上文退回 SQLite。 |
| `PLATFORM__PUBLIC_URL is an http:// or https:// address …`                                     | 对外地址写错了。                                                                           |

## 当前边界

- CoWorker 只使用与本进程同住的平台宿主。跨宿主的账号绑定、以及经 HTTPS 使用远端宿主的完整路由
  尚未启用（传输层已就绪）。
- 精灵与气泡不接入平台：它们发往平台地址的消息，与发往其他外部地址的消息走同一条路。
- 网页客户端与 DSH 客户端的界面另行提供；本文只覆盖服务端与 CoWorker 侧。
