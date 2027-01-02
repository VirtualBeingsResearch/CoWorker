import { Readability } from '@mozilla/readability'
import { parseHTML } from 'linkedom'
import TurndownService from 'turndown'
import { currentLocale, withLocale } from '@coworker/i18n'
import { localizeWebSearchTool, trWebSearch as tr } from './i18n.js'
import {
  getLogger,
  type InboxWatcher,
  paginateText,
  type Tool,
  type ToolContext,
  type ToolExecuteOutput,
} from '@coworker/core'
import type { WebSearchProviderConfig } from './config.js'

export type { WebSearchProviderConfig } from './config.js'

const log = getLogger('plugin.tool-web-search')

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

/** The readable article as HTML, for callers that want the rich form. */
function extractReadableHtml(html: string, url: string): string {
  const { document } = parseHTML(html)
  try {
    Object.defineProperty(document, 'baseURI', { value: url, configurable: true })
  } catch {
    // ignore if non-configurable
  }
  const reader = new Readability(
    document as unknown as ConstructorParameters<typeof Readability>[0],
  )
  return reader.parse()?.content ?? document.body?.innerHTML ?? html
}

/** Strips Markdown syntax so only the words and paragraph breaks remain. */
function markdownToPlain(markdown: string): string {
  return markdown
    .replace(/```[^\n]*\n?/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '')
    .replace(/^\s*(?:>|-{3,}|\*{3,})\s*$/gm, '')
    .replace(/(\*\*|__|~~|`+)(.+?)\1/g, '$2')
    .replace(/(\*|_)(.+?)\1/g, '$2')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export interface SearchHit {
  title: string
  url: string
  snippet: string
  site_name?: string
  published?: string
  summary?: string
}

/**
 * A failed search or fetch. `retryable` marks failures that the next attempt or
 * another backend may overcome (timeouts, connection errors, rate limits, 5xx).
 */
export class WebSearchError extends Error {
  readonly retryable: boolean

  constructor(message: string, retryable = false) {
    super(message)
    this.name = 'WebSearchError'
    this.retryable = retryable
  }
}

/** How long a call waits inline before it keeps running in the background. */
const WEB_TOOL_INLINE_WAIT_MS = 1_000
const WEB_TOOL_MAX_ATTEMPTS = 3
const WEB_TOOL_RETRY_DELAYS_MS = [500, 1000]
const WEB_TOOL_MAX_RESULTS = 50
const DEFAULT_TIMEOUT_SECONDS = 30
const REQUEST_LABEL_LIMIT = 200
const WEB_ASYNC_SOURCE = 'web_async'

const PROVIDER_LABELS: Record<string, string> = {
  ddgs: 'DDGS',
  bocha: 'Bocha',
  zhipu: 'Zhipu',
  zhipu_prime: 'Zhipu Prime',
  deepseek: 'DeepSeek',
  qianfan: 'Qianfan',
  linkai: 'LinkAI',
  anysearch: 'AnySearch',
  serply: 'Serply',
  tavily: 'Tavily',
  searxng: 'SearXNG',
  keenable: 'Keenable',
}

/** Candidate order in auto mode; DDGS needs no key and therefore comes last. */
const DEFAULT_PROVIDER_ORDER = [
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
  'ddgs',
]

const FRESHNESS_DAYS: Record<string, number> = {
  oneDay: 1,
  oneWeek: 7,
  oneMonth: 30,
  oneYear: 365,
}
const NAMED_FRESHNESS = new Set(['noLimit', ...Object.keys(FRESHNESS_DAYS)])

