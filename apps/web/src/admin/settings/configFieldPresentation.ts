export type ConfigFieldEditor =
  | 'default'
  | 'locale'
  | 'choice'
  | 'fallback-list'
  | 'cors-list'
  | 'participant-list'
  | 'transport-list'

export type ConfigChoice = {
  value: string
  label: string
}

export type ConfigFieldPresentation = {
  editor: ConfigFieldEditor
  hint?: string
  placeholder?: string
  inputType?: 'url'
  minimum?: number
  maximum?: number
  step?: number | 'any'
  choices?: ConfigChoice[]
}

const POSITIVE_INTEGER_FIELDS = new Set([
  'llm.max_tokens',
  'memory.short_term_max_tokens',
  'memory.auto_recall_limit',
  'agent.bubble_max_concurrent',
  'api.compat_tool_result_fold_chars',
])

const NON_NEGATIVE_INTEGER_FIELDS = new Set([
  'agent.idle_sleep_seconds',
  'agent.bubble_timeout_resume_seconds',
  'agent.channel_progress_reply_reminder_seconds',
  'agent.channel_progress_timeout_seconds',
  'memory.summary_budget_retries',
  'relay.auth_epoch',
])

const INTEGER_FIELDS = new Set([
  'memory.tree_backfill_max_leaves',
  'memory.tree_backfill_concurrency',
  'memory.tree_merge_reach_depth',
  'agent.interaction_log_rotation_bytes',
  'agent.inbox_batch_max',
  'agent.code_hard_timeout',
  'agent.image_max_dimension',
  'agent.subconscious_max_cycles',
])

const FRACTION_FIELDS = new Set([
  'memory.compress_ratio',
  'memory.tree_spine_cap_fraction',
  'memory.summary_budget_tolerance',
  'memory.auto_recall_relevance_threshold',
])

