# 可观测性与日常运维

中文 · [English](observability.en.md)

[← 返回配置与运维](README.md)

可观测性的目标不是“进程还在”，而是确认 Coworker 正在使用预期模型、能够处理消息、
后台任务没有持续失败，并且成本、磁盘和连接状态可解释。

## 观测入口

| 入口 | 回答的问题 |
|---|---|
| `GET /status` | Agent 是否运行/休眠；已配置令牌时携带通信 Bearer 还包括当前模型、周期数和用量 |
| 管理后台“生命总览” | 当前上下文、模型和关键状态 |
| “诊断与审计” | 后台任务在哪里等待、最近错误和管理员操作 |
| “诊断与审计 → 消息流量” | 各信道最近哪些消息被接收、发送、拒绝、忽略或投递失败 |
| “生命全史”与 `data/logs/` | 某次模型、工具或消息实际发生了什么 |
| `GET /api/debug/tasks` | 事件循环任务是否卡在同一 await；仅可信诊断环境 |
| Docker healthcheck / `docker compose ps` | 容器和 HTTP 服务是否可达 |

`pending` 常表示等待消息或定时器，不等于故障。是否真的无响应取决于等待位置、最近成功活动
和错误是否重复。

## 建议健康检查

每次部署或升级后：

```bash
# 已配置令牌时：无 Bearer 只返回基础状态，携带令牌返回完整快照
curl -fsS http://127.0.0.1:8000/status \
  -H "Authorization: Bearer <API__COMMUNICATION_TOKEN>"
docker compose ps
```

再发送一条不会触发高风险工具的测试消息，确认入站、模型和回复路径。`GET /status` 与
Docker healthcheck 无副作用；`POST /messages`、`POST /backups/restore` 等接口会产生模型
费用或改变状态，不适合作为探针。

## 用量与成本

已配置通信令牌并携带 Bearer 的 `GET /status` 会返回 `usage_stats` 字段，提供 today、last_7_days 和 lifetime 窗口，并
按模型、Provider/模型和 main、summary、vision、bubble、subconscious、long_term 等 scope 拆分；这个普通
状态接口只返回用量，不返回金额。

管理员 `GET /api/admin/usage` 和“运行分析”会使用当前 `llm.model_prices` 实时计算本地消费
估算，覆盖 today、7/30 日、lifetime、上一周期、自定义范围、日期、小时和职责桶。输入金额
按“未缓存输入 × 输入价 + 缓存输入 × 缓存输入价 + 输出 × 输出价”计算，所有价格均按每百万
Token 折算；异常的缓存 Token 会钳制到输入 Token。不同币种独立显示和导出，不做换汇。

未定价 Token 不按零价处理：金额小计只包含已定价部分，同时返回 `priced_tokens`、
`unpriced_tokens` 和 `pricing_coverage`。零价配置仍视为已定价。已有 Token 可能包含现有
“精确/估算”标记的本地估算值，未追踪调用则没有可用于定价的 Token。

值得关注的信号：

- 调用量或 Token 突增；
- fallback 持续接管，说明主 Provider 不稳定；
- Bubble 或潜意识占比与预期不符；
- thinking 时间持续升高；
- `unknown/<model>`，通常来自缺少 Provider 信息的旧日志。

金额始终是本地估算，不是 Provider 账单。它不覆盖请求费、图片/视频独立计费、缓存写入、
阶梯价、批处理折扣、税费或账户级优惠；最终费用以外部服务为准。

## 日志与敏感信息

问题记录通常包括发生时间、时区、participant、Channel 和第一个错误。日志与配置导出包含
令牌、密钥、消息正文、附件、个人路径、微信二维码和 Relay 配对材料等敏感信息；完整配置
导出包集中包含全部配置，同样属于敏感材料。

`data/logs/channel_traffic.jsonl` 是管理端“消息流量”的元数据来源：不含消息正文、附件内容或
凭据，但包含可能敏感的 participant ID。文件达到 10 MiB 后轮转并保留 6 份备份；调整整体
日志备份策略时，这些文件也属于访问控制、保留和清理的对象。

运行日志 `data/logs/coworker.log` 记录进程级事件。控制台（stderr）默认只显示 `info` 及以上：
启动与恢复、循环和信道的生命周期、模型与 Provider 切换、每条入站消息，以及需要关注的失败。
逐次工具调用、记忆写入、后台轮询这类高频细节，以及管理台自身日志流的重连，只以 `debug` 写入
该文件；信道参与者的连接与断开仍显示在控制台。控制台级别由
`COWORKER_LOG_LEVEL` 调整（见[配置](configuration.md)）。未捕获异常和未处理的 Promise 拒绝
会连同堆栈写入文件，堆栈指向 TypeScript 源码 `src/*.ts` 的行号（默认启动命令带 `--enable-source-maps`），
进程仍按 Node.js 的默认行为退出；进程退出时尚未落盘的日志行会补写。
日志行会转义换行和终端控制字符，工具结果和记忆内容只记录截断的预览；分享该文件前仍按
敏感材料处理。首次运行的管理员令牌只输出到控制台，不进入该文件。

日志保留策略涉及的因素包括：

- 故障审计和合规需要；
- 原始交互日志可能用于记忆树历史回溯；
- 附件和工具结果可能包含敏感或大体积数据；
- Desktop、Coworker、Relay 各有独立日志位置。

## 日常节奏

- 每日：持续失败任务、异常用量、磁盘余量和待处理闹钟。
- 每周：Provider/fallback、备份结果、离线 participant 和长期任务。
- 每月或重大升级前：恢复演练、能力内容审查、版本和容量趋势记录。

典型告警至少覆盖：进程/健康检查连续失败、磁盘空间不足、错误任务持续增长、Relay 不可达
和备份过期。当前项目不直接提供 Prometheus 指标；外部监控通常轮询轻量状态和进程/磁盘
信号，包含敏感正文的日志不是默认指标来源。

## 事件响应顺序

1. 记录时间、版本、运行方式和影响范围；
2. 保存第一个错误和少量相邻日志；
3. 确认是否只影响一个模型、Channel、participant 或客户端；
4. 保护备份和故障现场；
5. 做最小可逆恢复；
6. 按[故障排查](troubleshooting.md)定位，再决定重启、回滚或恢复。

[← 返回项目首页](../../README.md)
