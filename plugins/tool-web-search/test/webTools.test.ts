import { tr as trCore, withLocale } from '@coworker/i18n'
import { trWebSearch as tr } from '../src/i18n.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { configureLogging, InboxWatcher, resetLogging, ToolRegistry } from '@coworker/core'
import {
  createWebTools,
  executeWebSearch,
  formatHits,
  providerChoices,
  WebSearchError,
} from '../src/index.js'
import type { WebSearchProviderConfig } from '../src/index.js'

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** What the search tool wrote to the console, as `LEVEL message`. */
function searchConsoleLines(lines: string[]): string[] {
  return lines
    .filter((line) => line.includes('| [plugin.tool-web-search] '))
    .map((line) => line.replace(/^\S+ \| (\w+)\s+\| \[plugin\.tool-web-search\] /, '$1 '))
}

function text(out: unknown): string {
  return typeof out === 'string' ? out : String((out as { content: string }).content)
}

function isError(out: unknown): boolean {
  return typeof out === 'string' ? false : (out as { is_error?: boolean }).is_error === true
}

type Call = { url: string; init?: RequestInit }

/** A fetch stand-in that answers from a queue and records every call. */
function fakeFetch(...answers: Array<(call: Call) => Response | Promise<Response>>) {
  const calls: Call[] = []
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), init }
    calls.push(call)
    const answer = answers[Math.min(calls.length - 1, answers.length - 1)]
    return answer!(call)
  }) as typeof fetch
  return { calls, fetchImpl }
}

const okJson =
  (body: unknown, init: ResponseInit = { status: 200 }) =>
  () =>
    new Response(JSON.stringify(body), init)
const html =
  (body: string, status = 200) =>
  () =>
    new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } })
const plain =
  (body: string, status = 200) =>
  () =>
    new Response(body, { status, headers: { 'content-type': 'text/plain' } })
