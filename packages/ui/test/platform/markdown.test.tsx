/**
 * A document is read as text and made into elements here, and never as
 * markup (TC-SEC-01). Whatever a person, a partner or another host writes —
 * a tag, an attribute, a scheme, a drawing — is shown as the words it was
 * written with; nothing in it runs, nothing in it is loaded, and no link in
 * it is followed that a page may not go by.
 */
import { renderWithI18n } from './support/i18n.js'
import { describe, expect, it } from 'vitest'
import { Markdown } from '@coworker/ui/platform'

/** Class names are styling detail; these tests assert the structure, data hooks, and content. */
const unclassed = (html: string): string => html.replace(/ class="[^"]*"/g, '')
const renderToStaticMarkup = (node: Parameters<typeof renderWithI18n>[0]) =>
  unclassed(renderWithI18n(node))

/** A document shown in the page's words, as a browser would read it. */
const shown = (text: string): string => renderToStaticMarkup(<Markdown text={text} bare />)

/** A tag as this page writes one: a name, then attributes whose values are in double quotes and carry nothing else. */
const TAG = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:\s+[a-zA-Z-]+(?:="[^"]*")?)*)\s*\/?>/g
const ATTRIBUTE = /\s+([a-zA-Z-]+)(?:="([^"]*)")?/g

/** Every element a document is made of: nothing that runs, loads, frames or draws. */
const MADE = new Set([
  'div',
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'pre',
  'code',
  'blockquote',
  'hr',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
  'ul',
  'ol',
  'li',
  'span',
  'strong',
  'em',
  'del',
  'a',
  'aside',
  'header',
  'footer',
  'button',
])

/** Every attribute those elements carry. There is no `style`, no `src`, and no event among them. */
const SAID = new Set([
  'class',
  'type',
  'disabled',
  'start',
  'href',
  'target',
  'rel',
  'title',
  'aria-label',
  'aria-hidden',
  'data-cw-button',
  'data-cw-size',
  'data-cw-variant',
  'data-pw-suggestion',
  'data-pw-diff',
  'data-pw-decide',
  'data-pw-lang',
  'data-pw-refused-link',
  'tabindex',
])

interface Element {
  name: string
  attributes: Record<string, string>
}

/**
 * Reads what was shown as nothing but elements this page made. Every `<` of a
 * text is written `&lt;`, so once the tags are taken out nothing is left that
 * could be the start of one; a tag that is not a name and quoted attributes —
 * a value that closed its quotes early, a bare `onload=` — does not read as a
 * tag at all, and is left behind to be found.
 */
function elementsOf(html: string): Element[] {
  expect(html.replace(TAG, ''), 'markup that is not an element of this page').not.toContain('<')
  const out: Element[] = []
  for (const tag of html.matchAll(TAG)) {
    if (tag[1]) continue
    const attributes: Record<string, string> = {}
    for (const attribute of (tag[3] ?? '').matchAll(ATTRIBUTE))
      attributes[attribute[1]!] = attribute[2] ?? ''
    out.push({ name: tag[2]!, attributes })
  }
  return out
}

