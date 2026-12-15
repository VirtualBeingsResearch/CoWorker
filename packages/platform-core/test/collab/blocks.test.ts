import { describe, expect, it } from 'vitest'
import {
  ALL_ACCEPTED,
  AS_IT_STANDS,
  blocksFromMarkdown,
  markdownOfBlock,
} from '../../src/collab/blocks.js'
import {
  createPlatformDocSchema,
  SUGGESTION_DELETE,
  SUGGESTION_INSERT,
} from '../../src/collab/schema.js'

const schema = createPlatformDocSchema()

const roundTrip = (markdown: string): string =>
  blocksFromMarkdown(markdown, schema)
    .map((node) => markdownOfBlock(node))
    .join('\n\n')

describe('Markdown and blocks', () => {
  it('round-trips headings, paragraphs, lists, quotations, code, tables and dividers', () => {
    const markdown = [
      '# 标题',
      '',
      '第一段 **粗体**、*斜体*、~~删除~~、`代码` 与 [链接](https://example.test/a)。',
      '',
      '- 一',
      '- 二',
      '  - 嵌套',
      '',
      '1. 甲',
      '2. 乙',
      '',
      '- [ ] 待办一',
      '- [x] 待办二',
      '',
      '> 引用 **粗体**',
      '',
      '---',
      '',
      '| 列一 | 列二 |',
      '| --- | --- |',
      '| a | b |',
      '',
      '~~~ts',
      'const a = 1',
      '~~~',
    ].join('\n')
    const nodes = blocksFromMarkdown(markdown, schema)
    expect(nodes.map((node) => node.type.name)).toEqual([
      'heading',
      'paragraph',
      'bulletList',
      'orderedList',
      'taskList',
      'blockquote',
      'horizontalRule',
      'table',
      'codeBlock',
    ])
    expect(nodes.map((node) => markdownOfBlock(node)).join('\n\n')).toBe(markdown)
    // What is read twice is the same document both times.
    expect(roundTrip(roundTrip(markdown))).toBe(roundTrip(markdown))
  })

  it('keeps a backslash escape as the letter it protects', () => {
    const [paragraph] = blocksFromMarkdown('不是 \\*斜体\\* 也不是 \\[链接\\](url)', schema)
    expect(markdownOfBlock(paragraph!)).toBe('不是 \\*斜体\\* 也不是 \\[链接\\](url)')
    expect(paragraph!.textContent).toBe('不是 *斜体* 也不是 [链接](url)')
  })

  it('keeps the file of a code block in its fence info', () => {
    const markdown = '~~~typescript filename="retry-backoff.ts"\nconst x = 1\n~~~'
    const [code] = blocksFromMarkdown(markdown, schema)
    expect(code!.type.name).toBe('codeBlock')
    expect(code!.attrs).toMatchObject({
      language: 'typescript',
      filename: 'retry-backoff.ts',
    })
    expect(markdownOfBlock(code!)).toBe(markdown)
    const [plain] = blocksFromMarkdown('~~~ts filename=retry-backoff.ts\nx\n~~~', schema)
    expect(plain!.attrs.filename).toBe('retry-backoff.ts')
    const [unnamed] = blocksFromMarkdown('~~~ts\nx\n~~~', schema)
    expect(unnamed!.attrs.filename).toBeNull()
    const [namedOnly] = blocksFromMarkdown('~~~filename="space name.ts"\nx\n~~~', schema)
    expect(namedOnly!.attrs).toMatchObject({ language: null, filename: 'space name.ts' })
    expect(markdownOfBlock(namedOnly!)).toBe('~~~filename="space name.ts"\nx\n~~~')
  })

  it('closes and merges the marks left after suggestions are filtered', () => {
    const bold = schema.marks.bold!.create()
    const insert = schema.marks[SUGGESTION_INSERT]!.create({
      suggestionId: 'sug_1',
      authorId: 'acc_1',
    })
    const remove = schema.marks[SUGGESTION_DELETE]!.create({
      suggestionId: 'sug_1',
      authorId: 'acc_1',
    })
    const paragraph = schema.node('paragraph', null, [
      schema.text('粗题', [bold]),
      schema.text('建议', [insert]),
      schema.text('后续', [bold]),
      schema.text('去', [bold, remove]),
      schema.text('尾', [bold]),
    ])
    const block = schema.nodes.paragraph!.create(null, paragraph.content)
    expect(markdownOfBlock(block, AS_IT_STANDS)).toBe('**粗题后续去尾**')
    expect(markdownOfBlock(block, ALL_ACCEPTED)).toBe('**粗题**建议**后续尾**')
    // Reading the text back gives the same words with the marks intact.
    const [read] = blocksFromMarkdown('**粗题**建议**后续**', schema)
    expect(read!.textContent).toBe('粗题建议后续')
    expect(read!.child(0).marks.map((mark) => mark.type.name)).toEqual(['bold'])
    expect(read!.child(1).marks).toEqual([])
    expect(read!.child(2).marks.map((mark) => mark.type.name)).toEqual(['bold'])
  })

  it('does not turn an unsafe link into a link mark', () => {
    const [paragraph] = blocksFromMarkdown('[点我](javascript:alert(1))', schema)
    expect(paragraph!.childCount).toBe(1)
    expect(paragraph!.child(0).marks).toEqual([])
    expect(paragraph!.textContent).toBe('点我')
  })

  it('reads and writes a drive image as a platform image block', () => {
    const markdown = '![一张图](obj:drive:spc_1:n_1 "图注")'
    const [image] = blocksFromMarkdown(markdown, schema)
    expect(image!.type.name).toBe('platformImage')
    expect(image!.attrs).toMatchObject({
      drive_uri: 'obj:drive:spc_1:n_1',
      alt: '一张图',
      caption: '图注',
    })
    expect(markdownOfBlock(image!)).toBe(markdown)
    // An address outside the drive is not an image of the platform.
    const [paragraph] = blocksFromMarkdown('![x](https://example.test/a.png)', schema)
    expect(paragraph!.type.name).toBe('paragraph')
  })
})