const tavilyHits = okJson({
  results: [{ title: 'Result 1', url: 'https://example.com', content: 'Snippet 1' }],
})
const TAVILY_RESULT = `${tr('tool_result.web_search.header', { provider: 'Tavily' })}\n\n[1] Result 1\nhttps://example.com\nSnippet 1`
const TAVILY: WebSearchProviderConfig = { strategy: 'fixed', provider: 'tavily', tavilyApiKey: 'k' }
/** Everything off: the tool can only report that no backend is available. */
const NOTHING: WebSearchProviderConfig = {
  disabledProviders: [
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
  ],
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('search_web returns inline or hands a slow request to the inbox (T4)', () => {
  it('returns a quick result inline without any asynchronous message', async () => {
    const inbox = new InboxWatcher()
    const { calls, fetchImpl } = fakeFetch(tavilyHits)
    const [search] = createWebTools(TAVILY, fetchImpl, { inbox, inlineWaitMs: 200 })

    const out = await search!.execute({ query: 'coworker' }, {})
    expect(text(out)).toBe(TAVILY_RESULT)
    expect(isError(out)).toBe(false)
    expect(inbox.size).toBe(0)
    expect(calls).toHaveLength(1)
  })

  it('keeps running in the background after the inline wait and delivers a web_async event', async () => {
    const inbox = new InboxWatcher()
    const { calls, fetchImpl } = fakeFetch(async () => {
      await sleep(300)
      return tavilyHits()
    })
    const [search] = createWebTools(TAVILY, fetchImpl, { inbox, inlineWaitMs: 40 })

    const started = Date.now()
    const pending = text(await search!.execute({ query: 'slow topic' }, {}))
    // The summary model is still asleep: the tool must not have waited for it.
    expect(Date.now() - started).toBeLessThan(250)
    expect(pending).toBe(
      tr('tool_result.web_async.pending', {
        tool: 'search_web',
        seconds: '0',
        request: 'query=slow topic',
      }),
    )
    expect(inbox.size).toBe(0)

    await vi.waitFor(() => expect(inbox.size).toBe(1), { timeout: 5_000, interval: 20 })
    const event = inbox.getPending()[0]!
    expect(event).toMatchObject({ participant_id: 'search_web', source: 'web_async' })
    expect(event.content).toBe(
      tr('tool_result.web_async.completed', {
        tool: 'search_web',
        request: 'query=slow topic',
        content: TAVILY_RESULT,
      }),
    )
    expect(calls).toHaveLength(1)
  })

  it('delivers a failure that happens in the background as a failed asynchronous result', async () => {
    const inbox = new InboxWatcher()
    const { fetchImpl } = fakeFetch(async () => {
      await sleep(200)
      return new Response('no', { status: 401 })
    })
    const [search] = createWebTools(TAVILY, fetchImpl, { inbox, inlineWaitMs: 30 })

    expect(text(await search!.execute({ query: 'secret' }, {}))).toContain(
      '[search_web 后台运行中]',
    )
    await vi.waitFor(() => expect(inbox.size).toBe(1), { timeout: 5_000, interval: 20 })
    const content = inbox.getPending()[0]!.content
    expect(content).toContain(tr('tool_result.web_search.invalid_key', { provider: 'Tavily' }))
    expect(content).toContain('query=secret')
  })

  it('blocks and returns the real result when there is no inbox', async () => {
    const { fetchImpl } = fakeFetch(async () => {
      await sleep(150)
      return tavilyHits()
    })
    const [search] = createWebTools(TAVILY, fetchImpl, { inlineWaitMs: 20 })

    const out = text(await search!.execute({ query: 'blocking' }, {}))
    expect(out).toBe(TAVILY_RESULT)
  })

  it('waits for the result when the call belongs to a bubble, which has no inbox', async () => {
    const inbox = new InboxWatcher()
    const searchFetch = fakeFetch(async () => {
      await sleep(150)
      return tavilyHits()
    })
    const pageFetch = fakeFetch(async () => {
      await sleep(150)
      return plain('late page')()
    })
    // The main thread's tools: wired to its inbox, they hand their own slow calls to the background.
    const [search] = createWebTools(TAVILY, searchFetch.fetchImpl, { inbox, inlineWaitMs: 30 })
    const [, fetchUrl] = createWebTools({}, pageFetch.fetchImpl, { inbox, inlineWaitMs: 30 })

    const out = text(await search!.execute({ query: 'in a bubble' }, { owner: 'bbl_1' }))
    expect(out).toBe(TAVILY_RESULT)
    expect(
      text(await fetchUrl!.execute({ url: 'https://example.com/slow' }, { owner: 'bbl_1' })),
    ).toBe('late page')
    // Nothing was handed to the main thread's inbox, now or later, and nothing was requested twice.
    await sleep(250)
    expect(inbox.size).toBe(0)
    expect(searchFetch.calls).toHaveLength(1)
    expect(pageFetch.calls).toHaveLength(1)
  })

  it('composes the asynchronous message in the locale of the call that started it', async () => {
    const inbox = new InboxWatcher()
    const { fetchImpl } = fakeFetch(async () => {
      await sleep(200)
      return tavilyHits()
    })
    const [search] = createWebTools(TAVILY, fetchImpl, { inbox, inlineWaitMs: 30 })

    const pending = await withLocale('en', () => search!.execute({ query: 'locale' }, {}))
    expect(text(pending)).toContain('[search_web running in background]')
    await vi.waitFor(() => expect(inbox.size).toBe(1), { timeout: 5_000, interval: 20 })
    expect(inbox.getPending()[0]!.content).toContain(
      '[search_web asynchronous result] Request: query=locale',
    )
    // The ambient locale is untouched.
    expect(
      tr('tool_result.web_async.pending', { tool: 'x', seconds: '1', request: 'y' }),
    ).toContain('后台运行中')
  })
})

describe('search_web retries transient failures and reports them in words (T4)', () => {
  it('retries a retryable failure with a backoff and then succeeds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    const { calls, fetchImpl } = fakeFetch(
      () => new Response('busy', { status: 503 }),
      () => new Response('slow down', { status: 429 }),
      tavilyHits,
    )
    const [search] = createWebTools(TAVILY, fetchImpl, { retryDelaysMs: [500, 1000] })

    const run = search!.execute({ query: 'retry me' }, {})
    await vi.advanceTimersByTimeAsync(600)
    expect(calls).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1100)
    expect(text(await run)).toBe(TAVILY_RESULT)
    expect(calls).toHaveLength(3)
  })

  it('does not retry a rejected key and explains which backend refused', async () => {
    const { calls, fetchImpl } = fakeFetch(() => new Response('bad key', { status: 401 }))
    const [search] = createWebTools(TAVILY, fetchImpl, { maxAttempts: 3, retryDelaysMs: [1] })

    const out = await search!.execute({ query: 'x' }, {})
    expect(isError(out)).toBe(true)
    expect(text(out)).toBe(tr('tool_result.web_search.invalid_key', { provider: 'Tavily' }))
    expect(calls).toHaveLength(1)
  })

  it('gives up after the last attempt with the backend error', async () => {
    const limited = fakeFetch(() => new Response('limited', { status: 429 }))
    const [search] = createWebTools(TAVILY, limited.fetchImpl, {
      maxAttempts: 2,
      retryDelaysMs: [1],
    })
    const out = await search!.execute({ query: 'x' }, {})
    expect(isError(out)).toBe(true)
    expect(text(out)).toBe(tr('tool_result.web_search.rate_limit', { provider: 'Tavily' }))
    expect(limited.calls).toHaveLength(2)
  })

  it('turns a transport failure into a connection error', async () => {
    const { fetchImpl } = fakeFetch(() => {
      throw new TypeError('socket hang up')
    })
    const [search] = createWebTools(TAVILY, fetchImpl, { maxAttempts: 1 })
    const out = await search!.execute({ query: 'x' }, {})
    expect(isError(out)).toBe(true)
    expect(text(out)).toBe(tr('tool_result.web_search.connect', { provider: 'Tavily' }))
  })

  it('reports a backend that answers with nothing as an empty result', async () => {
    const { fetchImpl } = fakeFetch(okJson({ results: [] }))
    const [search] = createWebTools(TAVILY, fetchImpl)
    const out = await search!.execute({ query: 'x' }, {})
    expect(isError(out)).toBe(false)
    expect(text(out)).toBe(tr('tool_result.web_search.empty'))
  })

  it('maps the other HTTP answers to the catalog texts', async () => {
    const cases: Array<[status: number, statusText: string, content: string]> = [
      [403, '', tr('tool_result.web_search.forbidden', { provider: 'Tavily' })],
      [500, '', tr('tool_result.web_search.http', { provider: 'Tavily', status: 500 })],
      [
        404,
        'Not Found',
        tr('tool_result.web_search.business', { provider: 'Tavily', message: '404 Not Found' }),
      ],
    ]
    for (const [status, statusText, content] of cases) {
      const { fetchImpl } = fakeFetch(() => new Response('', { status, statusText }))
      const [search] = createWebTools(TAVILY, fetchImpl, { maxAttempts: 1 })
      const out = await search!.execute({ query: 'x' }, {})
      expect(isError(out), String(status)).toBe(true)
      expect(text(out), String(status)).toBe(content)
    }
    const { fetchImpl } = fakeFetch(html('<html>not json</html>'))
    const [search] = createWebTools(TAVILY, fetchImpl)
    expect(text(await search!.execute({ query: 'x' }, {}))).toBe(
      tr('tool_result.web_search.malformed', { provider: 'Tavily' }),
    )
  })

  it('requires a query and reports an unconfigured search without touching the network', async () => {
    const { calls, fetchImpl } = fakeFetch(tavilyHits)
    const [search] = createWebTools(NOTHING, fetchImpl)
    const blank = await search!.execute({ query: '   ' }, {})
    expect(isError(blank)).toBe(true)
    expect(text(blank)).toBe(tr('tool_result.web_search.query_required'))
    const none = await search!.execute({ query: 'hello' }, {})
    expect(isError(none)).toBe(true)
    expect(text(none)).toBe(tr('tool_result.web_search.none_available'))
    expect(calls).toHaveLength(0)
  })
})

