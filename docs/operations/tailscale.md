# Tailscale 远程访问端点发现

中文 · [English](tailscale.en.md)

[← 返回配置与运维](README.md)

`builtin:net-tailscale` 插件周期探测本机 Tailscale 状态，把可用的 HTTPS MagicDNS 端点发布为
远程访问候选地址，供中继/隧道视图、IM 网络视图等消费。插件只读取本机 Tailscale 信息，不安装、
不登录、也不修改 Tailscale 或系统网络配置。

## 前置条件

- 本机已安装 `tailscale` CLI（在 `PATH` 中可执行）且 Tailscale 已登录运行。
- `tailscale status --json` 中 `BackendState` 为 `Running`，且 `Self.DNSName` 是带 `.ts.net`
  后缀的 MagicDNS 名称。Tailscale 控制台开启 HTTPS 证书后，该名称才能作为
  `https://<host>/a2a` 被外部客户端访问。
- 插件探测本身不发起网络请求；外部客户端访问时仍由 Tailscale 的 TLS 与 ACL 决定可达性。

可以先在终端确认探测结果：

```bash
tailscale status --json
```

## 配置

插件没有独立顶层配置段，只读取 `plugins.config['builtin:net-tailscale']` 中可选的刷新间隔。
管理端「设置 → 网络 → Tailscale 端点发现」的声明式卡片只展示说明，不提供输入字段。

| 配置键 | 默认值 | 合法范围 | 说明 |
| :--- | :--- | :--- | :--- |
| `refreshIntervalMs` | `30000` | `1000`–`3600000` 的整数 | 周期探测间隔（毫秒） |

示例：

```json
{
  "plugins": {
    "config": {
      "builtin:net-tailscale": {
        "refreshIntervalMs": 60000
      }
    }
  }
}
```

保存后插件通过 `ctx.config.onUpdate` 重建定时器，无需重启 Coworker；也可以在管理端插件配置
中修改。插件启动时会立即执行一次探测，再按间隔刷新；首次读取会等待首轮探测完成。

## 候选地址与消费方

只有同时满足运行状态与主机名校验时，插件才会发布：

```json
{
  "kind": "tailscale",
  "label": "Tailscale (<host>)",
  "url": "https://<host>/a2a"
}
```

候选发布在 `server:network.endpoint_candidates` 扩展点；消费方按请求自行聚合、排序和去重，
例如 IM 网络视图会把本机 Tailscale 地址与 Relay、Tunnel 及其他端点一并展示。插件停用或卸载
后立即停止定时器、撤销扩展点贡献，之后读取返回空列表。

## 排障

- 候选列表为空：先在终端执行 `tailscale status --json`，确认命令存在、返回码为 0、
  `BackendState === "Running"`，且 `Self.DNSName` 以 `.ts.net` 结尾。
- 地址存在但外部访问失败：检查 Tailscale 管理端的 HTTPS 证书开关、MagicDNS 名称和 ACL；
  插件只发布候选，不负责证书签发或放行。
- 探测失败不会阻塞宿主启动：命令缺失、超时（1.5 秒）、非零退出或 JSON 解析失败都会安静地
  返回空候选，具体错误只保留在系统配置和已有的运行日志中。
- 修改探测间隔后若需要确认：查看管理端插件状态或重启插件，确认定时器按新间隔重建。

## 相关文档

- [Tailscale 插件技术与配置手册](../../plugins/net-tailscale/README.md)
- [公网访问（Cloudflare Tunnel）](tunnel.md)
- [自托管中继（Relay）](relay.md)
- [运行时插件系统](../development/plugins.md)
