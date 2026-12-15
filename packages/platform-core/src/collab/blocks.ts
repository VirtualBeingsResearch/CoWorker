/**
 * Blocks as Markdown, and Markdown as blocks.
 *
 * A document is exchanged with people and with agents as Markdown, one
 * top-level block at a time: headings, paragraphs, lists, task lists,
 * quotations, code, tables and dividers, with the few marks a line of prose
 * carries. The parser and the writer are shared by the server and the page:
 * what one reads is what the other writes, as closely as the syntax allows.
 *
 * The same rendering decides what a block says when a suggestion in it is
 * counted and when it is not: a block as it stands has the text proposed to
 * go still in it, and does not yet have the text proposed to be added.
 */
import type { Mark, Node as PMNode, Schema } from '@tiptap/pm/model'
import { parseCanonicalUri } from '../canonicalUri.js'
import { isSafeDocLink, SUGGESTION_DELETE, SUGGESTION_INSERT } from './schema.js'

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
  kind:
    | 'heading'
    | 'paragraph'
    | 'codeBlock'
    | 'blockquote'
    | 'bulletList'
    | 'orderedList'
    | 'taskList'
    | 'horizontalRule'
    | 'table'
    | 'image'
  /** For a heading: how many `#` it was written with. */
  level?: number
  text: string
  /** For code: the word after the opening fence, such as `txt` or `ts`. */
  language?: string
  /** For code: the file the code is written in, when it names one. */
  filename?: string
  /** For a list: its items. */
  items?: string[]
  /** For a table: the cells of its first row, then of the rows after it. */
  head?: string[]
  rows?: string[][]
  /** For an image: where in the drive it is, and its caption. */
  uri?: string
  caption?: string | null
}

// ---- The pieces of a line ---------------------------------------------------

type Inline =
  | { t: 'text'; text: string; literal?: boolean }
  | { t: 'code'; text: string }
  | { t: 'strong'; in: Inline[] }
  | { t: 'em'; in: Inline[] }
  | { t: 'del'; in: Inline[] }
  | { t: 'link'; href: string; in: Inline[] }
  | { t: 'break' }

type RichBlock =
  | { t: 'heading'; level: number; in: Inline[] }
  | { t: 'paragraph'; in: Inline[] }
  | { t: 'code'; text: string; lang: string; filename: string }
  | { t: 'quote'; blocks: RichBlock[] }
  | {
      t: 'list'
      ordered: boolean
      start: number
      items: { blocks: RichBlock[]; done: boolean | null }[]
    }
  | { t: 'hr' }
  | { t: 'table'; head: Inline[][]; rows: Inline[][][] }
  | { t: 'image'; uri: string; alt: string; caption: string | null }

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*(.*)$/
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/
const RULE = /^ {0,3}([-*_])(\s*\1){2,}\s*$/
const QUOTE = /^ {0,3}>\s?(.*)$/
const BULLET = /^( {0,3})([-*+])\s+(.*)$/
const NUMBERED = /^( {0,3})(\d{1,9})[.)]\s+(.*)$/
const TASK = /^\[( |x|X)\]\s+(.*)$/
const TABLE_DIVIDER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/
const TABLE_ROW = /^\s*\|.*\|\s*$/
const IMAGE = /^ {0,3}!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)\s*$/
const COMMENT = /^<!--/
const BLANK = /^\s*$/

const cellsOf = (line: string): string[] => {
  const inner = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  const cells: string[] = []
  let cell = ''
  for (let at = 0; at < inner.length; at += 1) {
    const letter = inner[at]
    if (letter === '\\' && inner[at + 1] === '|') {
      cell += '|'
      at += 1
    } else if (letter === '|') {
      cells.push(cell.trim())
      cell = ''
    } else cell += letter ?? ''
  }
  cells.push(cell.trim())
  return cells
}

const isDriveImageUri = (uri: string): boolean => {
  const parsed = parseCanonicalUri(uri)
  return parsed?.kind === 'object' && parsed.module === 'drive' && !parsed.anchor
}

const FILENAME_INFO = /(?:^|\s)filename=("(?:[^"\\]|\\.)*"|\S+)/

