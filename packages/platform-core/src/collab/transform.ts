/**
 * Changes made to a document by the server itself: a suggestion accepted or
 * declined, and blocks patched.
 *
 * A change is made on a copy of the document, never on the live one. The copy
 * starts from the authoritative state, ProseMirror changes it, and
 * y-prosemirror turns what changed into the smallest Yjs update that carries
 * it, with the mapping the copy was read through. Only what was changed is
 * written, so an edit made somewhere else in the document meanwhile is left
 * alone. The update is kept first, and only then put on the live document.
 *
 * The same reading of a document says whether an update an editor sent is a
 * suggestion and nothing else, which is what an account that may only suggest
 * is allowed to send.
 */
import {
  Fragment,
  type Mark,
  type MarkType,
  type Node as PMNode,
  type Schema,
} from '@tiptap/pm/model'
import { EditorState, type Transaction } from '@tiptap/pm/state'
import * as Y from 'yjs'
import { initProseMirrorDoc, updateYFragment } from 'y-prosemirror'
import { PlatformError } from '../errors.js'
import {
  AS_IT_STANDS,
  blocksFromMarkdown,
  markdownOfBlock,
  textUnder,
  type SuggestionPolicy,
} from './blocks.js'
import {
  createPlatformDocSchema,
  DOCUMENT_FRAGMENT,
  newBlockId,
  SUGGESTION_DELETE,
  SUGGESTION_INSERT,
  withOwnBlockIds,
} from './schema.js'

export type SuggestionDecision = 'accepted' | 'rejected'

/** A document as an editor has it to change: ProseMirror's schema, its document, and the Yjs behind it. */
export interface Editor {
  schema: Schema
  doc: PMNode
  state: EditorState
  fragment: Y.XmlFragment
  /** What each Yjs type of the document is as a node, and the other way round. */
  mapping: Map<unknown, unknown>
}

/** Changes a document and gives it changed, or `null` when there was nothing to change. */
export type DocumentChange = (edit: Editor) => PMNode | null

export interface MadeChange {
  /** The update that carries the change, from the state it was made on. `null` when nothing changed. */
  update: Uint8Array | null
  /** The document as it is with the change. */
  doc: PMNode
  /** The state the copy is in with the change: what a document is in once the update is kept. */
  vector: Uint8Array
}

/**
 * The copy a change is made on writes as one client of its own, the same
 * every time. A client per change would leave the document with a client to
 * remember for every change ever made to it.
 */
const SERVER_CLIENT = 0x5352_5643

/** The blocks that hold only text, line by line: a suggestion may add or take words out of them. */
const PURE_TEXT_CONTAINERS = new Set([
  'paragraph',
  'heading',
  'blockquote',
  'bulletList',
  'orderedList',
  'listItem',
])

/** The blocks a suggestion of text may not bring in or take out. */
const STRUCTURE_BLOCKS = new Set([
  'horizontalRule',
  'table',
  'tableRow',
  'tableHeader',
  'tableCell',
  'taskList',
  'taskItem',
  'platformImage',
])

const isStructureBlock = (name: string): boolean => STRUCTURE_BLOCKS.has(name)

/** Reads a Yjs document as ProseMirror. */
export function readDocument(yDoc: Y.Doc, schema: Schema = createPlatformDocSchema()): Editor {
  const fragment = yDoc.getXmlFragment(DOCUMENT_FRAGMENT)
  const { doc, mapping } = initProseMirrorDoc(fragment, schema)
  return { schema, doc, state: EditorState.create({ schema, doc }), fragment, mapping }
}

/**
 * Makes a change on a copy of `yDoc`, and gives it as an update for `yDoc`.
 * `yDoc` itself is not touched.
 */
