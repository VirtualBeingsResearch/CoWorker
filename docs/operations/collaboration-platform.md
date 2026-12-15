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

可以通过以下任意一种方式开启：

- **方式 A（推荐）：在搭档管理端（`/admin`）可视化开启**
  进入 **设置 → 连接与接入 → 协作平台**，打开「启用内置协作平台」并保存（若未配置外部 OAuth 提供商，保存时会自动生成随机引导令牌），然后安全重启 Coworker。重启完成后，在该页面点击 **「初始化首个管理员」**（通过一次性短时效接力链接直达，无需手抄引导令牌），设置管理员账号与本地密码即可进入协作空间并一键创建与搭档的第一个 Space。
- **方式 B：通过环境变量开启**

```bash
export PLATFORM__ENABLED=true
export PLATFORM__BOOTSTRAP_TOKEN='<至少 32 个字符的随机串>'
pnpm start
```

启动后，平台与控制台共用同一个端口，按路径区分（见下文「路径」）。首个管理员账号自动获得 `host_role = 'admin'`，可在引导时设置本地密码（无外部 OAuth 时可用于再次登录），后续还可在平台 **设置 → 安全与令牌** 中修改密码，或生成一次性/限次邀请链接（`/oauth/invite/<token>`）拉入其他成员；也可配置外部登录源（`PLATFORM__OAUTH_PROVIDERS`）。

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

`PLATFORM__BOOTSTRAP_TOKEN` 与 `PLATFORM__OAUTH_PROVIDERS` 均为可选项：若均未设置，仍可在启动后通过 `/admin` 中的「初始化首个管理员」按钮建号并设置本地密码，随后使用本地密码或管理员签发的邀请链接登录。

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
一个入口 `read_unread`：带上 `channel_key` 读取该频道；不带则列出托盘里正在等待的频道。

```text
communicate(participant_id="attention:control", extra={"action":"read_unread"})
communicate(participant_id="attention:control",
            extra={"action":"read_unread","channel_key":"platform:spc_01"})
```

读完即双向消红点：CoWorker 通过 `read_unread` 读过、或经注意力策略即时/摘要投递的通知，在平台收件箱里都会同时标为已读；人在网页或 DSH 里读过的，也会从 CoWorker 的托盘里消失。

平台桥接层不对事件类型硬编码默认唤醒特权，默认统一落入未读托盘等待查阅；同时完整遵循 CoWorker 既有的注意力策略、关键词规则与人工 L0 锁——若用户为某个 `platform:<space_id>` 频道配置了 `immediate`、`digest` 或 L0 锁，注意力路由器会照常生效并同步消除平台红点。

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

| 路径                          | 归属                                                                                                                             |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `/platform`、`/platform/v1/*` | 平台 API，以及告诉客户端「这是什么宿主」的元信息。                                                                               |
| `/platform-ui/*`              | 平台的网页界面（单页客户端），从 `PLATFORM__WEB_DIR` 指向的目录提供；不带尾斜杠的 `/platform-ui` 以 `308` 转到 `/platform-ui/`。 |
| `/oauth/*`、`/.well-known/*`  | 内置的登录提供商，以及浏览器登录用的页面。                                                                                       |
| `/ws/collab`、`/ws/events`    | 协同编辑与事件推送两个 WebSocket 通道。                                                                                          |
| `/a2a`                        | 其他 `im-proto` 节点投递消息的入口，与以前一样。                                                                                 |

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

## 把一个 Space 搬到另一台宿主

一个 Space 可以整体从一台宿主搬到另一台：从 DSH 本机搬到独立服务器，从一台服务器搬到另一台，
SQLite 与 PostgreSQL 之间任意方向。搬动由 Space 的**所有者**发起，在两台宿主上分步完成，每一步
都可以是最后一步：