/** The language and filename a fenced code block's info string names. */
const codeInfoOf = (info: string): { lang: string; filename: string } => {
  const trimmed = info.trim()
  const first = trimmed.split(/\s+/)[0] ?? ''
  const named = FILENAME_INFO.exec(trimmed)
  let filename = ''
  if (named) {
    const raw = named[1]!
    if (raw.startsWith('"')) {
      try {
        const parsed: unknown = JSON.parse(raw)
        if (typeof parsed === 'string') filename = parsed
      } catch {
        filename = ''
      }
    } else filename = raw
  }
  return {
    lang: first.startsWith('filename=') ? '' : first,
    filename: filename.replace(/[\r\n]+/g, ' ').trim(),
  }
}

// ---- The marks of a line -----------------------------------------------------

const CODE = /`+/
const ESCAPE = /\\([\\`*_{}[\]()#+\-.!~|>])/
const LINK =
  /!?\[(?:[^[\]\\]|\\.)*\]\(\s*(<[^>\s]*>|(?:[^()\s]|\([^()\s]*\))+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/
const BARE = /https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"\]*_~]/

type Match = RegExpExecArray

const earliest = (...found: (Match | null)[]): Match | null =>
  found.filter((one): one is Match => one !== null).sort((a, b) => a.index - b.index)[0] ?? null

const inlineOf = (text: string, links = true): Inline[] => {
  const out: Inline[] = []
  let rest = text
  let plain = ''
  const flush = (): void => {
    if (!plain) return
    out.push({ t: 'text', text: plain })
    plain = ''
  }
  while (rest) {
    const escape = ESCAPE.exec(rest)
    const code = CODE.exec(rest)
    const link = links ? LINK.exec(rest) : null
    const bare = links ? BARE.exec(rest) : null
    const first = earliest(escape, code, link, bare)
    if (!first) {
      plain += rest
      break
    }
    plain += rest.slice(0, first.index)
    rest = rest.slice(first.index)
    if (first === escape) {
      flush()
      out.push({ t: 'text', text: escape![1]!, literal: true })
      rest = rest.slice(escape![0].length)
      continue
    }
    if (first === code) {
      const run = code![0]
      const end = rest.indexOf(run, run.length)
      if (end === -1) {
        plain += rest[0]!
        rest = rest.slice(1)
        continue
      }
      flush()
      out.push({ t: 'code', text: rest.slice(run.length, end).replace(/\n/g, ' ') })
      rest = rest.slice(end + run.length)
      continue
    }
    if (first === link) {
      const whole = link![0]
      const image = whole.startsWith('!')
      const at = whole.indexOf('](')
      const label = whole.slice(image ? 2 : 1, at)
      const href =
        whole
          .slice(at + 2, whole.length - 1)
          .trim()
          .replace(/^<|>$/g, '')
          .split(/\s+/)[0] ?? ''
      flush()
      const inside = inlineOf(label, false)
      if (image) out.push(...inside)
      else out.push({ t: 'link', href, in: inside })
      rest = rest.slice(whole.length)
      continue
    }
    const href = bare![0]
    flush()
    out.push({ t: 'link', href, in: [{ t: 'text', text: href }] })
    rest = rest.slice(href.length)
  }
  flush()
  return emphasise(out)
}

type Run = { t: 'run'; chars: string }
type Token = Inline | Run

const RUN = /\*+|_+|~+/g

function tokensOf(inl: Inline[]): Token[] {
  const out: Token[] = []
  for (const piece of inl) {
    if (piece.t !== 'text' || piece.literal) {
      out.push(piece)
      continue
    }
    let at = 0
    for (const run of piece.text.matchAll(RUN)) {
      if (run.index > at) out.push({ t: 'text', text: piece.text.slice(at, run.index) })
      out.push({ t: 'run', chars: run[0] })
      at = run.index + run[0].length
    }
    if (at < piece.text.length) out.push({ t: 'text', text: piece.text.slice(at) })
  }
  return out
}

type Kind = 'em' | 'strong' | 'del' | 'both'

const KIND: Record<string, readonly (Kind | undefined)[]> = {
  '*': [undefined, 'em', 'strong', 'both'],
  _: [undefined, 'em', 'strong', 'both'],
  '~': [undefined, undefined, 'del'],
}

interface Side {
  space: boolean
  word: boolean
}

const INLINE: Side = { space: false, word: false }

const sideOf = (letter: string | undefined): Side | undefined =>
  letter === undefined ? undefined : { space: /\s/.test(letter), word: /\w/.test(letter) }

const letterOf = (token: Token | undefined, first: boolean): string | undefined => {
  if (!token) return undefined
  if (token.t === 'text') return (first ? token.text[0] : token.text.at(-1)) ?? ''
  if (token.t === 'run') return first ? token.chars[0] : token.chars.at(-1)
  return ''
}

function emphasise(inl: Inline[]): Inline[] {
  const tokens = tokensOf(inl)
  const open: { at: number; char: string; kind: Kind }[] = []
  for (let at = 0; at < tokens.length;) {
    const token = tokens[at]!
    if (token.t !== 'run') {
      at += 1
      continue
    }
    const char = token.chars[0]!
    const kind = KIND[char]?.[token.chars.length]
    if (!kind) {
      at += 1
      continue
    }
    const before = sideOf(letterOf(tokens[at - 1], false)) ?? INLINE
    const after = sideOf(letterOf(tokens[at + 1], true)) ?? INLINE
    const closes = at > 0 && !before.space && !after.word
    const opens = at < tokens.length - 1 && !after.space && !before.word
    const under = closes ? open.findLastIndex((one) => one.char === char && one.kind === kind) : -1
    if (under !== -1) {
      const from = open[under]!.at
      open.length = under
      const inside = emphasise(tokens.slice(from + 1, at) as Inline[])
      tokens.splice(
        from,
        at - from + 1,
        kind === 'both' ? { t: 'strong', in: [{ t: 'em', in: inside }] } : { t: kind, in: inside },
      )
      at = from + 1
      continue
    }
    if (opens) open.push({ at, char, kind })
    at += 1
  }
  const out: Inline[] = []
  for (const token of tokens) {
    const piece: Inline = token.t === 'run' ? { t: 'text', text: token.chars } : token
    const last = out.at(-1)
    if (piece.t === 'text' && last?.t === 'text')
      out[out.length - 1] = { t: 'text', text: last.text + piece.text }
    else out.push(piece)
  }
  return out
}

// ---- Blocks -----------------------------------------------------------------

function readBlocks(lines: string[], depth = 0): RichBlock[] {
  const out: RichBlock[] = []
  let paragraph: string[] = []
  let index = 0

  const endParagraph = (): void => {
    if (!paragraph.length) return
    const kept = paragraph
    paragraph = []
    out.push({ t: 'paragraph', in: inlineOf(kept.join(' ')) })
  }

  while (index < lines.length) {
    const line = lines[index] ?? ''
    if (BLANK.test(line)) {
      endParagraph()
      index += 1
      continue
    }
    if (COMMENT.test(line)) {
      endParagraph()
      while (index < lines.length && !lines[index]!.includes('-->')) index += 1
      index += 1
      continue
    }
    const image = IMAGE.exec(line)
    if (image && isDriveImageUri(image[2] ?? '')) {
      endParagraph()
      out.push({
        t: 'image',
        alt: image[1] ?? '',
        uri: image[2]!,
        caption: image[3] ?? null,
      })
      index += 1
      continue
    }
    const fence = FENCE.exec(line)
    if (fence) {
      endParagraph()
      const mark = fence[1]!
      const { lang, filename } = codeInfoOf(fence[2] ?? '')
      const body: string[] = []
      index += 1
      while (index < lines.length) {
        const inner = lines[index]!
        if (new RegExp(`^ {0,3}${mark[0]}{${mark.length},}\\s*$`).test(inner)) {
          index += 1
          break
        }
        body.push(inner)
        index += 1
      }
      out.push({ t: 'code', text: body.join('\n'), lang, filename })
      continue
    }
    const heading = HEADING.exec(line)
    if (heading) {
      endParagraph()
      out.push({
        t: 'heading',
        level: heading[1]!.length,
        in: inlineOf(heading[2] ?? ''),
      })
      index += 1
      continue
    }
    if (RULE.test(line)) {
      endParagraph()
      out.push({ t: 'hr' })
      index += 1
      continue
    }
    const quote = QUOTE.exec(line)
    if (quote) {
      endParagraph()
      const inner: string[] = []
      while (index < lines.length) {
        const found = QUOTE.exec(lines[index]!)
        if (!found) break
        inner.push(found[1] ?? '')
        index += 1
      }
      out.push({ t: 'quote', blocks: readBlocks(inner, depth + 1) })
      continue
    }
    const bullet = BULLET.exec(line)
    const numbered = bullet ? null : NUMBERED.exec(line)
    if (bullet || numbered) {
      endParagraph()
      const marker = bullet ?? numbered!
      const indent = marker[1]!.length
      const width = bullet ? bullet[2]!.length + 1 : (numbered![2] ?? '').length + 2
      const own = bullet ? BULLET : NUMBERED
      const other = bullet ? NUMBERED : BULLET
      const taken: { lines: string[]; done: boolean | null }[] = []
      while (index < lines.length) {
        const at = lines[index] ?? ''
        if (BLANK.test(at)) {
          const next = lines[index + 1]
          if (next === undefined || !/^ {2,}\S/.test(next)) break
          taken[taken.length - 1]?.lines.push('')
          index += 1
          continue
        }
        const here = at.length - at.trimStart().length < indent + width
        const mine = own.exec(at)
        if (mine && here) {
          const task = TASK.exec(mine[3] ?? '')
          taken.push({
            done: task ? task[1] !== ' ' : null,
            lines: [task ? (task[2] ?? '') : (mine[3] ?? '')],
          })
          index += 1
          continue
        }
        if (other.exec(at) && here) break
        if (taken.length === 0 || (!/^\s/.test(at) && /^(#{1,6}\s|```|~~~|>)/.test(at))) break
        taken[taken.length - 1]!.lines.push(at.replace(new RegExp(`^ {0,${indent + width}}`), ''))
        index += 1
      }
      out.push({
        t: 'list',
        ordered: !bullet,
        start: bullet ? 1 : Number(numbered![2] ?? 1),
        items: taken.map(({ lines, done }) => ({ done, blocks: readBlocks(lines, depth + 1) })),
      })
      continue
    }
    if (
      TABLE_ROW.test(line) &&
      index + 1 < lines.length &&
      TABLE_DIVIDER.test(lines[index + 1] ?? '')
    ) {
      endParagraph()
      const head = cellsOf(line).map((cell) => inlineOf(cell))
      const rows: Inline[][][] = []
      index += 2
      while (index < lines.length && TABLE_ROW.test(lines[index] ?? '')) {
        rows.push(cellsOf(lines[index]!).map((cell) => inlineOf(cell)))
        index += 1
      }
      out.push({ t: 'table', head, rows })
      continue
    }
    paragraph.push(line)
    index += 1
  }
  endParagraph()
  return out
}

// ---- Nodes from blocks -------------------------------------------------------

const markWith = (marks: readonly Mark[], mark: Mark): readonly Mark[] => mark.addToSet(marks)

function inlineNodes(
  inline: readonly Inline[],
  schema: Schema,
  marks: readonly Mark[] = [],
): PMNode[] {
  const out: PMNode[] = []
  for (const piece of inline) {
    if (piece.t === 'text') {
      if (piece.text) out.push(schema.text(piece.text, marks))
      continue
    }
    if (piece.t === 'break') {
      out.push(schema.nodes.hardBreak!.create(null, null, marks))
      continue
    }
    if (piece.t === 'code') {
      const type = schema.marks.code
      if (piece.text)
        out.push(schema.text(piece.text, type ? markWith(marks, type.create()) : marks))
      continue
    }
    if (piece.t === 'strong' || piece.t === 'em' || piece.t === 'del') {
      const name = piece.t === 'strong' ? 'bold' : piece.t === 'em' ? 'italic' : 'strike'
      const type = schema.marks[name]
      out.push(...inlineNodes(piece.in, schema, type ? markWith(marks, type.create()) : marks))
      continue
    }
    if (piece.t === 'link') {
      const type = schema.marks.link
      const href = piece.href
      if (type && href && isSafeDocLink(href))
        out.push(
          ...inlineNodes(
            piece.in,
            schema,
            markWith(marks, type.create({ href, target: null, rel: null })),
          ),
        )
      else out.push(...inlineNodes(piece.in, schema, marks))
    }
  }
  return out
}

function nodesFromBlocks(blocks: readonly RichBlock[], schema: Schema): PMNode[] {
  const out: PMNode[] = []
  for (const block of blocks) out.push(...nodesFromBlock(block, schema))
  return out
}

function nodesFromBlock(block: RichBlock, schema: Schema): PMNode[] {
  switch (block.t) {
    case 'heading':
      return [schema.nodes.heading!.create({ level: block.level }, inlineNodes(block.in, schema))]
    case 'paragraph':
      return [schema.nodes.paragraph!.create(null, inlineNodes(block.in, schema))]
    case 'code':
      return [
        schema.nodes.codeBlock!.create(
          { language: block.lang || null, filename: block.filename || null },
          block.text ? [schema.text(block.text)] : [],
        ),
      ]
    case 'quote': {
      const inside = nodesFromBlocks(block.blocks, schema)
      return [
        schema.nodes.blockquote!.create(
          null,
          inside.length ? inside : [schema.nodes.paragraph!.create()],
        ),
      ]
    }
    case 'hr':
      return [schema.nodes.horizontalRule!.create()]
    case 'list': {
      const task = block.items.some((item) => item.done !== null)
      const container = task
        ? schema.nodes.taskList!
        : block.ordered
          ? schema.nodes.orderedList!
          : schema.nodes.bulletList!
      const itemType = task ? schema.nodes.taskItem! : schema.nodes.listItem!
      const items = block.items.map((item) => {
        const inside = nodesFromBlocks(item.blocks, schema)
        if (!inside.length || inside[0]!.type.name !== 'paragraph')
          inside.unshift(schema.nodes.paragraph!.create())
        return itemType.create(task ? { checked: item.done === true } : null, inside)
      })
      if (!items.length)
        items.push(
          itemType.create(task ? { checked: false } : null, [schema.nodes.paragraph!.create()]),
        )
      return [container.create(block.ordered && !task ? { start: block.start } : null, items)]
    }
    case 'table': {
      const row = (cells: Inline[][], header: boolean) =>
        schema.nodes.tableRow!.create(
          null,
          cells.map((cell) =>
            (header ? schema.nodes.tableHeader! : schema.nodes.tableCell!).create(null, [
              schema.nodes.paragraph!.create(null, inlineNodes(cell, schema)),
            ]),
          ),
        )
      const rows: PMNode[] = []
      if (block.head.length) rows.push(row(block.head, true))
      for (const cells of block.rows) rows.push(row(cells, false))
      if (!rows.length) rows.push(row([], true))
      return [schema.nodes.table!.create(null, rows)]
    }
    case 'image':
      return [
        schema.nodes.platformImage!.create({
          drive_uri: block.uri,
          alt: block.alt || null,
          caption: block.caption,
          width: null,
        }),
      ]
  }
}

/** The nodes of the blocks of a Markdown text, in a document of `schema`. */
export function blocksFromMarkdown(markdown: string, schema: Schema): PMNode[] {
  return nodesFromBlocks(readBlocks(markdown.replaceAll(/\r\n?/g, '\n').split('\n')), schema)
}

// ---- Blocks from Markdown (the older, flat reading) --------------------------

const plainInline = (inline: readonly Inline[]): string =>
  inline
    .map((piece) => {
      if (piece.t === 'text' || piece.t === 'code') return piece.text
      if (piece.t === 'break') return '\n'
      return plainInline(piece.in)
    })
    .join('')

const plainBlock = (block: RichBlock): string => {
  switch (block.t) {
    case 'heading':
    case 'paragraph':
      return plainInline(block.in)
    case 'code':
      return block.text
    case 'quote':
      return block.blocks.map(plainBlock).join('\n')
    case 'list':
      return block.items
        .map((item) =>
          item.blocks
            .map((inner) => (inner.t === 'paragraph' ? plainInline(inner.in) : plainBlock(inner)))
            .join('\n'),
        )
        .join('\n')
    case 'hr':
      return ''
    case 'table':
      return [
        ...block.head.map((cell) => plainInline(cell)),
        ...block.rows.map((row) => row.map((cell) => plainInline(cell)).join(' ')),
      ].join('\n')
    case 'image':
      return block.alt
  }
}

const legacyBlock = (block: RichBlock): MarkdownBlock => {
  switch (block.t) {
    case 'heading':
      return { kind: 'heading', level: block.level, text: plainInline(block.in) }
    case 'paragraph':
      return { kind: 'paragraph', text: plainInline(block.in) }
    case 'code':
      return {
        kind: 'codeBlock',
        text: block.text,
        ...(block.lang ? { language: block.lang } : {}),
        ...(block.filename ? { filename: block.filename } : {}),
      }
    case 'quote':
      return { kind: 'blockquote', text: block.blocks.map(plainBlock).join('\n') }
    case 'hr':
      return { kind: 'horizontalRule', text: '' }
    case 'list': {
      const task = block.items.some((item) => item.done !== null)
      const items = block.items.map((item) =>
        item.blocks
          .map((inner) => (inner.t === 'paragraph' ? plainInline(inner.in) : plainBlock(inner)))
          .join(' '),
      )
      return {
        kind: task ? 'taskList' : block.ordered ? 'orderedList' : 'bulletList',
        text: items.join('\n'),
        items,
      }
    }
    case 'table':
      return {
        kind: 'table',
        text: block.head.map((cell) => plainInline(cell)).join(' | '),
        head: block.head.map((cell) => plainInline(cell)),
        rows: block.rows.map((row) => row.map((cell) => plainInline(cell))),
      }
    case 'image':
      return {
        kind: 'image',
        text: block.alt,
        uri: block.uri,
        caption: block.caption,
      }
  }
}

/** Cuts Markdown into top-level blocks. */
export function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
  return readBlocks(markdown.replaceAll(/\r\n?/g, '\n').split('\n')).map(legacyBlock)
}

// ---- Text under a policy -----------------------------------------------------

const suggestionMarkOf = (node: PMNode): Mark | undefined =>
  node.marks.find(
    (mark) => mark.type.name === SUGGESTION_INSERT || mark.type.name === SUGGESTION_DELETE,
  )

const skippedBy = (node: PMNode, policy: SuggestionPolicy): boolean => {
  const mark = suggestionMarkOf(node)
  return (
    !!mark &&
    !policy(
      mark.type.name === SUGGESTION_INSERT ? 'insert' : 'delete',
      String(mark.attrs.suggestionId),
    )
  )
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
    if (skippedBy(child, policy)) return false
    out += child.text
    return false
  })
  return out
}

// ---- Markdown from nodes -----------------------------------------------------

const markSignature = (marks: readonly Mark[]): string =>
  JSON.stringify(
    marks
      .map((mark) => ({ name: mark.type.name, attrs: mark.attrs }))
      .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)),
  )