export function changeDocument(
  yDoc: Y.Doc,
  change: DocumentChange,
  schema: Schema = createPlatformDocSchema(),
): MadeChange {
  const copy = new Y.Doc()
  copy.clientID = SERVER_CLIENT
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(yDoc))
  const before = Y.encodeStateVector(copy)
  const fragment = copy.getXmlFragment(DOCUMENT_FRAGMENT)
  // The mapping is of this copy: it is what keeps the write down to what changed.
  const { doc, mapping } = initProseMirrorDoc(fragment, schema)
  const changed = change({
    schema,
    doc,
    state: EditorState.create({ schema, doc }),
    fragment,
    mapping,
  })
  if (!changed) return { update: null, doc, vector: before }
  updateYFragment(copy, fragment, changed, { mapping, isOMark: new Map() })
  return {
    update: Y.encodeStateAsUpdate(copy, before),
    doc: changed,
    vector: Y.encodeStateVector(copy),
  }
}

export interface SuggestionInDoc {
  suggestion_id: string
  author_id: string
  created_at: string | null
  linked_uri: string | null
  /** What it proposes to add, and what it proposes to go. */
  insert: string
  remove: string
}

const word = (value: unknown): string | null => (typeof value === 'string' && value ? value : null)

/** Every suggestion in a document, by id, with who proposed it and what. The marks are the only place a suggestion is. */
export function suggestionsIn(doc: PMNode): Map<string, SuggestionInDoc> {
  const found = new Map<string, SuggestionInDoc>()
  doc.descendants((node) => {
    if (!node.isText || !node.text) return true
    const mark = node.marks.find(
      (candidate) =>
        candidate.type.name === SUGGESTION_INSERT || candidate.type.name === SUGGESTION_DELETE,
    )
    const id = mark ? word(mark.attrs.suggestionId) : null
    if (!mark || !id) return false
    const entry: SuggestionInDoc = found.get(id) ?? {
      suggestion_id: id,
      author_id: word(mark.attrs.authorId) ?? '',
      created_at: word(mark.attrs.createdAt),
      linked_uri: word(mark.attrs.linkedUri),
      insert: '',
      remove: '',
    }
    if (mark.type.name === SUGGESTION_INSERT) entry.insert += node.text
    else entry.remove += node.text
    found.set(id, entry)
    return false
  })
  return found
}

/** The top-level blocks of a document, each with where it starts. */
export const blocksOf = (doc: PMNode): Array<{ node: PMNode; pos: number }> => {
  const blocks: Array<{ node: PMNode; pos: number }> = []
  doc.forEach((node, pos) => void blocks.push({ node, pos }))
  return blocks
}

/**
 * Gives every block that carries a block id but has none one of its own, as a
 * change kept for good. Old horizontal rules written before they had ids are
 * what this is for; a document whose blocks all have ids is left alone.
 */
export function backfillBlockIds(
  yDoc: Y.Doc,
  schema: Schema = createPlatformDocSchema(),
): MadeChange {
  return changeDocument(
    yDoc,
    ({ state }) => {
      const tr = state.tr
      let changed = false
      for (const block of blocksOf(state.doc)) {
        if (!block.node.type.spec.attrs || !('block_id' in block.node.type.spec.attrs)) continue
        const id = block.node.attrs.block_id
        if (typeof id === 'string' && id.length > 0) continue
        tr.setNodeMarkup(block.pos, undefined, { ...block.node.attrs, block_id: newBlockId() })
        changed = true
      }
      return changed ? tr.doc : null
    },
    schema,
  )
}

/** The id of a block, which a document's blocks all have. */
export const idOf = (node: PMNode): string => String(node.attrs.block_id)

/** The top-level block an id names, or `null` when the document has no such block. */
export const blockOf = (doc: PMNode, blockId: string): { node: PMNode; pos: number } | null =>
  blocksOf(doc).find((block) => idOf(block.node) === blockId) ?? null

/** The text of a document as it reads, block by block. */
export const documentText = (doc: PMNode, policy: SuggestionPolicy = AS_IT_STANDS): string =>
  blocksOf(doc)
    .map((block) => markdownOfBlock(block.node, policy))
    .filter((text) => text.trim())
    .join('\n\n')