| 步骤    | 在哪台宿主 | 做什么                                                                   | 接口                                                              |
| ------- | ---------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| 1. 导出 | 旧宿主     | 冻结 Space（从此只读），边读边写出一个签过名的包 `.cwspace.tar.zst`。    | `POST /platform/v1/spaces/:id/export`，或 `space.export_bundle`。 |
| 2. 暂存 | 新宿主     | 边收边校验包；此时平台表里还没有任何东西。                               | `POST /platform/v1/spaces/imports`。                              |
| 3. 写入 | 新宿主     | 所有者定下账号映射后，在一个事务里写入账号与全部行。Space 此时仍不可见。 | `GET`、`POST /platform/v1/spaces/imports/:id/commit`。            |
| 4. 启用 | 新宿主     | 请 `im-proto` 以原来的 Space ID 重建治理记录，然后签发一张回执。         | `POST /platform/v1/spaces/imports/:id/activate`。                 |
| 5. 完成 | 旧宿主     | 所有者把回执带回来，旧宿主把 Space 标为「已迁走」。                      | `POST /platform/v1/spaces/:id/migration/complete`。               |

新宿主上，所有者在暂存之后随时可以放弃：`DELETE /platform/v1/spaces/imports/:id` 会带走写入的
行、为这个包建的账号和文件内容。审计日志除外——它只增不删，会留下「放弃过一次导入」的记录。
进程若在暂存与启用之间退出，暂存目录和一条「正在导入」的记录会留在原地；由发起导入的账号再发
一次 `DELETE` 即可清掉。

**包里有什么。** 一个只含普通文件的 tar，再用 zstd 压缩：

- `manifest.json`：清单，由导出宿主的密钥签名，逐个文件写明字节数与 `sha256`。
- `im_space_snapshot.json`：Space 在 `im-proto` 里的样子——名称、Tag、成员与角色、子聊天。
- `accounts.ndjson`：Space 提到的账号，只有任何人都能读到的字段。
- `records/<表>.ndjson`：平台各表的行，一行一条。
- `blobs/<sha256>`：文件内容，按其字节的哈希命名。

**包里没有什么。** 任何能用来登录的东西都不带：身份绑定、设备与密钥、刷新令牌、登录提供商的
载荷与签名密钥，都留在签发它们的宿主。Webhook 端点也不带（它的密钥是用旧宿主的密钥密封的），
投递记录同样不带；清单的 `not_carried` 会写明这两项，端点需要在新宿主上重新登记。

**地址不变。** 所有 `obj:<module>:<space_id>:<object_id>` 引用原样有效，账号 ID 也不变。账号的
拼写（`@<名字>@<域名>`）在新宿主上已经有人用时，所有者在写入之前把它对应到新宿主上的那个账号；
Space 的所有者必须对应到发起导入的账号自己。

**迁移之中与之后。**

- 从导出开始的那一刻起，Space 在旧宿主上只读。平台动作、对象接口、文件上传、治理接口与协同
  编辑器都拒绝写入，回答 `409 space_migration_pending`；已经打开的页面留着，但从这一刻起写不进去。
  所有者可以用 `POST /platform/v1/spaces/:id/migration/cancel`（或 `space.migration_cancel`）放弃，
  放弃后恢复可写。
- 回执被接受之后，旧宿主对 Space 的一切读写都回答 `409 space_host_mismatch`，并在 `details` 里
  给出 `to`（新宿主的域名、`im-proto` 节点与公开地址）、`from`、`moved_at`、`bundle_sha256`、回执
  与公钥。事件通道给关注这个 Space 的人推一帧
  `{ "type": "migration", "space_ids": […], "state": "gone", "moved": {…} }`；再订阅它时得到的是同一
  份 `details`。CoWorker 收到的是一句回执：「现由宿主 X 托管，请改向该宿主访问。」
- 旧宿主上的数据不会删除，只是挡在这句回答后面。

**谁可以信。** 签名证明的是「收到的东西就是签过的东西」，**不**证明是谁签的：用来验签的公钥写在
清单自己里面。新宿主以**带来包的那个账号**的名义收下它。所以：

- 导入接口只应开放给你信任其账号的宿主——自己的设备、自己的 Coworker，或者由你掌握注册的服务器。
- 包里的每一个字节都按不可信输入来读，见下一节。
- 把包里的账号对应到本宿主**已有的**另一个账号，是所有者的一句话，被对应的人没有确认过。在多人
  共用的服务器上，这意味着一个账号能让本机上已有的账号成为它那个 Space 的成员。