const nonSuggestionMarks = (node: PMNode): Mark[] =>
  node.marks
    .filter((mark) => mark.type.name !== SUGGESTION_INSERT && mark.type.name !== SUGGESTION_DELETE)
    .sort((left, right) =>
      left.type.name < right.type.name ? -1 : left.type.name > right.type.name ? 1 : 0,
    )

const escapeText = (text: string): string => text.replace(/([\\`*[\]~])/g, '\\$1')

const escapeBlockStart = (text: string): string =>
  /^(#{1,6}\s|[-+*]\s|\d+[.)]\s|>|```|~~~|\|)/.test(text) ? `\\${text}` : text

const codeSpan = (text: string): string => {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length))
  const fence = '`'.repeat(longest + 1)
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : ''
  return `${fence}${pad}${text}${pad}${fence}`
}

interface TextRun {
  text: string
  marks: Mark[]
}

function runsOf(node: PMNode, policy: SuggestionPolicy): TextRun[] {
  const runs: TextRun[] = []
  const push = (text: string, marks: readonly Mark[]): void => {
    if (!text) return
    const sorted = [...marks].sort((left, right) =>
      left.type.name < right.type.name ? -1 : left.type.name > right.type.name ? 1 : 0,
    )
    const last = runs.at(-1)
    if (last && markSignature(last.marks) === markSignature(sorted)) last.text += text
    else runs.push({ text, marks: sorted })
  }
  node.descendants((child) => {
    if (child.isText) {
      if (!child.text || skippedBy(child, policy)) return false
      push(child.text, nonSuggestionMarks(child))
      return false
    }
    if (child.type.name === 'hardBreak') {
      push('\n', [])
      return false
    }
    return true
  })
  return runs
}