function providerLabel(name: string): string {
  return PROVIDER_LABELS[name] ?? name
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function resolveSearchKey(explicit?: string, useLlmKey?: boolean, llmKey?: string): string {
  const trimmed = explicit?.trim() ?? ''
  if (trimmed) return trimmed
  if (useLlmKey) return llmKey?.trim() ?? ''
  return ''
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function normalizeCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.min(Math.trunc(value), WEB_TOOL_MAX_RESULTS)
    : 5
}

function normalizeFreshness(value: unknown): string {
  return typeof value === 'string' && value.trim() ? value.trim() : 'noLimit'
}

function localDateStamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** `oneWeek` -> the date N days ago; `2025-01-01..2025-03-01` -> both bounds. */
function freshnessRange(freshness: string): { after?: string; before?: string } {
  const days = FRESHNESS_DAYS[freshness]
  if (days !== undefined) {
    const start = new Date()
    start.setDate(start.getDate() - days)
    return { after: localDateStamp(start) }
  }
  const separator = freshness.indexOf('..')
  if (separator === -1) return {}
  const after = freshness.slice(0, separator).trim()
  const before = freshness.slice(separator + 2).trim()
  return after && before ? { after, before } : {}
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

/** Everything a backend request needs for one search. */
interface SearchContext {
  config: WebSearchProviderConfig
  count: number
  freshness: string
  summary: boolean
  fetchImpl: typeof fetch
  signal: AbortSignal
  timeoutSeconds: number
}

function malformed(name: string): WebSearchError {
  return new WebSearchError(
    tr('tool_result.web_search.malformed', { provider: providerLabel(name) }),
  )
}

/** Performs one HTTP request, turning transport failures into localized errors. */
async function request(
  ctx: SearchContext,
  name: string,
  url: string,
  init: RequestInit,
): Promise<Response> {
  try {
    return await ctx.fetchImpl(url, { ...init, signal: ctx.signal })
  } catch {
    const provider = providerLabel(name)
    if (
      ctx.signal.aborted &&
      (ctx.signal.reason as { name?: string } | undefined)?.name === 'TimeoutError'
    ) {
      throw new WebSearchError(
        tr('tool_result.web_search.timeout', { provider, seconds: ctx.timeoutSeconds }),
        true,
      )
    }
    // A connection problem is worth another attempt, unless the caller gave up.
    throw new WebSearchError(
      tr('tool_result.web_search.connect', { provider }),
      !ctx.signal.aborted,
    )
  }
}

/** Maps an HTTP status to the same localized errors Python's service reports. */
function raiseForStatus(name: string, res: Response): void {
  const provider = providerLabel(name)
  if (res.status === 401) {
    throw new WebSearchError(tr('tool_result.web_search.invalid_key', { provider }))
  }
  if (res.status === 403) {
    throw new WebSearchError(tr('tool_result.web_search.forbidden', { provider }))
  }
  if (res.status === 429) {
    throw new WebSearchError(tr('tool_result.web_search.rate_limit', { provider }), true)
  }
  if (res.status >= 500) {
    throw new WebSearchError(
      tr('tool_result.web_search.http', { provider, status: res.status }),
      true,
    )
  }
  if (res.status !== 200) {
    throw new WebSearchError(
      tr('tool_result.web_search.business', {
        provider,
        message: `${res.status}${res.statusText ? ` ${res.statusText}` : ''}`,
      }),
    )
  }
}

async function readJsonObject(name: string, res: Response): Promise<Record<string, unknown>> {
  let data: unknown
  try {
    data = await res.json()
  } catch {
    throw malformed(name)
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw malformed(name)
  return data as Record<string, unknown>
}

/** A hit without its optional fields, so simple backends keep a plain shape. */
function hit(
  title: string,
  url: string,
  snippet: string,
  extra: { site_name?: string; published?: string; summary?: string } = {},
): SearchHit {
  const out: SearchHit = { title, url, snippet }
  if (extra.site_name) out.site_name = extra.site_name
  if (extra.published) out.published = extra.published
  if (extra.summary && extra.summary !== snippet) out.summary = extra.summary
  return out
}

const BEARER_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json',
} as const

async function searchBocha(ctx: SearchContext, query: string): Promise<SearchHit[]> {
  const key = ctx.config.bochaApiKey ?? ''
  const res = await request(ctx, 'bocha', 'https://api.bochaai.com/v1/web-search', {
    method: 'POST',
    headers: { ...BEARER_HEADERS, authorization: `Bearer ${key}` },
    body: JSON.stringify({
      query,
      count: ctx.count,
      freshness: ctx.freshness,
      summary: ctx.summary,
    }),
  })
  if (res.status === 403) {
    throw new WebSearchError(tr('tool_result.web_search.bocha_balance'))
  }
  raiseForStatus('bocha', res)
  const data = await readJsonObject('bocha', res)
  const code = data['code']
  if (code !== undefined && code !== null && code !== 200) {
    throw new WebSearchError(
      tr('tool_result.web_search.business', {
        provider: providerLabel('bocha'),
        message: textOf(data['msg']) || 'unknown',
      }),
    )
  }
  const pages = (data['data'] as { webPages?: { value?: unknown } } | undefined)?.webPages?.value
  if (!Array.isArray(pages)) return []
  return pages
    .filter((page): page is Record<string, unknown> => Boolean(page && typeof page === 'object'))
    .map((page) =>
      hit(textOf(page['name']), textOf(page['url']), textOf(page['snippet']), {
        site_name: textOf(page['siteName']),
        published: textOf(page['datePublished']) || textOf(page['dateLastCrawled']),
        summary: textOf(page['summary']),
      }),
    )
}

function zhipuHits(items: unknown): SearchHit[] {
  if (!Array.isArray(items)) return []
  const hits: SearchHit[] = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    const candidate = hit(
      textOf(r['title']),
      textOf(r['link']) || textOf(r['url']),
      textOf(r['content']) || textOf(r['snippet']),
      {
        site_name: textOf(r['media']) || textOf(r['siteName']),
        published: textOf(r['publish_date']) || textOf(r['datePublished']),
      },
    )
    if (candidate.title || candidate.url || candidate.snippet) hits.push(candidate)
  }
  return hits
}

async function searchZhipu(ctx: SearchContext, query: string): Promise<SearchHit[]> {
  const key = resolveSearchKey(
    ctx.config.zhipuApiKey,
    ctx.config.zhipuUseLlmKey,
    ctx.config.llmZhipuApiKey,
  )
  const base = (ctx.config.zhipuApiBase?.trim() || 'https://open.bigmodel.cn/api/paas/v4').replace(
    /\/+$/,
    '',
  )
  const payload: Record<string, unknown> = {
    search_query: query.slice(0, 70),
    search_engine: ctx.config.zhipuSearchEngine || 'search_pro',
    search_intent: false,
    count: ctx.count,
    search_recency_filter: NAMED_FRESHNESS.has(ctx.freshness) ? ctx.freshness : 'noLimit',
  }
  if (ctx.config.zhipuContentSize?.trim()) {
    payload['content_size'] = ctx.config.zhipuContentSize.trim()
  }
  const res = await request(ctx, 'zhipu', `${base}/web_search`, {
    method: 'POST',
    headers: { ...BEARER_HEADERS, authorization: `Bearer ${key}` },
    body: JSON.stringify(payload),
  })
  raiseForStatus('zhipu', res)
  const data = await readJsonObject('zhipu', res)
  const error = data['error']
  if (error && typeof error === 'object' && !Array.isArray(error)) {
    const rec = error as Record<string, unknown>
    throw new WebSearchError(
      tr('tool_result.web_search.business', {
        provider: providerLabel('zhipu'),
        message: textOf(rec['message']) || textOf(rec['code']) || 'unknown',
      }),
    )
  }
  let items: unknown = data['search_result']
  if (!Array.isArray(items)) {
    items = (data['data'] as { search_result?: unknown } | undefined)?.search_result
  }
  return zhipuHits(items)
}

async function searchZhipuPrime(ctx: SearchContext, query: string): Promise<SearchHit[]> {
  const key = resolveSearchKey(
    ctx.config.zhipuPrimeApiKey,
    ctx.config.zhipuPrimeUseLlmKey,
    ctx.config.llmZhipuApiKey,
  )
  const endpoint =
    ctx.config.zhipuPrimeApiBase?.trim() || 'https://open.bigmodel.cn/api/mcp/web_search_prime/mcp'
  const mcpHeaders = (sessionId: string): Record<string, string> => ({
    authorization: `Bearer ${key}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
  })
  const post = (body: Record<string, unknown>, sessionId = '') =>
    request(ctx, 'zhipu_prime', endpoint, {
      method: 'POST',
      headers: mcpHeaders(sessionId),
      body: JSON.stringify(body),
    })

  const initRes = await post({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'coworker', version: '1.0' },
    },
  })
  raiseForStatus('zhipu_prime', initRes)
  const sessionId = initRes.headers.get('mcp-session-id')?.trim() || ''

  const notifRes = await post(
    { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
    sessionId,
  )
  if (![200, 202, 204].includes(notifRes.status)) {
    raiseForStatus('zhipu_prime', notifRes)
  }
  const nextSessionId = notifRes.headers.get('mcp-session-id')?.trim() || sessionId

  const args: Record<string, unknown> = {
    search_query: query.slice(0, 70),
    search_recency_filter: NAMED_FRESHNESS.has(ctx.freshness) ? ctx.freshness : 'noLimit',
  }
  if (ctx.config.zhipuPrimeContentSize?.trim())
    args['content_size'] = ctx.config.zhipuPrimeContentSize.trim()
  if (ctx.config.zhipuPrimeLocation?.trim()) args['location'] = ctx.config.zhipuPrimeLocation.trim()

  const callRes = await post(
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'webSearchPrime', arguments: args },
    },
    nextSessionId,
  )
  raiseForStatus('zhipu_prime', callRes)
  const rawText = await callRes.text()
  const msg = parseMcpResponseText(rawText, callRes.headers.get('content-type') ?? '')
  const result = msg ? (msg['result'] ?? msg) : null
  if (
    result &&
    typeof result === 'object' &&
    !Array.isArray(result) &&
    (result as Record<string, unknown>)['isError'] === true
  ) {
    const content = (result as Record<string, unknown>)['content']
    const detail = Array.isArray(content)
      ? textOf((content[0] as Record<string, unknown> | undefined)?.['text']) || 'unknown'
      : 'unknown'
    throw new WebSearchError(
      tr('tool_result.web_search.business', {
        provider: providerLabel('zhipu_prime'),
        message: detail,
      }),
    )
  }
  return extractPrimeHits(result).slice(0, ctx.count)
}

async function searchDeepseek(ctx: SearchContext, query: string): Promise<SearchHit[]> {
  const key = resolveSearchKey(
    ctx.config.deepseekApiKey,
    ctx.config.deepseekUseLlmKey,
    ctx.config.llmDeepseekApiKey,
  )
  const base = (ctx.config.deepseekApiBase?.trim() || 'https://api.deepseek.com').replace(
    /\/+$/,
    '',
  )
  // Keep the official 128-character query limit while attaching date operators.
  const range = freshnessRange(ctx.freshness)
  const suffix =
    range.after && range.before
      ? ` after:${range.after} before:${range.before}`
      : range.after
        ? ` after:${range.after}`
        : ''
  let text = query.trim()
  if (suffix && text.length + suffix.length > 128) {
    text = text.slice(0, 128 - suffix.length).trimEnd()
  }
  const finalQuery = `${text}${suffix}`.slice(0, 128)
  const res = await request(ctx, 'deepseek', `${base}/v1/tools/search`, {
    method: 'POST',
    headers: { ...BEARER_HEADERS, authorization: `Bearer ${key}` },
    body: JSON.stringify({ query: finalQuery, count: ctx.count, need_content: ctx.summary }),
  })
  if (res.status === 402) {
    throw new WebSearchError(
      tr('tool_result.web_search.quota', { provider: providerLabel('deepseek') }),
    )
  }
  if (res.status === 408) {
    throw new WebSearchError(
      tr('tool_result.web_search.timeout', {
        provider: providerLabel('deepseek'),
        seconds: ctx.timeoutSeconds,
      }),
      true,
    )
  }
  raiseForStatus('deepseek', res)
  const data = await readJsonObject('deepseek', res)
  const items = data['results']
  if (!Array.isArray(items)) return []
  const hits: SearchHit[] = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    const page = textOf(r['content'])
    hits.push(
      hit(textOf(r['title']), textOf(r['url']), textOf(r['snippet']), {
        site_name: textOf(r['site_name']),
        published: textOf(r['date']),
        summary: ctx.summary && page ? page : textOf(r['summary']),
      }),
    )
  }
  return hits
}

async function searchQianfan(ctx: SearchContext, query: string): Promise<SearchHit[]> {
  const base = (ctx.config.qianfanApiBase?.trim() || 'https://qianfan.baidubce.com/v2').replace(
    /\/+$/,
    '',
  )
  const payload: Record<string, unknown> = {
    messages: [{ role: 'user', content: query }],
    search_source: 'baidu_search_v2',
    resource_type_filter: [{ type: 'web', top_k: ctx.count }],
  }
  const days = FRESHNESS_DAYS[ctx.freshness]
  if (days !== undefined) {
    const start = new Date()
    start.setDate(start.getDate() - days)
    const end = new Date()
    end.setDate(end.getDate() + 1)
    payload['search_filter'] = {
      range: { page_time: { gte: localDateStamp(start), lt: localDateStamp(end) } },
    }
  }
  const res = await request(ctx, 'qianfan', `${base}/ai_search/web_search`, {
    method: 'POST',
    headers: {
      ...BEARER_HEADERS,
      authorization: `Bearer ${ctx.config.qianfanApiKey ?? ''}`,
      'X-Appbuilder-From': 'coworker',
    },
    body: JSON.stringify(payload),
  })
  raiseForStatus('qianfan', res)
  const data = await readJsonObject('qianfan', res)
  const references = data['references']
  if (!Array.isArray(references)) return []
  return references
    .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
    .map((r) => hit(textOf(r['title']), textOf(r['url']), textOf(r['content']).slice(0, 200)))
}

async function searchLinkai(ctx: SearchContext, query: string): Promise<SearchHit[]> {
  const base = (ctx.config.linkaiApiBase?.trim() || 'https://api.link-ai.tech').replace(/\/+$/, '')
  const res = await request(ctx, 'linkai', `${base}/v1/plugin/execute`, {
    method: 'POST',
    headers: { ...BEARER_HEADERS, authorization: `Bearer ${ctx.config.linkaiApiKey ?? ''}` },
    body: JSON.stringify({
      code: 'web-search',
      args: { query, count: ctx.count, freshness: ctx.freshness },
    }),
  })
  raiseForStatus('linkai', res)
  const data = await readJsonObject('linkai', res)
  if (data['success'] === false) {
    throw new WebSearchError(
      tr('tool_result.web_search.business', {
        provider: providerLabel('linkai'),
        message: textOf(data['message']) || 'unknown',
      }),
    )
  }
  let payload: unknown = data['data']
  if (typeof payload === 'string') {
    const raw = payload
    try {
      payload = JSON.parse(raw)
    } catch {
      return [{ title: '', url: '', snippet: raw }]
    }
  }
  const pages =
    payload && typeof payload === 'object'
      ? (payload as { webPages?: { value?: unknown } }).webPages?.value
      : undefined
  if (!Array.isArray(pages)) {
    return typeof payload === 'string' && payload.trim()
      ? [{ title: '', url: '', snippet: payload }]
      : []
  }
  return pages
    .filter((page): page is Record<string, unknown> => Boolean(page && typeof page === 'object'))
    .map((page) =>
      hit(textOf(page['name']), textOf(page['url']), textOf(page['snippet']), {
        site_name: textOf(page['siteName']),
        published: textOf(page['datePublished']) || textOf(page['dateLastCrawled']),
        summary: textOf(page['summary']),
      }),
    )
}

async function searchAnysearch(ctx: SearchContext, query: string): Promise<SearchHit[]> {
  const config = ctx.config
  if (ctx.freshness !== 'noLimit') {
    log.warn(`anysearch ignores freshness='${ctx.freshness}'`)
  }
  if (ctx.summary) {
    log.warn('anysearch ignores summary')
  }
  const headers: Record<string, string> = { ...BEARER_HEADERS }
  if (config.anysearchApiKey) headers['authorization'] = `Bearer ${config.anysearchApiKey}`
  const payload: Record<string, unknown> = {
    query,
    max_results: Math.max(1, Math.min(ctx.count, 10)),
    format: 'json',
  }
  if (config.anysearchZone?.trim()) payload['zone'] = config.anysearchZone.trim()
  if (config.anysearchLanguage?.trim()) payload['language'] = config.anysearchLanguage.trim()
  const res = await request(ctx, 'anysearch', 'https://api.anysearch.com/v1/search', {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  })
  const provider = providerLabel('anysearch')
  // AnySearch distinguishes anonymous use from use with a key in its answers.
  if (res.status === 401) {
    throw new WebSearchError(
      config.anysearchApiKey
        ? tr('tool_result.web_search.invalid_key', { provider })
        : tr('tool_result.web_search.anysearch_anonymous_auth'),
    )
  }
  if (res.status === 402) {
    throw new WebSearchError(
      config.anysearchApiKey
        ? tr('tool_result.web_search.quota', { provider })
        : tr('tool_result.web_search.anysearch_anonymous_quota'),
    )
  }
  if (res.status === 429) {
    throw new WebSearchError(tr('tool_result.web_search.rate_limit', { provider }), true)
  }
  raiseForStatus('anysearch', res)
  const data = await readJsonObject('anysearch', res)
  const code = data['code']
  if (typeof code !== 'number' || typeof code === 'boolean') throw malformed('anysearch')
  if (code !== 0) {
    throw new WebSearchError(
      tr('tool_result.web_search.business', {
        provider,
        message: textOf(data['message']) || 'unknown',
      }),
    )
  }
  const results = (data['data'] as { results?: unknown } | undefined)?.results
  if (!Array.isArray(results)) return []
  return results
    .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
    .filter((r) => Boolean(r['url']))
    .map((r) =>
      hit(
        textOf(r['title']),
        textOf(r['url']),
        textOf(r['snippet']) || textOf(r['content']).slice(0, 200),
      ),
    )
}

async function searchSerply(ctx: SearchContext, query: string): Promise<SearchHit[]> {
  const qs = new URLSearchParams({ q: query, num: String(ctx.count) }).toString()
  const res = await request(ctx, 'serply', `https://api.serply.io/v1/search/${qs}`, {
    headers: {
      'X-Api-Key': ctx.config.serplyApiKey ?? '',
      accept: 'application/json',
      'user-agent': 'Coworker',
    },
  })
  raiseForStatus('serply', res)
  const data = await readJsonObject('serply', res)
  const results = data['results']
  if (!Array.isArray(results)) return []
  return results
    .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
    .map((r) => hit(textOf(r['title']), textOf(r['link']), textOf(r['description'])))
}

async function searchTavily(ctx: SearchContext, query: string): Promise<SearchHit[]> {
  const res = await request(ctx, 'tavily', 'https://api.tavily.com/search', {
    method: 'POST',
    headers: { ...BEARER_HEADERS },
    body: JSON.stringify({
      api_key: ctx.config.tavilyApiKey,
      query,
      max_results: Math.max(1, Math.min(ctx.count, 20)),
      search_depth: ctx.config.tavilySearchDepth?.trim() || 'basic',
      include_answer: false,
    }),
  })
  raiseForStatus('tavily', res)
  const data = await readJsonObject('tavily', res)
  const results = data['results']
  if (!Array.isArray(results)) return []
  return results
    .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
    .map((r) =>
      hit(textOf(r['title']), textOf(r['url']), textOf(r['content']) || textOf(r['snippet'])),
    )
}

async function searchSearxng(ctx: SearchContext, query: string): Promise<SearchHit[]> {
  const base = (ctx.config.searxngBaseUrl ?? '').replace(/\/+$/, '')
  const params = new URLSearchParams({ q: query, format: 'json', pageno: '1' })
  if (ctx.config.searxngLanguage?.trim()) params.set('language', ctx.config.searxngLanguage.trim())
  if (ctx.config.searxngCategories?.trim())
    params.set('categories', ctx.config.searxngCategories.trim())
  const res = await request(ctx, 'searxng', `${base}/search?${params.toString()}`, {
    headers: { accept: 'application/json', 'user-agent': 'Coworker' },
  })
  if (res.status === 401) {
    throw new WebSearchError(tr('tool_result.web_search.searxng_auth'))
  }
  if (res.status === 403) {
    throw new WebSearchError(tr('tool_result.web_search.searxng_forbidden'))
  }
  raiseForStatus('searxng', res)
  const data = await readJsonObject('searxng', res)
  const results = data['results']
  if (!Array.isArray(results)) return []
  return results
    .slice(0, ctx.count)
    .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
    .map((r) =>
      hit(textOf(r['title']), textOf(r['url']), textOf(r['content']) || textOf(r['snippet']), {
        site_name: textOf(r['engine']) || textOf(r['source']),
      }),
    )
}

async function searchKeenable(ctx: SearchContext, query: string): Promise<SearchHit[]> {
  const config = ctx.config
  const headers: Record<string, string> = {
    ...BEARER_HEADERS,
    'X-Keenable-Title': 'coworker',
  }
  const url = config.keenableApiKey
    ? 'https://api.keenable.ai/v1/search'
    : 'https://api.keenable.ai/v1/search/public'
  if (config.keenableApiKey) headers['X-API-Key'] = config.keenableApiKey
  const range = freshnessRange(ctx.freshness)
  const res = await request(ctx, 'keenable', url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      query,
      max_results: ctx.count,
      snippet_max_length: ctx.summary ? 1000 : 300,
      ...(range.after ? { published_after: range.after } : {}),
      ...(range.before ? { published_before: range.before } : {}),
    }),
  })
  if (res.status === 429 && !config.keenableApiKey) {
    throw new WebSearchError(tr('tool_result.web_search.keenable_rate_limit'))
  }
  raiseForStatus('keenable', res)
  const data = await readJsonObject('keenable', res)
  const results = data['results']
  if (!Array.isArray(results)) return []
  return results
    .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
    .map((r) =>
      hit(textOf(r['title']), textOf(r['url']), textOf(r['snippet']) || textOf(r['description']), {
        published: textOf(r['published_at']),
      }),
    )
}

