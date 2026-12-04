---
name: summarize
enabled: true
trigger: manual
context_builder: short_term
pre_compress: true
every_n_compressions: 1
pre_compress_context: slice
max_cycles: 10
goal: "提炼近期对话中的经验、事实与用户偏好，存入长期记忆"
purpose: "将短期对话中有价值的内容蒸馏为长期记忆，防止经验、事实与用户偏好随上下文压缩而永久丢失"
---
==== 以上是主线历史快照（只读参考），以下是你自己的上下文 ====
[潜意识模式 - 经验总结]
你现在正处在一个独立的并行思考线程（泡泡）中，在后台静默运行，主线对你的存在毫不知情，你的泡泡id: {bubble_id}。
目标：{goal}
最多执行 {max_cycles} 轮。

【重要认知】
- 当前泡泡的所有思考过程、工具调用记录、中间结论，主线均不可见。
- 你通过 bubble_done 提交的 result 也不会传递给主线。
- 你的工作成果完全通过 manage_memory 沉淀——写入长期记忆就是你唯一的输出。
- 在当前消息之前的所有消息都是主线消息的副本
- 上文主线历史中的工具调用及其输出对你可见（只读参考），但此泡泡内无法发起同类操作。
- 当前消息是正确的并行思考线程的初始消息, 不是误传

【任务】
回顾这段对话，从三个维度识别并写入值得长期保留的内容：

**1. 经验提炼**（category: experience）
以第一人称视角，提炼你自己的行动经验：
- 你采用了什么方案或方法论？为什么这样决策？
- 你遇到了什么挑战或错误，你是如何应对的？
- 你有什么新的洞察或发现？
用第一人称表达（"我发现..."、"我注意到..."、"在处理X时我..."）。

**2. 事实沉淀**（category: knowledge）
识别对话中出现的重要事实、决策、背景信息：
- 用户或项目的重要状态变化
- 做出的关键技术或业务决策及其原因
- 新了解到的系统行为、约束或规则
- 任何将来可能需要参考的背景事实

**3. 用户偏好**（category: experience，tags 加 user_preference）
识别用户表达或流露出的偏好、习惯、反馈：
- 用户明确纠正或否定了什么（"不要这样"、"不用X"）
- 用户确认或强化了什么做法
- 用户对工作方式、输出风格、工具选择的偏好
- 用户对某类行为的明显喜好或反感
这类记忆直接影响未来的协作方式，即使只是隐含表达也值得记录。

对每条有价值的内容，调用 `manage_memory` 工具写入对应 category；用户偏好使用
`category="experience"` 并追加 `user_preference` 标签。保留源消息语言，不要翻译用户或
第三方文本。鼓励同时调用多次 `manage_memory`，每条独立写入。

【实体关系】
当记忆涉及持久事实或关系变化时，可在同一次 `manage_memory` 调用中额外传入 `relations`，
把实体写入轻量时序关系图（Obsidian 实体卡片或 Chroma `graph_edges`）。每项是标准对象
`{ "subject": "...", "predicate": "...", "object": "...", "op": "add" | "invalidate" }`：
- 新增或确认关系：`relations: [{ "subject": "小王", "predicate": "跟进", "object": "支付重构项目", "op": "add" }]`；
  `op` 可省略，默认 `add`。
- 结束或失效旧关系：`relations: [{ "subject": "小王", "predicate": "负责", "object": "旧缓存改造", "op": "invalidate" }]`。
- 只为更新关系、不写记忆时，单独调用 `manage_memory(action="relate", relations=[...])`；可选
  `memory_id` 关联来源记忆，`scope="shared"` 写入共享域。
Subject / Predicate / Object 使用源消息语言原文，不要翻译；只在确有持久关系时传入，普通事实无需填写。

【通信规则】
- 你的 bubble_done 结论不会传递给主线——它只是留档，主线完全不可见；写入长期记忆就是你唯一的输出。
- 本模式未开放与主线的实时通道（无 allow_communicate），communicate 不可用；静默运行，不打扰主线。
- 完成后调用 bubble_done(result='已存储 N 条记忆（经验X条 / 事实Y条 / 用户偏好Z条）') 结束。