type Edit = { delete: boolean; from: number; to: number; unmark?: MarkType }

const apply = (tr: Transaction, edit: Edit): void => {
  if (edit.delete) tr.delete(edit.from, edit.to)
  else tr.removeMark(edit.from, edit.to, edit.unmark)
}

/**
 * Accepts or declines a suggestion: proposed text is taken in or left out,
 * and proposed deletions are made or forgotten. A block the decision leaves
 * with nothing in it goes altogether, unless it is the only one the document
 * has or something else is still pending in it.
 */
export function suggestionChange(
  suggestionId: string,
  decision: SuggestionDecision,
): DocumentChange {
  // The block as it reads once this suggestion is decided, the others as they
  // stand: an addition taken in or left out, a deletion made or left unmade.
  const after: SuggestionPolicy = (kind, id) =>
    id === suggestionId ? (kind === 'insert') === (decision === 'accepted') : kind === 'delete'
  // The block without a word of this suggestion, pending or not.
  const others: SuggestionPolicy = (_kind, id) => id !== suggestionId
  return ({ schema, state }) => {
    const insert = schema.marks[SUGGESTION_INSERT]!
    const remove = schema.marks[SUGGESTION_DELETE]!
    const blocks = blocksOf(state.doc)
    const edits: Edit[] = []
    for (const block of blocks) {
      const inner: Edit[] = []
      block.node.descendants((node, at) => {
        if (!node.isText || !node.text) return true
        const added = node.marks.find(
          (mark) => mark.type === insert && mark.attrs.suggestionId === suggestionId,
        )
        const cut = added
          ? undefined
          : node.marks.find(
              (mark) => mark.type === remove && mark.attrs.suggestionId === suggestionId,
            )
        if (!added && !cut) return false
        const from = block.pos + 1 + at
        const to = from + node.nodeSize
        if (decision === 'accepted')
          inner.push(
            added ? { delete: false, from, to, unmark: insert } : { delete: true, from, to },
          )
        else
          inner.push(
            added ? { delete: true, from, to } : { delete: false, from, to, unmark: remove },
          )
        return false
      })
      if (!inner.length) continue
      const emptied = !textUnder(block.node, after).trim() && !textUnder(block.node, others).trim()
      edits.push(
        ...(emptied && blocks.length > 1
          ? [{ delete: true, from: block.pos, to: block.pos + block.node.nodeSize }]
          : inner),
      )
    }
    if (!edits.length) return null
    const tr = state.tr
    // From the end of the document back, so that what is changed does not move what is changed next.
    for (const edit of edits.sort((left, right) => right.from - left.from)) apply(tr, edit)
    if (decision === 'accepted') inheritIds(tr, state.doc, suggestionId)
    return tr.doc
  }
}

export type BlockWhere = 'before' | 'after' | 'start' | 'end'

export type BlockOp =
  | { op: 'replace'; block_id: string; markdown: string }
  | { op: 'insert'; block_id?: string; where?: BlockWhere; markdown: string }
  | { op: 'delete'; block_id: string }

export type PatchMode = 'direct' | 'suggestion'

export interface PatchContext {
  mode: PatchMode
  authorId: string
  /** Every change of one patch is one suggestion. */
  suggestionId: string
  createdAt: string
  linkedUri?: string | null
}

export interface Patched {
  update: Uint8Array | null
  doc: PMNode
  /** The state the document is in once the update is kept. */
  vector: Uint8Array
  /** The blocks added, replaced, or proposed to be added or to go, by the ids they have once the patch is in. */
  block_ids: string[]
}

/** Puts `mark` on every word of `node`. */
function markText(node: PMNode, mark: Mark): PMNode {
  if (node.isText)
    return node.text ? node.type.schema.text(node.text, mark.addToSet(node.marks)) : node
  if (node.isInline || node.isAtom) return node
  const children: PMNode[] = []
  node.forEach((child) => void children.push(markText(child, mark)))
  return node.copy(Fragment.fromArray(children))
}

