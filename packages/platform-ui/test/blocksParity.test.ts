/**
 * The parser the server writes blocks with and the one the page reads
 * previews with agree about what a Markdown text is: the same blocks, the
 * same words, the same tables and the same list items.
 */
import { describe, expect, it } from 'vitest'
import type { Node as PMNode } from '@tiptap/pm/model'
import {
  blocksFromMarkdown,
  markdownOfBlock,
} from '@coworker/platform-core/doc-blocks'
import { createPlatformDocSchema } from '@coworker/platform-core/doc-schema'
import { blocksOf, type Block } from '../src/markdownBlocks.js'

const schema = createPlatformDocSchema()

const textOfBlock = (block: Block): string => {
  switch (block.t) {
    case 'heading':
    case 'paragraph':
      return inlineText(block.in)
    case 'code':
      return block.text
    case 'quote':
      return block.blocks.map(textOfBlock).join('\n')
    case 'list':
      return block.items.map((item) => item.blocks.map(textOfBlock).join('\n')).join('\n')
    case 'table':
      return [...block.head, ...block.rows.flat()].join(' ')
    case 'hr':
    case 'suggestion':
      return ''
  }
}

const inlineText = (inline: { t: string; text?: string; in?: unknown[] }[]): string =>
  inline
    .map((piece) => {
      if (piece.t === 'text' || piece.t === 'code') return piece.text ?? ''
      if (piece.t === 'break') return '\n'
      return inlineText((piece.in ?? []) as { t: string; text?: string; in?: unknown[] }[])
    })
    .join('')

const kindOfCore = (node: PMNode): string => {
  switch (node.type.name) {
    case 'heading':
      return 'heading'
    case 'paragraph':
      return 'paragraph'
    case 'codeBlock':
      return 'code'
    case 'blockquote':
      return 'quote'
    case 'bulletList':
    case 'orderedList':
    case 'taskList':
      return 'list'
    case 'horizontalRule':
      return 'hr'
    case 'table':
      return 'table'
    default:
      return node.type.name
  }
}

describe('the two Markdown readers', () => {
  const samples = [
    '# 标题\n\n一段 **粗体**、*斜体*、~~删除~~ 与 `代码` 和 [链接](https://example.test/a)。',
    '- 一\n- 二\n  - 嵌套\n\n1. 甲\n2. 乙',
    '- [ ] 待办一\n- [x] 待办二',
    '> 引用的话\n>\n> 第二段',
    '---',
    '| 列一 | 列二 |\n| --- | --- |\n| a | b |\n| c | d |',
    '```ts\nconst value = 1\n```',
  ]

  it.each(samples)('reads the same blocks and words: %s', (markdown) => {
    const page = blocksOf(markdown)
    const server = blocksFromMarkdown(markdown, schema)
    expect(server.map(kindOfCore)).toEqual(page.map((block) => block.t))
    expect(server.map((node) => markdownOfBlock(node)).join('\n\n')).toBe(
      canonicalOf(markdown),
    )
    expect(page.map(textOfBlock).join('').replace(/\s+/g, '')).toBe(
      server
        .map((node) => node.textContent)
        .join('')
        .replace(/\s+/g, ''),
    )
  })
})

/** The shape of a Markdown text as the server writes it after reading it. */
const canonicalOf = (markdown: string): string =>
  blocksFromMarkdown(markdown, schema)
    .map((node) => markdownOfBlock(node))
    .join('\n\n')