describe('search_web falls back to the next configured backend in auto mode (T4)', () => {
  const bochaHits = okJson({
    data: {
      webPages: { value: [{ name: 'Bocha hit', url: 'https://b.test', snippet: 'found' }] },
    },
  })

  it('moves on when a backend fails', async () => {
    const { calls, fetchImpl } = fakeFetch(
      () => new Response('bad key', { status: 401 }),
      bochaHits,
    )
    const [search] = createWebTools(
      { providerOrder: ['tavily', 'bocha'], tavilyApiKey: 'k', bochaApiKey: 'b' },
      fetchImpl,
      { maxAttempts: 1 },
    )

    const out = text(await search!.execute({ query: 'fallback' }, {}))
    expect(out).toBe(
      `${tr('tool_result.web_search.header', { provider: 'Bocha' })}\n\n[1] Bocha hit\nhttps://b.test\nfound`,
    )
    expect(calls.map((call) => new URL(call.url).host)).toEqual([
      'api.tavily.com',
      'api.bochaai.com',
    ])
  })

  it('moves on when a backend finds nothing', async () => {
    const { calls, fetchImpl } = fakeFetch(okJson({ results: [] }), bochaHits)
    const [search] = createWebTools(
      { providerOrder: ['tavily', 'bocha'], tavilyApiKey: 'k', bochaApiKey: 'b' },
      fetchImpl,
    )

    expect(text(await search!.execute({ query: 'quiet' }, {}))).toContain('[1] Bocha hit')
    expect(calls).toHaveLength(2)
  })

  it('uses the requested backend only, and falls back when a pinned one is not configured', async () => {
    const { calls, fetchImpl } = fakeFetch(tavilyHits)
    const config: WebSearchProviderConfig = {
      providerOrder: ['tavily', 'bocha'],
      tavilyApiKey: 'k',
      bochaApiKey: 'b',
    }
    const [search] = createWebTools(() => config, fetchImpl)

    expect(text(await search!.execute({ query: 'a', provider: 'tavily' }, {}))).toBe(TAVILY_RESULT)
    expect(calls).toHaveLength(1)

    // In fixed strategy, the pinned backend wins even if the caller passes another provider.
    const fixedBoth: WebSearchProviderConfig = {
      strategy: 'fixed',
      provider: 'tavily',
      providerOrder: ['bocha', 'tavily'],
      tavilyApiKey: 'k',
      bochaApiKey: 'b',
    }
    const fixedFetch = fakeFetch(tavilyHits)
    const [fixedSearch] = createWebTools(fixedBoth, fixedFetch.fetchImpl)
    expect(text(await fixedSearch!.execute({ query: 'fixed-win', provider: 'bocha' }, {}))).toBe(
      TAVILY_RESULT,
    )
    expect(new URL(fixedFetch.calls[0]!.url).host).toBe('api.tavily.com')

    // A pinned backend without its key gives way to the configured ones.
    const pinned: WebSearchProviderConfig = {
      strategy: 'fixed',
      provider: 'searxng',
      tavilyApiKey: 'k',
    }
    const [pinnedSearch] = createWebTools(pinned, fetchImpl)
    expect(text(await pinnedSearch!.execute({ query: 'b' }, {}))).toBe(TAVILY_RESULT)

    // Naming a backend that is not configured does not stop the search either.
    const [auto] = createWebTools(config, fetchImpl)
    expect(text(await auto!.execute({ query: 'c', provider: 'serply' }, {}))).toBe(TAVILY_RESULT)
  })

  it('says which backend takes a search, and warns about what it could not use', async () => {
    const lines: string[] = []
    configureLogging({
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })
    try {
      // An unavailable requested backend in auto mode falls back to Tavily.
      const { fetchImpl } = fakeFetch(tavilyHits)
      const autoResult = await executeWebSearch(
        'x'.repeat(80),
        { strategy: 'auto', providerOrder: ['tavily'], tavilyApiKey: 'k' },
        { maxResults: 8, freshness: 'oneWeek', provider: 'serply', fetchImpl },
      )
      expect(autoResult.provider).toBe('tavily')

      // An unavailable pinned backend in fixed mode falls back to Tavily.
      const pinnedResult = await executeWebSearch(
        'pinned-q',
        { strategy: 'fixed', provider: 'searxng', providerOrder: ['tavily'], tavilyApiKey: 'k' },
        { fetchImpl },
      )
      expect(pinnedResult.provider).toBe('tavily')

      // AnySearch takes neither a time window nor the summary request.
      const anysearch = fakeFetch(okJson({ code: 0, data: { results: [] } }))
      await executeWebSearch(
        'q',
        { strategy: 'fixed', provider: 'anysearch', anysearchApiKey: 'a' },
        { freshness: 'oneDay', summary: true, fetchImpl: anysearch.fetchImpl },
      )
    } finally {
      resetLogging()
    }
    // One line per request; a long query reaches the log only as a short preview.
    expect(searchConsoleLines(lines)).toEqual([
      'WARNING search_web requested provider serply is unavailable',
      `INFO search_web provider=tavily reason=auto-fallback query='${'x'.repeat(57)}...' count=8 freshness=oneWeek`,
      'WARNING search_web pinned provider searxng is unavailable; falling back',
      "INFO search_web provider=tavily reason=auto-fallback query='pinned-q' count=5 freshness=noLimit",
      "INFO search_web provider=anysearch reason=fixed-strategy query='q' count=5 freshness=oneDay",
      "WARNING anysearch ignores freshness='oneDay'",
      'WARNING anysearch ignores summary',
    ])
  })

  it('uses keyless DDGS when nothing else is configured', async () => {
    const { calls, fetchImpl } = fakeFetch(
      html(
        '<a class="result__a" href="https://duck.test">Duck</a><div class="result__snippet">quack</div>',
      ),
    )
    const [search] = createWebTools({}, fetchImpl)

    const out = text(await search!.execute({ query: 'free' }, {}))
    expect(out).toContain(tr('tool_result.web_search.header', { provider: 'DDGS' }))
    expect(out).toContain('[1] Duck\nhttps://duck.test\nquack')
    expect(new URL(calls[0]!.url).host).toBe('html.duckduckgo.com')
  })

  it('offers a provider choice only in auto mode with more than one usable backend', () => {
    expect(providerChoices({})).toBeNull()
    expect(
      providerChoices({
        strategy: 'fixed',
        provider: 'tavily',
        tavilyApiKey: 'k',
        bochaApiKey: 'b',
      }),
    ).toBeNull()
    expect(providerChoices({ tavilyApiKey: 'k' })).toEqual(['tavily', 'ddgs'])
    expect(providerChoices({ tavilyApiKey: 'k', bochaApiKey: 'b' })).toEqual([
      'bocha',
      'tavily',
      'ddgs',
    ])
    // One usable backend is no choice at all.
    expect(providerChoices({ providerOrder: ['bocha'], bochaApiKey: 'b' })).toBeNull()
    expect(providerChoices(null)).toBeNull()
  })

  it('keeps a static schema across config updates while exposing live providers via runtimeState', () => {
    let config: WebSearchProviderConfig = {}
    const [search] = createWebTools(() => config)
    const properties = () =>
      search!.definition.parameters['properties'] as Record<string, Record<string, unknown>>
    const beforeSchema = JSON.stringify(search!.definition)
    expect(Object.keys(properties())).toEqual([
      'query',
      'max_results',
      'freshness',
      'summary',
      'provider',
    ])
    expect(properties()['freshness']?.['default']).toBe('noLimit')
    expect(properties()['provider']).not.toHaveProperty('enum')
    expect(search!.definition.parameters['required']).toEqual(['query'])
    expect(search!.runtimeState?.()).toContain('ddgs')

    // Hot config changes keep the schema byte-identical and update runtimeState instead.
    config = { tavilyApiKey: 'k', bochaApiKey: 'b' }
    expect(JSON.stringify(search!.definition)).toBe(beforeSchema)
    expect(search!.runtimeState?.()).toContain('bocha, tavily, ddgs')

    config = { strategy: 'fixed', provider: 'tavily', tavilyApiKey: 'k', bochaApiKey: 'b' }
    expect(JSON.stringify(search!.definition)).toBe(beforeSchema)
    expect(search!.runtimeState?.()).toContain('fixed')
    expect(search!.runtimeState?.()).toContain('tavily')
  })

  it('describes the new parameters in the active language through the tool_schema catalog', () => {
    const registry = new ToolRegistry()
    for (const tool of createWebTools({})) registry.register(tool)
    const description = (
      locale: 'zh-CN' | 'en',
      tool: string,
      parameter: string,
    ): string | undefined =>
      withLocale(locale, () => {
        const definition = registry.definitions().find((d) => d.name === tool)!
        return (definition.parameters['properties'] as Record<string, { description?: string }>)[
          parameter
        ]?.description
      })

    expect(description('zh-CN', 'search_web', 'freshness')).toBe(
      tr('tool_schema.parameter.search_web.freshness'),
    )
    expect(description('en', 'search_web', 'freshness')).toBe(
      withLocale('en', () => tr('tool_schema.parameter.search_web.freshness')),
    )
    expect(description('en', 'search_web', 'freshness')).not.toBe(
      description('zh-CN', 'search_web', 'freshness'),
    )
    expect(description('en', 'search_web', 'summary')).toBe(
      withLocale('en', () => tr('tool_schema.parameter.search_web.summary')),
    )
    expect(description('zh-CN', 'fetch_url', 'fmt')).toBe(tr('tool_schema.parameter.fetch_url.fmt'))
    expect(description('zh-CN', 'fetch_url', 'limit')).toBe(
      tr('tool_schema.parameter.fetch_url.limit'),
    )
  })

  it('passes freshness and summary on to the backends that understand them', async () => {
    const bodies: Array<Record<string, unknown>> = []
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
      if (String(url).includes('bochaai')) {
        return new Response(JSON.stringify({ data: { webPages: { value: [] } } }), { status: 200 })
      }
      return new Response(JSON.stringify({ results: [] }), { status: 200 })
    }) as typeof fetch
    const config: WebSearchProviderConfig = {
      providerOrder: ['bocha', 'deepseek', 'keenable'],
      bochaApiKey: 'b',
      deepseekApiKey: 'd',
      keenableApiKey: 'k',
    }
    const [search] = createWebTools(config, fetchImpl)

    await search!.execute({ query: 'news', freshness: 'oneWeek', summary: true }, {})
    expect(bodies[0]).toMatchObject({ query: 'news', freshness: 'oneWeek', summary: true })
    expect(String(bodies[1]?.['query'])).toMatch(/^news after:\d{4}-\d{2}-\d{2}$/)
    expect(bodies[1]).toMatchObject({ need_content: true })
    expect(bodies[2]).toMatchObject({ snippet_max_length: 1000 })
    expect(String(bodies[2]?.['published_after'])).toMatch(/^\d{4}-\d{2}-\d{2}$/)

    bodies.length = 0
    await search!.execute({ query: 'range', freshness: '2025-01-01..2025-02-01' }, {})
    expect(bodies[0]).toMatchObject({ freshness: '2025-01-01..2025-02-01', summary: false })
    expect(bodies[1]?.['query']).toBe('range after:2025-01-01 before:2025-02-01')
    expect(bodies[2]).toMatchObject({
      published_after: '2025-01-01',
      published_before: '2025-02-01',
      snippet_max_length: 300,
    })
  })

  it('sends the named window to Zhipu and Qianfan', async () => {
    const bodies: Array<Record<string, unknown>> = []
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
      if (String(url).includes('bigmodel')) {
        return new Response(JSON.stringify({ search_result: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({ references: [] }), { status: 200 })
    }) as typeof fetch
    const config: WebSearchProviderConfig = {
      providerOrder: ['zhipu', 'qianfan'],
      zhipuApiKey: 'z',
      qianfanApiKey: 'q',
    }
    const [search] = createWebTools(config, fetchImpl)

    await search!.execute({ query: 'recent', freshness: 'oneDay' }, {})
    expect(bodies[0]?.['search_recency_filter']).toBe('oneDay')
    expect(bodies[1]?.['search_filter']).toEqual({
      range: {
        page_time: {
          gte: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
          lt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
        },
      },
    })
    bodies.length = 0
    await search!.execute({ query: 'any time' }, {})
    expect(bodies[0]?.['search_recency_filter']).toBe('noLimit')
    expect(bodies[1]).not.toHaveProperty('search_filter')
  })
})

