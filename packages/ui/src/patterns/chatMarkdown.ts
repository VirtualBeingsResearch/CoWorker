import { Marked, type Token, type TokenizerExtension, type Tokens } from 'marked'

export type MessageMention = {
  id: string
  label: string
  aliases?: readonly string[]
  self?: boolean
}

export type ChatInline =
  | { t: 'text'; text: string; literal?: boolean }
  | { t: 'code'; text: string }
  | { t: 'strong'; in: ChatInline[] }
  | { t: 'em'; in: ChatInline[] }
  | { t: 'del'; in: ChatInline[] }
  | { t: 'link'; href: string; in: ChatInline[] }
  | { t: 'mention'; text: string; id?: string; self?: boolean }
  | { t: 'math'; text: string }
  | { t: 'break' }

export type ChatBlock =
  | { t: 'heading'; level: number; in: ChatInline[] }
  | { t: 'paragraph'; in: ChatInline[] }
  | { t: 'code'; text: string; lang: string }
  | { t: 'math'; text: string }
  | { t: 'quote'; blocks: ChatBlock[] }
  | {
      t: 'list'
      ordered: boolean
      start: number
      items: { blocks: ChatBlock[]; done: boolean | null }[]
    }
  | { t: 'hr' }
  | { t: 'table'; head: ChatInline[][]; rows: ChatInline[][][] }

export type ParseChatMarkdownOptions = {
  mentions?: readonly MessageMention[]
  mentionAll?: boolean
  /** Preserve single newlines as `<br>` (true for chat messages, false for README docs). */
  breaks?: boolean
}

type MathToken = {
  type: 'blockMath' | 'inlineMath'
  raw: string
  text: string
}