const wrapMarks = (text: string, marks: readonly Mark[]): string => {
  let out = escapeText(text)
  const has = (name: string) => marks.find((mark) => mark.type.name === name)
  const code = has('code')
  if (code) out = codeSpan(text)
  const strike = has('strike')
  if (strike) out = `~~${out}~~`
  const italic = has('italic')
  if (italic) out = `*${out}*`
  const bold = has('bold')
  if (bold) out = `**${out}**`
  const link = has('link')
  if (link) {
    const href = String(link.attrs.href ?? '')
    out = `[${out}](${href})`
  }
  return out
}

const inlineMarkdown = (node: PMNode, policy: SuggestionPolicy): string =>
  runsOf(node, policy)
    .map((run) => wrapMarks(run.text, run.marks))
    .join('')

const cellMarkdown = (cell: PMNode, policy: SuggestionPolicy): string =>
  inlineMarkdown(cell, policy).replace(/\|/g, '\\|').replace(/\n/g, ' ')

function listMarkdown(node: PMNode, policy: SuggestionPolicy, indent = ''): string {
  const ordered = node.type.name === 'orderedList'
  const task = node.type.name === 'taskList'
  const lines: string[] = []
  let number = Number(node.attrs.start ?? 1)
  for (const item of node.children) {
    const done = item.attrs.checked === true
    const marker = task ? (done ? '- [x] ' : '- [ ] ') : ordered ? `${number}. ` : '- '
    if (ordered) number += 1
    const children: PMNode[] = []
    item.forEach((child) => void children.push(child))
    const first = children[0]
    const firstText = first
      ? first.isTextblock
        ? inlineMarkdown(first, policy)
        : markdownOfBlock(first, policy)
      : ''
    lines.push(`${indent}${marker}${firstText}`)
    for (const child of children.slice(1)) {
      const rendered =
        child.type.name === 'bulletList' ||
        child.type.name === 'orderedList' ||
        child.type.name === 'taskList'
          ? listMarkdown(child, policy, '')
          : markdownOfBlock(child, policy)
      if (!rendered) continue
      const childIndent = indent + ' '.repeat(marker.length)
      lines.push(...rendered.split('\n').map((line) => (line ? `${childIndent}${line}` : '')))
    }
  }
  return lines.join('\n')
}

