/*
 * Markdown, read into pieces of data.
 *
 * What people and partners write in a Space is markdown, and most of it is
 * the plain part of it: headings, paragraphs, lists, quotations, code,
 * tables, and the few marks a line of prose carries. That is what is read
 * here. It is read as text and made into pieces of data, and a page makes
 * those pieces into elements — so there is no HTML in a document to a page,
 * ever: `<script>` is seven characters of a word, and a link is a link only
 * when a page may follow it (see `safeHref`).
 *
 * What is not read as a structure is shown as the words it was written with.
 */
import { parseCanonicalUri } from '@coworker/platform-core/canonical-uri'

export type Inline =
  // `literal` is set for a letter a backslash took the mark off: it is never read as a mark.
  | { t: 'text'; text: string; literal?: boolean }
  | { t: 'code'; text: string }
  | { t: 'strong'; in: Inline[] }
  | { t: 'em'; in: Inline[] }
  | { t: 'del'; in: Inline[] }
  | { t: 'link'; href: string; in: Inline[]; driveUri?: string }
  | { t: 'break' }

export type Block =
  | { t: 'heading'; level: number; in: Inline[] }
  | { t: 'paragraph'; in: Inline[] }
  | { t: 'code'; text: string; lang: string }
  /** What the host writes a revision suggestion as: what the text is, what it would be, and whose suggestion it is. */
  | { t: 'suggestion'; id: string; author: string; before: string; after: string }
  | { t: 'quote'; blocks: Block[] }
  | {
      t: 'list'
      ordered: boolean
      start: number
      items: { blocks: Block[]; done: boolean | null }[]
    }
  | { t: 'hr' }
  | { t: 'table'; head: string[]; rows: string[][] }

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*(.*)$/
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/
const RULE = /^ {0,3}([-*_])(\s*\1){2,}\s*$/
const QUOTE = /^ {0,3}>\s?(.*)$/
const BULLET = /^( {0,3})([-*+])\s+(.*)$/
const NUMBERED = /^( {0,3})(\d{1,9})[.)]\s+(.*)$/
const TASK = /^\[( |x|X)\]\s+(.*)$/
const TABLE_DIVIDER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/
const TABLE_ROW = /^\s*\|.*\|\s*$/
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

/** A revision suggestion as the host writes it: `<<<` what the text is, `===` what it would be, `>>>`. */
export function suggestionOf(text: string, said: string): Block {
  // The three markers stand on lines of their own; the text between them may be
  // empty — a suggestion that only adds, or only takes away.
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const start = lines.findIndex((line) => line.trim() === '<<<')
  const middle = lines.findIndex((line) => line.trim() === '===')
  const end = lines.findIndex((line, at) => at > middle && line.trim() === '>>>')
  const before = start !== -1 && middle > start ? lines.slice(start + 1, middle).join('\n') : ''
  const after = middle !== -1 && end > middle ? lines.slice(middle + 1, end).join('\n') : ''
  const field = (name: string): string =>
    new RegExp(`(?:^|\\s)${name}=([^\\s]+)`).exec(said)?.[1] ?? ''
  return { t: 'suggestion', id: field('id'), author: field('author'), before, after }
}

/** Reads lines of markdown into blocks. */
export function blocksOf(markdown: string): Block[] {
  return readBlocks(markdown.replace(/\r\n?/g, '\n').split('\n'))
}

