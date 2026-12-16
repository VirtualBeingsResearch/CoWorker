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
import {
  Extension,
  Mark,
  Node,
  getSchema,
  mergeAttributes,
  type Attributes,
  type Extensions,
} from '@tiptap/core'
import { CodeBlockLowlight } from '@tiptap/extension-code-block-lowlight'
import Link from '@tiptap/extension-link'
import { TaskItem, TaskList } from '@tiptap/extension-list'
import StarterKit from '@tiptap/starter-kit'
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table'
import { Underline } from '@tiptap/extension-underline'
import type { Node as PMNode, Schema } from '@tiptap/pm/model'
import { EditorState, Plugin, PluginKey, type Transaction } from '@tiptap/pm/state'
import { common, createLowlight } from 'lowlight'
import * as Y from 'yjs'
import { prosemirrorToYXmlFragment } from 'y-prosemirror'
import { ulid } from '../ids.js'
import { parseCanonicalUri } from '../canonicalUri.js'

/** The highest document schema this build reads and writes. */
export const DOC_SCHEMA_VERSION = 5
/** The handshake parameter a client states the schema it can read with. */
export const SCHEMA_VERSION_PARAM = 'doc_schema_version'
/** The close code, reason and stateless message a client too old for the document is told with. */
export const SCHEMA_UPGRADE_CODE = 4409
export const SCHEMA_UPGRADE_REQUIRED = 'schema_upgrade_required'

/**
 * Whether an address is one a document may carry as a link: the web
 * protocols, the page's own path or fragment, and a canonical platform URI.
 */
export function isSafeDocLink(href: string | null | undefined): boolean {
  if (!href) return false
  // eslint-disable-next-line no-control-regex -- control characters and spaces can hide a scheme
  const cleaned = href.replace(/[\u0000-\u0020\u007f]/g, '')
  if (/^(https?:|mailto:)/i.test(cleaned)) return true
  if (/^(#|\/(?!\/))/.test(cleaned)) return true
  return parseCanonicalUri(cleaned) !== null
}

/**
 * The highest schema version the nodes and marks of a document need. Once a
 * document needs a version it never needs a lower one again.
 */
export function requiredSchemaVersion(doc: PMNode): number {
  let version = 1
  doc.descendants((node) => {
    if (node.isText) {
      for (const mark of node.marks) {
        if (mark.type.name === 'link') version = Math.max(version, 2)
        if (mark.type.name === 'underline') version = Math.max(version, 3)
      }
      return false
    }
    switch (node.type.name) {
      case 'taskList':
      case 'taskItem':
      case 'table':
      case 'tableRow':
      case 'tableHeader':
      case 'tableCell':
        version = Math.max(version, 3)
        break
      case 'horizontalRule':
        if (typeof node.attrs.block_id === 'string' && node.attrs.block_id)
          version = Math.max(version, 3)
        break
      case 'platformImage':
        version = Math.max(version, 4)
        break
      case 'codeBlock':
        if (typeof node.attrs.filename === 'string' && node.attrs.filename)
          version = Math.max(version, 5)
        break
    }
    return true
  })
  return version
}

/** The top-level blocks of a document, each of which carries an id. */
export const BLOCK_TYPES = [
  'paragraph',
  'heading',
  'codeBlock',
  'blockquote',
  'bulletList',
  'orderedList',
  'horizontalRule',
  'taskList',
  'table',
  'platformImage',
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

/** The kinds of image a document may hold. */
export const IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const

export type ImageLoadResult =
  | { status: 'ok'; url: string }
  | { status: 'forbidden' }
  | { status: 'missing' }
  | { status: 'failed' }

export interface PlatformDocSchemaOptions {
  /** The editor's image extension, which adds the node view the page draws; the schema is the same. */
  imageExtension?: Extensions[number]
  /** The editor's code block extension, whose node view carries the language and copy tools. */
  codeBlockExtension?: Extensions[number]
}

/**
 * A picture in a document, pointing at a file in the Space's drive. It is
 * never loaded by its address: its node view asks the page to fetch the bytes
 * as the account, and draws the blob URL it gets back, or a lock when the
 * account may not see it.
 */
export const PlatformImage = Node.create({
  name: 'platformImage',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: false,

  addAttributes() {
    return {
      drive_uri: { default: null },
      alt: { default: null },
      caption: { default: null },
      width: { default: null },
    }
  },

  parseHTML() {
    return [{ tag: 'figure[data-platform-image]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return ['figure', mergeAttributes({ 'data-platform-image': '' }, HTMLAttributes)]
  },
})

/**
 * How an editor draws a suggestion: as a span named for what its words are
 * proposed to do, and styled by the page. It is said as a description and not
 * as an element, so nothing here needs a DOM: the server, which never draws,
 * makes the same schema and is asked for none of it.
 */
const drawnAs =
  (mark: string): (() => ['span', { class: string; [key: string]: string }, 0]) =>
  () => ['span', { class: `pw-${mark}`, [`data-cw-${mark}`]: '' }, 0]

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
const lowlight = createLowlight(common)

/** The languages a code block can be marked with. */
export const CODE_BLOCK_LANGUAGES: readonly string[] = lowlight.listLanguages()
/** The code block extension, before a page gives it the node view that carries its tools. */
export const PlatformCodeBlock = CodeBlockLowlight.configure({ lowlight }).extend({
  addAttributes() {
    return {
      ...((this.parent?.() ?? {}) as Attributes),
      filename: {
        default: null,
        parseHTML: (element: { getAttribute(name: string): string | null }) =>
          element.getAttribute('data-filename'),
        renderHTML: (attributes: Attributes) =>
          typeof attributes['filename'] === 'string' && attributes['filename']
            ? { 'data-filename': attributes['filename'] }
            : {},
      },
    }
  },
})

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
export function createPlatformDocSchemaExtensions(
  options: PlatformDocSchemaOptions = {},
): Extensions {
  return [
    StarterKit.configure({
      undoRedo: false,
      link: false,
      underline: false,
      trailingNode: false,
      codeBlock: false,
    }),
    PlatformLink.configure({
      openOnClick: false,
      autolink: false,
      linkOnPaste: false,
      markdownLinks: false,
      enableClickSelection: false,
      HTMLAttributes: {},
      isAllowedUri: (url) => isSafeDocLink(url),
      validate: (url) => isSafeDocLink(url),
    }),
    Underline,
    TaskList,
    TaskItem.configure({ nested: true, onReadOnlyChecked: () => false }),
    Table.configure({ resizable: false }),
    TableRow,
    TableHeader,
    TableCell,
    options.codeBlockExtension ?? PlatformCodeBlock,
    options.imageExtension ?? PlatformImage,
    BlockIdExtension,
    SuggestionInsertMark,
    SuggestionDeleteMark,
  ]
}

/** A link carries the address and the two attributes a document keeps beside it, and nothing else. */
const PlatformLink = Link.extend({
  addAttributes() {
    const parent = (this.parent?.() ?? {}) as Attributes
    return {
      href: parent['href'],
      target: { ...parent['target'], default: null },
      rel: { ...parent['rel'], default: null },
    }
  },
})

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
