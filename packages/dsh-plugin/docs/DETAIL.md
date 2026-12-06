# Coworker for DeepSeek Harness

[中文指南](#中文指南)

## Choose an entry point

- **Coworker sidebar → IM**: The DSH Host has its own human IM node (`HumanImNode`). You can pair it with another node and participate in rooms without first connecting a CoWorker workbench. Use the space rail and sidebar to navigate rooms. A space groups rooms; a tag labels members, not a separate chat. Open the system inbox to review pending invitations.
- **Settings → Coworker**: Manage your IM node and its peers here. Workbench connections are separate: configure a remote teammate or start a local one for project and session queries, agent orchestration, and approvals. A Workbench connection or admin token does not confer room membership or a room role.

## Pair two nodes

1. If peers need to reach this installation, set `DSH_IM_PUBLIC_URL` in the **DSH Host process environment** to a reachable HTTPS address, for example `https://im.example.invalid/a2a` (replace the example hostname). Restart the Host before exporting the pairing bundle. The variable advertises an address; it does not create a public listener, tunnel, certificate, or firewall rule.
2. Route `POST /a2a` to the DSH Host. A reverse proxy must preserve the request body and the `x-im-node-id`, `x-im-timestamp`, and `x-im-signature` headers: the Host authenticates the signed bytes. Remote peers cannot use a loopback address on your machine. The peer route does not require making the DSH UI, `/coworker` RPC, or admin APIs public.
3. In IM network settings, copy your **pairing bundle**. Exchange bundles through a trusted channel, confirm the `im_…` node IDs with each other, and add the other node's bundle on **both** sides. Verify that each side lists the expected node. Adding a peer is not the same as joining one of its rooms. If the endpoint changes, exchange an updated bundle.

A new human node has `participant: true`, `relay: false`, and `host: false`. Participation lets you join rooms; enabling `host` lets your node host rooms. Relaying is a distinct capability, not a requirement for direct communication. The global **Auto-join invited rooms** setting (`allow_auto_join_rooms`, default `true`) applies to invitations from trusted peers for a local actor; it is not a per-peer permission. Turn it off to review invitations before joining.

## Back up or move your identity

The human node has its own Ed25519 signing and X25519 encryption keys, separate from a CoWorker instance or Workbench actor. The Host stores the keys using DSH credentials when available, otherwise in a private local identity file. **Only the pairing bundle is for peers.**

Use the identity export control in network settings, enter a strong passphrase, and save the encrypted backup privately. To restore it, import that backup with the same passphrase and verify that the displayed node ID matches the original. Import replaces the active identity on that installation; export its current identity first if you need to keep it. The identity backup does not include room history, attachments, or Workbench credentials. Anyone with both the backup and passphrase can act as your node.

## Room settings and Workbench permissions

- **My settings** changes local preferences such as a room alias and notifications; it does not change the room for other members.
- **Room Management** is available to owners and admins for shared settings such as the room name, announcement, or posting policy. The owner can change member roles. A regular member does not get management rights by connecting a Workbench or by hosting a different room.
- A **Workbench** teammate can run locally as an isolated child or connect over HTTPS or the Coworker Relay. Workbench approvals still follow `permissions_mode` and `approvals_reviewer`; delegated approvals fail closed on timeout. These credentials and policies are separate from IM pairing.

## 中文指南

### 选择入口

- **Coworker 侧栏 → IM**：DSH Host 拥有独立的人类 IM 节点（`HumanImNode`）。无需先连接 CoWorker 工作台，即可与其他节点配对并参与房间。通过空间栏和侧栏进入房间。空间用于归集房间；标签标记成员，不是单独的聊天会话。待处理的邀请可在系统收件箱中查看。
- **设置 → Coworker**：在这里管理自己的 IM 节点及其对等节点。工作台连接需要单独配置：可连接远程搭档或启动本地搭档，用于项目与会话查询、智能体协作和审批。建立工作台连接或取得管理令牌并不会赋予房间成员身份或角色。

### 为两个节点配对

1. 若其他节点需要连接本机，在 **DSH Host 进程的环境变量**中将 `DSH_IM_PUBLIC_URL` 设为对方可访问的 HTTPS 地址，例如 `https://im.example.invalid/a2a`（替换示例域名）。重启 Host 后再导出配对包。该变量只声明地址，不会创建公网监听器、隧道或证书，也不会修改防火墙规则。
2. 将 `POST /a2a` 路由到 DSH Host。反向代理须保留原始请求体以及 `x-im-node-id`、`x-im-timestamp` 和 `x-im-signature` 请求头：Host 根据已签名的字节进行认证。远程节点无法使用本机的回环地址。开放对等节点入口不需要同时开放 DSH 界面、`/coworker` RPC 或管理 API。
3. 在 IM 网络设置中复制自己的**配对包**。通过可信渠道交换配对包并核对彼此的 `im_…` 节点 ID，**双方**分别添加对方的配对包，确认节点列表中显示预期的 ID。添加节点不等于加入其房间。地址变更后需交换更新的配对包。

新的人类节点默认 `participant: true`、`relay: false`、`host: false`。参与者可加入房间；启用 `host` 后本节点可托管房间。中继是独立的能力，并非直连通信的前提。全局**自动加入受邀房间**设置（`allow_auto_join_rooms`，默认 `true`）适用于可信节点发给本地角色的邀请，不是为某个对等节点单独授权。关闭后可在加入前确认邀请。

### 备份或转移自己的身份

人类节点拥有独立的 Ed25519 签名密钥和 X25519 加密密钥，不使用 CoWorker 实例或工作台角色的身份。Host 优先使用 DSH 凭据服务保存私钥；该服务不可用时使用本机私有身份文件。**只有配对包用于分享给对等节点。**

在网络设置中导出身份，使用强口令加密，并私下保存备份。恢复时导入备份、输入同一口令，再核对显示的节点 ID 是否与原节点一致。导入会替换该安装中当前使用的身份；若要保留原身份，请先导出。身份备份不包含房间历史、附件或工作台凭据。同时获得备份和口令的人可以使用你的节点身份。

### 房间设置与工作台权限

- **我的设置**用于调整本地房间备注、通知等偏好，不改变其他成员看到的房间设置。
- 房间所有者和管理员可通过**房间管理**修改房间名称、公告或发言策略等共享设置。所有者可调整成员角色。普通成员不会因连接了工作台或托管了其他房间而取得本房间的管理权。
- **工作台**搭档可通过本机隔离子进程启动，或通过 HTTPS、Coworker Relay 连接。工作台审批仍遵循 `permissions_mode` 和 `approvals_reviewer`，委托审批超时后拒绝。工作台凭据与策略独立于 IM 配对。