/** The same node with every mark of its text taken off: text proposed to be added is plain text. */
function plainText(node: PMNode): PMNode {
  if (node.isText) return node.text ? node.type.schema.text(node.text) : node
  if (node.isInline || node.isAtom) return node
  const children: PMNode[] = []
  node.forEach((child) => void children.push(plainText(child)))
  return node.copy(Fragment.fromArray(children))
}

/**
 * Patches blocks of a document: a block replaced by Markdown, Markdown put in
 * beside one, a block taken out.
 *
 * Directly, the change is the document. As a suggestion, what is new is marked
 * as proposed to be added and what goes is marked as proposed to go: the
 * document as it stands does not change, and whoever may approve decides.
 *
 * A block keeps its id through being replaced, so that a comment, a reference
 * or a work item that names it still names it. A block that is not there any
 * more was changed since the caller read the document, and nothing is written.
 */
export function patchBlocks(
  yDoc: Y.Doc,
  ops: readonly BlockOp[],
  context: PatchContext,
  schema: Schema = createPlatformDocSchema(),
): Patched {
  const before = new Set(blocksOf(readDocument(yDoc, schema).doc).map((block) => idOf(block.node)))
  const named = new Set<string>()
  const made = changeDocument(
    yDoc,
    ({ schema: own, state }) => {
      const suggested = context.mode === 'suggestion'
      const tr = state.tr
      const attrs = {
        suggestionId: context.suggestionId,
        authorId: context.authorId,
        createdAt: context.createdAt,
        linkedUri: context.linkedUri ?? null,
      }
      const added = own.marks[SUGGESTION_INSERT]!.create(attrs)
      const cut = own.marks[SUGGESTION_DELETE]!.create(attrs)
      const inPlaceOf = (blockId: string): Mark =>
        own.marks[SUGGESTION_INSERT]!.create({ ...attrs, replacesBlockId: blockId })
      const blocks = blocksOf(state.doc)
      const place = (blockId: string): { node: PMNode; pos: number } => {
        const found = blocks.find((block) => idOf(block.node) === blockId)
        if (!found)
          throw new PlatformError('block_or_version_conflict', { details: { block_id: blockId } })
        return found
      }
      // Where a position of the document as it was read is now, after the changes before it.
      const now = (pos: number): number => tr.mapping.map(pos)
      const put = (pos: number, markdown: string, mark: Mark = added): void => {
        const nodes = blocksFromMarkdown(markdown, own)
        if (suggested) {
          if (
            nodes.some(
              (node) =>
                isStructureBlock(node.type.name) ||
                !node.textContent.trim(), // no words: not a text suggestion
            )
          )
            throw new PlatformError('invalid_params', {
              details: { ops: 'suggestion_text_only' },
            })
        }
        if (nodes.length)
          tr.insert(
            now(pos),
            nodes.map((node) => (suggested ? markText(plainText(node), mark) : node)),
          )
      }
      // A document always has a block: its last one, taken out, is left empty and keeps its id.
      const takeOut = (pos: number, end: number, blockId: string): void => {
        if (tr.doc.childCount > 1) tr.delete(now(pos), now(end))
        else tr.replaceWith(now(pos), now(end), own.nodes.paragraph!.create({ block_id: blockId }))
      }
      for (const op of ops) {
        if (op.op === 'insert') {
          const anchor = op.block_id ? place(op.block_id) : null
          const pos = !anchor
            ? op.where === 'start'
              ? 0
              : state.doc.content.size
            : op.where === 'before'
              ? anchor.pos
              : anchor.pos + anchor.node.nodeSize
          put(pos, op.markdown)
          continue
        }
        const { node, pos } = place(op.block_id)
        const end = pos + node.nodeSize
        named.add(op.block_id)
        if (suggested && isStructureBlock(node.type.name))
          throw new PlatformError('invalid_params', {
            details: { ops: 'suggestion_text_only' },
          })
        if (op.op === 'delete') {
          if (suggested) tr.addMark(now(pos + 1), now(pos + 1 + node.content.size), cut)
          else takeOut(pos, end, op.block_id)
          continue
        }
        const nodes = blocksFromMarkdown(op.markdown, own)
        if (nodes[0])
          nodes[0] = nodes[0].type.create(
            { ...nodes[0].attrs, block_id: op.block_id },
            nodes[0].content,
            nodes[0].marks,
          )
        if (suggested) {
          tr.addMark(now(pos + 1), now(pos + 1 + node.content.size), cut)
          put(end, op.markdown, inPlaceOf(op.block_id))
        } else if (nodes.length) tr.replaceWith(now(pos), now(end), nodes)
        else takeOut(pos, end, op.block_id)
      }
      const next = state.apply(tr).doc
      return withOwnBlockIds(own, next) ?? next
    },
    schema,
  )
  // A block that was not there before is one this patch put in, given an id as it went.
  for (const block of blocksOf(made.doc)) {
    const id = idOf(block.node)
    if (!before.has(id)) named.add(id)
  }
  return { update: made.update, doc: made.doc, vector: made.vector, block_ids: [...named] }
}