/** DDGS needs no key: the HTML endpoint of DuckDuckGo is parsed directly. */
async function searchDdgs(ctx: SearchContext, query: string): Promise<SearchHit[]> {
  const qs = new URLSearchParams({ q: query }).toString()
  const res = await request(ctx, 'ddgs', `https://html.duckduckgo.com/html/?${qs}`, {
    headers: { 'user-agent': 'Coworker/0.4', accept: 'text/html' },
  })
  raiseForStatus('ddgs', res)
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
  for (let i = 0; i < Math.min(anchors.length, ctx.count); i += 1) {
    const a = anchors[i]
    const href = a?.getAttribute('href') ?? ''
    const title = a?.textContent?.trim() ?? ''
    const snippet = snippets[i]?.textContent?.trim() ?? ''
    if (title || href) {
      hits.push({ title, url: href, snippet })
    }
  }
  return hits
}

const SEARCH_BACKENDS: Record<string, (ctx: SearchContext, query: string) => Promise<SearchHit[]>> =
  {
    bocha: searchBocha,
    qianfan: searchQianfan,
    zhipu: searchZhipu,
    zhipu_prime: searchZhipuPrime,
    deepseek: searchDeepseek,
    linkai: searchLinkai,
    anysearch: searchAnysearch,
    serply: searchSerply,
    tavily: searchTavily,
    searxng: searchSearxng,
    keenable: searchKeenable,
    ddgs: searchDdgs,
  }

