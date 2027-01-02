# `builtin:net-tailscale`（`plugins/net-tailscale`）

中文 · [English](README.en.md)

[← 返回运行时插件系统](../../docs/development/plugins.md)

周期性探测本机 Tailscale 网络的 MagicDNS 主机名与 HTTPS 可达性线索，并把候选地址发布到统一的网络端点候选扩展点供远程访问视图使用。

## 基本信息

| 项目 | 值 |
| :--- | :--- |
| 插件 ID | `builtin:net-tailscale` |
| 工作区包名 | `@coworker/plugin-net-tailscale` |
| 默认状态 | 默认启用 |
| 前端形态 | Tier 1 声明式配置卡（纯说明性卡片，无字段、无独立前端 bundle） |
| 依赖服务（`requires`） | 无（未声明 `requires`） |
| 外部二进制依赖 | 本机 `tailscale` CLI（不在 `PATH` 或不可用时静默返回空候选） |

## 提供的能力

- **端点候选发布**：向 `server:network.endpoint_candidates`（`NETWORK_ENDPOINT_CANDIDATES_EXTENSION_POINT`）贡献 `{ id: 'builtin:net-tailscale', resolve }`（选项 `key: 'builtin:net-tailscale'`、`priority: 0`）。
- **探测逻辑**（`src/tailscale.ts` 的 `detectTailscaleHttpsCandidates`）：调用 `execFile('tailscale', ['status', '--json'], ...)`（不走 shell，超时 `1500` ms，`windowsHide: true`，`maxBuffer` 512 KiB）。仅当 `BackendState === 'Running'` 且 `Self.DNSName` 清洗后符合 `[a-z0-9.-]` 字符集并以 `.ts.net` 结尾时，产出 `{ kind: 'tailscale', label: 'Tailscale (<host>)', url: 'https://<host>/a2a' }`。命令不存在、超时、非零退出或 JSON 解析失败均返回 `[]`，绝不抛出或阻塞宿主启动。
- **缓存与读取**：`apply` 时立即执行一次探测，此后按 `refreshIntervalMs`（默认 `REFRESH_INTERVAL_MS = 30_000`）刷新缓存，配置更新时重建定时器。`resolve()` 在首次探测完成前会等待其结束，之后返回最新缓存副本；插件停止后始终返回 `[]`。候选的消费方（如 `builtin:im` 的网络视图）按请求自行聚合、排序与去重。
- **声明式界面**（`server:web.ui`，key `settings`）：`declarativeConfig` 的 `binding` 为 `{ mode: 'plugin_config', pluginId: 'builtin:net-tailscale' }`，`settingsGroup: 'network'`、`navId: 'net-tailscale'`、`order: 30`。唯一卡片 `discovery` 的 `fields` 为空数组，仅通过 `locales/{zh-CN,en}.json` 中的双语词条展示自动探测状态说明。

## 配置与默认值

- **显式 `configSchema`**：本插件声明 `configSchema`，校验可选 `refreshIntervalMs`（整数，1000–3600000 ms，默认 `30000`），不桥接任何顶层配置段。声明式卡片通过 `plugin_config` 绑定到 `plugins.config['builtin:net-tailscale']`，卡片不带字段。
- **探测间隔**：默认 `REFRESH_INTERVAL_MS = 30_000`（30 秒），可由 `plugins.config['builtin:net-tailscale'].refreshIntervalMs` 覆盖并由 `ctx.config.onUpdate` 热更新；单次 `tailscale status --json` 超时固定为 `TAILSCALE_TIMEOUT_MS = 1_500`（1.5 秒）。

## 安全与运行边界

- **只读子进程**：使用 `execFile` 直接执行固定命令与固定参数（无 shell 拼接，不存在参数注入面），输出上限 512 KiB，1.5 秒超时自动终止，不修改本机 Tailscale 配置。
- **主机名严格校验**：只接受满足 DNS 标签字符集且属于 `.ts.net` 的 `Self.DNSName`，去除末尾多余点号并转小写后再拼入 `https://` URL，避免把异常字符串注入网络候选地址。
- **停用回收与进程退出**：定时器调用 `unref()`，不会单独阻止宿主进程退出。`ctx.effect(..., 'net-tailscale:poller')` 清理函数设置 `stopped = true` 并 `clearInterval(timer)`；停止后任何 `resolve()` 调用立即返回空列表，扩展点贡献随插件卸载自动撤销。

## 相关文档

- [运行时插件系统](../../docs/development/plugins.md)
- [Tailscale 远程访问端点发现](../../docs/operations/tailscale.md)
- [API 与消息信道（A2A 端点）](../../docs/channels/api-and-channels.md)

## 验证命令

```bash
pnpm test plugins/net-tailscale/
```