/** Where a link that is followed may go: another page, or the page's own address, and by no other scheme. */
const FOLLOWABLE = /^(https?:|mailto:|#|\/(?!\/))/i

/** Fails unless everything shown is an element of this page, saying only what a page says. */
function expectOnlyText(html: string): void {
  for (const { name, attributes } of elementsOf(html)) {
    expect(MADE, `an element that is not of this page: ${name}`).toContain(name)
    for (const [attribute, value] of Object.entries(attributes)) {
      expect(SAID, `<${name} ${attribute}>`).toContain(attribute)
      expect(attribute.startsWith('on'), `an event: ${name} ${attribute}`).toBe(false)
      if (attribute === 'href') expect(value, `a link to ${value}`).toMatch(FOLLOWABLE)
    }
  }
}

/** What has been tried on pages before: tags, attributes, schemes, and the characters that hide them. */
const HOSTILE = [
  '<script>alert(1)</script>',
  '<script src="https://evil.example/x.js"></script>',
  '<SCRIPT SRC=https://evil.example/x.js></SCRIPT>',
  '<IMG SRC=javascript:alert(1)>',
  '<img src=x onerror=alert(1)>',
  '<img src=x onerror="alert(1)">',
  '<img src=x onerror=alert(1)//>',
  '<svg onload=alert(1)></svg>',
  '<svg><script>alert(1)</script></svg>',
  '<svg><animate onbegin=alert(1) attributeName=x></animate></svg>',
  '<iframe src="https://evil.example"></iframe>',
  '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
  '<object data="https://evil.example/x"></object>',
  '<embed src="https://evil.example/x">',
  '<form action="https://evil.example"><input type=submit></form>',
  '<button formaction="javascript:alert(1)">go</button>',
  '<input onfocus=alert(1) autofocus>',
  '<style>@import url(https://evil.example/x.css)</style>',
  '<style>body{background:url(https://evil.example/x.png)}</style>',
  '<meta http-equiv="refresh" content="0;url=https://evil.example">',
  '<base href="https://evil.example/">',
  '<link rel="stylesheet" href="https://evil.example/x.css">',
  '<a href="javascript:alert(1)">click</a>',
  '<a href="jAvAsCrIpT:alert(1)">click</a>',
  '<a href="java\tscript:alert(1)">click</a>',
  '<a href="&#106;avascript:alert(1)">click</a>',
  '<a href="  javascript:alert(1)">click</a>',
  '<math><mtext><script>alert(1)</script></mtext></math>',
  '<video><source onerror="alert(1)"></video>',
  '<audio src=x onerror=alert(1)>',
  '<body onload=alert(1)>',
  '<div style="background:url(javascript:alert(1))">x</div>',
  '<div onclick="alert(1)">x</div>',
  '<div onpointerover=alert(1)>x</div>',
  '<<script>alert(1)//<</script>',
  '<scr<script>ipt>alert(1)</scr</script>ipt>',
  '"><script>alert(1)</script>',
  "'><img src=x onerror=alert(1)>",
  '</title><script>alert(1)</script>',
  '</textarea><script>alert(1)</script>',
  '<!--<script>alert(1)</script>-->',
  '<!-- --><script>alert(1)</script><!-- -->',
  '<![CDATA[<script>alert(1)</script>]]>',
  '<?xml version="1.0"?><script>alert(1)</script>',
  '<?xml-stylesheet href="https://evil.example/x.xsl"?>',
  '<template><script>alert(1)</script></template>',
  '<xss id=x tabindex=1 onactivate=alert(1)></xss>',
  '<details open ontoggle=alert(1)>',
  '<marquee onstart=alert(1)>x</marquee>',
  '<a href="\u0001javascript:alert(1)">x</a>',
  '<a href="jav\u0000ascript:alert(1)">x</a>',
  '<a href="jav&#x09;ascript:alert(1)">x</a>',
  '<img src="data:image/svg+xml,<svg onload=alert(1)>">',
  '<image src=x onerror=alert(1)>',
  '<picture><source srcset=x onerror=alert(1)></picture>',
  '<table background="javascript:alert(1)"><tr><td>x</td></tr></table>',
  '<isindex action=javascript:alert(1) type=image>',
  '<frameset><frame src="https://evil.example"></frameset>',
]

/** The same, as markdown carries it. */
const CARRIED = [
  '[x](javascript:alert(1))',
  '[x](JavaScript:alert(1))',
  '[x](JAVASCRIPT:alert(1))',
  '[x](vbscript:msgbox(1))',
  '[x](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)',
  '[x](data:image/svg+xml,<svg onload=alert(1)>)',
  '[x](file:///etc/passwd)',
  '[x](\\javascript:alert(1))',
  '[x]( javascript:alert(1))',
  '[x](java\tscript:alert(1))',
  '[x](javascript&#58;alert(1))',
  '[x](javascript&colon;alert(1))',
  '[x](&#x6A;avascript:alert(1))',
  '[x](<javascript:alert(1)>)',
  '![pixel](https://evil.example/p.png)',
  '![pixel "a title"](https://evil.example/p.png "a title")',
  '[x](https://evil.example/p.png)"onload="alert(1)',
  '[x](https://evil.example/"onmouseover="alert(1))',
  '[x](https://evil.example/ "onmouseover="alert(1)")',
  '[x](//evil.example)',
  '[x](\\\\evil.example)',
  '[![x](https://evil.example/i.png)](javascript:alert(1))',
  '**<img src=x onerror=alert(1)>**',
  '__<svg onload=alert(1)>__',
  '*<a href=javascript:alert(1)>x</a>*',
  '~~<iframe src=//evil.example></iframe>~~',
  '`<img src=x onerror=alert(1)>`',
  '```\n<script>alert(1)</script>\n```',
  '```html\n<img src=x onerror=alert(1)>\n```',
  '```suggestion id="><img src=x onerror=alert(1)> author=<svg onload=alert(1)>\n<<<\n<script>alert(1)</script>\n===\n<a href=javascript:alert(1)>x</a>\n>>>\n```',
  '| <img src=x onerror=alert(1)> | b |\n| --- | --- |\n| <script>alert(1)</script> | d |',
  '| [x](javascript:alert(1)) | b |\n| --- | --- |\n| c | d |',
  'https://evil.example/<img src=x onerror=alert(1)>',
  'https://evil.example/?next=javascript:alert(1)',
]

/** An element that would run, load, frame, draw or ask for something: never in a document. */
const NEVER =
  /<(script|iframe|object|embed|img|image|svg|math|form|style|link|meta|base|video|audio|source|input|textarea|select|body|html|frame|frameset|applet|canvas|marquee|details|template|xss|picture|isindex|title)\b/i

/** Where a piece of writing can sit in a document; it is shown as words in every one of them. */
const SITS = [
  (text: string): string => text,
  (text: string): string => `# ${text}`,
  (text: string): string => `> ${text}`,
  (text: string): string => `- ${text}`,
  (text: string): string => `- [ ] ${text}`,
  (text: string): string => `1. ${text}`,
  (text: string): string => `| ${text} | b |\n| --- | --- |\n| c | d |`,
  (text: string): string => `A line before.\n\n${text}\n\nA line after.`,
]

describe('a document as text', () => {
  it.each(SITS.map((sit, at) => [at, sit] as const))(
    'shows what was tried on a page, set as %i, as words',
    (_at, sit) => {
      const html = shown(HOSTILE.map(sit).join('\n\n'))
      expectOnlyText(html)
      expect(html).not.toMatch(NEVER)
    },
  )

  it('shows what markdown carried, as words', () => {
    const html = shown(CARRIED.map((text) => `- ${text}`).join('\n'))
    expectOnlyText(html)
    expect(html).not.toMatch(NEVER)
  })

  it('shows emphasis whole: the mark ends after the last letter, and takes nothing with it', () => {
    expect(
      shown('**bold** and *italic* and __also__ and _this_ and ~~gone~~ and *a* and **b**.'),
    ).toBe(
      '<div><p><strong>bold</strong> and <em>italic</em> and <strong>also</strong> and <em>this</em> and <del>gone</del> and <em>a</em> and <strong>b</strong>.</p></div>',
    )
    // The last letter is the host's own word, whatever it is.
    expect(shown('**<img src=x onerror=alert(1)>**')).toContain(
      '<strong>&lt;img src=x onerror=alert(1)&gt;</strong>',
    )
  })

  it('keeps the words of a tag, and does not keep the tag', () => {
    expect(shown('<script>alert(1)</script>')).toBe(
      '<div><p>&lt;script&gt;alert(1)&lt;/script&gt;</p></div>',
    )
    expect(shown('a <b onmouseover="alert(1)">bold</b> c')).toBe(
      '<div><p>a &lt;b onmouseover=&quot;alert(1)&quot;&gt;bold&lt;/b&gt; c</p></div>',
    )
  })

  it('follows a link only where a page may go', () => {
    expect(shown('[site](https://example.com/a?b=1&c=2)')).toContain(
      '<a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer nofollow">site</a>',
    )
    expect(shown('[mail](mailto:someone@example.com)')).toContain(
      '<a href="mailto:someone@example.com" target="_blank" rel="noopener noreferrer nofollow">mail</a>',
    )
    // The page's own address is followed without leaving the page.
    expect(shown('[here](#/inbox)')).toContain('<a href="#/inbox">here</a>')
    expect(shown('[here](/platform-ui/inbox)')).toContain('<a href="/platform-ui/inbox">here</a>')
    expect(shown('https://example.com/x is here')).toContain('<a href="https://example.com/x"')
  })

  it.each([
    '[x](javascript:alert(1))',
    '[x](JavaScript:alert(1))',
    '[x](vbscript:msgbox(1))',
    '[x](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)',
    '[x](file:///etc/passwd)',
    '[x](//evil.example/x)',
    '[x](\\\\evil.example/x)',
    '[x](\\javascript:alert(1))',
    '[x]( javascript:alert(1))',
    '[x](java\u0000script:alert(1))',
    '[x](javascript&#58;alert(1))',
    '[x](jav&#x09;ascript:alert(1))',
    '[x](<javascript:alert(1)>)',
  ])('does not make %s into a link, and keeps its words', (text) => {
    const html = shown(text)
    expect(html).not.toContain('<a ')
    expect(html).toContain('data-pw-refused-link')
    expect(html).toContain('>x</span>')
    expectOnlyText(html)
  })

  it('shows a picture as its words, and loads nothing', () => {
    const html = shown(
      '![pixel](https://evil.example/p.png)\n\n![pixel](https://evil.example/p.png "a title")',
    )
    const notALink =
      '<span data-pw-refused-link="true" title="这个链接不是可以打开的地址，已按文字显示。">'
    // Its address is not even shown: a page of the interface loads nothing from anywhere but its own host.
    expect(html).toBe(`<div><p>${notALink}pixel</span></p><p>${notALink}pixel</span></p></div>`)
    expect(html).not.toContain('src=')
    expect(html).not.toContain('evil.example')
  })

  it('keeps code as code, whatever is in it', () => {
    const html = shown('```\n<script>alert(1)</script>\n```\n\n`<img src=x onerror=alert(1)>`')
    expect(html).toContain('data-pw-lang=""')
    expect(html).toContain('<pre tabindex="0"><code>&lt;script&gt;alert(1)&lt;/script&gt;</code>')
    expect(html).toContain('aria-label="复制代码"')
    expect(html).toContain('<code>&lt;img src=x onerror=alert(1)&gt;</code>')
    expectOnlyText(html)
  })

  it('draws a diagram nowhere: its source is shown as what it is', () => {
    const html = shown('```mermaid\ngraph TD; A-->B;\n```')
    expect(html).toContain('data-pw-lang="text"')
    expect(html).toContain('<code>graph TD; A--&gt;B;</code>')
    expectOnlyText(html)
  })

  it("shows a table's cells as words", () => {
    const html = shown(
      '| <img src=x onerror=alert(1)> | b |\n| --- | --- |\n| <script>alert(1)</script> | d |',
    )
    expect(html).toContain('<th>&lt;img src=x onerror=alert(1)&gt;</th>')
    expect(html).toContain('<th>b</th>')
    expect(html).toContain('<td>&lt;script&gt;alert(1)&lt;/script&gt;</td>')
    expect(html).toContain('<td>d</td>')
    expectOnlyText(html)
  })

  it('says what the language of a piece of code is, in an attribute and as words', () => {
    expect(shown('```ts "onload="alert(1)\nlet x = 1\n```')).toContain('data-pw-lang="ts"')
    // The first 24 letters of it, as words.
    expect(shown('```"><script>alert(1)</script>\nlet x = 1\n```')).toContain(
      'data-pw-lang="&quot;&gt;&lt;script&gt;alert(1)&lt;/scri"',
    )
  })
})

describe('a revision suggestion', () => {
  const SUGGESTION = [
    '```suggestion id=sug_1 author=coworker@a.test',
    '<<<',
    'the line that is',
    '===',
    'the line it would be',
    '>>>',
    '```',
  ].join('\n')

  it('shows what the text is and what it would be, and whose suggestion it is', () => {
    const html = shown(SUGGESTION)
    expect(html).toContain('<aside data-pw-suggestion="sug_1"')
    expect(html).toContain('<div data-pw-diff="del">')
    expect(html).toContain('<div data-pw-diff="add">')
    expect(html).toContain('the line that is')
    expect(html).toContain('the line it would be')
    expect(html).toContain('a.test')
    expect(html).not.toContain('data-pw-decide')
    expectOnlyText(html)
  })

  it('says a suggestion that only adds without an empty line of what the text was', () => {
    const html = shown(
      [
        '```suggestion id=sug_2 author=coworker@a.test',
        '<<<',
        '',
        '===',
        'brand new words',
        '>>>',
        '```',
      ].join('\n'),
    )
    expect(html).toContain('<div data-pw-diff="add">')
    expect(html).toContain('brand new words')
    expect(html).not.toContain('data-pw-diff="del"')
    expectOnlyText(html)
  })

  it('is to be taken or turned down by whoever may, and only read by everybody else', () => {
    const decided: [string, 'accept' | 'reject'][] = []
    const html = renderToStaticMarkup(
      <Markdown
        text={SUGGESTION}
        bare
        deciding={{
          canDecide: true,
          busy: new Set(),
          decide: (id, decision) => decided.push([id, decision]),
        }}
      />,
    )
    expect(html).toContain('data-pw-decide="accept"')
    expect(html).toContain('data-pw-decide="reject"')
    expect(decided).toEqual([])
    const read = renderToStaticMarkup(
      <Markdown
        text={SUGGESTION}
        bare
        deciding={{ canDecide: false, busy: new Set(), decide: () => undefined }}
      />,
    )
    expect(read).not.toContain('data-pw-decide')
    expect(read).toBe(shown(SUGGESTION))
  })

  it('is said as words too, whatever is in its name or in what it suggests', () => {
    const html = shown(
      '```suggestion id="><img src=x onerror=alert(1)> author=<svg onload=alert(1)>\n<<<\n<script>alert(1)</script>\n===\n<a href=javascript:alert(1)>x</a>\n>>>\n```',
    )
    expect(html).not.toMatch(/<(img|svg|script|a)\b/)
    expect(html).toContain('data-pw-suggestion="&quot;&gt;&lt;img"')
    expectOnlyText(html)
  })
})

describe("the host's own notes", () => {
  it('are not shown', () => {
    const html = renderToStaticMarkup(
      <Markdown
        text={'<!-- blk:abc123 -->\nfirst\n\n<!-- body_doc:obj:doc:spc_1:d_1 -->\nsecond'}
      />,
    )
    expect(html).toBe('<div><p>first</p><p>second</p></div>')
    // A note that is never ended takes nothing with it that is shown: what follows it is not shown either.
    expect(
      renderToStaticMarkup(
        <Markdown text={'<!-- blk:abc123 -->\n<!-- <script>alert(1)</script>'} />,
      ),
    ).toBe('<div></div>')
  })
})