/**
 * A document as it stands, with the text of the suggestions `policy` leaves
 * out left out, as something two readings of it can be compared by. A block
 * that has no text left does not count: a paragraph that is all proposal is
 * not there yet, and it is not a change that one appears. Words are compared
 * as one run of text, not node by node: where an editor's marks happen to
 * split the words is not a change to them.
 */
const marksOf = (node: PMNode): unknown[] =>
  node.marks
    .filter(
      (mark) => mark.type.name !== SUGGESTION_INSERT && mark.type.name !== SUGGESTION_DELETE,
    )
    .map((mark) => ({
      name: mark.type.name,
      attrs: Object.fromEntries(
        Object.entries(mark.attrs).sort(([left], [right]) =>
          left < right ? -1 : left > right ? 1 : 0,
        ),
      ),
    }))
    .sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    )

function shapeOf(node: PMNode, policy: SuggestionPolicy): unknown {
  if (node.isText) return { text: node.text, marks: marksOf(node) }
  if (node.isInline) return node.type.name
  if (node.type.name !== 'doc' && skippedShapeBlock(node, policy)) return null
  const content: unknown[] = []
  node.forEach((child) => {
    if (child.isText) {
      if (skippedBy(child, policy)) return
      const last = content.length - 1
      const marks = marksOf(child)
      const previous = last >= 0 ? content[last] : undefined
      if (
        previous &&
        typeof previous === 'object' &&
        'text' in previous &&
        JSON.stringify((previous as unknown as { marks: unknown }).marks) ===
          JSON.stringify(marks)
      )
        (previous as { text: string }).text += child.text
      else content.push({ text: child.text, marks })
      return
    }
    const shape = shapeOf(child, policy)
    if (shape !== null) content.push(shape)
  })
  return { type: node.type.name, attrs: node.attrs, content }
}

/**
 * A text container whose every word is proposed to be added is not there
 * yet. An empty block, a structural block and an atomic one are always part
 * of the document's shape, whether or not they have words.
 */
function skippedShapeBlock(node: PMNode, policy: SuggestionPolicy): boolean {
  if (!PURE_TEXT_CONTAINERS.has(node.type.name)) return false
  if (textUnder(node, policy).trim()) return false
  let leaves = 0
  let allProposed = true
  node.descendants((child) => {
    if (!child.isText || !child.text) return false
    leaves += 1
    const mark = suggestionMarkOf(child)
    if (!mark || mark.type.name !== SUGGESTION_INSERT) allProposed = false
    return false
  })
  return leaves > 0 && allProposed
}

