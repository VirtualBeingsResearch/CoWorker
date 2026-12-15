/**
 * The one schema every editor and the server read a document with.
 *
 * It is made of MIT-licensed pieces only: TipTap Core's StarterKit and two
 * small extensions of the platform's own. Nothing here needs a DOM, so the
 * server builds the same schema and makes the same changes to a document as
 * an editor in a browser does.
 *
 *  - `BlockIdExtension` keeps an id on every top-level block. The id is what
 *    a comment, a patch and a reference name a block by, and it stays the same
 *    wherever the block is moved and however it is edited.
 *  - The two suggestion marks are what a revision suggestion is: text marked
 *    `suggestion_insert` is proposed to be added, and text marked
 *    `suggestion_delete` is proposed to go. A suggestion is its id, and the
 *    marks that carry it are the only place its text is kept.
 */
import { Extension, Mark, getSchema, type Extensions } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import type { Node as PMNode, Schema } from '@tiptap/pm/model'
import { EditorState, Plugin, PluginKey, type Transaction } from '@tiptap/pm/state'
import * as Y from 'yjs'
import { prosemirrorToYXmlFragment } from 'y-prosemirror'
import { ulid } from '../ids.js'

/** The top-level blocks of a document, each of which carries an id. */
export const BLOCK_TYPES = [
  'paragraph',
  'heading',
  'codeBlock',
  'blockquote',
  'bulletList',
  'orderedList',
] as const
export type BlockType = (typeof BLOCK_TYPES)[number]

/**
 * An id no other block has, in any document and from any process: the time
 * and a random part, as an account or an object id is made.
 */
export const newBlockId = (): string => `blk_${ulid()}`

const isBlock = (node: PMNode): boolean => BLOCK_TYPES.includes(node.type.name as BlockType)

/**
 * Gives every top-level block an id of its own, where it has none or where it
 * has one another block already has, as a change that resolves the document
 * as it was when nothing had to change.
 */
const ownBlockIds = (schema: Schema, doc: PMNode, base?: Transaction): Transaction | null => {
  const seen = new Set<string>()
  let tr = base ?? EditorState.create({ schema, doc }).tr
  doc.forEach((node, offset) => {
    if (!isBlock(node)) return
    const id = node.attrs.block_id
    if (typeof id === 'string' && id.length > 0 && !seen.has(id)) {
      seen.add(id)
      return
    }
    // Setting an attribute does not move anything, so the positions of the
    // blocks that follow are still the ones of the document walked here.
    tr = tr.setNodeMarkup(offset, undefined, { ...node.attrs, block_id: newBlockId() })
  })
  return tr.docChanged ? tr : null
}

/** `doc` with every top-level block given an id of its own, or `null` when they all had one. */
export const withOwnBlockIds = (schema: Schema, doc: PMNode): PMNode | null =>
  ownBlockIds(schema, doc)?.doc ?? null

/**
 * Gives every block its id as soon as the block is made, in any editor that
 * mounts it. Without it a block typed in a browser has no id until a patch
 * is made to the document, and nothing can name it: not a comment, not a
 * reference, not the anchor a projection writes above it.
 */
export const blockIdPlugin = new Plugin({
  key: new PluginKey('blockId'),
  // Runs after every change an editor made, so that a block pasted with
  // another's id, or split off one, never shares an id.
  appendTransaction(transactions, _oldState, newState) {
    if (!transactions.some((tr) => tr.docChanged)) return null
    // Started from the new state so the selection the change left stays where it is.
    return ownBlockIds(newState.schema, newState.doc, newState.tr)
  },
})

export const BlockIdExtension = Extension.create({
  name: 'blockId',

  addGlobalAttributes() {
    return [
      {
        types: [...BLOCK_TYPES],
        attributes: {
          block_id: {
            default: null,
            // A block that is split in two is two blocks, and the new one is given an id below.
            keepOnSplit: false,
          },
        },
      },
    ]
  },

  // The plugin that gives ids to new blocks is added by each editor beside
  // the Yjs sync plugin, after it, so that the order is the editor's to keep.
})

/** What every suggestion mark says: which suggestion it is part of, and who proposed it. */
const suggestionAttributes = {
  suggestionId: { default: null },
  authorId: { default: null },
  createdAt: { default: null },
  /** The object the suggestion is about, such as the work item it closes. */
  linkedUri: { default: null },
  /** For an addition written in place of a block: the block it stands in for, whose id it takes over when accepted. */
  replacesBlockId: { default: null },
} as const

export const SUGGESTION_INSERT = 'suggestion_insert'
export const SUGGESTION_DELETE = 'suggestion_delete'

/**
 * How an editor draws a suggestion: as a span named for what its words are
 * proposed to do, and styled by the page. It is said as a description and not
 * as an element, so nothing here needs a DOM: the server, which never draws,
 * makes the same schema and is asked for none of it.
 */
const drawnAs =
  (mark: string): (() => ['span', { class: string }, 0]) =>
  () => ['span', { class: `pw-${mark}` }, 0]

/** Text proposed to be added. It never sits on text proposed to go. */
export const SuggestionInsertMark = Mark.create({
  name: SUGGESTION_INSERT,
  inclusive: false,
  excludes: SUGGESTION_DELETE,
  addAttributes() {
    return { ...suggestionAttributes }
  },
  renderHTML: drawnAs('suggest-insert'),
})

/** Text proposed to go. It is still in the document until the suggestion is accepted. */
export const SuggestionDeleteMark = Mark.create({
  name: SUGGESTION_DELETE,
  inclusive: false,
  excludes: SUGGESTION_INSERT,
  addAttributes() {
    return { ...suggestionAttributes }
  },
  renderHTML: drawnAs('suggest-delete'),
})

/** The name of the fragment of a Yjs document that holds the document's blocks. */
export const DOCUMENT_FRAGMENT = 'default'

let cached: Schema | undefined

/**
 * Every extension that affects the document's schema, in one place. The
 * server builds its schema from this list and an editor spreads the same
 * list, so a change that touches the schema can only ever be made here.
 *
 * StarterKit v3 brings extensions the v1 schema did not have (undo/redo,
 * links, underline, trailing node, list keymap). The ones that affect the
 * schema are turned off here until the schema version that introduces them
 * is enabled. List keymap only adds keyboard behavior, and is kept.
 */
export function createPlatformDocSchemaExtensions(): Extensions {
  return [
    StarterKit.configure({
      undoRedo: false,
      link: false,
      underline: false,
      trailingNode: false,
    }),
    BlockIdExtension,
    SuggestionInsertMark,
    SuggestionDeleteMark,
  ]
}

/** The schema, made once: making it is not cheap, and it never differs. */
export function createPlatformDocSchema(): Schema {
  cached ??= getSchema(createPlatformDocSchemaExtensions())
  return cached
}

/** A new Yjs document holding `doc`, with every block given an id. */
export function seedYDocFromProseMirror(doc: PMNode): Y.Doc {
  const yDoc = new Y.Doc()
  const own = withOwnBlockIds(doc.type.schema, doc) ?? doc
  prosemirrorToYXmlFragment(own, yDoc.getXmlFragment(DOCUMENT_FRAGMENT))
  return yDoc
}