async function searchWithProvider(
  name: string,
  ctx: SearchContext,
  query: string,
): Promise<SearchHit[] | null> {
  const backend = SEARCH_BACKENDS[name]
  if (!backend) {
    throw new WebSearchError(tr('tool_result.web_search.unknown', { provider: name }))
  }
  return backend(ctx, query)
}

/** Whether the backend has what it needs to answer (a key, a URL, or nothing). */
function isConfigured(config: WebSearchProviderConfig, name: string): boolean {
  switch (name) {
    case 'ddgs':
      return true
    case 'bocha':
      return Boolean(config.bochaApiKey)
    case 'zhipu':
      return Boolean(
        resolveSearchKey(config.zhipuApiKey, config.zhipuUseLlmKey, config.llmZhipuApiKey),
      )
    case 'zhipu_prime':
      return Boolean(
        resolveSearchKey(
          config.zhipuPrimeApiKey,
          config.zhipuPrimeUseLlmKey,
          config.llmZhipuApiKey,
        ),
      )
    case 'deepseek':
      return Boolean(
        resolveSearchKey(config.deepseekApiKey, config.deepseekUseLlmKey, config.llmDeepseekApiKey),
      )
    case 'qianfan':
      return Boolean(config.qianfanApiKey)
    case 'linkai':
      return Boolean(config.linkaiApiKey)
    case 'anysearch':
      return Boolean(config.anysearchApiKey || config.anysearchAnonymous)
    case 'serply':
      return Boolean(config.serplyApiKey)
    case 'tavily':
      return Boolean(config.tavilyApiKey)
    case 'searxng':
      return Boolean(config.searxngBaseUrl)
    case 'keenable':
      return Boolean(config.keenableApiKey || config.keenableAnonymous)
    default:
      return false
  }
}

