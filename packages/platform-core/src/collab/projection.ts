/**
 * A document as every collaborator reads it, person or agent: Markdown, one
 * block at a time, each block named by its id, and every revision suggestion
 * in it shown for what it would change. There is no prose of the platform's
 * own in it: whoever asks for a document adds the words that explain it.
 *
 * A block is what a comment, a patch and a reference name, so its id travels
 * with it:
 *
 *     <!-- blk:blk_01J9... -->
 *     The words of the block as they stand.
 *     ~~~suggestion id=sug_01J9... author=@nick@team-a.com
 *     <<<
 *     What the blocks it touches say with the suggestion declined.
 *     ===
 *     What they would say with it accepted.
 *     >>>
 *     ~~~
 */
import type { Node as PMNode } from '@tiptap/pm/model'
import {
  PROJECTION_DEFAULT_LIMIT,
  PROJECTION_MAX_LIMIT,
  type ProjectionOptions,
} from '../kernel/modules.js'
import { AS_IT_STANDS, markdownOfBlock, type SuggestionPolicy } from './blocks.js'
import { blocksOf, idOf, suggestionsIn, type SuggestionInDoc } from './transform.js'

export interface ProjectionInput {
  doc: PMNode
  /** The document as it was at the version a diff starts from. Without it, the whole document is given. */
  before?: PMNode | null
  /** What an account is called, such as `@nick@team-a.com`. */
  authorOf: (accountId: string) => string
}

export interface ProjectionBody {
  body_markdown: string
  mode: 'full' | 'diff'
  truncated: boolean
  total_chars: number
  next_offset?: number
}

/** Whether a block has the words of a suggestion in it. */
const holds = (block: PMNode, suggestionId: string): boolean => {
  let found = false
  block.descendants((child) => {
    if (found) return false
    found = !!child.isText && !!child.marks.find((mark) => mark.attrs.suggestionId === suggestionId)
    return false
  })
  return found
}

/** The blocks a suggestion has words in, and what each says with it declined and with it accepted. */
function noteOf(
  blocks: readonly PMNode[],
  suggestion: SuggestionInDoc,
  authorOf: ProjectionInput['authorOf'],
): string {
  // The suggestion's own words are counted as decided; the others as they stand.
  const said = (accept: boolean): string => {
    const policy: SuggestionPolicy = (kind, id) =>
      id === suggestion.suggestion_id ? accept === (kind === 'insert') : kind === 'delete'
    return blocks
      .map((block) => markdownOfBlock(block, policy))
      .filter((text) => text.trim())
      .join('\n\n')
  }
  const linked = suggestion.linked_uri ? ` linked=${suggestion.linked_uri}` : ''
  return [
    `~~~suggestion id=${suggestion.suggestion_id} author=${authorOf(suggestion.author_id)}${linked}`,
    '<<<',
    said(false),
    '===',
    said(true),
    '>>>',
    '~~~',
  ].join('\n')
}

/** The document as pieces that each end at the end of a block. */
function piecesOf(input: ProjectionInput, diff: boolean): { pieces: string[]; header: string } {
  const blocks = blocksOf(input.doc)
  const asItStands = blocks.map(({ node }) => markdownOfBlock(node, AS_IT_STANDS))

  // Each suggestion is told of once, after the last block that has its words.
  const after = new Map<number, string[]>()
  for (const suggestion of suggestionsIn(input.doc).values()) {
    const inBlocks = blocks
      .map(({ node }, at) => (holds(node, suggestion.suggestion_id) ? at : -1))
      .filter((at) => at >= 0)
    const last = inBlocks[inBlocks.length - 1]
    if (last === undefined) continue
    const words = inBlocks.map((at) => blocks[at]!.node)
    after.set(last, [...(after.get(last) ?? []), noteOf(words, suggestion, input.authorOf)])
  }
  const piece = (at: number): string =>
    [`<!-- blk:${idOf(blocks[at]!.node)} -->`, asItStands[at]!, ...(after.get(at) ?? [])]
      .filter((part) => part !== '')
      .join('\n')

  if (!diff) return { pieces: blocks.map((_block, at) => piece(at)), header: '' }

  // A diff: the blocks that changed since the version asked for, with a
  // block of room around each, and a line for each run of those that did not.
  const was = new Map(
    (input.before ? blocksOf(input.before) : []).map((block) => [
      idOf(block.node),
      markdownOfBlock(block.node, AS_IT_STANDS),
    ]),
  )
  const changed = asItStands.map((text, at) => {
    const id = idOf(blocks[at]!.node)
    return !was.has(id) || was.get(id) !== text
  })
  const removed = [...was.keys()].filter(
    (id) => !blocks.some((block) => idOf(block.node) === id),
  ).length
  const pieces: string[] = []
  let unchanged = 0
  const closeRun = (): void => {
    if (unchanged) pieces.push(`<!-- unchanged: ${unchanged} blocks -->`)
    unchanged = 0
  }
  blocks.forEach((_block, at) => {
    if (changed[at] || changed[at - 1] || changed[at + 1]) {
      closeRun()
      pieces.push(piece(at))
    } else unchanged += 1
  })
  closeRun()
  return {
    pieces,
    header: `<!-- diff: ${changed.filter(Boolean).length} blocks changed, ${removed} removed -->`,
  }
}

/**
 * The body of a document as it is read: whole, or only what changed since a
 * version. A page ends where a block ends, and splits one only when the
 * block alone is longer than the page.
 */
export function projectDocument(
  input: ProjectionInput,
  options: ProjectionOptions = {},
): ProjectionBody {
  const limit = Math.min(
    Math.max(1, options.limit ?? PROJECTION_DEFAULT_LIMIT),
    PROJECTION_MAX_LIMIT,
  )
  const diff = options.since_version !== undefined && input.before != null
  const { pieces, header } = piecesOf(input, diff)
  // From the block asked for, when one is.
  const first = options.section_block_id
    ? pieces.findIndex((piece) => piece.startsWith(`<!-- blk:${options.section_block_id} -->`))
    : 0
  const shown = [...(header ? [header] : []), ...pieces.slice(Math.max(0, first))]

  // What each piece adds to the length of the body, and where it starts.
  const starts: number[] = []
  let total = 0
  for (const piece of shown) {
    if (starts.length) total += 2
    starts.push(total)
    total += piece.length
  }
  // A page starts at a block, never in the space between two.
  const asked = Math.max(0, options.offset ?? 0)
  const firstOnPage = starts.findIndex((start, at) => start + shown[at]!.length > asked)
  const offset = firstOnPage > 0 && starts[firstOnPage]! > asked ? starts[firstOnPage]! : asked
  let end = Math.min(offset + limit, total)
  let walked = 0
  for (const piece of shown) {
    walked += piece.length + (walked ? 2 : 0)
    // The end of a piece, as far as it is on this page.
    if (walked > offset && walked <= offset + limit) end = walked
  }
  const body = shown.join('\n\n')
  return {
    body_markdown: body.slice(Math.min(offset, total), Math.max(offset, end)),
    mode: diff ? 'diff' : 'full',
    truncated: end < total,
    total_chars: total,
    ...(end < total ? { next_offset: end } : {}),
  }
}