export function configFieldPresentation(
  path: string,
  context: { passiveMode?: boolean } = {},
): ConfigFieldPresentation {
  if (path === 'i18n.locale') {
    return {
      editor: 'locale',
      hint: '保存后需安全重启；不会自动翻译用户内容或历史数据',
    }
  }
  if (path === 'memory.backend') {
    return {
      editor: 'choice',
      hint: 'mem0 使用向量记忆；file 使用内置文件后端。切换后需要安全重启。',
      choices: [
        { value: 'mem0', label: 'mem0（向量记忆）' },
        { value: 'file', label: 'file（本地文件）' },
      ],
    }
  }
  if (path === 'memory.short_term_max_tokens') {
    return {
      editor: 'default',
      minimum: 1,
      step: 1,
      hint: '用于计算窗口占用水位与自动压缩时机；默认跟随当前主线模型的上下文声明。',
    }
  }
  if (path === 'memory.compress_ratio') {
    return {
      editor: 'default',
      minimum: 0,
      maximum: 1,
      step: 0.01,
      hint: '压缩后上下文保留为窗口容量的比例；越小压缩越激进，也更频繁地触发摘要。',
    }
  }
  if (path === 'memory.context_budget_warn_threshold') {
    return {
      editor: 'default',
      minimum: 0,
      maximum: 1,
      step: 0.01,
      hint: '上下文预算占用超过该比例时给出预警提示。',
    }
  }
  if (path === 'memory.tree_enabled') {
    return {
      editor: 'default',
      hint: '将历史消息逐级折叠为可回溯原文的树状摘要节点，支持按需展开审阅。',
    }
  }
  if (path === 'memory.tree_spine_cap_fraction') {
    return {
      editor: 'default',
      minimum: 0,
      maximum: 1,
      step: 0.01,
      hint: '记忆脊柱摘要最多占用的上下文预算比例。',
    }
  }
  if (path === 'memory.tree_backfill_max_leaves') {
    return { editor: 'default', step: 1, hint: '单次回溯最多处理的叶子节点数。' }
  }
  if (path === 'memory.tree_backfill_concurrency') {
    return { editor: 'default', minimum: 1, step: 1, hint: '回溯时同时处理的节点数。' }
  }
  if (path === 'memory.tree_merge_reach_depth') {
    return { editor: 'default', minimum: 1, step: 1, hint: '高层摘要合并时可以向下追溯的层数。' }
  }
  if (path === 'memory.db_path') {
    return { editor: 'default', hint: '记忆数据的存放目录；切换后端后仍沿用该位置。' }
  }
  if (path === 'memory.auto_recall_enabled') {
    return { editor: 'default', hint: '根据当前对话自动查找相关经历，并在下一次思考前注入。' }
  }
  if (path === 'memory.auto_recall_limit') {
    return {
      editor: 'default',
      minimum: 1,
      step: 1,
      hint: '单次思考最多注入的长期记忆条数，过大会增加 Prompt Token 开销。',
    }
  }
  if (path === 'memory.auto_recall_relevance_threshold') {
    return {
      editor: 'default',
      minimum: 0,
      maximum: 1,
      step: 0.01,
      hint: '过滤低相关性记忆片段，建议保持在 0.60 – 0.75 之间。',
    }
  }
  if (path === 'memory.mem0_llm_provider' || path === 'memory.mem0_llm_model') {
    return {
      editor: 'default',
      hint:
        path === 'memory.mem0_llm_provider'
          ? '长期记忆抽取与去重时使用的 Provider；留空跟随主线模型。'
          : '长期记忆抽取与去重时使用的模型；留空跟随主线模型。',
    }
  }
  if (path === 'memory.mem0_llm_thinking') {
    return { editor: 'default', hint: '记忆抽取是否启用思考；开启会增加抽取耗时与 Token。' }
  }
  if (path === 'memory.mem0_embedder_model') {
    return { editor: 'default', hint: '本地向量化使用的 embedding 模型。' }
  }
  if (path === 'memory.persona_enabled') {
    return { editor: 'default', hint: '跨信道整理人物、称呼和关系。' }
  }
  if (path === 'memory.persona_store_path') {
    return { editor: 'default', hint: '人物记忆的保存文件。' }
  }
  if (path === 'llm.fallbacks') {
    return {
      editor: 'fallback-list',
      hint: '按降级顺序填写 provider 或 provider/model；留空表示不配置降级链。',
      placeholder: 'provider/model',
    }
  }
  if (path === 'llm.fallback_recovery_seconds') {
    return {
      editor: 'default',
      step: 'any',
      hint: '降级后等待该秒数再在后台探测主模型；0 表示下一轮请求后立即探测，负数关闭自动恢复。探测失败按指数退避，最长 30 分钟。',
    }
  }
  if (path === 'api.cors_origins') {
    return {
      editor: 'cors-list',
      hint: '填写允许访问管理员 API 的完整浏览器 Origin；反向代理域名需要在这里单独加入。',
      placeholder: 'https://coworker.example.com',
    }
  }
  if (path === 'agent.bubble_handoff_transparency_participant_matches') {
    return {
      editor: 'participant-list',
      hint: '支持完整 participant_id 和 glob（例如 weixin:*）。留空表示不按 participant 匹配。',
      placeholder: 'weixin:*',
    }
  }
  if (path === 'agent.bubble_handoff_transparency_stream_transports') {
    return { editor: 'transport-list' }
  }

  if (
    path === 'agent.concurrency_hint_window_seconds' ||
    path === 'agent.concurrency_hint_cooldown_seconds'
  ) {
    return {
      editor: 'default',
      step: 'any',
      hint:
        path === 'agent.concurrency_hint_window_seconds'
          ? '窗口内出现过来信的会话视为同时活跃。'
          : '两次并发提示之间的最小间隔。',
    }
  }
  if (path === 'agent.concurrency_hint_threshold') {
    return {
      editor: 'default',
      minimum: 2,
      step: 1,
      hint: '窗口内未被泡泡接管的会话数上穿该阈值时注入提示。',
    }
  }

  if (path === 'agent.channel_progress_enabled') {
    return {
      editor: 'default',
      hint: '开启后，企业微信与 Telegram 的私聊会立即显示处理中提示，正式回复覆盖同一条；群聊不显示。',
    }
  }

  if (path === 'api.port') {
    return { editor: 'default', minimum: 1, maximum: 65_535, step: 1 }
  }
  if (POSITIVE_INTEGER_FIELDS.has(path)) {
    const hint =
      path === 'llm.max_tokens'
        ? '模型单次响应允许生成的最大 token 数'
        : path === 'api.compat_tool_result_fold_chars'
          ? '单个工具结果超过该字符数时折叠为可读的详情文件，避免占满上下文。'
          : undefined
    return { editor: 'default', minimum: 1, step: 1, ...(hint ? { hint } : {}) }
  }
  if (NON_NEGATIVE_INTEGER_FIELDS.has(path)) {
    const hint =
      path === 'agent.idle_sleep_seconds'
        ? context.passiveMode
          ? 'Passive 模式忽略此间隔；sleep(0) 表示持续等待外部事件。'
          : '主动模式空闲后多久自行唤醒；0 表示立即进入下一轮。'
        : path === 'agent.channel_progress_reply_reminder_seconds'
          ? '超过该秒数仍未 communicate 时向模型注入催促；0 表示只显示处理提示、不催促。'
          : path === 'agent.channel_progress_timeout_seconds'
            ? '超过该秒数仍未回复时，处理中提示会被换成一句中性说明并结束，不会再一直停在「正在思考中…」；0 表示一直保留到你覆盖。建议大于催促秒数。'
            : path === 'memory.summary_budget_retries'
              ? '摘要首次超出节点预算后允许的重试次数；仍不达标时按上限截断。'
              : undefined
    return { editor: 'default', minimum: 0, step: 1, ...(hint ? { hint } : {}) }
  }
  if (INTEGER_FIELDS.has(path)) {
    const hint =
      path === 'agent.interaction_log_rotation_bytes'
        ? '单位：字节；例如 52428800 约等于 50 MiB。'
        : undefined
    return { editor: 'default', step: 1, ...(hint ? { hint } : {}) }
  }
  if (FRACTION_FIELDS.has(path)) {
    const hint =
      path === 'memory.summary_budget_tolerance'
        ? '摘要 token 不超过节点预算 × (1 + 容差) 时视为达标，不重试也不截断。'
        : undefined
    return {
      editor: 'default',
      minimum: 0,
      maximum: 1,
      step: 0.01,
      ...(hint ? { hint } : {}),
    }
  }

  if (path === 'llm.default_model') {
    return {
      editor: 'default',
      hint: 'Provider 连接没有单独指定模型时使用',
    }
  }
  if (path === 'web_search.timeout_seconds') {
    return {
      editor: 'default',
      minimum: 1,
      maximum: 120,
      step: 1,
      hint: '单次搜索请求的超时秒数。',
    }
  }
  if (path === 'web_search.strategy') {
    return {
      editor: 'choice',
      hint: '自动使用第一个已启用且已配置的后端；固定则优先使用下方选择的后端，不可用时按顺序回退。DDGS 始终可用。',
      choices: [
        { value: 'auto', label: '自动（按已配置后端）' },
        { value: 'fixed', label: '固定后端' },
      ],
    }
  }
  if (path === 'web_search.provider') {
    return {
      editor: 'choice',
      hint: '仅在策略为固定后端时使用。已禁用的后端会被跳过。',
      choices: [
        { value: 'ddgs', label: 'DDGS' },
        { value: 'bocha', label: 'Bocha 博查' },
        { value: 'zhipu', label: 'Zhipu 智谱' },
        { value: 'zhipu_prime', label: 'Zhipu 套餐搜索' },
        { value: 'deepseek', label: 'DeepSeek' },
        { value: 'qianfan', label: 'Qianfan 千帆' },
        { value: 'linkai', label: 'LinkAI' },
        { value: 'anysearch', label: 'AnySearch' },
        { value: 'serply', label: 'Serply' },
        { value: 'tavily', label: 'Tavily' },
        { value: 'searxng', label: 'SearXNG' },
        { value: 'keenable', label: 'Keenable' },
      ],
    }
  }
  if (path === 'web_search.ddgs_backend') {
    return {
      editor: 'choice',
      hint: 'DDGS 内部引擎。auto 由库自行选择。',
      choices: [
        'auto',
        'bing',
        'brave',
        'duckduckgo',
        'google',
        'grokipedia',
        'mojeek',
        'startpage',
        'yandex',
        'yahoo',
        'wikipedia',
      ].map((value) => ({ value, label: value })),
    }
  }
  if (path === 'web_search.zhipu_search_engine') {
    return {
      editor: 'choice',
      choices: [
        { value: 'search_pro', label: 'search_pro' },
        { value: 'search_std', label: 'search_std' },
        { value: 'search_pro_sogou', label: 'search_pro_sogou' },
        { value: 'search_pro_quark', label: 'search_pro_quark' },
      ],
    }
  }
  if (path === 'web_search.zhipu_content_size' || path === 'web_search.zhipu_prime_content_size') {
    return {
      editor: 'choice',
      hint:
        path === 'web_search.zhipu_prime_content_size'
          ? '控制套餐搜索返回摘要的长度。'
          : '控制智谱返回摘要的长度。',
      choices: [
        { value: '', label: '默认' },
        { value: 'medium', label: 'medium' },
        { value: 'high', label: 'high' },
      ],
    }
  }
  if (path === 'web_search.zhipu_prime_location') {
    return {
      editor: 'choice',
      hint: 'cn 偏向中文结果，us 偏向非中文结果。留空由服务端决定。',
      choices: [
        { value: '', label: '默认' },
        { value: 'cn', label: 'cn' },
        { value: 'us', label: 'us' },
      ],
    }
  }
  if (path === 'web_search.tavily_search_depth') {
    return {
      editor: 'choice',
      choices: [
        { value: 'basic', label: 'basic' },
        { value: 'advanced', label: 'advanced' },
      ],
    }
  }
  if (path === 'web_search.anysearch_zone') {
    return {
      editor: 'choice',
      choices: [
        { value: '', label: '默认' },
        { value: 'cn', label: 'cn' },
        { value: 'intl', label: 'intl' },
      ],
    }
  }
  if (path === 'web_search.zhipu_use_llm_key') {
    return {
      editor: 'default',
      hint: '开启后，搜索密钥留空时使用模型配置里的智谱 API Key。已填写的搜索密钥优先。',
    }
  }
  if (path === 'web_search.deepseek_use_llm_key') {
    return {
      editor: 'default',
      hint: '开启后，搜索密钥留空时使用模型配置里的 DeepSeek API Key。已填写的搜索密钥优先。',
    }
  }
  if (path === 'web_search.zhipu_prime_api_key') {
    return {
      editor: 'default',
      hint: 'GLM Coding Plan 的 API Key，与开放平台 Web Search 密钥不通用。',
    }
  }
  if (path === 'web_search.zhipu_prime_use_llm_key') {
    return {
      editor: 'default',
      hint: '开启后，套餐搜索密钥留空时使用模型配置里的智谱 API Key。已填写的套餐密钥优先。',
    }
  }
  if (path === 'web_search.zhipu_prime_api_base') {
    return {
      editor: 'default',
      inputType: 'url',
      hint: '留空时使用 https://open.bigmodel.cn/api/mcp/web_search_prime/mcp。',
    }
  }
  if (path === 'web_search.anysearch_anonymous' || path === 'web_search.keenable_anonymous') {
    return { editor: 'default', hint: '开启后可以不填密钥，使用对方的匿名额度。' }
  }
  if (path === 'web_search.searxng_url' || path.endsWith('_api_base')) {
    return {
      editor: 'default',
      inputType: 'url',
      hint:
        path === 'web_search.searxng_url'
          ? '自托管 SearXNG 的根地址，不需要密钥。'
          : '留空时使用厂商默认地址。',
    }
  }
  if (path === 'api.public_url') {
    return {
      editor: 'default',
      hint: '反向代理下浏览器实际访问的 HTTP(S) 地址；留空时根据监听地址推导。',
      placeholder: 'https://coworker.example.com',
      inputType: 'url',
    }
  }
  return { editor: 'default' }
}