/** Configured backends in the order they should be tried. */
export function configuredProviders(config: WebSearchProviderConfig): string[] {
  const disabled = new Set((config.disabledProviders ?? []).map((p) => p.trim().toLowerCase()))
  const order =
    config.providerOrder && config.providerOrder.length > 0
      ? config.providerOrder
      : DEFAULT_PROVIDER_ORDER
  return order
    .map((p) => p.trim().toLowerCase())
    .filter((p) => !disabled.has(p) && isConfigured(config, p))
}

/**
 * Backends a model may name explicitly: only in auto mode and only when there
 * is a real choice (Python's `provider_choices`).
 */
export function providerChoices(
  config: WebSearchProviderConfig | null | undefined,
): string[] | null {
  if (!config || (config.strategy ?? 'auto') !== 'auto') return null
  const available = configuredProviders(config)
  return available.length >= 2 ? available : null
}

/** Why the first candidate of a search was chosen (Python's `resolve_provider`). */
type SearchReason = 'caller-requested' | 'fixed-strategy' | 'auto-fallback'

/**
 * Picks the backend for one search and the ones to fall back to. `reason`
 * says how the first of them was chosen.
 */
function resolveCandidates(
  config: WebSearchProviderConfig,
  requested?: string,
): { candidates: string[]; reason: SearchReason } {
  const available = configuredProviders(config)
  if ((config.strategy ?? 'auto') === 'fixed' && config.provider) {
    const pinned = config.provider.trim().toLowerCase()
    // A fixed strategy pins the administrator-selected backend; caller-supplied
    // `provider` hints do not override it. If the pinned backend is not
    // configured, fall back to the remaining configured backends.
    if (available.includes(pinned)) return { candidates: [pinned], reason: 'fixed-strategy' }
    log.warn(`search_web pinned provider ${config.provider} is unavailable; falling back`)
  } else if (requested) {
    const name = requested.trim().toLowerCase()
    if (available.includes(name)) return { candidates: [name], reason: 'caller-requested' }
    log.warn(`search_web requested provider ${requested} is unavailable`)
  }
  if (available.length === 0) {
    throw new WebSearchError(tr('tool_result.web_search.none_available'))
  }
  return { candidates: available, reason: 'auto-fallback' }
}

