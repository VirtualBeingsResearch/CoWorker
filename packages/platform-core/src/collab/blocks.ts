/**
 * Blocks as Markdown, and Markdown as blocks.
 *
 * A document is exchanged with people and with agents as Markdown, one
 * top-level block at a time: a heading, a paragraph, a list, a quotation or a
 * passage of code. What is read and written is the text of a block and the
 * kind of block it is. Inline formatting (bold, links, code spans) is not
 * carried across this boundary.
 *
 * The same rendering decides what a block says when a suggestion in it is
 * counted and when it is not: a block as it stands has the text proposed to
 * go still in it, and does not yet have the text proposed to be added.
 */
import type { Node as PMNode, Schema } from '@tiptap/pm/model'
import { SUGGESTION_DELETE, SUGGESTION_INSERT } from './schema.js'

/** How the text under a suggestion's marks is counted: `true` keeps it. */
export type SuggestionPolicy = (kind: 'insert' | 'delete', suggestionId: string) => boolean

/**
 * The block as it stands: what is proposed to go is still there, and what is
 * proposed to be added is not yet. It is also the block as it would be with
 * every suggestion declined.
 */
export const AS_IT_STANDS: SuggestionPolicy = (kind) => kind === 'delete'

/** The block as it would be with every suggestion accepted. */
export const ALL_ACCEPTED: SuggestionPolicy = (kind) => kind === 'insert'

export interface MarkdownBlock {
  kind: 'heading' | 'paragraph' | 'codeBlock' | 'blockquote' | 'bulletList' | 'orderedList'
  /** For a heading: how many `#` it was written with. */
  level?: number
  text: string
  /** For code: the word after the opening fence, such as `txt` or `ts`. */
  language?: string
  /** For a list: its items. */
  items?: string[]
}

const HEADING = /^(#{1,6})\s+(.*)$/
const BULLET = /^\s*[-*+]\s+(.*)$/
const ORDERED = /^\s*\d{1,9}[.)]\s+(.*)$/
const QUOTE = /^\s*>\s?(.*)$/

/** Cuts Markdown into top-level blocks. */
export function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
  const lines = markdown.replaceAll(/\r\n?/g, '\n').split('\n')
  const blocks: MarkdownBlock[] = []
  const run = (pattern: RegExp) => {
    const found: string[] = []
    while (at < lines.length) {
      const match = pattern.exec(lines[at]!)
      if (!match) break
      found.push(match[1]!.trim())
      at += 1
    }
    return found
  }
  let at = 0
  while (at < lines.length) {
    const line = lines[at]!
    if (!line.trim()) {
      at += 1
      continue
    }
    const fence = /^(\x60{3,}|~{3,})/.exec(line)
    if (fence) {
      const marker = fence[1]!
      const language = line.slice(marker.length).trim()
      const body: string[] = []
      at += 1
      while (at < lines.length && !lines[at]!.startsWith(marker)) {
        body.push(lines[at]!)
        at += 1
      }
      // Past the closing fence, or past the end of code that was left open.
      at += 1
      blocks.push({ kind: 'codeBlock', text: body.join('\n'), language: language || undefined })
      continue
    }
    const heading = HEADING.exec(line)
    if (heading) {
      at += 1
      blocks.push({ kind: 'heading', level: heading[1]!.length, text: heading[2]!.trim() })
      continue
    }
    const bullet = BULLET.exec(line)
    if (bullet) {
      const items = run(BULLET)
      blocks.push({ kind: 'bulletList', text: items.join('\n'), items })
      continue
    }
    const ordered = ORDERED.exec(line)
    if (ordered) {
      const items = run(ORDERED)
      blocks.push({ kind: 'orderedList', text: items.join('\n'), items })
      continue
    }
    const quote = QUOTE.exec(line)
    if (quote) {
      const quoted = run(QUOTE)
      blocks.push({ kind: 'blockquote', text: quoted.join('\n') })
      continue
    }
    // A paragraph runs to the next blank line or the start of another block.
    const paragraph: string[] = []
    while (at < lines.length) {
      const next = lines[at]!
      if (
        !next.trim() ||
        /^(?:\x60{3,}|~{3,})/.test(next) ||
        HEADING.test(next) ||
        BULLET.test(next) ||
        ORDERED.test(next) ||
        QUOTE.test(next)
      )
        break
      paragraph.push(next.trim())
      at += 1
    }
    blocks.push({ kind: 'paragraph', text: paragraph.join(' ') })
  }
  return blocks
}