**敌意的包会被怎样对待。** 每个文件名先与包里仅有的几种名字整体比对，再由它匹配到的那一种决定
去向；名字从不被拼成路径，所以 `../` 哪里都到不了。大小只是上限，不是缓冲区：超过上限的包在读
到它的头时就停下，不会被整个读进内存；一个 2 GiB 的解压炸弹在线上只被取走几十 KB。清单在别的
东西被读之前先验签，每个文件在最后一个字节到达时与清单比对。写入时每一行都必须属于正在导入的
这个 Space——它的 `space_id`、它引用的行、它持有的 `obj:` 地址——并且只能提到包里带的账号；与
别的 Space 撞了主键的行既不覆盖也不借用。账号的 handle 与域名必须是平台自己的写法。被拒的包回答
`400 space_migration_bundle_invalid`，`details.reason` 说明原因，并且不留任何文件、行或内容。

**限额。** 默认单个文件 512 MiB、整包 8 GiB、10 万个文件、清单 8 MiB。暂存中的文件放在
`<数据目录>/moves/`（CoWorker 是 `<数据目录>/platform/moves/`），启用或放弃后清空。

**当前边界。**

- 聊天记录不随包走：聊天以原来的 ID 重建，但是空的。
- 不经平台接口、直接在 IM 网络里做的治理写入，在导出之后既不会被冻结，也不会被带走。
- 导出之后在旧宿主上标记的已读状态不会被带走。
- 导入只有 HTTP 接口与界面里的向导，没有对应的 `communicate` 动作；导出的审计记录在包被完整
  送出之后才写入。
- 以 DSH 为导入目标时，包里带的账号会成为这台设备自己的账号。

## 独立服务器

不跑 Coworker，只跑平台，支持**浏览器向导初始化**与**纯环境变量启动**两种方式：

### 方式 A：零环境变量启动并通过 `/setup` 浏览器初始化

未配置必填环境变量且数据目录尚无 `platform_config.json` 时，独立服务器会自动进入初始化向导模式：

```bash
docker build -f Dockerfile.platform -t coworker-platform .
docker run --rm -p 3000:3000 -v coworker-platform-data:/app/data coworker-platform
```

1. 查看容器/终端启动日志中打印的一次性 **Setup Token** 与向导地址（默认 `http://127.0.0.1:3000/setup`）；
2. 在浏览器填写 Setup Token、对外访问地址（`Public URL`）、可选 PostgreSQL 连接串及首位实例管理员账号与密码；
3. 提交后服务器自动生成 `sealing_secret` 并写入 `<PLATFORM_DATA_DIR>/platform_config.json`（权限 `0600`），**在进程内直接启动真实宿主并关闭 `/setup`**（无需重启容器）。
4. 后续重启会自动读取 `platform_config.json`。若运维通过环境变量显式传入某项配置，**显式环境变量始终优先并锁定覆盖**（向导中呈只读，避免容器配置漂移）。

### 方式 B：通过环境变量直接启动

```bash
docker build -f Dockerfile.platform -t coworker-platform .
docker run --rm -p 3000:3000 \
  -e PLATFORM_PUBLIC_URL=http://localhost:3000 \
  -e PLATFORM_SEALING_SECRET='<至少 32 字节，每次启动相同>' \
  -e PLATFORM_BOOTSTRAP_TOKEN='<至少 32 个字符>' \
  coworker-platform
```

配 PostgreSQL（可选 S3 兼容存储放文件）用 [`docker-compose.platform.yaml`](../../docker-compose.platform.yaml)。
镜像里带着网页界面：启动后打开 `http://127.0.0.1:3000/` 就是它。服务器只监听 `127.0.0.1:3000`，直到
`PLATFORM_LISTEN` 另有指定；对公网请在前方放一个反向代理终结 HTTPS，并让 `PLATFORM_PUBLIC_URL` 与之一致。
完整变量列表见
[`packages/platform-server/src/config.ts`](../../packages/platform-server/src/config.ts)，常用的有：