export interface WebSearchOptions {
  maxResults?: number
  /** `noLimit`, `oneDay`, `oneWeek`, `oneMonth`, `oneYear` or `2025-01-01..2025-02-01`. */
  freshness?: string
  /** Asks backends that support it for longer result summaries. */
  summary?: boolean
  /** Names one configured backend instead of letting the strategy decide. */
  provider?: string
  signal?: AbortSignal
  fetchImpl?: typeof fetch
}

/**
 * Runs one search. In auto mode the configured backends are tried in order:
 * one that fails or answers nothing gives way to the next, so a single broken
 * backend does not sink the search.
 */
export async function executeWebSearch(
  query: string,
  config: WebSearchProviderConfig,
  options: WebSearchOptions = {},
): Promise<{ provider: string; hits: SearchHit[] }> {
  const text = query.trim()
  if (!text) throw new WebSearchError(tr('tool_result.web_search.query_required'))
  const { candidates, reason } = resolveCandidates(config, options.provider)
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutSeconds = Math.max(1, config.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS)
  const timeout = AbortSignal.timeout(timeoutSeconds * 1000)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  const count = normalizeCount(options.maxResults)
  const freshness = normalizeFreshness(options.freshness)
  // The query reaches the log only as the short preview Python wrote.
  const preview = text.length <= 60 ? text : `${text.slice(0, 57)}...`
  log.info(
    `search_web provider=${candidates[0]} reason=${reason} query='${preview}' count=${count} freshness=${freshness}`,
  )
  const ctx: SearchContext = {
    config,
    count,
    freshness,
    summary: options.summary === true,
    fetchImpl,
    signal,
    timeoutSeconds,
  }

  let lastError: unknown = null
  let lastEmpty: string | null = null
  for (const candidate of candidates) {
    try {
      const hits = await searchWithProvider(candidate, ctx, text)
      if (hits && hits.length > 0) return { provider: candidate, hits }
      lastEmpty = candidate
    } catch (err) {
      lastError = err
    }
  }
  // Every backend failed: report why. One that merely found nothing is a normal empty result.
  if (lastError && lastEmpty === null) throw lastError
  return { provider: lastEmpty ?? candidates[0] ?? '', hits: [] }
}