function readBlocks(lines: string[], depth = 0): Block[] {
  const out: Block[] = []
  let paragraph: string[] = []
  let index = 0

  const endParagraph = (): void => {
    if (!paragraph.length) return
    const kept = paragraph
    paragraph = []
    out.push({ t: 'paragraph', in: inlineOf(kept.join('\n')) })
  }

  while (index < lines.length) {
    const line = lines[index] ?? ''

    if (BLANK.test(line)) {
      endParagraph()
      index += 1
      continue
    }

    // What the host writes in front of a block, as a comment, is for machines and is not shown.
    if (COMMENT.test(line)) {
      endParagraph()
      while (index < lines.length && !lines[index]!.includes('-->')) index += 1
      index += 1
      continue
    }

    const fence = FENCE.exec(line)
    if (fence) {
      endParagraph()
      const mark = fence[1]!
      const info = (fence[2] ?? '').trim()
      const first = info.split(/\s+/)[0] ?? ''
      const lang = first.startsWith('filename=') ? '' : first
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
      const text = body.join('\n')
      out.push(lang === 'suggestion' ? suggestionOf(text, info) : { t: 'code', text, lang })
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
          // A blank line ends the list, unless what follows it is indented enough to be still inside an item.
          const next = lines[index + 1]
          if (next === undefined || !/^ {2,}\S/.test(next)) break
          taken[taken.length - 1]?.lines.push('')
          index += 1
          continue
        }
        // At this level is anything before the first letter of an item's own words; what is indented as far is inside the item.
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
        // A list of the other kind, at this level, is a list of its own.
        if (other.exec(at) && here) break
        // A new block of its own, not indented into the item, ends the list.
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

    // A table: a line of cells, a line of dashes, and the lines of cells after it.
    if (
      TABLE_ROW.test(line) &&
      index + 1 < lines.length &&
      TABLE_DIVIDER.test(lines[index + 1] ?? '')
    ) {
      endParagraph()
      const head = cellsOf(line)
      const rows: string[][] = []
      index += 2
      while (index < lines.length && TABLE_ROW.test(lines[index] ?? '')) {
        rows.push(cellsOf(lines[index]!))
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

// ---- A line of prose --------------------------------------------------------

const CODE = /`+/
/** What a backslash takes the mark off, wherever it is in the line. */
const ESCAPE = /\\([\\`*_{}[\]()#+\-.!~|>])/
// A link's words hold no bracket of their own: what is read is read once, however long the line.
const LINK =
  /!?\[(?:[^[\]\\]|\\.)*\]\(\s*(<[^>\s]*>|(?:[^()\s]|\([^()\s]*\))+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/
// An address written as it is. It ends before what is written after it, and before the marks around it.
const BARE = /https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"\]*_~]/
const isDriveImageUri = (uri: string): boolean => {
  const parsed = parseCanonicalUri(uri)
  return parsed?.kind === 'object' && parsed.module === 'drive' && !parsed.anchor
}

/**
 * Reads a run of prose into its marks, wherever in the line each is. `links`
 * off reads the words of a link, where no other link begins.
 */
export function inlineOf(text: string, links = true): Inline[] {
  const out: Inline[] = []
  let rest = text
  let plain = ''
  const flush = (): void => {
    if (!plain) return
    out.push({ t: 'text', text: plain })
    plain = ''
  }
  while (rest) {
    // The first of what is read, and not only what the line begins with.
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
      // What a backslash takes the mark off is a letter of the text, and is never read as the mark.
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
      // A picture is its words, and a drive picture keeps the address of its file for a controlled chip.
      out.push({
        t: 'link',
        href: image ? '' : href,
        in: inlineOf(label, false),
        ...(image && isDriveImageUri(href) ? { driveUri: href } : {}),
      })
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

type Match = RegExpExecArray

const earliest = (...found: (Match | null)[]): Match | null =>
  found.filter((one): one is Match => one !== null).sort((a, b) => a.index - b.index)[0] ?? null

// ---- The marks of a line -----------------------------------------------------

/** A run of one mark character — `*`, `_` or `~` — taken out of the prose, until it is read as a mark or left as a letter. */
type Run = { t: 'run'; chars: string }

type Token = Inline | Run

const RUN = /\*+|_+|~+/g

/** Every piece of a line with its runs taken out, so that a mark can begin in one piece of prose and end in another. */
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

/** What a run can be, by its character and its length; `both` is strong and emphasised, as `***both***` is. */
type Kind = 'em' | 'strong' | 'del' | 'both'

const KIND: Record<string, readonly (Kind | undefined)[]> = {
  '*': [undefined, 'em', 'strong', 'both'],
  _: [undefined, 'em', 'strong', 'both'],
  '~': [undefined, undefined, 'del'],
}

/** What is next to a run, on one side: whether it is a space, and whether it is the letter of a word. */
interface Side {
  space: boolean
  word: boolean
}

const INLINE: Side = { space: false, word: false }

const sideOf = (letter: string | undefined): Side | undefined =>
  letter === undefined ? undefined : { space: /\s/.test(letter), word: /\w/.test(letter) }

/** The letter next to a run on one side: the first of what is after it, or the last of what is before it. */
const letterOf = (token: Token | undefined, first: boolean): string | undefined => {
  if (!token) return undefined
  if (token.t === 'text') return (first ? token.text[0] : token.text.at(-1)) ?? ''
  if (token.t === 'run') return first ? token.chars[0] : token.chars.at(-1)
  return ''
}

/**
 * Reads the marks a run of prose carries, around what was already read. A
 * mark opens at the edge of a word and closes at the edge of one — never
 * inside a word, so that nothing is made of `2*3*4` or `snake_case`; what
 * closes a mark is the nearest one like it that is still open; and a mark
 * that is never closed is a letter.
 */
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
  // A run that closed nothing, or opened nothing, is the letter it always was; letters next to each other are one text.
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
