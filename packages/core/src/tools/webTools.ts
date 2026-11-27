import { Readability } from '@mozilla/readability'
import { parseHTML } from 'linkedom'
import TurndownService from 'turndown'
import type { Tool } from './registry.js'

const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' })

/**
 * Extracts main article content from HTML using Mozilla Readability + linkedom
 * and converts it to clean Markdown via Turndown.
 */
export function extractReadableMarkdown(
  html: string,
  url = 'https://example.com',
): {
  title: string
  markdown: string
} {
  const { document } = parseHTML(html)
  try {
    Object.defineProperty(document, 'baseURI', { value: url, configurable: true })
  } catch {
    // ignore if non-configurable
  }
  const reader = new Readability(
    document as unknown as ConstructorParameters<typeof Readability>[0],
  )
  const article = reader.parse()
  if (article?.content) {
    const md = turndown.turndown(article.content).trim()
    return {
      title: article.title?.trim() ?? '',
      markdown: article.title ? `# ${article.title.trim()}\n\n${md}` : md,
    }
  }
  const bodyHtml = document.body?.innerHTML ?? html
  return {
    title: document.title?.trim() ?? '',
    markdown: turndown.turndown(bodyHtml).trim(),
  }
}

export interface WebSearchProviderConfig {
  strategy?: 'auto' | 'fixed'
  provider?: string
  providerOrder?: string[]
  disabledProviders?: string[]
  timeoutSeconds?: number
  ddgsBackend?: string
  bochaApiKey?: string
  zhipuApiKey?: string
  zhipuUseLlmKey?: boolean
  zhipuApiBase?: string
  zhipuSearchEngine?: string
  zhipuContentSize?: string
  zhipuPrimeApiKey?: string
  zhipuPrimeUseLlmKey?: boolean
  zhipuPrimeApiBase?: string
  zhipuPrimeContentSize?: string
  zhipuPrimeLocation?: string
  deepseekApiKey?: string
  deepseekUseLlmKey?: boolean
  deepseekApiBase?: string
  qianfanApiKey?: string
  qianfanApiBase?: string
  linkaiApiKey?: string
  linkaiApiBase?: string
  anysearchApiKey?: string
  anysearchAnonymous?: boolean
  anysearchZone?: string
  anysearchLanguage?: string
  serplyApiKey?: string
  tavilyApiKey?: string
  tavilySearchDepth?: string
  searxngBaseUrl?: string
  searxngLanguage?: string
  searxngCategories?: string
  keenableApiKey?: string
  keenableAnonymous?: boolean
  llmZhipuApiKey?: string
  llmDeepseekApiKey?: string
}

export interface SearchHit {
  title: string
  url: string
  snippet: string
}

function resolveSearchKey(explicit?: string, useLlmKey?: boolean, llmKey?: string): string {
  const trimmed = explicit?.trim() ?? ''
  if (trimmed) return trimmed
  if (useLlmKey) return llmKey?.trim() ?? ''
  return ''
}

function parseMcpResponseText(raw: string, contentType: string): Record<string, unknown> | null {
  const text = raw.trim()
  const messages: unknown[] = []
  if (
    contentType.includes('text/event-stream') ||
    text.startsWith('data:') ||
    text.includes('\ndata:')
  ) {
    for (const line of text.split(/\r?\n/)) {
      const stripped = line.trim()
      if (!stripped.startsWith('data:')) continue
      const payload = stripped.slice(5).trim()
      if (!payload || payload === '[DONE]') continue
      try {
        messages.push(JSON.parse(payload))
      } catch {
        // ignore non-json SSE line
      }
    }
  }
  if (messages.length === 0 && text) {
    try {
      messages.push(JSON.parse(text))
    } catch {
      return null
    }
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const item = messages[i]
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return item as Record<string, unknown>
    }
  }
  return null
}