/** A block as Markdown, with its text counted as `policy` says. */
export function markdownOfBlock(block: PMNode, policy: SuggestionPolicy = AS_IT_STANDS): string {
  switch (block.type.name) {
    case 'heading': {
      const level = Number(block.attrs.level ?? 1)
      return `${'#'.repeat(level)} ${inlineMarkdown(block, policy)}`
    }
    case 'codeBlock': {
      const code = textUnder(block, policy)
      // A fence longer than any run of its own character inside the code.
      const longest = Math.max(2, ...(code.match(/~+/g) ?? []).map((run) => run.length))
      const fence = '~'.repeat(longest + 1)
      const language = typeof block.attrs.language === 'string' ? block.attrs.language : ''
      const filename = typeof block.attrs.filename === 'string' ? block.attrs.filename : ''
      const info = [language, filename ? `filename=${JSON.stringify(filename)}` : '']
        .filter(Boolean)
        .join(' ')
      return `${fence}${info}\n${code}\n${fence}`
    }
    case 'bulletList':
    case 'orderedList':
    case 'taskList':
      return listMarkdown(block, policy)
    case 'blockquote': {
      const inside: string[] = []
      block.forEach((child) => void inside.push(markdownOfBlock(child, policy)))
      return inside
        .join('\n\n')
        .split('\n')
        .map((line) => (line ? `> ${line}` : '>'))
        .join('\n')
    }
    case 'horizontalRule':
      return '---'
    case 'table': {
      const rows: string[] = []
      block.forEach((row) => {
        const cells: string[] = []
        row.forEach((cell) => void cells.push(cellMarkdown(cell, policy)))
        rows.push(`| ${cells.join(' | ')} |`)
      })
      if (!rows.length) return ''
      const columns = Number(rows[0]!.split('|').length) - 2
      rows.splice(
        1,
        0,
        `| ${Array.from({ length: Math.max(1, columns) }, () => '---').join(' | ')} |`,
      )
      return rows.join('\n')
    }
    case 'platformImage': {
      const uri = String(block.attrs.drive_uri ?? '')
      const alt = String(block.attrs.alt ?? '')
      const caption =
        typeof block.attrs.caption === 'string' && block.attrs.caption
          ? ` "${block.attrs.caption.replaceAll('"', '\\"')}"`
          : ''
      return `![${alt.replaceAll(']', '\\]')}](${uri}${caption})`
    }
    default:
      return escapeBlockStart(inlineMarkdown(block, policy))
  }
}
