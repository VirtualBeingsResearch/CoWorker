/**
 * Where a discussion hangs on a document: a passage of a block.
 *
 * An anchor is kept as what does not move when the words around it do: a
 * position in the document's own CRDT, as Yjs keeps it, which follows the
 * words wherever an edit carries them. Beside it are the block the passage
 * was in and the words themselves, for when the passage is gone altogether
 * and the place has to be found again.
 */
import type { Node as PMNode } from '@tiptap/pm/model'
import * as Y from 'yjs'
import { PlatformError } from '../errors.js'
import type { ThreadAnchor } from '../storage/kernel.js'
import { textUnder } from './blocks.js'
import { blockOf, blocksOf, type Editor } from './transform.js'

type Placed = { node: PMNode; pos: number }

/** A passage as a caller names it: a block, and where in it the words are. */
export interface Passage {
  block_id: string
  /** Where the words start in the block's text, in characters from its first. */
  from?: number
  /** Where they end: the character after the last. Left out for a single position. */
  to?: number
  /** Or the words themselves, found where they first are in the block. */
  quote_text?: string
}

/** A passage as it is now: where it has drifted to, or only the block it was in, or nowhere. */
export interface FoundPassage {
  block_id: string
  from: number | null
  to: number | null
}

/**
 * The text blocks of a node: where its words are. A paragraph, a heading or
 * a passage of code is one itself; a list or a quotation has them inside.
 */
const textblocksOf = (node: PMNode): Placed[] => {
  if (node.isTextblock) return [{ node, pos: 0 }]
  const found: Placed[] = []
  node.descendants((child, pos) => {
    if (!child.isTextblock) return true
    found.push({ node: child, pos })
    return false
  })
  return found
}

/** The words of a block, one character each, the way its positions count them. */
const wordsOf = (node: PMNode): string => textUnder(node, () => true)

/** The Yjs element a block is written as. */
const elementOf = (edit: Editor, node: PMNode): Y.XmlElement | undefined => {
  for (const [type, mapped] of edit.mapping)
    if (type instanceof Y.XmlElement && mapped === node) return type
  return undefined
}

/**
 * The Yjs text behind a text block, and how far into it a position of the
 * block is. A text block is an element with the words in it.
 */
const yTextAt = (
  edit: Editor,
  block: Placed,
  pos: number,
): { text: Y.XmlText; index: number } | null => {
  const element = elementOf(edit, block.node)
  if (!element) return null
  const offset = pos - block.pos - 1
  let before = 0
  for (const child of element.toArray()) {
    if (!(child instanceof Y.XmlText)) continue
    // A position up to the end of this text is in it.
    if (offset <= before + child.length) return { text: child, index: offset - before }
    before += child.length
  }
  return null
}

/**
 * The text block a position of the document is in. A position between
 * blocks belongs to the text block before it, at its end; one before the
 * first to the first, at its start.
 */
const textblockAt = (edit: Editor, pos: number): Placed | null => {
  const all = textblocksOf(edit.doc)
  if (!all.length) return null
  let found = all[0]!
  for (const block of all) {
    if (block.pos + 1 > pos) break
    found = block
  }
  return found
}

const encode = (edit: Editor, pos: number): string | null => {
  const block = textblockAt(edit, pos)
  if (!block) return null
  const at = yTextAt(edit, block, Math.min(pos, block.pos + block.node.nodeSize - 1))
  if (!at) return null
  // A position in an empty text stays at its start, wherever words are put in later.
  const position = Y.createRelativePositionFromTypeIndex(
    at.text,
    at.index,
    at.text.length === 0 ? -1 : 0,
  )
  return Buffer.from(Y.encodeRelativePosition(position)).toString('base64')
}

/** The position of the document where a character of a block's words is. */
const placeOf = (block: Placed, offset: number): number => {
  let before = 0
  for (const inner of textblocksOf(block.node)) {
    const size = inner.node.content.size
    if (offset <= before + size) return block.pos + 1 + inner.pos + (offset - before)
    before += size
  }
  return block.pos + block.node.nodeSize
}