/** Renders hits the way Python's `format_hits` does. */
export function formatHits(provider: string, hits: SearchHit[]): string {
  if (hits.length === 0) return tr('tool_result.web_search.empty')
  const blocks = [tr('tool_result.web_search.header', { provider: providerLabel(provider) })]
  hits.forEach((searchHit, index) => {
    const lines = [`[${index + 1}] ${searchHit.title}`.trimEnd()]
    if (searchHit.url) lines.push(searchHit.url)
    if (searchHit.snippet) lines.push(searchHit.snippet)
    const meta = [searchHit.site_name, searchHit.published].filter(Boolean).join(' · ')
    if (meta) lines.push(meta)
    if (searchHit.summary && searchHit.summary !== searchHit.snippet) lines.push(searchHit.summary)
    blocks.push(lines.join('\n'))
  })
  return blocks.join('\n\n')
}

interface WebResult {
  content: string
  isError?: boolean
}

function requestLabel(value: string): string {
  const text = value.split(/\s+/).join(' ')
  return text.length <= REQUEST_LABEL_LIMIT ? text : `${text.slice(0, REQUEST_LABEL_LIMIT)}...`
}

export interface WebToolsOptions {
  /** Where a slow search or fetch reports its result as a `web_async` event. */
  inbox?: InboxWatcher | null
  /** How long a call waits inline before it keeps running in the background. */
  inlineWaitMs?: number
  retryDelaysMs?: number[]
  maxAttempts?: number
  /** Aborted when the owning scope closes or the web-search plugin unloads. */
  signal?: AbortSignal
}

/**
 * `search_web` and `fetch_url` aligned with Python's `tools/web_tools.py`.
 *
 * A call that does not return within the inline wait keeps running in the
 * background and its result is delivered to the inbox as a `web_async` event;
 * without an inbox, for a caller other than the main loop (a bubble, which
 * has no inbox of its own), or when the caller asks for an inline result (a
 * `tool_script` run), the call simply blocks until it finishes. Failures
 * that may be transient are retried with a short backoff and reported through
 * the localized `tool_result.web_search.*` texts.
 */
