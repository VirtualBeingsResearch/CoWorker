import { trWebSearch as tr } from '../src/i18n.js'
import { describe, expect, it } from 'vitest'
import { createWebTools, executeWebSearch, extractReadableMarkdown } from '../src/index.js'

/** Tools return either plain text or a content object; tests parse the text either way. */
function toolText(out: unknown): string {
  return typeof out === 'string' ? out : String((out as { content: string }).content)
}

describe('web search tool basics migrated from @coworker/core', () => {
  it('extractReadableMarkdown strips boilerplate and converts article to clean Markdown', () => {
    const html = `
      <html><head><title>CoWorker Architecture</title></head>
      <body>
        <nav>Home | About | Login</nav>
        <article>
          <h1>CoWorker TS Runtime</h1>
          <p>This is the main article body with <strong>important details</strong> about Electron and SQLite.</p>
          <p>Second paragraph ensures Readability picks this block as the primary content.</p>
        </article>
        <footer>Copyright 2026</footer>
      </body></html>
    `
    const res = extractReadableMarkdown(html, 'https://coworker.dev/arch')
    expect(res.markdown).toContain('CoWorker')
    expect(res.markdown).toContain('**important details**')
  })

  it('search_web fails clearly when unconfigured and parses Tavily results when configured', async () => {
    // With every backend disabled the tool reports a localized error without any request.
    const [unconfiguredSearch] = createWebTools(
      {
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
      },
      async () => {
        throw new Error('the network must not be used')
      },
    )
    const unconfigured = await unconfiguredSearch!.execute({ query: 'hello' }, {})
    expect(toolText(unconfigured)).toBe(tr('tool_result.web_search.none_available'))

    const [tavilySearch] = createWebTools(
      { tavilyApiKey: 'tvly-test' },
      async () =>
        new Response(
          JSON.stringify({
            results: [{ title: 'Result 1', url: 'https://example.com', content: 'Snippet 1' }],
          }),
          { status: 200 },
        ),
    )
    const out = await tavilySearch!.execute({ query: 'coworker' }, {})
    expect(out).toContain('Result 1')
    expect(out).toContain('https://example.com')
  })

  it('serves every configured web_search backend through its provider protocol', async () => {
    // Zhipu with use_llm_key + content_size
    let zhipuAuth = ''
    let zhipuBody: Record<string, unknown> = {}
    const zhipuRes = await executeWebSearch(
      'ts runtime',
      {
        strategy: 'fixed',
        provider: 'zhipu',
        zhipuUseLlmKey: true,
        llmZhipuApiKey: 'llm-zp-key',
        zhipuContentSize: 'high',
      },
      {
        fetchImpl: async (_u, init) => {
          zhipuAuth = String((init?.headers as Record<string, string>)['authorization'] ?? '')
          zhipuBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          return new Response(
            JSON.stringify({
              search_result: [{ title: 'ZP', link: 'https://zp.test', content: 'ok' }],
            }),
            { status: 200 },
          )
        },
      },
    )
    expect(zhipuAuth).toBe('Bearer llm-zp-key')
    expect(zhipuBody['content_size']).toBe('high')
    expect(zhipuRes.hits[0]?.title).toBe('ZP')

    // Zhipu Prime MCP
    const primeRes = await executeWebSearch(
      'mcp',
      {
        strategy: 'fixed',
        provider: 'zhipu_prime',
        zhipuPrimeApiKey: 'zp-prime',
        zhipuPrimeLocation: 'cn',
      },
      {
        fetchImpl: async (_u, init) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string }
          if (body.method === 'initialize') {
            return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), {
              status: 200,
              headers: { 'mcp-session-id': 'sess-1' },
            })
          }
          if (body.method === 'notifications/initialized') {
            return new Response('', { status: 202 })
          }
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              result: {
                structuredContent: {
                  search_result: [{ title: 'Prime', link: 'https://prime.test', content: 'hit' }],
                },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        },
      },
    )
    expect(primeRes.hits[0]?.title).toBe('Prime')

    // DeepSeek, DDGS HTML fallback
    const ds = await executeWebSearch(
      'ds',
      {
        strategy: 'fixed',
        provider: 'deepseek',
        deepseekUseLlmKey: true,
        llmDeepseekApiKey: 'ds-llm',
      },
      {
        fetchImpl: async () =>
          new Response(
            JSON.stringify({ results: [{ title: 'DS', url: 'https://ds.test', snippet: 's' }] }),
            {
              status: 200,
            },
          ),
      },
    )
    expect(ds.hits[0]?.title).toBe('DS')

    const ddgs = await executeWebSearch(
      'ddgs',
      { strategy: 'fixed', provider: 'ddgs' },
      {
        fetchImpl: async () =>
          new Response(
            '<a class="result__a" href="https://ddg.test">DDG Title</a><div class="result__snippet">DDG Snippet</div>',
            { status: 200 },
          ),
      },
    )
    expect(ddgs.hits[0]).toEqual({
      title: 'DDG Title',
      url: 'https://ddg.test',
      snippet: 'DDG Snippet',
    })
  })
})