function extractPrimeHits(result: unknown): SearchHit[] {
  const candidates: unknown[] = [result]
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const rec = result as Record<string, unknown>
    for (const k of ['structuredContent', 'data', 'result']) {
      if (k in rec) candidates.push(rec[k])
    }
    if (Array.isArray(rec['content'])) {
      for (const part of rec['content']) {
        if (
          part &&
          typeof part === 'object' &&
          typeof (part as Record<string, unknown>)['text'] === 'string'
        ) {
          const txt = String((part as Record<string, unknown>)['text']).trim()
          if (txt) {
            try {
              const decoded = JSON.parse(txt) as unknown
              candidates.push(typeof decoded === 'string' ? JSON.parse(decoded) : decoded)
            } catch {
              candidates.push(txt)
            }
          }
        }
      }
    }
  }

  for (const cand of candidates) {
    const items = Array.isArray(cand)
      ? cand
      : cand && typeof cand === 'object'
        ? ((cand as Record<string, unknown>)['search_result'] ??
          (cand as Record<string, unknown>)['results'])
        : null
    if (Array.isArray(items)) {
      const hits: SearchHit[] = []
      for (const item of items) {
        if (!item || typeof item !== 'object') continue
        const r = item as Record<string, unknown>
        const title = String(r['title'] ?? '')
        const url = String(r['link'] ?? r['url'] ?? '')
        const snippet = String(r['content'] ?? r['snippet'] ?? '')
        if (title || url || snippet) hits.push({ title, url, snippet })
      }
      if (hits.length > 0) return hits
    }
  }

  for (const cand of candidates) {
    if (typeof cand === 'string' && cand.trim()) {
      return [{ title: '', url: '', snippet: cand.trim() }]
    }
  }
  return []
}