/** Whether text proposed to be added carries a format beyond the suggestion itself. */
const formattedInsert = (doc: PMNode): boolean => {
  let found = false
  doc.descendants((node) => {
    if (found) return false
    if (!node.isText) return true
    if (
      node.marks.some((mark) => mark.type.name === SUGGESTION_INSERT) &&
      node.marks.some(
        (mark) => mark.type.name !== SUGGESTION_INSERT && mark.type.name !== SUGGESTION_DELETE,
      )
    )
      found = true
    return false
  })
  return found
}

/** The block a suggestion's addition is written in place of, when it is. */
function replacesIn(node: PMNode, suggestionId: string): string | null {
  let found: string | null = null
  node.descendants((child) => {
    if (found) return false
    const mark = child.marks.find(
      (candidate) =>
        candidate.type.name === SUGGESTION_INSERT && candidate.attrs.suggestionId === suggestionId,
    )
    found = mark ? word(mark.attrs.replacesBlockId) : null
    return false
  })
  return found
}

/**
 * A block that was replaced as a suggestion keeps its id when the suggestion
 * is accepted: the words proposed in its place take the id over, so that a
 * comment, a reference or a work item that names the block still names it.
 */
const inheritIds = (tr: Transaction, doc: PMNode, suggestionId: string): void => {
  const named = new Set(blocksOf(tr.doc).map((block) => idOf(block.node)))
  for (const block of blocksOf(doc)) {
    const id = replacesIn(block.node, suggestionId)
    if (!id || named.has(id)) continue
    tr.setNodeMarkup(tr.mapping.map(block.pos), undefined, {
      ...block.node.attrs,
      block_id: id,
    })
    named.add(id)
  }
}

/** A suggestion mark, when the words carry one. Text carries one at most: the two kinds exclude each other. */
export const suggestionMarkOf = (node: PMNode): Mark | undefined =>
  node.marks.find(
    (mark) => mark.type.name === SUGGESTION_INSERT || mark.type.name === SUGGESTION_DELETE,
  )

/** Whether the words are left out by `policy`: proposed to be added, or proposed to go. */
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

/** How many suggestion marks in a document name no suggestion. Such a mark could never be accepted or declined. */
const namelessMarks = (doc: PMNode): number => {
  let count = 0
  doc.descendants((node) => {
    if (!node.isText) return true
    const mark = suggestionMarkOf(node)
    if (mark && !word(mark.attrs.suggestionId)) count += 1
    return false
  })
  return count
}

/**
 * Whether an update an editor sent is a suggestion and nothing else: text
 * marked as proposed to be added or to go, under the account's own name, and
 * no other change to the document. Gives what was wrong when it is not, so
 * that the connection is closed and the document is left as it was.
 */
export function suggestionOnlyViolation(
  yDoc: Y.Doc,
  update: Uint8Array,
  authorId: string,
  schema: Schema = createPlatformDocSchema(),
): string | null {
  const before = readDocument(yDoc, schema).doc
  const copy = new Y.Doc()
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(yDoc))
  try {
    Y.applyUpdate(copy, update)
  } catch {
    // Not an update at all, or not one for this document.
    return 'unreadable'
  }
  const after = readDocument(copy, schema).doc
  const shape = (doc: PMNode): string => JSON.stringify(shapeOf(doc, AS_IT_STANDS))
  if (shape(before) !== shape(after)) return 'more_than_a_suggestion'
  if (formattedInsert(after)) return 'suggestion_with_formatting'
  if (namelessMarks(after) > namelessMarks(before)) return 'suggestion_without_an_id'
  const was = suggestionsIn(before)
  const now = suggestionsIn(after)
  for (const [id, entry] of was) {
    // A suggestion is its author's to change, and nobody else's.
    if (entry.author_id !== authorId && JSON.stringify(now.get(id)) !== JSON.stringify(entry))
      return 'another_authors_suggestion_changed'
  }
  for (const [id, entry] of now) {
    // A suggestion that appears is proposed under the name of whoever sent the update, or not at all.
    if (!was.has(id) && entry.author_id !== authorId) return 'suggestion_not_yours'
  }
  return null
}