| 变量                                                  | 说明                                                   |
| ----------------------------------------------------- | ------------------------------------------------------ |
| `PLATFORM_PUBLIC_URL`                                 | 必填。对外的地址，令牌的签发者。                       |
| `PLATFORM_SEALING_SECRET`                             | 必填。密封密钥的来源。                                 |
| `PLATFORM_BOOTSTRAP_TOKEN`                            | 没有外部登录时必填，用来打开第一个账号。               |
| `PLATFORM_LISTEN`                                     | 监听地址，默认 `127.0.0.1:3000`。                      |
| `PLATFORM_DATABASE_URL`、`PLATFORM_DATABASE_SCHEMA`   | PostgreSQL。不填则用 `<数据目录>` 里的 SQLite 文件。   |
| `PLATFORM_S3_*`                                       | 把文件放进 S3 兼容存储；不填则放在本地卷上。           |
| `PLATFORM_OAUTH_PROVIDERS`、`PLATFORM_SIGNUP`         | 外部登录，以及是否允许它新开账号（默认不允许）。       |
| `PLATFORM_MAX_FILE_BYTES`、`PLATFORM_MAX_SPACE_BYTES` | 单个文件与单个 Space 的容量上限。                      |
| `PLATFORM_WEB_DIR`                                    | 网页界面所在的目录，镜像里已设好；设为空则只提供 API。 |
| `PLATFORM_CORS_ORIGINS`                               | 可跨源读取平台 API 的浏览器来源，逗号分隔，默认为空。  |
| `PLATFORM_WEB_REDIRECT_URI`                           | OAuth 回调地址，逗号分隔；平台自身的根地址始终保留。   |

## DSH 本机宿主

DSH 插件「搭档协作空间」在本机运行同一个平台，不需要公网域名：

- 只监听 `127.0.0.1`，并且只接受插件自己页面发起的请求，或来自本机其他进程、不带页面来源的请求；
  伪造 `Origin` 或 `Host` 的请求都会被拒绝。请求必须带令牌：插件页面的会话令牌，或节点自己的签发机构
  为已配对搭档的账号（例如本机的 CoWorker）签发的访问令牌。其他节点签发的、被改动过的、过期的令牌一律
  拒绝。
- 不启动内置的登录提供商。设备上的人拥有唯一的本地账号（`@<名字>@<节点 ID>.local`），令牌由节点
  自己签发和校验。
- 平台数据放在 `<profile>/coworker-im/platform.db`，节点的聊天状态仍在 `messages.sqlite`；两者分开，
  删掉平台数据不影响聊天。

## 界面

平台只有一套界面（`@coworker/platform-ui`）。三种形态用的是同一批组件，只是挂载的位置不同：

| 形态              | 在哪里打开                                 | 客户端从哪来                                                                                |
| ----------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------- |
| 独立服务器        | 宿主的根地址 `/`                           | 镜像自带，`PLATFORM_WEB_DIR` 指向它（设为空则不提供界面）。                                 |
| Coworker 内嵌宿主 | 控制台同一端口的 `/platform-ui/`           | 工作区自己的构建（`packages/platform-ui/dist/web`）；`PLATFORM__WEB_DIR` 可以另指一个目录。 |
| DSH 本机宿主      | DSH 插件「搭档协作空间」，侧栏里的一个入口 | 随插件一起打包。                                                                            |

单独构建网页客户端用 `pnpm --filter @coworker/platform-ui run build`：产物是一个页面、一个脚本和一张
样式表，在 `packages/platform-ui/dist/web`。

**布局。** 左边是资源列（切换 Space，以及沟通、文档、项目、文件四组），中间是当前页面，右边是可收起
的抽屉（大纲、讨论、反向引用）。网页上是三栏；在 DSH 里是同样三栏并排在 DSH 自己的侧栏旁边，所以是
四栏。统一收件箱不在资源树里，而在资源列**底部的全局工具区**，与搜索、账号与节点设置、创建并列，带
未读数角标；在 DSH 里，「全部会话」也在那里，打开插件自己的会话面板。进行中的通话显示在它们上方，切到
哪个页面都在；在 DSH 里，通话条上的麦克风、摄像头、共享屏幕和挂断接到插件自己的通话上，通话由插件
持有，在协作空间和会话面板之间切换时不断。

**搜索。** 按 ⌘K / Ctrl+K，或点资源列底部的**搜索**，打开一个跨模块的搜索面板：输入一次，账号所在的
每个 Space 的每个模块都会找一遍，结果按 Space（当前 Space 在前）和时间排列，标出命中的词和所在模块；
↑↓ 选择、Enter 打开、Esc 关闭。一件工作项只列一次：它的正文是一篇同名文档，随工作项打开。