async function searchWithProvider(
  name: string,
  query: string,
  config: WebSearchProviderConfig,
  maxResults: number,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
): Promise<{ provider: string; hits: SearchHit[] } | null> {
  if (name === 'tavily' && config.tavilyApiKey) {
    const res = await fetchImpl('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        api_key: config.tavilyApiKey,
        query,
        max_results: Math.max(1, Math.min(maxResults, 20)),
        search_depth: config.tavilySearchDepth?.trim() || 'basic',
        include_answer: false,
      }),
      signal,
    })
    if (!res.ok) throw new Error(`Tavily search failed (${res.status})`)
    const data = (await res.json()) as {
      results?: Array<{ title?: string; url?: string; content?: string; snippet?: string }>
    }
    return {
      provider: 'tavily',
      hits: (data.results ?? []).map((r) => ({
        title: r.title ?? '',
        url: r.url ?? '',
        snippet: r.content ?? r.snippet ?? '',
      })),
    }
  }

  if (name === 'searxng' && config.searxngBaseUrl) {
    const base = config.searxngBaseUrl.replace(/\/+$/, '')
    const params = new URLSearchParams({
      q: query,
      format: 'json',
      pageno: '1',
    })
    if (config.searxngLanguage?.trim()) params.set('language', config.searxngLanguage.trim())
    if (config.searxngCategories?.trim()) params.set('categories', config.searxngCategories.trim())
    const res = await fetchImpl(`${base}/search?${params.toString()}`, {
      headers: { accept: 'application/json', 'user-agent': 'Coworker' },
      signal,
    })
    if (!res.ok) throw new Error(`SearXNG search failed (${res.status})`)
    const data = (await res.json()) as {
      results?: Array<{ title?: string; url?: string; content?: string; snippet?: string }>
    }
    return {
      provider: 'searxng',
      hits: (data.results ?? []).slice(0, maxResults).map((r) => ({
        title: r.title ?? '',
        url: r.url ?? '',
        snippet: r.content ?? r.snippet ?? '',
      })),
    }
  }

  if (name === 'bocha' && config.bochaApiKey) {
    const res = await fetchImpl('https://api.bochaai.com/v1/web-search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${config.bochaApiKey}`,
      },
      body: JSON.stringify({ query, count: maxResults }),
      signal,
    })
    if (!res.ok) throw new Error(`Bocha search failed (${res.status})`)
    const data = (await res.json()) as {
      data?: { webPages?: { value?: Array<{ name?: string; url?: string; snippet?: string }> } }
    }
    return {
      provider: 'bocha',
      hits: (data.data?.webPages?.value ?? []).map((r) => ({
        title: r.name ?? '',
        url: r.url ?? '',
        snippet: r.snippet ?? '',
      })),
    }
  }

  const zhipuKey = resolveSearchKey(
    config.zhipuApiKey,
    config.zhipuUseLlmKey,
    config.llmZhipuApiKey,
  )
  if (name === 'zhipu' && zhipuKey) {
    const base = (config.zhipuApiBase?.trim() || 'https://open.bigmodel.cn/api/paas/v4').replace(
      /\/+$/,
      '',
    )
    const payload: Record<string, unknown> = {
      search_query: query.slice(0, 70),
      search_engine: config.zhipuSearchEngine || 'search_pro',
      search_intent: false,
      count: maxResults,
      search_recency_filter: 'noLimit',
    }
    if (config.zhipuContentSize?.trim()) {
      payload['content_size'] = config.zhipuContentSize.trim()
    }
    const res = await fetchImpl(`${base}/web_search`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${zhipuKey}`,
      },
      body: JSON.stringify(payload),
      signal,
    })
    if (!res.ok) throw new Error(`Zhipu search failed (${res.status})`)
    const data = (await res.json()) as {
      search_result?: Array<{
        title?: string
        link?: string
        url?: string
        content?: string
        snippet?: string
      }>
    }
    return {
      provider: 'zhipu',
      hits: (data.search_result ?? []).map((r) => ({
        title: r.title ?? '',
        url: r.link ?? r.url ?? '',
        snippet: r.content ?? r.snippet ?? '',
      })),
    }
  }

  const zhipuPrimeKey = resolveSearchKey(
    config.zhipuPrimeApiKey,
    config.zhipuPrimeUseLlmKey,
    config.llmZhipuApiKey,
  )
  if (name === 'zhipu_prime' && zhipuPrimeKey) {
    const endpoint =
      config.zhipuPrimeApiBase?.trim() || 'https://open.bigmodel.cn/api/mcp/web_search_prime/mcp'
    const mcpHeaders = (sessionId: string): Record<string, string> => ({
      authorization: `Bearer ${zhipuPrimeKey}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    })
    const initRes = await fetchImpl(endpoint, {
      method: 'POST',
      headers: mcpHeaders(''),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'coworker', version: '1.0' },
        },
      }),
      signal,
    })
    if (!initRes.ok) throw new Error(`Zhipu Prime initialize failed (${initRes.status})`)
    const sessionId = initRes.headers.get('mcp-session-id')?.trim() || ''

    const notifRes = await fetchImpl(endpoint, {
      method: 'POST',
      headers: mcpHeaders(sessionId),
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
        params: {},
      }),
      signal,
    })
    if (![200, 202, 204].includes(notifRes.status)) {
      throw new Error(`Zhipu Prime notification failed (${notifRes.status})`)
    }
    const nextSessionId = notifRes.headers.get('mcp-session-id')?.trim() || sessionId

    const args: Record<string, unknown> = {
      search_query: query.slice(0, 70),
      search_recency_filter: 'noLimit',
    }
    if (config.zhipuPrimeContentSize?.trim())
      args['content_size'] = config.zhipuPrimeContentSize.trim()
    if (config.zhipuPrimeLocation?.trim()) args['location'] = config.zhipuPrimeLocation.trim()

    const callRes = await fetchImpl(endpoint, {
      method: 'POST',
      headers: mcpHeaders(nextSessionId),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'webSearchPrime', arguments: args },
      }),
      signal,
    })
    if (!callRes.ok) throw new Error(`Zhipu Prime search failed (${callRes.status})`)
    const rawText = await callRes.text()
    const msg = parseMcpResponseText(rawText, callRes.headers.get('content-type') ?? '')
    const resultObj = msg ? (msg['result'] ?? msg) : null
    return {
      provider: 'zhipu_prime',
      hits: extractPrimeHits(resultObj).slice(0, maxResults),
    }
  }

  const deepseekKey = resolveSearchKey(
    config.deepseekApiKey,
    config.deepseekUseLlmKey,
    config.llmDeepseekApiKey,
  )
  if (name === 'deepseek' && deepseekKey) {
    const base = (config.deepseekApiBase?.trim() || 'https://api.deepseek.com').replace(/\/+$/, '')
    const res = await fetchImpl(`${base}/v1/tools/search`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${deepseekKey}`,
      },
      body: JSON.stringify({
        query: query.slice(0, 128),
        count: maxResults,
        need_content: false,
      }),
      signal,
    })
    if (!res.ok) throw new Error(`DeepSeek search failed (${res.status})`)
    const data = (await res.json()) as {
      results?: Array<{ title?: string; url?: string; snippet?: string; content?: string }>
    }
    return {
      provider: 'deepseek',
      hits: (data.results ?? []).map((r) => ({
        title: r.title ?? '',
        url: r.url ?? '',
        snippet: r.snippet ?? r.content ?? '',
      })),
    }
  }

  if (name === 'qianfan' && config.qianfanApiKey) {
    const base = (config.qianfanApiBase?.trim() || 'https://qianfan.baidubce.com/v2').replace(
      /\/+$/,
      '',
    )
    const res = await fetchImpl(`${base}/ai_search/web_search`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${config.qianfanApiKey}`,
        'X-Appbuilder-From': 'coworker',
      },
      body: JSON.stringify({
        messages: [{ role: 'user', content: query }],
        search_source: 'baidu_search_v2',
        resource_type_filter: [{ type: 'web', top_k: maxResults }],
      }),
      signal,
    })
    if (!res.ok) throw new Error(`Qianfan search failed (${res.status})`)
    const data = (await res.json()) as {
      references?: Array<{ title?: string; url?: string; content?: string }>
    }
    return {
      provider: 'qianfan',
      hits: (data.references ?? []).map((r) => ({
        title: r.title ?? '',
        url: r.url ?? '',
        snippet: String(r.content ?? '').slice(0, 200),
      })),
    }
  }

  if (name === 'linkai' && config.linkaiApiKey) {
    const base = (config.linkaiApiBase?.trim() || 'https://api.link-ai.tech').replace(/\/+$/, '')
    const res = await fetchImpl(`${base}/v1/plugin/execute`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${config.linkaiApiKey}`,
      },
      body: JSON.stringify({
        code: 'web-search',
        args: { query, count: maxResults, freshness: 'noLimit' },
      }),
      signal,
    })
    if (!res.ok) throw new Error(`LinkAI search failed (${res.status})`)
    const data = (await res.json()) as { success?: boolean; message?: string; data?: unknown }
    if (data.success === false) {
      throw new Error(`LinkAI search failed: ${data.message ?? 'unknown'}`)
    }
    let payload: unknown = data.data
    if (typeof payload === 'string') {
      const rawText = payload
      try {
        payload = JSON.parse(rawText)
      } catch {
        return { provider: 'linkai', hits: [{ title: '', url: '', snippet: rawText }] }
      }
    }
    const pages =
      payload && typeof payload === 'object'
        ? ((
            payload as {
              webPages?: { value?: Array<{ name?: string; url?: string; snippet?: string }> }
            }
          ).webPages?.value ?? [])
        : []
    return {
      provider: 'linkai',
      hits: pages.map((p) => ({
        title: p.name ?? '',
        url: p.url ?? '',
        snippet: p.snippet ?? '',
      })),
    }
  }

  if (name === 'anysearch' && (config.anysearchApiKey || config.anysearchAnonymous)) {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json',
    }
    if (config.anysearchApiKey) headers['authorization'] = `Bearer ${config.anysearchApiKey}`
    const payload: Record<string, unknown> = {
      query,
      max_results: Math.max(1, Math.min(maxResults, 10)),
      format: 'json',
    }
    if (config.anysearchZone?.trim()) payload['zone'] = config.anysearchZone.trim()
    if (config.anysearchLanguage?.trim()) payload['language'] = config.anysearchLanguage.trim()
    const res = await fetchImpl('https://api.anysearch.com/v1/search', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal,
    })
    if (!res.ok) throw new Error(`AnySearch failed (${res.status})`)
    const data = (await res.json()) as {
      code?: number
      message?: string
      data?: {
        results?: Array<{ title?: string; url?: string; snippet?: string; content?: string }>
      }
    }
    if (typeof data.code === 'number' && data.code !== 0) {
      throw new Error(`AnySearch error: ${data.message ?? data.code}`)
    }
    return {
      provider: 'anysearch',
      hits: (data.data?.results ?? [])
        .filter((r) => Boolean(r.url))
        .map((r) => ({
          title: r.title ?? '',
          url: r.url ?? '',
          snippet: r.snippet ?? String(r.content ?? '').slice(0, 200),
        })),
    }
  }

  if (name === 'serply' && config.serplyApiKey) {
    const qs = new URLSearchParams({ q: query, num: String(maxResults) }).toString()
    const res = await fetchImpl(`https://api.serply.io/v1/search/${qs}`, {
      headers: {
        'X-Api-Key': config.serplyApiKey,
        accept: 'application/json',
        'user-agent': 'Coworker',
      },
      signal,
    })
    if (!res.ok) throw new Error(`Serply search failed (${res.status})`)
    const data = (await res.json()) as {
      results?: Array<{ title?: string; link?: string; description?: string }>
    }
    return {
      provider: 'serply',
      hits: (data.results ?? []).map((r) => ({
        title: r.title ?? '',
        url: r.link ?? '',
        snippet: r.description ?? '',
      })),
    }
  }

  if (name === 'keenable' && (config.keenableApiKey || config.keenableAnonymous)) {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json',
      'X-Keenable-Title': 'coworker',
    }
    const url = config.keenableApiKey
      ? 'https://api.keenable.ai/v1/search'
      : 'https://api.keenable.ai/v1/search/public'
    if (config.keenableApiKey) headers['X-API-Key'] = config.keenableApiKey
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ query, max_results: maxResults, snippet_max_length: 300 }),
      signal,
    })
    if (!res.ok) throw new Error(`Keenable search failed (${res.status})`)
    const data = (await res.json()) as {
      results?: Array<{ title?: string; url?: string; snippet?: string; description?: string }>
    }
    return {
      provider: 'keenable',
      hits: (data.results ?? []).map((r) => ({
        title: r.title ?? '',
        url: r.url ?? '',
        snippet: r.snippet ?? r.description ?? '',
      })),
    }
  }

  if (name === 'ddgs') {
    const qs = new URLSearchParams({ q: query }).toString()
    const res = await fetchImpl(`https://html.duckduckgo.com/html/?${qs}`, {
      headers: {
        'user-agent': 'Coworker/0.4',
        accept: 'text/html',
      },
      signal,
    })
    if (!res.ok) throw new Error(`DDGS search failed (${res.status})`)
    const html = await res.text()
    const { document } = parseHTML(html)
    const anchors = Array.from(document.querySelectorAll('.result__a')) as Array<{
      getAttribute(name: string): string | null
      textContent: string | null
    }>
    const snippets = Array.from(document.querySelectorAll('.result__snippet')) as Array<{
      textContent: string | null
    }>
    const hits: SearchHit[] = []
    for (let i = 0; i < Math.min(anchors.length, maxResults); i += 1) {
      const a = anchors[i]
      const href = a?.getAttribute('href') ?? ''
      const title = a?.textContent?.trim() ?? ''
      const snippet = snippets[i]?.textContent?.trim() ?? ''
      if (title || href) {
        hits.push({ title, url: href, snippet })
      }
    }
    return { provider: 'ddgs', hits }
  }

  return null
}