describe('executeWebSearch and formatHits (T4)', () => {
  it('rejects an empty query and a search without any backend with WebSearchError', async () => {
    const { fetchImpl, calls } = fakeFetch(tavilyHits)
    await expect(executeWebSearch('  ', TAVILY, { fetchImpl })).rejects.toThrow(
      tr('tool_result.web_search.query_required'),
    )
    await expect(
      executeWebSearch(
        'q',
        { strategy: 'fixed', provider: 'tavily', disabledProviders: ['ddgs'] },
        { fetchImpl },
      ),
    ).rejects.toThrow(tr('tool_result.web_search.none_available'))
    expect(calls).toHaveLength(0)
    expect(new WebSearchError('x', true)).toMatchObject({ name: 'WebSearchError', retryable: true })
  })

  it('keeps the plain three-field hits and renders optional fields when present', () => {
    expect(formatHits('tavily', [])).toBe(tr('tool_result.web_search.empty'))
    expect(
      formatHits('bocha', [
        {
          title: 'T',
          url: 'https://u',
          snippet: 'S',
          site_name: 'Site',
          published: '2026-01-02',
          summary: 'Longer text',
        },
      ]),
    ).toBe(
      `${tr('tool_result.web_search.header', { provider: 'Bocha' })}\n\n[1] T\nhttps://u\nS\nSite · 2026-01-02\nLonger text`,
    )
  })
})

