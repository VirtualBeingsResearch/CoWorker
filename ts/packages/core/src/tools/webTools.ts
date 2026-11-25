import { Readability } from '@mozilla/readability'
import { parseHTML } from 'linkedom'
import TurndownService from 'turndown'
import type { Tool } from './registry.js'

const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' })

/**
 * Extracts main article content from HTML using Mozilla Readability + linkedom
 * and converts it to clean Markdown via Turndown.
 */
export function extractReadableMarkdown(html: string, url = 'https://example.com'): {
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
  tavilyApiKey?: string
  searxngBaseUrl?: string
  bochaApiKey?: string
  zhipuApiKey?: string
}

export interface SearchHit {
  title: string
  url: string
  snippet: string
}

export async function executeWebSearch(
  query: string,
  config: WebSearchProviderConfig,
  options: { maxResults?: number; signal?: AbortSignal; fetchImpl?: typeof fetch } = {},
): Promise<{ provider: string; hits: SearchHit[] }> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const maxResults = options.maxResults ?? 5
  const timeout = AbortSignal.timeout(20_000)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout

  if (config.tavilyApiKey) {
    const res = await fetchImpl('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        api_key: config.tavilyApiKey,
        query,
        max_results: maxResults,
      }),
      signal,
    })
    if (!res.ok) throw new Error(`Tavily search failed (${res.status})`)
    const data = (await res.json()) as {
      results?: Array<{ title?: string; url?: string; content?: string }>
    }
    return {
      provider: 'tavily',
      hits: (data.results ?? []).map((r) => ({
        title: r.title ?? '',
        url: r.url ?? '',
        snippet: r.content ?? '',
      })),
    }
  }

  if (config.searxngBaseUrl) {
    const base = config.searxngBaseUrl.replace(/\/+$/, '')
    const url = `${base}/search?q=${encodeURIComponent(query)}&format=json`
    const res = await fetchImpl(url, { signal })
    if (!res.ok) throw new Error(`SearXNG search failed (${res.status})`)
    const data = (await res.json()) as {
      results?: Array<{ title?: string; url?: string; content?: string }>
    }
    return {
      provider: 'searxng',
      hits: (data.results ?? []).slice(0, maxResults).map((r) => ({
        title: r.title ?? '',
        url: r.url ?? '',
        snippet: r.content ?? '',
      })),
    }
  }

  if (config.bochaApiKey) {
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

  throw new Error(
    'Web search is not configured. Set at least one search backend (e.g. Tavily, SearXNG, Bocha, or Zhipu).',
  )
}

export function createWebTools(
  searchConfig: WebSearchProviderConfig,
  fetchImpl: typeof fetch = globalThis.fetch,
): Tool[] {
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
      const text = contentType.includes('html')
        ? extractReadableMarkdown(body, url).markdown
        : body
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
      const { provider, hits } = await executeWebSearch(query, searchConfig, {
        maxResults,
        signal: ctx.signal,
        fetchImpl,
      })
      if (hits.length === 0) return `No results from ${provider}.`
      return hits
        .map((h, i) => `${i + 1}. ${h.title}\n   ${h.url}\n   ${h.snippet}`)
        .join('\n\n')
    },
  }

  return [searchWebTool, fetchUrlTool]
}