export async function executeWebSearch(
  query: string,
  config: WebSearchProviderConfig,
  options: { maxResults?: number; signal?: AbortSignal; fetchImpl?: typeof fetch } = {},
): Promise<{ provider: string; hits: SearchHit[] }> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const maxResults = options.maxResults ?? 5
  const timeoutMs = Math.max(1, config.timeoutSeconds ?? 30) * 1000
  const timeout = AbortSignal.timeout(timeoutMs)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout

  const disabled = new Set((config.disabledProviders ?? []).map((p) => p.trim().toLowerCase()))
  const defaultOrder = [
    'bocha',
    'qianfan',
    'zhipu',
    'zhipu_prime',
    'deepseek',
    'linkai',
    'anysearch',
    'serply',
    'tavily',
    'searxng',
    'keenable',
  ]
  const candidates =
    config.strategy === 'fixed' && config.provider
      ? [config.provider.trim().toLowerCase()]
      : (config.providerOrder && config.providerOrder.length > 0
          ? config.providerOrder
          : defaultOrder
        )
          .map((p) => p.trim().toLowerCase())
          .filter((p) => !disabled.has(p))

  for (const candidate of candidates) {
    const result = await searchWithProvider(candidate, query, config, maxResults, signal, fetchImpl)
    if (result) return result
  }

  throw new Error(
    'Web search is not configured. Set at least one search backend (e.g. Tavily, SearXNG, Bocha, or Zhipu).',
  )
}