**文档编辑器。** 正文是块级协同编辑器：标题、段落、列表、待办、引用、代码块（语言高亮、语言选择、
文件名与复制）、表格、分割线、Drive 图片，以及粗体、斜体、下划线、删除线、行内代码与链接。标题可在正文上方
直接改写，只更新标题与搜索索引，不改动协同历史版本。顶部工具栏提供撤销/重做、块类型、行内格式、
链接、列表、表格与图片入口；`/` 可插入块；多行块级 Markdown 纯文本可粘贴为块，HTML 粘贴只保留
Schema 能表示的元素。右侧**大纲**标签实时列出 h1–h3 标题，点击平滑跳转，滚动时跟随标记当前标题；
**讨论**承载文档与选区批注，**反向引用**列出链接到本文档的对象。文档带 Schema 版本（当前为 v5）：
旧的页面客户端打开较新的文档时只读并收到 `schema_upgrade_required`，写入新块时服务端把版本单调升级。
有编辑权限的人可在顶部切换**编辑/建议模式**；只有建议权限的人固定在建议模式，输入和删除都变成
红绿修订建议，等待有批准权限的人采纳或驳回，作者本人只能撤回自己的建议。

**空间与账号。** 资源列的四组可以分别折叠。宽屏上，文档、工作项、聊天和空间概览默认打开各自的侧栏；窄屏上可从顶栏单独打开。创建空间时可选择托管平台。打开已有空间时，客户端依据已连接账号的成员列表选择会话；多个账号都能访问时，请在空间列表中明确选择。无法确定归属时，不会把请求转发到本机。

**统一收件箱。** 可按账号筛选；「全部标为已读」只作用于所选账号，选「全部账号」时才跨账号处理。打开通知会在来源账号标记已读。审批预览使用同一账号读取提案、变更内容和可用操作。若发送或审批后未收到回执，先核对消息记录或刷新提案状态，避免重复提交。

**聊天。** 可在输入框插入本空间的文档或工作项地址，也可以从消息创建工作项、向文档末尾提交修订建议。宿主推送变更时会刷新消息，页面也会定期检查。若宿主不提供 `im.messages` 或房间端到端加密，只有具备对应原生会话入口的本机房间会交给该面板；远端房间不会交给本机账号打开。

**登录。** 独立服务器和 Coworker 内嵌宿主走浏览器自己的流程：授权码加 PKCE，页面是提供商的公开
客户端（`platform-web`，Coworker 宿主里是 `coworker-web`）。令牌放在 `Authorization` 头里，不出现在
地址中；刷新令牌只存在这个浏览器的 `localStorage` 里，每用一次换一个，同一浏览器的多个标签页同时要用
令牌时也只续期一次，其余等它的结果。DSH 本机没有登录提供商：宿主
经自己的通道签发会话令牌，在 WebSocket 握手的子协议里交给页面。

在网页的空间列表或账号设置中选择「连接平台」，即可登录另一个平台；登录完成后浏览器会返回原页面。各账号的会话相互独立：空间按账号分组，聚合收件箱标明通知来自哪个账号。某个会话过期后可以单独重新登录，不会退出其他账号。DSH 本机账号仍使用宿主签发的会话，不经过 OAuth；从真实 DSH 宿主连接外部平台的回跳尚未验证。

例如，要让 `https://team-a.example/` 的页面连接独立部署的 `https://team-b.example/`，在 **B 平台**设置 `PLATFORM_CORS_ORIGINS=https://team-a.example` 和 `PLATFORM_WEB_REDIRECT_URI=https://team-a.example/`。如果来源是内嵌页面，回调应精确登记为 `https://team-a.example/platform-ui/`。来源不带路径，回调需带末尾的斜杠；除回环地址外，两项均要求 HTTPS。只登记信任其持有平台会话的页面；API 仍需账号的 Bearer 令牌。若需要反向连接，在 A 平台另行配置。

**文字。** 界面上所有给人看的文字都在 `packages/i18n/catalogs/{zh-CN,en}/platform.toml` 的
`platform.ui` 一节。改了目录之后要重新生成页面读取的副本，否则测试会失败：

```bash
pnpm --filter @coworker/platform-ui run strings
```

**页面做什么，不做什么。**

- 文档、评论和摘要里的 Markdown 被读成文字，再由页面拼成元素；页面上没有 HTML。`<script>`、
  `onerror` 这样的内容照原样显示成文字；文档中的图片只能指向本空间 Drive 里的文件
  （`obj:drive:<space_id>:<node_id>`），页面以账号凭证拉取字节后在本地绘制，只接受 PNG、JPEG、WebP
  与 GIF，失败、不存在或无权查看时显示占位或锁；外链图片和 SVG 不加载；`mermaid` 代码块原样显示，
  不绘图。