/** The nodes of the blocks of a Markdown text, in a document of `schema`. */
export function blocksFromMarkdown(markdown: string, schema: Schema): PMNode[] {
  const text = (value: string) => (value ? [schema.text(value)] : [])
  const list = (kind: 'bulletList' | 'orderedList', items: string[]) =>
    schema.node(
      kind,
      null,
      items.map((item) =>
        schema.node('listItem', null, [schema.node('paragraph', null, text(item))]),
      ),
    )
  return parseMarkdownBlocks(markdown).map((block): PMNode => {
    switch (block.kind) {
      case 'heading':
        return schema.node('heading', { level: block.level ?? 1 }, text(block.text))
      case 'codeBlock':
        return schema.node('codeBlock', { language: block.language ?? null }, text(block.text))
      case 'bulletList':
        return list('bulletList', block.items ?? [])
      case 'orderedList':
        return list('orderedList', block.items ?? [])
      case 'blockquote':
        return schema.node('blockquote', null, [schema.node('paragraph', null, text(block.text))])
      default:
        return schema.node('paragraph', null, text(block.text))
    }
  })
}

/**
 * The text under a node, with the text of the suggestions `policy` leaves out
 * left out.
 */
export function textUnder(node: PMNode, policy: SuggestionPolicy): string {
  let out = ''
  node.descendants((child) => {
    if (child.type.name === 'hardBreak') {
      out += '\n'
      return false
    }
    if (!child.isText || !child.text) return true
    const inserted = child.marks.find((mark) => mark.type.name === SUGGESTION_INSERT)
    const removed = inserted
      ? undefined
      : child.marks.find((mark) => mark.type.name === SUGGESTION_DELETE)
    const mark = inserted ?? removed
    if (mark && !policy(inserted ? 'insert' : 'delete', String(mark.attrs.suggestionId)))
      return false
    out += child.text
    return false
  })
  return out
}

/** A block as Markdown, with its text counted as `policy` says. */
export function markdownOfBlock(block: PMNode, policy: SuggestionPolicy = AS_IT_STANDS): string {
  switch (block.type.name) {
    case 'heading':
      return `${'#'.repeat(Number(block.attrs.level ?? 1))} ${textUnder(block, policy)}`
    case 'codeBlock': {
      const code = textUnder(block, policy)
      // A fence longer than any run of its own character inside the code.
      const longest = Math.max(2, ...(code.match(/~+/g) ?? []).map((run) => run.length))
      const fence = '~'.repeat(longest + 1)
      const language = typeof block.attrs.language === 'string' ? block.attrs.language : ''
      return `${fence}${language}\n${code}\n${fence}`
    }
    case 'bulletList':
    case 'orderedList': {
      // An item whose every word is proposed to be added is not there yet.
      const said: string[] = []
      for (const item of block.children) {
        const words = item.children.map((paragraph) => textUnder(paragraph, policy)).join(' ')
        if (words.trim()) said.push(words)
      }
      const marker = block.type.name === 'bulletList' ? () => '- ' : (at: number) => `${at + 1}. `
      return said.map((words, at) => `${marker(at)}${words}`).join('\n')
    }
    case 'blockquote':
      return block.children
        .map((paragraph) => `> ${textUnder(paragraph, policy)}`)
        .filter((line) => line !== '> ')
        .join('\n')
    default:
      return textUnder(block, policy)
  }
}
