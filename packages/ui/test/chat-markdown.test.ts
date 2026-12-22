import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { parseChatMarkdown, safeChatHref } from '../src/patterns/chatMarkdown.js'
import { ChatMessageContent } from '../src/patterns/ChatMessageContent.js'

describe('safeChatHref', () => {
  it('allows http, https, and mailto while rejecting unsafe schemes', () => {
    expect(safeChatHref('https://example.com/a?b=1')).toBe('https://example.com/a?b=1')
    expect(safeChatHref('http://localhost:8000')).toBe('http://localhost:8000')
    expect(safeChatHref('mailto:hi@example.com')).toBe('mailto:hi@example.com')
    expect(safeChatHref('javascript:alert(1)')).toBeNull()
    expect(safeChatHref('data:text/html,<script>alert(1)</script>')).toBeNull()
    expect(safeChatHref('vbscript:msgbox(1)')).toBeNull()
  })
})

describe('parseChatMarkdown (marked AST + LaTeX)', () => {
  it('parses headings, paragraphs with chat line breaks, lists, task lists, quotes, hr, code fences, and tables', () => {
    const md = [
      '# 标题一',
      '',
      '第一行',
      '第二行 **加粗** *斜体* ~~删除~~ `inline()`',
      '',
      '> 引用段落',
      '> - 嵌套列表',
      '',
      '- [x] 已完成',
      '- [ ] 待办',
      '',
      '---',
      '',
      '```ts',
      'const x = 1 < 2',
      '```',
      '',
      '| 列A | 列B |',
      '| --- | --- |',
      '| **值1** | `值2` |',
    ].join('\n')

    const blocks = parseChatMarkdown(md)
    expect(blocks.map((b) => b.t)).toEqual([
      'heading',
      'paragraph',
      'quote',
      'list',
      'hr',
      'code',
      'table',
    ])

    const para = blocks[1]
    expect(para?.t === 'paragraph' && para.in.some((n) => n.t === 'break')).toBe(true)

    const list = blocks[3]
    expect(list?.t === 'list' && list.items.map((item) => item.done)).toEqual([true, false])

    const code = blocks[5]
    expect(code).toEqual({ t: 'code', lang: 'ts', text: 'const x = 1 < 2' })
  })

  it('supports CommonMark reference links and README mode without soft line breaks', () => {
    const md = '第一行\n第二行 [文档][doc]\n\n[doc]: https://example.com/docs'
    const blocks = parseChatMarkdown(md, { breaks: false })
    expect(blocks).toHaveLength(1)
    const para = blocks[0]
    expect(para?.t).toBe('paragraph')
    if (para?.t === 'paragraph') {
      expect(para.in.some((node) => node.t === 'break')).toBe(false)
      expect(
        para.in.some((node) => node.t === 'link' && node.href === 'https://example.com/docs'),
      ).toBe(true)
    }
  })

  it('parses inline and display LaTeX math while leaving plain currency untouched', () => {
    const md = [
      '价格是 $50 和 $100，但质能方程是 $E = mc^2$，还有 \\(a^2 + b^2 = c^2\\)。',
      '',
      '$$',
      '\\int_0^1 x^2 \\, dx = \\frac{1}{3}',
      '$$',
    ].join('\n')

    const blocks = parseChatMarkdown(md)
    expect(blocks.map((b) => b.t)).toEqual(['paragraph', 'math'])
    const para = blocks[0]
    if (para?.t === 'paragraph') {
      const mathNodes = para.in.filter((node) => node.t === 'math')
      expect(mathNodes).toEqual([
        { t: 'math', text: 'E = mc^2' },
        { t: 'math', text: 'a^2 + b^2 = c^2' },
      ])
    }
    expect(blocks[1]).toEqual({
      t: 'math',
      text: '\\int_0^1 x^2 \\, dx = \\frac{1}{3}',
    })
  })

  it('highlights inline mentions in prose without touching inline code, code fences, math, or emails', () => {
    const blocks = parseChatMarkdown(
      '请 @Alice 和 @所有人 看下 `@Alice`、$x + @Alice$ 和 alice@example.com\n\n```\n@Alice\n```',
      {
        mentions: [{ id: 'alice@n1', label: 'Alice', self: true }],
        mentionAll: true,
      },
    )
    expect(blocks).toHaveLength(2)
    const para = blocks[0]
    expect(para?.t).toBe('paragraph')
    if (para?.t === 'paragraph') {
      const mentionNodes = para.in.filter((node) => node.t === 'mention')
      expect(mentionNodes).toEqual([
        { t: 'mention', text: '@Alice', id: 'alice@n1', self: true },
        { t: 'mention', text: '@所有人', id: 'everyone', self: true },
      ])
    }
    expect(blocks[1]).toEqual({ t: 'code', lang: '', text: '@Alice' })
  })
})

describe('ChatMessageContent rendering', () => {
  it('escapes raw HTML tags, rejects unsafe links, renders safe links, code copy, mentions, and KaTeX MathML', () => {
    const html = renderToStaticMarkup(
      createElement(ChatMessageContent, {
        text: [
          'שלום <script>alert(1)</script> [bad](javascript:alert(1)) [ok](https://example.com)',
          '',
          '问下 @Atlas 公式 $E = mc^2$ 和恶意公式 $\\href{javascript:alert(1)}{x}$',
          '',
          '$$',
          '\\frac{1}{2}',
          '$$',
          '',
          '```js',
          'console.log("<hi>")',
          '```',
        ].join('\n'),
        mentions: [{ id: 'spr_atlas', label: 'Atlas' }],
        copyCodeLabel: '复制代码',
      }),
    )

    expect(html).toContain('dir="auto"')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).not.toMatch(/href="javascript:/i)
    expect(html).toContain('href="https://example.com"')
    expect(html).toContain('rel="noopener noreferrer"')
    expect(html).toContain('data-cw-message-mention="true"')
    expect(html).toContain('@Atlas')
    expect(html).toContain('<math')
    expect(html).toContain('data-cw-math="inline"')
    expect(html).toContain('data-cw-math="block"')
    expect(html).toContain('aria-label="复制代码"')
    expect(html).toContain('console.log(&quot;&lt;hi&gt;&quot;)')
  })
})