describe('fetch_url pages through pages in the requested format (T4)', () => {
  const page = `<!doctype html><html><head><title>Tiny</title></head><body><article>
    <h1>Heading</h1><p>First <a href="/more">link</a> paragraph with <strong>bold</strong> text.</p>
    <script>alert(1)</script><p>Second paragraph.</p></article></body></html>`

  it('returns clean Markdown by default and plain text, rich HTML or the source on request', async () => {
    const { calls, fetchImpl } = fakeFetch(html(page))
    const [, fetchUrl] = createWebTools({}, fetchImpl)
    const url = 'https://example.com/a'

    const markdown = text(await fetchUrl!.execute({ url }, {}))
    expect(markdown).toContain('# Tiny')
    expect(markdown).toContain('**bold**')
    // Readability resolves relative links against the page URL.
    expect(markdown).toContain('[link](https://example.com/more)')
    expect(calls[0]?.init?.headers).toMatchObject({ 'user-agent': 'Coworker/0.4' })

    const plainText = text(await fetchUrl!.execute({ url, fmt: 'text_plain' }, {}))
    expect(plainText).toContain('First link paragraph with bold text.')
    expect(plainText).not.toContain('#')
    expect(plainText).not.toContain('**')
    expect(plainText).not.toContain('alert(1)')

    const rich = text(await fetchUrl!.execute({ url, fmt: 'text_rich' }, {}))
    expect(rich).toContain('<p>')
    expect(rich).toContain('<strong>bold</strong>')

    expect(text(await fetchUrl!.execute({ url, fmt: 'text' }, {}))).toBe(page)
  })

  it('returns a non-HTML response exactly as received', async () => {
    const { fetchImpl } = fakeFetch(plain('raw bytes'))
    const [, fetchUrl] = createWebTools({}, fetchImpl)
    expect(text(await fetchUrl!.execute({ url: 'https://example.com/a.txt' }, {}))).toBe(
      'raw bytes',
    )
  })

  it('pages long content with offset/limit and keeps max_chars as the old spelling of limit', async () => {
    const long = `${'x'.repeat(100)}${'y'.repeat(100)}`
    const { fetchImpl } = fakeFetch(plain(long))
    const [, fetchUrl] = createWebTools({}, fetchImpl)
    const url = 'https://example.com/long'

    const first = text(await fetchUrl!.execute({ url, limit: 120 }, {}))
    expect(first).toContain(trCore('pagination.next', { offset: 120 }))
    expect(first.split('\n').at(-1)).toHaveLength(120)

    const rest = text(await fetchUrl!.execute({ url, offset: 120, limit: 120 }, {}))
    expect(rest).toContain(trCore('pagination.end'))
    expect(rest.split('\n').at(-1)).toBe('y'.repeat(80))

    // Without offset or limit a short page comes back as is, without a pagination notice.
    expect(text(await fetchUrl!.execute({ url: 'https://example.com/a.txt' }, {}))).not.toContain(
      '[',
    )
    const legacy = text(await fetchUrl!.execute({ url, max_chars: 150 }, {}))
    expect(legacy.split('\n').at(-1)).toHaveLength(150)
  })

  it('reports a missing or unusable url and an HTTP error without retrying', async () => {
    const { calls, fetchImpl } = fakeFetch(() => new Response('nope', { status: 404 }))
    const [, fetchUrl] = createWebTools({}, fetchImpl, { maxAttempts: 3, retryDelaysMs: [1] })

    const missing = await fetchUrl!.execute({}, {})
    expect(isError(missing)).toBe(true)
    expect(text(missing)).toBe(tr('tool_result.web_search.url_required'))
    for (const url of ['ftp://example.com/file', 'not a url']) {
      const invalid = await fetchUrl!.execute({ url }, {})
      expect(text(invalid)).toBe(tr('tool_result.web_search.url_invalid', { url }))
    }
    expect(calls).toHaveLength(0)

    const notFound = await fetchUrl!.execute({ url: 'https://example.com/missing' }, {})
    expect(isError(notFound)).toBe(true)
    expect(text(notFound)).toBe(
      tr('tool_result.web_search.http', { provider: 'example.com', status: 404 }),
    )
    // 404 is final: three attempts would have meant three requests.
    expect(calls).toHaveLength(1)
  })

  it('treats a page without extractable text as an error that is not retried', async () => {
    const { calls, fetchImpl } = fakeFetch(html('<html><body></body></html>'))
    const [, fetchUrl] = createWebTools({}, fetchImpl, { maxAttempts: 3, retryDelaysMs: [1] })

    const out = await fetchUrl!.execute({ url: 'https://example.com/blank' }, {})
    expect(isError(out)).toBe(true)
    expect(text(out)).toBe(tr('tool_result.web_search.fetch_empty'))
    expect(calls).toHaveLength(1)
  })

  it('retries a server error and hands a slow page to the inbox', async () => {
    const down = fakeFetch(plain('down', 503), plain('back'))
    const [, retrying] = createWebTools({}, down.fetchImpl, { maxAttempts: 2, retryDelaysMs: [1] })
    expect(text(await retrying!.execute({ url: 'https://example.com/retry' }, {}))).toBe('back')
    expect(down.calls).toHaveLength(2)

    const inbox = new InboxWatcher()
    const slow = fakeFetch(async () => {
      await sleep(200)
      return plain('late page')()
    })
    const [, background] = createWebTools({}, slow.fetchImpl, { inbox, inlineWaitMs: 30 })
    expect(text(await background!.execute({ url: 'https://example.com/slow' }, {}))).toBe(
      tr('tool_result.web_async.pending', {
        tool: 'fetch_url',
        seconds: '0',
        request: 'url=https://example.com/slow',
      }),
    )
    await vi.waitFor(() => expect(inbox.size).toBe(1), { timeout: 5_000, interval: 20 })
    const event = inbox.getPending()[0]!
    expect(event).toMatchObject({ participant_id: 'fetch_url', source: 'web_async' })
    expect(event.content).toContain('late page')
  })
})