/** The character of a block's words a position of the document is at. */
const offsetAt = (block: Placed, pos: number): number => {
  let before = 0
  for (const inner of textblocksOf(block.node)) {
    const start = block.pos + 1 + inner.pos
    if (pos <= start + inner.node.content.size) return before + Math.max(0, pos - start)
    before += inner.node.content.size
  }
  return before
}

/**
 * Makes an anchor for a passage of a document as it stands. A block that is
 * not there was changed since the caller read the document, and nothing is made.
 */
export function anchorOf(edit: Editor, passage: Passage): ThreadAnchor {
  const block = blockOf(edit.doc, passage.block_id)
  if (!block)
    throw new PlatformError('block_or_version_conflict', {
      details: { block_id: passage.block_id },
    })
  // A block with no words (a divider, a picture) hangs by its block alone:
  // there is no text position to keep, and no neighbour's words to mistake it for.
  if (!textblocksOf(block.node).length)
    return {
      block_id: passage.block_id,
      quote_text: null,
      yjs_rel_start_b64: null,
      yjs_rel_end_b64: null,
    }
  const words = wordsOf(block.node)
  const whole = (value: number | undefined): value is number =>
    value !== undefined && Number.isInteger(value) && value >= 0
  const start = whole(passage.from)
    ? Math.min(passage.from, words.length)
    : passage.quote_text
      ? words.indexOf(passage.quote_text)
      : 0
  if (start < 0)
    throw new PlatformError('block_or_version_conflict', {
      details: { block_id: passage.block_id, reason: 'quote_not_found' },
    })
  const end = whole(passage.to)
    ? Math.min(passage.to, words.length)
    : start + (passage.quote_text?.length ?? 0)
  const relStart = encode(edit, placeOf(block, start))
  const relEnd = end > start ? encode(edit, placeOf(block, end)) : relStart
  return {
    block_id: passage.block_id,
    quote_text: words.slice(start, Math.max(start, end)) || null,
    yjs_rel_start_b64: relStart,
    yjs_rel_end_b64: relEnd,
  }
}

/** Where in the document a kept position is now, or `null` when what it was in is gone. */
const point = (edit: Editor, encoded: string | null): number | null => {
  if (!encoded) return null
  let position: Y.RelativePosition
  try {
    position = Y.decodeRelativePosition(Buffer.from(encoded, 'base64'))
  } catch {
    return null
  }
  const found = Y.createAbsolutePositionFromRelativePosition(position, edit.fragment.doc!)
  if (!found) return null
  for (const block of textblocksOf(edit.doc)) {
    const element = elementOf(edit, block.node)
    if (!element) continue
    let before = 0
    for (const child of element.toArray()) {
      if (child === found.type) return block.pos + 1 + before + found.index
      if (child instanceof Y.XmlText) before += child.length
    }
  }
  return null
}

/**
 * Where an anchor's passage is now. Its positions follow the words; when the
 * words are gone it is still in its block, at no place in particular; when
 * the block is gone too, it is nowhere.
 */
export function findPassage(edit: Editor, anchor: ThreadAnchor | null): FoundPassage | null {
  if (!anchor) return null
  const start = point(edit, anchor.yjs_rel_start_b64)
  const block = blocksOf(edit.doc).find(
    ({ pos, node }) => start !== null && start >= pos && start <= pos + node.nodeSize,
  )
  if (start !== null && block) {
    const end = point(edit, anchor.yjs_rel_end_b64)
    return {
      block_id: String(block.node.attrs.block_id),
      from: offsetAt(block, start),
      to: end === null ? null : offsetAt(block, Math.max(start, end)),
    }
  }
  // The words are gone. The block may still be there.
  const id = String(anchor.block_id)
  return blocksOf(edit.doc).some(({ node }) => String(node.attrs.block_id) === id)
    ? { block_id: id, from: null, to: null }
    : null
}