export function createWebTools(
  searchConfig: WebSearchProviderConfig | (() => WebSearchProviderConfig),
  fetchImpl: typeof fetch = globalThis.fetch,
): Tool[] {
  const resolveConfig = typeof searchConfig === 'function' ? searchConfig : () => searchConfig

  const fetchUrlTool: Tool = {
    definition: {
      name: 'fetch_url',
      description: 'Fetch a web page and extract its main content as clean Markdown.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string' },
          max_chars: { type: 'integer', default: 12000 },
        },
        required: ['url'],
      },
    },
    async execute(args, ctx) {
      const url = String(args['url'] ?? '').trim()
      const maxChars = typeof args['max_chars'] === 'number' ? args['max_chars'] : 12_000
      const timeout = AbortSignal.timeout(30_000)
      const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout
      const res = await fetchImpl(url, {
        headers: {
          'user-agent': 'Coworker/0.4',
          accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8',
        },
        signal,
      })
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`.trim())
      const contentType = res.headers.get('content-type') ?? ''
      const body = await res.text()
      const text = contentType.includes('html') ? extractReadableMarkdown(body, url).markdown : body
      return text.length > maxChars ? `${text.slice(0, maxChars)}\n\n[truncated]` : text
    },
  }

  const searchWebTool: Tool = {
    definition: {
      name: 'search_web',
      description: 'Search the web via configured search backend (Tavily, SearXNG, Bocha, Zhipu).',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          max_results: { type: 'integer', default: 5 },
        },
        required: ['query'],
      },
    },
    async execute(args, ctx) {
      const query = String(args['query'] ?? '').trim()
      const maxResults = typeof args['max_results'] === 'number' ? args['max_results'] : 5
      const { provider, hits } = await executeWebSearch(query, resolveConfig(), {
        maxResults,
        signal: ctx.signal,
        fetchImpl,
      })
      if (hits.length === 0) return `No results from ${provider}.`
      return hits.map((h, i) => `${i + 1}. ${h.title}\n   ${h.url}\n   ${h.snippet}`).join('\n\n')
    },
  }

  return [searchWebTool, fetchUrlTool]
}