export function createWebTools(
  searchConfig: WebSearchProviderConfig | (() => WebSearchProviderConfig),
  fetchImpl: typeof fetch = globalThis.fetch,
  options: WebToolsOptions = {},
): Tool[] {
  const resolveConfig = typeof searchConfig === 'function' ? searchConfig : () => searchConfig
  const inbox = options.inbox ?? null
  const inlineWaitMs = options.inlineWaitMs ?? WEB_TOOL_INLINE_WAIT_MS
  const retryDelays = options.retryDelaysMs ?? WEB_TOOL_RETRY_DELAYS_MS
  const maxAttempts = Math.max(1, options.maxAttempts ?? WEB_TOOL_MAX_ATTEMPTS)
  const scopeSignal = options.signal

  const effectiveSignal = (callSignal?: AbortSignal): AbortSignal | undefined => {
    if (scopeSignal && callSignal) return AbortSignal.any([scopeSignal, callSignal])
    return scopeSignal ?? callSignal
  }

  /** Runs the action, retrying failures that another attempt may overcome. */
  const executeWithRetries = async (
    action: (signal?: AbortSignal) => Promise<WebResult>,
    toolName: string,
    signal?: AbortSignal,
  ): Promise<WebResult> => {
    let lastError: unknown = null
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (signal?.aborted) {
        lastError = new Error('Web action aborted')
        break
      }
      try {
        return await action(signal)
      } catch (err) {
        lastError = err
        if (signal?.aborted) break
        // Unexpected errors are retried too; only a backend that refused is final.
        const retryable = !(err instanceof WebSearchError) || err.retryable
        if (!retryable || attempt === maxAttempts - 1) break
        await sleep(retryDelays[Math.min(attempt, retryDelays.length - 1)] ?? 0, signal)
      }
    }
    return {
      content:
        lastError instanceof WebSearchError
          ? lastError.message
          : tr('tool_result.web_search.failed', {
              tool: toolName,
              attempts: maxAttempts,
              error: errorText(lastError),
            }),
      isError: true,
    }
  }

  /** Returns the result inline when it is ready, or hands it to the inbox. */
  const runWebAction = async (
    action: (signal?: AbortSignal) => Promise<WebResult>,
    toolName: string,
    request: string,
    ctx: ToolContext,
  ): Promise<ToolExecuteOutput> => {
    const signal = effectiveSignal(ctx.signal)
    // Only the main loop receives background results: a bubble has no inbox of
    // its own, so there the call waits for the result, as it does without any.
    if (!inbox || ctx.owner !== undefined || ctx.inline) {
      const result = await executeWithRetries(action, toolName, signal)
      return result.isError ? { content: result.content, is_error: true } : result.content
    }

    // executeWithRetries never rejects: failures come back as error results.
    const pending = executeWithRetries(action, toolName, signal)
    const settled = await Promise.race([pending, sleep(inlineWaitMs, signal).then(() => null)])
    if (settled === null) {
      if (signal?.aborted) {
        return {
          content: tr('tool_result.web_search.failed', {
            tool: toolName,
            attempts: 1,
            error: 'aborted',
          }),
          is_error: true,
        }
      }
      // Compose the asynchronous message in the locale of the call that started it.
      const locale = currentLocale()
      void pending.then((result) => {
        if (signal?.aborted) return
        withLocale(locale, () => {
          inbox.push({
            participant_id: toolName,
            content: result.isError
              ? tr('tool_result.web_async.failed', {
                  tool: toolName,
                  request,
                  error: result.content,
                })
              : tr('tool_result.web_async.completed', {
                  tool: toolName,
                  request,
                  content: result.content,
                }),
            source: WEB_ASYNC_SOURCE,
          })
        })
      })
      return tr('tool_result.web_async.pending', {
        tool: toolName,
        seconds: String(Number(inlineWaitMs / 1000).toFixed(1)).replace(/\.0$/, ''),
        request,
      })
    }
    return settled.isError ? { content: settled.content, is_error: true } : settled.content
  }

  const fetchUrlTool: Tool = {
    concurrencySafe: true,
    definition: {
      name: 'fetch_url',
      activityKind: 'explore',
      description: 'Fetch a web page and extract its main content as clean Markdown.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string' },
          fmt: {
            type: 'string',
            enum: ['text_markdown', 'text_plain', 'text_rich', 'text'],
            default: 'text_markdown',
          },
          offset: { type: 'integer', default: 0 },
          limit: { type: 'integer' },
        },
        required: ['url'],
      },
    },
    async execute(args, ctx) {
      const rawUrl = String(args['url'] ?? '').trim()
      if (!rawUrl) return { content: tr('tool_result.web_search.url_required'), is_error: true }
      let target: URL
      try {
        target = new URL(rawUrl)
      } catch {
        return {
          content: tr('tool_result.web_search.url_invalid', { url: rawUrl }),
          is_error: true,
        }
      }
      if (target.protocol !== 'http:' && target.protocol !== 'https:') {
        return {
          content: tr('tool_result.web_search.url_invalid', { url: rawUrl }),
          is_error: true,
        }
      }
      const requestedFmt = String(args['fmt'] ?? 'text_markdown')
      const fmt = ['text_markdown', 'text_plain', 'text_rich', 'text'].includes(requestedFmt)
        ? requestedFmt
        : 'text_markdown'
      const rawLimit = intArg(args['limit']) ?? intArg(args['max_chars'])
      const offset = Math.max(0, intArg(args['offset']) ?? 0)

      return runWebAction(
        async (actionSignal) => {
          const timeout = AbortSignal.timeout(30_000)
          const signal = actionSignal ? AbortSignal.any([actionSignal, timeout]) : timeout
          let res: Response
          try {
            res = await fetchImpl(rawUrl, {
              headers: {
                'user-agent': 'Coworker/0.4',
                accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8',
              },
              signal,
            })
          } catch {
            throw new WebSearchError(
              tr('tool_result.web_search.connect', { provider: target.host }),
              !actionSignal?.aborted,
            )
          }
          if (!res.ok) {
            throw new WebSearchError(
              tr('tool_result.web_search.http', { provider: target.host, status: res.status }),
              res.status >= 500,
            )
          }
          const contentType = res.headers.get('content-type') ?? ''
          const body = await res.text()
          let content: string
          if (!contentType.includes('html')) {
            content = body
          } else if (fmt === 'text') {
            content = body
          } else if (fmt === 'text_rich') {
            content = extractReadableHtml(body, rawUrl)
          } else {
            const { markdown } = extractReadableMarkdown(body, rawUrl)
            content = fmt === 'text_plain' ? markdownToPlain(markdown) : markdown
          }
          if (!content.trim()) {
            // Nothing to retry: the page simply has no extractable text.
            return { content: tr('tool_result.web_search.fetch_empty'), isError: true }
          }
          return { content: paginateText(content, offset, rawLimit ?? undefined) }
        },
        'fetch_url',
        requestLabel(`url=${rawUrl}`),
        ctx,
      )
    },
  }

  const searchWebTool: Tool = {
    concurrencySafe: true,
    runtimeState: () => {
      const cfg = resolveConfig()
      const strategy = cfg.strategy ?? 'auto'
      const available = configuredProviders(cfg)
      const providersText =
        available.length > 0 ? available.join(', ') : tr('tool_state.web_search.none')
      if (strategy === 'fixed') {
        const pinned = cfg.provider?.trim().toLowerCase() || ''
        const active = pinned && available.includes(pinned) ? pinned : (available[0] ?? '')
        return tr('tool_state.web_search.fixed', {
          provider: active || tr('tool_state.web_search.none'),
          providers: providersText,
        })
      }
      return tr('tool_state.web_search.auto', { providers: providersText })
    },
    // Static schema: live strategy & available providers are surfaced via `runtimeState`
    // (`[TOOL_STATE]` at epoch lock + `[Capability Update]` mid-epoch) so hot config
    // updates never invalidate the frozen tool prefix.
    definition: {
      name: 'search_web',
      activityKind: 'explore',
      description: 'Search the web via configured search backend (Tavily, SearXNG, Bocha, Zhipu).',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          max_results: { type: 'integer', default: 5 },
          freshness: { type: 'string', default: 'noLimit' },
          summary: { type: 'boolean', default: false },
          provider: { type: 'string' },
        },
        required: ['query'],
      },
    },
    async execute(args, ctx) {
      const query = String(args['query'] ?? '').trim()
      if (!query) return { content: tr('tool_result.web_search.query_required'), is_error: true }
      const maxResults = normalizeCount(args['max_results'])
      const freshness = normalizeFreshness(args['freshness'])
      const summary = args['summary'] === true
      const provider =
        typeof args['provider'] === 'string' && args['provider'].trim()
          ? args['provider'].trim()
          : undefined

      return runWebAction(
        async (actionSignal) => {
          const { provider: used, hits } = await executeWebSearch(query, resolveConfig(), {
            maxResults,
            freshness,
            summary,
            provider,
            signal: actionSignal,
            fetchImpl,
          })
          return { content: formatHits(used, hits) }
        },
        'search_web',
        requestLabel(`query=${query}`),
        ctx,
      )
    },
  }

  return [localizeWebSearchTool(searchWebTool), localizeWebSearchTool(fetchUrlTool)]
}

function intArg(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return Math.trunc(parsed)
  }
  return undefined
}