const blockMathExtension: TokenizerExtension = {
  name: 'blockMath',
  level: 'block',
  start(src: string) {
    const match = /\$\$|\\\[/.exec(src)
    return match ? match.index : undefined
  },
  tokenizer(src: string): MathToken | undefined {
    const dollar = /^ {0,3}\$\$(?:\r?\n)?([\s\S]+?)(?:\r?\n)? {0,3}\$\$(?:[ \t]*(?:\r?\n|$))/.exec(
      src,
    )
    if (dollar) {
      const text = dollar[1]!.trim()
      if (text) return { type: 'blockMath', raw: dollar[0], text }
    }
    const bracket = /^ {0,3}\\\[(?:\r?\n)?([\s\S]+?)(?:\r?\n)? {0,3}\\\](?:[ \t]*(?:\r?\n|$))/.exec(
      src,
    )
    if (bracket) {
      const text = bracket[1]!.trim()
      if (text) return { type: 'blockMath', raw: bracket[0], text }
    }
    return undefined
  },
}

const inlineMathExtension: TokenizerExtension = {
  name: 'inlineMath',
  level: 'inline',
  start(src: string) {
    const match = /\$|\\\(|\\\[/.exec(src)
    return match ? match.index : undefined
  },
  tokenizer(src: string): MathToken | undefined {
    // Escaped inline math \( ... \)
    if (src.startsWith('\\(')) {
      const end = src.indexOf('\\)', 2)
      if (end > 2) {
        const body = src.slice(2, end).trim()
        if (body && !body.includes('\n\n')) {
          return { type: 'inlineMath', raw: src.slice(0, end + 2), text: body }
        }
      }
    }
    // Single-dollar inline math $...$ (Pandoc/KaTeX currency-safe rules)
    if (src.startsWith('$') && !src.startsWith('$$')) {
      const first = src[1]
      if (!first || /[\s$]/.test(first)) return undefined
      for (let i = 1; i < src.length; i += 1) {
        const ch = src[i]!
        if (ch === '\\') {
          i += 1
          continue
        }
        if (ch === '\n' && src[i + 1] === '\n') return undefined
        if (ch === '$') {
          const prev = src[i - 1]!
          const next = src[i + 1]
          if (/\s/.test(prev)) return undefined
          if (next && /[0-9]/.test(next)) return undefined
          const body = src.slice(1, i)
          if (!body.trim()) return undefined
          // Pure numbers like "$50$" without math symbols are treated as plain text unless LaTeX is present.
          return { type: 'inlineMath', raw: src.slice(0, i + 1), text: body }
        }
      }
    }
    return undefined
  },
}

function createMarked(breaks: boolean): Marked {
  const instance = new Marked({ gfm: true, breaks })
  instance.use({ extensions: [blockMathExtension, inlineMathExtension] })
  return instance
}

const chatMarked = createMarked(true)
const docMarked = createMarked(false)

export function safeChatHref(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (
      parsed.protocol === 'http:' ||
      parsed.protocol === 'https:' ||
      parsed.protocol === 'mailto:'
    ) {
      return trimmed
    }
    return null
  } catch {
    return null
  }
}

type MentionEntry = {
  token: string
  lower: string
  id: string
  self: boolean
}

function buildMentionEntries(options?: ParseChatMarkdownOptions): MentionEntry[] {
  const entries: MentionEntry[] = []
  const seen = new Set<string>()
  const add = (rawName: string, id: string, self: boolean) => {
    const clean = rawName.trim().replace(/^@+/, '')
    if (!clean) return
    const token = `@${clean}`
    const lower = token.toLowerCase()
    if (seen.has(lower)) return
    seen.add(lower)
    entries.push({ token, lower, id, self })
  }
  if (options?.mentions) {
    for (const mention of options.mentions) {
      add(mention.label, mention.id, Boolean(mention.self))
      add(mention.id, mention.id, Boolean(mention.self))
      if (mention.aliases) {
        for (const alias of mention.aliases) {
          add(alias, mention.id, Boolean(mention.self))
        }
      }
    }
  }
  if (options?.mentionAll) {
    add('所有人', 'everyone', true)
    add('everyone', 'everyone', true)
    add('all', 'everyone', true)
  }
  entries.sort((a, b) => b.token.length - a.token.length)
  return entries
}

function isWordBoundaryBefore(char: string | undefined): boolean {
  if (!char) return true
  return !/[\w.-]/.test(char)
}

function isWordBoundaryAfter(char: string | undefined): boolean {
  if (!char) return true
  return !/[\w-]/.test(char)
}

function injectMentions(nodes: ChatInline[], entries: readonly MentionEntry[]): ChatInline[] {
  if (entries.length === 0) return nodes
  const out: ChatInline[] = []
  for (const node of nodes) {
    if (node.t === 'strong' || node.t === 'em' || node.t === 'del') {
      out.push({ t: node.t, in: injectMentions(node.in, entries) })
      continue
    }
    if (node.t !== 'text' || node.literal || !node.text.includes('@')) {
      out.push(node)
      continue
    }
    const text = node.text
    const lower = text.toLowerCase()
    let cursor = 0
    let pos = 0
    while (pos < text.length) {
      const at = text.indexOf('@', pos)
      if (at === -1) break
      if (!isWordBoundaryBefore(text[at - 1])) {
        pos = at + 1
        continue
      }
      let matched: MentionEntry | undefined
      for (const entry of entries) {
        if (!lower.startsWith(entry.lower, at)) continue
        const end = at + entry.token.length
        if (isWordBoundaryAfter(text[end])) {
          matched = entry
          break
        }
      }
      if (!matched) {
        pos = at + 1
        continue
      }
      if (at > cursor) out.push({ t: 'text', text: text.slice(cursor, at) })
      const end = at + matched.token.length
      out.push({
        t: 'mention',
        text: text.slice(at, end),
        id: matched.id,
        self: matched.self || undefined,
      })
      cursor = end
      pos = end
    }
    if (cursor < text.length) out.push({ t: 'text', text: text.slice(cursor) })
  }
  return out
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
}

function convertInlines(
  tokens: readonly Token[] | undefined,
  entries: readonly MentionEntry[],
): ChatInline[] {
  if (!tokens || tokens.length === 0) return []
  const out: ChatInline[] = []

  for (const rawToken of tokens) {
    const token = rawToken as Token | MathToken
    switch (token.type) {
      case 'text': {
        const textToken = token as Tokens.Text
        if (textToken.tokens && textToken.tokens.length > 0) {
          out.push(...convertInlines(textToken.tokens, entries))
        } else {
          out.push(
            ...injectMentions([{ t: 'text', text: decodeHtmlEntities(textToken.text) }], entries),
          )
        }
        break
      }
      case 'escape':
        out.push({
          t: 'text',
          text: decodeHtmlEntities((token as Tokens.Escape).text),
          literal: true,
        })
        break
      case 'br':
        out.push({ t: 'break' })
        break
      case 'codespan':
        out.push({ t: 'code', text: decodeHtmlEntities((token as Tokens.Codespan).text) })
        break
      case 'strong':
        out.push({ t: 'strong', in: convertInlines((token as Tokens.Strong).tokens, entries) })
        break
      case 'em':
        out.push({ t: 'em', in: convertInlines((token as Tokens.Em).tokens, entries) })
        break
      case 'del':
        out.push({ t: 'del', in: convertInlines((token as Tokens.Del).tokens, entries) })
        break
      case 'link': {
        const linkToken = token as Tokens.Link
        const safe = safeChatHref(linkToken.href)
        const children = convertInlines(linkToken.tokens, [])
        if (safe) {
          out.push({
            t: 'link',
            href: safe,
            in: children.length > 0 ? children : [{ t: 'text', text: linkToken.text || safe }],
          })
        } else if (children.length > 0) {
          out.push(...children)
        } else if (linkToken.text) {
          out.push({ t: 'text', text: decodeHtmlEntities(linkToken.text) })
        }
        break
      }
      case 'image': {
        const imgToken = token as Tokens.Image
        const fallback = imgToken.text || imgToken.title || ''
        if (fallback) out.push({ t: 'text', text: decodeHtmlEntities(fallback) })
        break
      }
      case 'inlineMath':
        out.push({ t: 'math', text: (token as MathToken).text })
        break
      case 'html':
        // Never interpret raw HTML: keep the exact literal characters as escaped text.
        out.push({ t: 'text', text: (token as Tokens.HTML).raw, literal: true })
        break
      default:
        if ('raw' in token && typeof token.raw === 'string' && token.raw) {
          out.push({ t: 'text', text: token.raw, literal: true })
        }
        break
    }
  }

  return out
}

function convertBlocks(tokens: readonly Token[], entries: readonly MentionEntry[]): ChatBlock[] {
  const out: ChatBlock[] = []

  for (const rawToken of tokens) {
    const token = rawToken as Token | MathToken
    switch (token.type) {
      case 'space':
      case 'def':
        break
      case 'heading': {
        const heading = token as Tokens.Heading
        out.push({
          t: 'heading',
          level: heading.depth,
          in: convertInlines(heading.tokens, entries),
        })
        break
      }
      case 'paragraph': {
        const para = token as Tokens.Paragraph
        const inlines = convertInlines(para.tokens, entries)
        if (inlines.length > 0) out.push({ t: 'paragraph', in: inlines })
        break
      }
      case 'text': {
        // Tight list items emit top-level `text` tokens.
        const textToken = token as Tokens.Text
        const inlines = textToken.tokens
          ? convertInlines(textToken.tokens, entries)
          : injectMentions([{ t: 'text', text: decodeHtmlEntities(textToken.text) }], entries)
        if (inlines.length > 0) out.push({ t: 'paragraph', in: inlines })
        break
      }
      case 'code': {
        const code = token as Tokens.Code
        out.push({
          t: 'code',
          lang: (code.lang ?? '').trim().split(/\s+/)[0] ?? '',
          text: code.text,
        })
        break
      }
      case 'blockMath':
        out.push({ t: 'math', text: (token as MathToken).text })
        break
      case 'blockquote': {
        const quote = token as Tokens.Blockquote
        out.push({ t: 'quote', blocks: convertBlocks(quote.tokens, entries) })
        break
      }
      case 'list': {
        const list = token as Tokens.List
        out.push({
          t: 'list',
          ordered: list.ordered,
          start: typeof list.start === 'number' ? list.start : 1,
          items: list.items.map((item) => ({
            blocks: convertBlocks(item.tokens, entries),
            done: item.task ? Boolean(item.checked) : null,
          })),
        })
        break
      }
      case 'hr':
        out.push({ t: 'hr' })
        break
      case 'table': {
        const table = token as Tokens.Table
        out.push({
          t: 'table',
          head: table.header.map((cell) => convertInlines(cell.tokens, entries)),
          rows: table.rows.map((row) => row.map((cell) => convertInlines(cell.tokens, entries))),
        })
        break
      }
      case 'html': {
        const html = (token as Tokens.HTML).raw.trimEnd()
        if (html) {
          out.push({ t: 'paragraph', in: [{ t: 'text', text: html, literal: true }] })
        }
        break
      }
      default:
        if ('raw' in token && typeof token.raw === 'string' && token.raw.trim()) {
          out.push({ t: 'paragraph', in: [{ t: 'text', text: token.raw.trim(), literal: true }] })
        }
        break
    }
  }

  return out
}

export function parseChatMarkdown(source: string, options?: ParseChatMarkdownOptions): ChatBlock[] {
  if (!source) return []
  const engine = options?.breaks === false ? docMarked : chatMarked
  const entries = buildMentionEntries(options)
  const tokens = engine.lexer(source.replace(/\r\n?/g, '\n'))
  return convertBlocks(tokens, entries)
}