- 链接只认 `http:`、`https:`、`mailto:`、本站地址和平台规范对象地址（`obj:`、`space:`、`project:`、
  `proposal:`）；其余（`javascript:`、`data:` 等）按文字显示。
- 人和 CoWorker 在界面上完全一样：同一条头像规则，同一种评论样式，没有机器人图标、专属角标或
  特殊边框。
- 页面顶部写明内容所倚靠的是谁：`Host: <域名>`。
- 无权查看的对象只显示一把锁和「无权查看」：没有标题，也看不出它属于哪个模块。

**测试。** 界面的单元测试随 `pnpm test` 运行。另有一组用例打开真实的 Chromium，对着一个真实的宿主
走完主要路径，在 `packages/platform-ui/test/browser/`：

```bash
pnpm run browser:install
pnpm test packages/platform-ui/test/browser
```

这组用例自己起宿主，用 SQLite 的临时目录，不需要外部服务；没有安装 Chromium 时会被跳过。设置了
`PLATFORM_UI_SHOTS=<目录>` 时，每个用例会把截图存进去。

## 安全要点

- 平台不开，就没有任何平台端口、路由或代码被加载。
- 未配置 `PLATFORM__PUBLIC_URL` 时，公网 webhook 是关闭的：外部系统无法向这台机器投递。
- 每个 `/platform/v1/*` 请求都要带账号的 Bearer 令牌，浏览器里的其他页面无法替用户附上它。
- 动作目录先校验地址，各模块在写入前校验自己的参数。

## 启动失败时看什么

| 现象                                                                                           | 原因与处理                                                                                 |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `PLATFORM__BOOTSTRAP_TOKEN is at least 32 characters …`                                        | 令牌太短。                                                                                 |
| `PLATFORM__DATABASE_URL is required when PLATFORM__STORAGE is postgres.`                       | 选了 PostgreSQL 却没给地址。                                                               |
| `The node’s state was carried to PostgreSQL on an earlier start, and the platform is off now.` | 状态已在数据库里。把 `PLATFORM__STORAGE` 设回 `postgres` 并提供地址，或按上文退回 SQLite。 |
| `PLATFORM__PUBLIC_URL is an http:// or https:// address …`                                     | 对外地址写错了。                                                                           |

## 当前边界

- 网页可以经 HTTPS 连接多个平台账号；这些会话不会共享给 CoWorker 智能体，其平台动作仍使用本进程宿主。
- 精灵与气泡不接入平台：它们发往平台地址的消息，与发往其他外部地址的消息走同一条路。
- 界面已随仓库提供（见「界面」），下面这些还没有做到，或者还没有被验证：
  - 自动化的浏览器用例只覆盖网页三栏这一种形态。DSH 里挂的是同一批组件：对着一个替身宿主，插件的用例
    验证了它怎么挂载（侧栏只有一个入口、聊天按地址交给会话面板、通话由插件持有并在两个面板之间不断
    线），见 `packages/dsh-plugin/test/panelEntries.test.tsx` 和 `voice-persistence.browser.test.ts`；还
    没有在真实的 DSH 宿主里自动跑过。
  - 浏览器用例覆盖连接第二个账号、按账号打开空间、聚合收件箱、处理会话过期、平台不可达、文档编辑、
    图片、大纲、划词批注与建议模式；读完聊天后清除收件箱红点、在设置页吊销设备仍没有自动化用例。
  - 通话条自己没有通话引擎。在 DSH 里它接的是插件的通话（麦克风、摄像头、共享屏幕、挂断）；网页和
    Coworker 内嵌宿主上没有通话可接，所以不显示它。
  - 页面上读不到的聊天交给宿主自己的会话面板：宿主不提供 `im.messages`，或者房间是端到端加密的。
    `im-proto` 的房间没有端到端加密的标记，所以页面不显示「E2EE 已保护」，所有内容都标为
    `Host: <域名>`。
  - 搜索找得到文档、工作项和文件；聊天消息还不在平台的索引里，所以搜索面板不会列出它们。
  - 编辑中途被撤权后协同连接断开（TC-SEC-07 的界面一侧），以及断网 60 秒后重连继续编辑
    （TC-PERF-03），没有自动化用例。
