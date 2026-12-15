/*
 * The editor of a collaborative document: the same document, at the same
 * time, in the hands of everybody who may change it.
 *
 * It is built of the MIT-licensed pieces the server is built of — TipTap's
 * Editor and StarterKit for the schema, y-prosemirror to keep ProseMirror
 * and a Yjs document the same document, Hocuspocus to carry changes — and of
 * the platform's own schema, read from the platform itself: the one schema
 * every editor and the server read a document with. An editor and the server
 * therefore make the same change for the same block, and a comment's block,
 * a patch's block and an editor's block are the same block.
 *
 * Who may change what is the host's to say, and is asked twice: the
 * connection is opened as the account, and the host makes it read-only, or
 * refuses a change, on its own. The page follows: a document the account may
 * only read is an editor nobody can type in.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { HocuspocusProvider } from '@hocuspocus/provider'
import { Editor, Extension, type Content } from '@tiptap/core'
import { BubbleMenu } from '@tiptap/extension-bubble-menu'
import { Placeholder } from '@tiptap/extension-placeholder'
import { Typography } from '@tiptap/extension-typography'
import {
  blockIdPlugin,
  createPlatformDocSchema,
  createPlatformDocSchemaExtensions,
  DOC_SCHEMA_VERSION,
  DOCUMENT_FRAGMENT,
  SCHEMA_UPGRADE_CODE,
  SCHEMA_UPGRADE_REQUIRED,
  SCHEMA_VERSION_PARAM,
  SUGGESTION_DELETE,
  SUGGESTION_INSERT,
} from '@coworker/platform-core/doc-schema'
import { parseCanonicalUri } from '@coworker/platform-core/canonical-uri'
import {
  AS_IT_STANDS,
  blocksFromMarkdown,
  textUnder,
} from '@coworker/platform-core/doc-blocks'
import { setBlockType, toggleMark, wrapIn } from '@tiptap/pm/commands'
import { Fragment, Slice, type Node as PMNode } from '@tiptap/pm/model'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'
import { liftListItem } from '@tiptap/pm/schema-list'
import {
  Plugin,
  PluginKey,
  TextSelection,
  type EditorState,
  type Transaction,
} from '@tiptap/pm/state'
import * as Y from 'yjs'
import {
  initProseMirrorDoc,
  relativePositionToAbsolutePosition,
  redo,
  undo,
  yCursorPlugin,
  ySyncPlugin,
  ySyncPluginKey,
  yUndoPlugin,
  yUndoPluginKey,
} from 'y-prosemirror'
import type { Platform } from '../client/accounts.js'
import type { PlatformClient } from '../client/client.js'
import { bearerProtocol, PLATFORM_PROTOCOL } from '../client/protocol.js'
import { safeHref } from '../models.js'
import { tr } from '../strings.js'
import type {SuggestionView, ThreadAnchorView, ThreadView } from '../types.js'
import { createImageCache, IMAGE_MIME_TYPES } from './imageCache.js'
import { looksLikeMarkdown, sanitizePastedHtml } from './paste.js'
import { platformImageExtension } from './platformImage.js'
import { platformCodeBlockExtension } from './codeBlockView.js'

/** What a toolbar button asks of the document: change it through the editor's state, or say that it could not. */
export type Command = (
  state: Editor['state'],
  dispatch?: (transaction: Transaction) => void,
) => boolean

/** The schema, made once for a page: making it is not cheap, and it never differs. */
const schema = createPlatformDocSchema()

/**
 * The editor uses this page's one schema instance, and the Yjs binding is
 * built from the same instance: a node made here and a node read from Yjs
 * are the same kind of node, never two equal copies.
 */
class PlatformEditor extends Editor {}
// The base class keeps this method private in its typings. Defining it here
// makes the editor and the Yjs binding share this page's one schema instance.
Object.defineProperty(PlatformEditor.prototype, 'createSchema', {
  value(this: Editor): void {
    this.extensionManager.schema = schema
    this.schema = schema
  },
})

export type EditorStateKind = 'connecting' | 'live' | 'read-only' | 'refused' | 'offline'

/** What a page shows about the editor, as it changes. */
export interface EditorReport {
  state: EditorStateKind
  /** A change was sent and the host did not keep it: the document is being moved, or the account may not write in it. */
  unsaved: boolean
  /** The document needs a newer schema than this client reads, so it is shown read-only until the client is updated. */
  schemaUpgrade: boolean
}

export type TableAction =
  | 'addRowBefore'
  | 'addRowAfter'
  | 'addColumnBefore'
  | 'addColumnAfter'
  | 'deleteRow'
  | 'deleteColumn'
  | 'deleteTable'

export interface EditorContext {
  inCodeBlock: boolean
  language: string | null
  inTable: boolean
}

/** The marks a revision suggestion is made of, as the page styles them. */
export const SUGGESTION_MARKS: ReadonlyRecord = {
  [SUGGESTION_INSERT]: 'pw-suggest-insert',
  [SUGGESTION_DELETE]: 'pw-suggest-delete',
}
interface ReadonlyRecord {
  readonly [mark: string]: string
}

/** A colour for the cursor of an account, picked from the id alone. Every colour is a six-digit hex, as y-prosemirror expects. */
const CURSOR_COLORS = [
  '#2563eb',
  '#db2777',
  '#059669',
  '#d97706',
  '#7c3aed',
  '#0891b2',
  '#dc2626',
  '#65a30d',
  '#4f46e5',
  '#b45309',
] as const
export function cursorColorOf(accountId: string): string {
  let hash = 0
  for (const letter of accountId) hash = (hash * 31 + letter.charCodeAt(0)) >>> 0
  return CURSOR_COLORS[hash % CURSOR_COLORS.length]!
}

/** The socket a desktop host lets in: the handshake offers the platform's subprotocol and the token beside it. */
const desktopSocket = (token: string): unknown =>
  class {
    constructor(url: string | URL) {
      return new WebSocket(url, [PLATFORM_PROTOCOL, bearerProtocol(token)])
    }
  }

/** Where the editor's floating pieces hang: one mount point in the page's root, under the page's own tokens. */
export function editorPortalOf(element: HTMLElement): HTMLElement {
  const root = element.closest('.pw')
  if (!root) return document.body
  let portal = root.querySelector<HTMLElement>(':scope > .pw-portal')
  if (!portal) {
    portal = document.createElement('div')
    portal.className = 'pw-portal'
    root.appendChild(portal)
  }
  return portal
}

export interface EditorHandle {
  /** Whether the keyboard may change the document. Changes from everybody else are always taken. */
  setEditable(on: boolean): void
  /** Carries out one of the toolbar's commands in the document. */
  run(command: Command): void
  /** Whether the toolbar button for `id` is switched on for the current selection. */
  isActive(id: string): boolean
  /** Whether the document's own undo stack has something to take back. */
  canUndo(): boolean
  /** Whether the document's own undo stack has something to do again. */
  canRedo(): boolean
  /** Told after every change of the editor's state. */
  subscribe(listener: () => void): () => void
  /** Puts the keyboard in the first line of the document. */
  focusStart(): void
  /** Puts the keyboard back where it was in the document. */
  focus(): void
  /** Opens the editor for the link of the selection, or the link the cursor is in. */
  openLink(): void
  /** What the cursor is in, for the controls that belong to one block. */
  context(): EditorContext
  insertImage(uri: string, alt: string): void
  toggleTaskList(): void
  insertTable(): void
  insertHorizontalRule(): void
  /** Puts the cursor on an anchored passage, or scrolls its block into view. */
  focusAnchor(blockId: string, from: number | null, to: number | null): void
  /** Draws the anchors of the document's threads on the text as it is now. */
  setComments(comments: readonly ThreadView[]): void
  /** Whether edits are drawn as suggestions for someone else to decide. */
  setSuggestMode(on: boolean): void
  /** Shows the review of the suggestion at the cursor again, after its state changed. */
  refreshSuggestionReview(): void
  tableAction(action: TableAction): void
  setCodeLanguage(language: string): void
  codeBlockText(): string | null
  stop(): void
}

const markActive = (state: EditorState, mark: string): boolean => {
  const type = schema.marks[mark]
  if (!type) return false
  if (state.selection.empty) {
    const marks = state.storedMarks ?? state.selection.$from.marks()
    return marks.some((one) => one.type === type)
  }
  return state.doc.rangeHasMark(state.selection.from, state.selection.to, type)
}

const nodeActive = (state: EditorState, name: string, attrs?: Record<string, unknown>): boolean => {
  const { $from } = state.selection
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    const node = $from.node(depth)
    if (node.type.name !== name) continue
    if (!attrs) return true
    return Object.entries(attrs).every(([key, value]) => node.attrs[key] === value)
  }
  return false
}

const toolActive = (state: EditorState, id: string): boolean => {
  switch (id) {
    case 'bold':
    case 'italic':
    case 'strike':
    case 'code':
    case 'underline':
    case 'link':
      return markActive(state, id)
    case 'paragraph':
      return (
        state.selection.$from.parent.type === schema.nodes.paragraph! &&
        !nodeActive(state, 'bulletList') &&
        !nodeActive(state, 'orderedList') &&
        !nodeActive(state, 'blockquote')
      )
    case 'h1':
      return nodeActive(state, 'heading', { level: 1 })
    case 'h2':
      return nodeActive(state, 'heading', { level: 2 })
    case 'h3':
      return nodeActive(state, 'heading', { level: 3 })
    case 'bullet':
      return nodeActive(state, 'bulletList')
    case 'ordered':
      return nodeActive(state, 'orderedList')
    case 'quote':
      return nodeActive(state, 'blockquote')
    case 'codeBlock':
      return nodeActive(state, 'codeBlock')
    case 'taskList':
      return nodeActive(state, 'taskList')
    case 'table':
      return nodeActive(state, 'table')
    case 'hr':
      return nodeActive(state, 'horizontalRule')
    default:
      return false
  }
}

/** The block type the cursor is in, as the toolbar's block selector names it. */
const blockTypeIn = (state: EditorState): string => {
  if (nodeActive(state, 'heading', { level: 1 })) return 'h1'
  if (nodeActive(state, 'heading', { level: 2 })) return 'h2'
  if (nodeActive(state, 'heading', { level: 3 })) return 'h3'
  return 'paragraph'
}

interface SlashMatch {
  from: number
  to: number
  query: string
}

/** The `/` command being typed before the cursor, when the cursor is in a text block and not in code. */
function slashMatchOf(state: EditorState): SlashMatch | null {
  const { selection } = state
  if (!(selection instanceof TextSelection) || !selection.empty) return null
  const { $from } = selection
  if ($from.parent.type.spec.code || !$from.parent.isTextblock) return null
  const before = $from.parent.textBetween(0, $from.parentOffset, undefined, '\ufffc')
  const found = /(?:^|[\s\u00a0])\/([^\s]{0,30})$/.exec(before)
  if (!found) return null
  const query = found[1] ?? ''
  return { from: $from.pos - query.length - 1, to: $from.pos, query }
}

/** The link text around the cursor, when the cursor is inside a link and nothing is selected. */
function linkRangeOf(state: EditorState): { from: number; to: number } | null {
  const type = schema.marks.link
  if (!type) return null
  const { selection } = state
  if (!selection.empty) return { from: selection.from, to: selection.to }
  const { $from } = selection
  if (!$from.marks().some((mark) => mark.type === type)) return null
  const start = $from.start()
  const end = $from.end()
  let from = $from.pos
  let to = $from.pos
  while (from > start && state.doc.rangeHasMark(from - 1, from, type)) from -= 1
  while (to < end && state.doc.rangeHasMark(to, to + 1, type)) to += 1
  return to > from ? { from, to } : null
}

/** The address of the first link mark over a range. */
function linkHrefOf(state: EditorState, from: number, to: number): string {
  const type = schema.marks.link
  let href = ''
  if (!type) return href
  state.doc.nodesBetween(from, to, (node) => {
    if (!node.isText) return true
    const mark = node.marks.find((one) => one.type === type)
    if (mark) href = String(mark.attrs.href ?? '')
    return false
  })
  return href
}

/**
 * Opens the editor of `uri` in `element`. Nothing here outlives the editor:
 * the document, the connection and the view are made together and end
 * together.
 */
export async function openEditor(
  element: HTMLElement,
  options: {
    client: Platform
    uri: string
    editable: boolean
    /** What the others in the document see at this account's cursor. */
    name: string
    accountId: string
    /** Where a click on a canonical platform link goes. */
    onOpenLink?: (uri: string) => void
    /** Asks the page to pick a picture to put in at the cursor. */
    requestImage?: () => void
    /** A selection the person wants to comment on; the page opens the discussion. */
    onComment?: (anchor: {
      block_id: string
      from: number
      to: number
      quote_text?: string
    }) => void
    /** Whether the account may comment now; the action list may arrive after the editor opens. */
    canComment?: () => boolean
    /** Whether edits are suggestions from the start. */
    suggestMode?: boolean
    /** What is known about the open suggestions, by id. */
    suggestionOf?: (id: string) => SuggestionView | undefined
    canDecideSuggestions?: () => boolean
    suggestionBusy?: (id: string) => boolean
    onDecideSuggestion?: (id: string, decision: 'accept' | 'reject') => void
    onOpenDiscussion?: () => void
    /** Where the document's discussions hang, for drawing them on the text. */
    comments?: readonly ThreadView[]
    report(report: EditorReport): void
  },
): Promise<EditorHandle> {
  const ydoc = new Y.Doc()
  const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
  // The account that owns the document is the one let in to write in it: a page connected as several asks with that one's session.
  const own: PlatformClient = options.client.sessionOf(options.uri)
  const desktop = own.bearer.kind === 'desktop'
  // A desktop host reads who it is from the handshake, so the token is in hand before any socket is made.
  const token = desktop ? await own.bearer.token() : ''
  let editable = options.editable
  let state: EditorStateKind = 'connecting'
  /** Changes of this page's own that are on their way to the host, or with it, and not yet answered. */
  let ours = 0
  let unkept = false
  let plainPaste = false
  let upgradeRequired = false
  // eslint-disable-next-line prefer-const -- it is made when the editor is, after closures over it exist.
  let editorInstance: PlatformEditor | undefined
  const say = (next: EditorStateKind): void => {
    state = next
    // A page that may not write is reading, whatever the socket is doing, unless it is refused or gone.
    const shown: EditorStateKind =
      !editable && (next === 'live' || next === 'connecting') ? 'read-only' : next
    options.report({ state: shown, unsaved: unkept, schemaUpgrade: upgradeRequired })
  }
  /** This client reads an older schema than the document needs: it keeps reading and writes nothing. */
  const requireUpgrade = (): void => {
    if (upgradeRequired) return
    upgradeRequired = true
    editable = false
    editorInstance?.setEditable(false, false)
    editorInstance?.view.dispatch(editorInstance.state.tr.setMeta('pwBubbleMenu', 'hide'))
    say(state)
  }

  const url = new URL(own.collabUrl())
  url.searchParams.set(SCHEMA_VERSION_PARAM, String(DOC_SCHEMA_VERSION))
  const provider = new HocuspocusProvider({
    url: url.toString(),
    name: options.uri,
    document: ydoc,
    token: () => own.bearer.token(),
    ...(desktop ? { WebSocketPolyfill: desktopSocket(token) } : {}),
    onSynced: () => say('live'),
    onAuthenticationFailed: () => say('refused'),
    onStatus: ({ status }) =>
      say(status === 'disconnected' ? 'offline' : provider.isSynced ? 'live' : 'connecting'),
    onStateless: ({ payload }) => {
      try {
        const message = JSON.parse(payload) as { type?: unknown }
        if (message.type === SCHEMA_UPGRADE_REQUIRED) requireUpgrade()
      } catch {
        // Not a message this page knows.
      }
    },
    // The provider counts one from the start of every sync and takes the count
    // down as the host answers what was sent. On its own that says nothing
    // about whether anything was kept; what it says is when nothing is out.
    onUnsyncedChanges: ({ number }) => {
      if (number !== 0 || ours === 0) return
      ours = 0
      if (unkept) {
        unkept = false
        say(state)
      }
    },
    // The host closes the socket on a change it will not keep (see the
    // host's collab server). Ours was still out: it was not kept.
    onClose: ({ event }) => {
      if (event?.code === SCHEMA_UPGRADE_CODE) requireUpgrade()
      if (ours === 0 || unkept) return
      unkept = true
      say(state)
    },
  })
  const imageCache = createImageCache(async (uri) => {
    const parsed = parseCanonicalUri(uri)
    if (!parsed || parsed.kind !== 'object' || parsed.module !== 'drive' || parsed.anchor)
      return null
    return own.fetchFile(parsed.space_id, parsed.object_id)
  })
  const imageExtension = platformImageExtension({
    loadImage: imageCache.load,
    releaseImage: imageCache.release,
    labels: {
      loading: tr('platform.ui.editor.imageLoading'),
      locked: tr('platform.ui.editor.imageLocked'),
      missing: tr('platform.ui.editor.imageMissing'),
      failed: tr('platform.ui.editor.imageFailed'),
      retry: tr('platform.ui.editor.imageRetry'),
    },
  })
  const commentAnchors: { threadId: string; anchor: ThreadAnchorView }[] = []
  const fillComments = (comments: readonly ThreadView[]): void => {
    commentAnchors.length = 0
    for (const thread of comments) {
      const anchor = thread.anchor ?? thread.thread.anchor
      if (!anchor) continue
      commentAnchors.push({ threadId: thread.thread.thread_id, anchor })
    }
  }
  fillComments(options.comments ?? [])
  const decodePosition = (encoded: string): Y.RelativePosition | null => {
    try {
      const bytes = Uint8Array.from(atob(encoded), (letter) => letter.charCodeAt(0))
      return Y.decodeRelativePosition(bytes)
    } catch {
      return null
    }
  }
  const commentPlugin = new Plugin({
    key: new PluginKey('pwCommentAnchors'),
    state: {
      init: () => 0,
      apply: (transaction, value) =>
        transaction.getMeta('pwCommentRefresh') ? value + 1 : value,
    },
    props: {
      decorations(state) {
        const sync = ySyncPluginKey.getState(state) as
          | { binding?: { mapping?: Map<Y.XmlElement, PMNode> } }
          | undefined
        const currentMapping = sync?.binding?.mapping ?? mapping
        const marks: Decoration[] = []
        for (const { threadId, anchor } of commentAnchors) {
          let placed = false
          if (anchor.yjs_rel_start_b64 && anchor.yjs_rel_end_b64) {
            const startRel = decodePosition(anchor.yjs_rel_start_b64)
            const endRel = decodePosition(anchor.yjs_rel_end_b64)
            if (startRel && endRel) {
              const start = relativePositionToAbsolutePosition(
                ydoc,
                fragment,
                startRel,
                currentMapping,
              )
              const end = relativePositionToAbsolutePosition(
                ydoc,
                fragment,
                endRel,
                currentMapping,
              )
              if (
                start !== null &&
                end !== null &&
                end > start &&
                start >= 0 &&
                end <= state.doc.content.size
              ) {
                marks.push(
                  Decoration.inline(start, end, {
                    class: 'pw-comment-anchor',
                    'data-pw-anchor-thread': threadId,
                  }),
                )
                placed = true
              }
            }
          }
          if (!placed && anchor.block_id)
            state.doc.forEach((node, offset) => {
              if (placed || String(node.attrs.block_id) !== String(anchor.block_id)) return
              marks.push(
                Decoration.node(offset, offset + node.nodeSize, {
                  class: 'pw-comment-anchor-block',
                  'data-pw-anchor-thread': threadId,
                }),
              )
              placed = true
            })
        }
        return DecorationSet.create(state.doc, marks)
      },
    },
  })
  const commentsExtension = Extension.create({
    name: 'pwCommentAnchors',
    addProseMirrorPlugins() {
      return [commentPlugin]
    },
  })
  let suggesting = options.suggestMode ?? false
  const codeBlockExtension = platformCodeBlockExtension({
    labels: {
      language: tr('platform.ui.editor.codeLanguage'),
      filename: tr('platform.ui.editor.codeFilename'),
      plain: tr('platform.ui.editor.codePlain'),
      copy: tr('platform.ui.editor.copy'),
    },
    mayChangeLanguage: () => editable && !suggesting,
  })
  const newSuggestionMarkId = (): string => {
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16))
    const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
    let found = 'sug_'
    for (const byte of bytes) found += alphabet[byte % 32]
    return found
  }
  const markOf = (kind: 'insert' | 'delete', id: string, at: string) => {
    const type = schema.marks[kind === 'insert' ? SUGGESTION_INSERT : SUGGESTION_DELETE]!
    return type.create({ suggestionId: id, authorId: options.accountId, createdAt: at })
  }
  const insertSuggestionText = (
    view: EditorView,
    from: number,
    to: number,
    text: string,
  ): boolean => {
    const clean = text.replace(/\r\n?/g, '\n').replace(/\n/g, ' ')
    if (!clean) return true
    const at = from < to ? to : from
    const { state } = view
    const tr = state.tr
    const now = new Date().toISOString()
    if (from < to)
      tr.addMark(from, to, markOf('delete', newSuggestionMarkId(), now))
    let insertMark = markOf('insert', newSuggestionMarkId(), now)
    if (from === to) {
      const $at = state.doc.resolve(from)
      for (const near of [$at.nodeBefore, $at.nodeAfter]) {
        const existing = near?.marks.find(
          (mark) =>
            mark.type.name === SUGGESTION_INSERT && mark.attrs.authorId === options.accountId,
        )
        if (existing) {
          insertMark = existing
          break
        }
      }
    }
    tr.insert(at, schema.text(clean, [insertMark]))
    tr.setSelection(TextSelection.create(tr.doc, at + clean.length))
    tr.setMeta('pwSuggestionEdit', true)
    view.dispatch(tr.scrollIntoView())
    return true
  }
  const deleteAsSuggestion = (direction: 'back' | 'forward'): boolean => {
    const state = editor.state
    const selection = state.selection
    if (!(selection instanceof TextSelection)) return true
    const now = new Date().toISOString()
    if (selection.from < selection.to) {
      let allOwnInsert = true
      let anyText = false
      state.doc.nodesBetween(selection.from, selection.to, (node) => {
        if (!node.isText) return true
        anyText = true
        const mark = node.marks.find((one) => one.type.name === SUGGESTION_INSERT)
        if (!mark || mark.attrs.authorId !== options.accountId) allOwnInsert = false
        return false
      })
      const tr = state.tr
      if (allOwnInsert && anyText) tr.delete(selection.from, selection.to)
      else tr.addMark(selection.from, selection.to, markOf('delete', newSuggestionMarkId(), now))
      tr.setSelection(TextSelection.create(tr.doc, selection.from))
      tr.setMeta('pwSuggestionEdit', true)
      editor.view.dispatch(tr)
      return true
    }
    const pos = selection.from
    const $pos = state.doc.resolve(pos)
    if (!$pos.parent.isTextblock) return true
    const node = direction === 'back' ? $pos.nodeBefore : $pos.nodeAfter
    if (!node || !node.isText) return true
    const start = direction === 'back' ? pos - 1 : pos
    const end = direction === 'back' ? pos : pos + 1
    if (start < 0 || end > state.doc.content.size) return true
    const marks = node.marks
    const proposed = marks.find((one) => one.type.name === SUGGESTION_INSERT)
    const removed = marks.find((one) => one.type.name === SUGGESTION_DELETE)
    if (proposed) {
      if (proposed.attrs.authorId !== options.accountId) return true
      const tr = state.tr.delete(start, end)
      tr.setSelection(TextSelection.create(tr.doc, start))
      tr.setMeta('pwSuggestionEdit', true)
      editor.view.dispatch(tr)
      return true
    }
    if (removed) return true
    const tr = state.tr.addMark(start, end, markOf('delete', newSuggestionMarkId(), now))
    if (direction === 'back') tr.setSelection(TextSelection.create(tr.doc, start))
    tr.setMeta('pwSuggestionEdit', true)
    editor.view.dispatch(tr)
    return true
  }
  const suggestGuard = new Plugin({
    key: new PluginKey('pwSuggestGuard'),
    filterTransaction: (transaction) =>
      !suggesting ||
      !transaction.docChanged ||
      transaction.getMeta('pwSuggestionEdit') === true ||
      transaction.getMeta('y-sync$') !== undefined,
  })
  ydoc.on('update', (_update, origin) => {
    if (origin !== provider) ours += 1
  })
  // A cursor is a name and a colour, the same for everybody; never a kind.
  provider.setAwarenessField('user', {
    name: options.name,
    color: cursorColorOf(options.accountId),
  })

  const readOnly = new Plugin({
    key: new PluginKey('pwReadOnly'),
    // A page that may not write in the document takes no change from its own keyboard, and every change from everybody else.
    filterTransaction: (transaction) =>
      !transaction.docChanged || editable || transaction.getMeta('y-sync$') !== undefined,
  })

  // The floating format menu of a selection, shown for text selections while the
  // editor may be written in. It is built here and hangs in the page's portal.
  const bubble = document.createElement('div')
  bubble.className = 'pw-bubble-menu'
  bubble.setAttribute('role', 'toolbar')
  bubble.setAttribute('aria-label', tr('platform.ui.editor.tools'))
  const bubbleButtons = new Map<string, HTMLButtonElement>()
  for (const id of BUBBLE_TOOL_IDS) {
    const tool = toolById.get(id)
    if (!tool) continue
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'pw-bubble-tool'
    button.dataset['pwBubbleToolId'] = id
    button.title = tr(tool.label)
    button.setAttribute('aria-label', tr(tool.label))
    button.setAttribute('aria-pressed', 'false')
    button.hidden = !editable
    button.appendChild(iconNode(id))
    button.addEventListener('mousedown', (event) => event.preventDefault())
    button.addEventListener('click', () => {
      if (tool.action === 'link') openLinkEditor()
      else runCommand(tool.command)
    })
    bubble.appendChild(button)
    bubbleButtons.set(id, button)
  }
  const bubbleBlock = document.createElement('span')
  bubbleBlock.className = 'pw-editor-block pw-bubble-block'
  const bubbleBlockSelect = document.createElement('select')
  bubbleBlockSelect.className = 'pw-editor-block-select'
  bubbleBlockSelect.dataset['pwBubbleBlockType'] = ''
  bubbleBlockSelect.setAttribute('aria-label', tr('platform.ui.editor.blockType'))
  for (const id of BLOCK_TOOL_IDS) {
    const tool = toolById.get(id)
    if (!tool) continue
    const option = document.createElement('option')
    option.value = id
    option.textContent = tr(tool.label)
    bubbleBlockSelect.appendChild(option)
  }
  bubbleBlockSelect.addEventListener('change', () => {
    const tool = toolById.get(bubbleBlockSelect.value)
    if (tool) runCommand(tool.command)
  })
  bubbleBlock.append(bubbleBlockSelect, iconNode('chevron'))
  bubble.insertBefore(bubbleBlock, bubble.firstChild)
  const bubbleBlockSep = document.createElement('span')
  bubbleBlockSep.className = 'pw-editor-tool-sep'
  bubble.insertBefore(bubbleBlockSep, bubbleBlock.nextSibling)
  bubble.addEventListener('mousedown', (event) => {
    if (event.target instanceof Element && event.target.closest('select')) return
    event.preventDefault()
  })
  const annotateButton = document.createElement('button')
  annotateButton.type = 'button'
  annotateButton.className = 'pw-bubble-tool pw-bubble-comment'
  annotateButton.dataset['pwAnnotate'] = ''
  annotateButton.title = tr('platform.ui.editor.comment')
  annotateButton.setAttribute('aria-label', tr('platform.ui.editor.comment'))
  annotateButton.append(iconNode('comment'), document.createTextNode(tr('platform.ui.editor.comment')))
  annotateButton.hidden = !(options.canComment?.() ?? !!options.onComment)
  annotateButton.addEventListener('mousedown', (event) => event.preventDefault())
  annotateButton.addEventListener('click', () => {
    const anchor = annotationOfSelection()
    if (!anchor) return
    editor.view.dispatch(editor.state.tr.setMeta('pwBubbleMenu', 'hide'))
    options.onComment?.(anchor)
  })
  bubble.appendChild(annotateButton)

  // The small editor for a link, and the block menu a slash opens. Both hang
  // in the same portal as the selection menu.
  const linkBox = document.createElement('div')
  linkBox.className = 'pw-link-editor'
  linkBox.hidden = true
  const linkRow = document.createElement('div')
  linkRow.className = 'pw-link-row'
  const linkInput = document.createElement('input')
  linkInput.className = 'pw-link-input'
  linkInput.type = 'url'
  linkInput.placeholder = tr('platform.ui.editor.linkPlaceholder')
  linkInput.setAttribute('aria-label', tr('platform.ui.editor.linkPlaceholder'))
  const linkApply = document.createElement('button')
  linkApply.type = 'button'
  linkApply.className = 'pw-link-action'
  linkApply.dataset['pwLinkApply'] = ''
  linkApply.textContent = tr('platform.ui.editor.linkApply')
  const linkRemove = document.createElement('button')
  linkRemove.type = 'button'
  linkRemove.className = 'pw-link-action'
  linkRemove.dataset['pwLinkRemove'] = ''
  linkRemove.textContent = tr('platform.ui.editor.linkRemove')
  const linkError = document.createElement('p')
  linkError.className = 'pw-link-error'
  linkError.setAttribute('role', 'alert')
  linkRow.append(linkInput, linkApply, linkRemove)
  linkBox.append(linkRow, linkError)
  let linkRange: { from: number; to: number } | null = null

  const slashMenu = document.createElement('div')
  slashMenu.className = 'pw-slash-menu'
  slashMenu.hidden = true
  slashMenu.setAttribute('role', 'listbox')
  slashMenu.setAttribute('aria-label', tr('platform.ui.editor.slashLabel'))
  const SLASH_IDS = [
    'h1',
    'h2',
    'h3',
    'bullet',
    'ordered',
    'taskList',
    'quote',
    'codeBlock',
    'table',
    'hr',
    'image',
  ] as const
  let slashRange: SlashMatch | null = null
  let slashIds: string[] = []
  let slashSelected = 0
  let slashDismissed: string | null = null
  let slashOpen = false
  const suggestBox = document.createElement('div')
  suggestBox.className = 'pw-suggest-review'
  suggestBox.hidden = true
  suggestBox.dataset['pwSuggestReview'] = ''
  suggestBox.addEventListener('mousedown', (event) => event.preventDefault())

  // The document read once from Yjs, with the mapping that ties every Yjs type
  // to the ProseMirror node it is. That node is the editor's content directly;
  // going through JSON would break the mapping.
  const { doc, mapping } = initProseMirrorDoc(fragment, schema)
  const binding = Extension.create({
    name: 'pwYjsBinding',
    addProseMirrorPlugins() {
      return [
        ySyncPlugin(fragment, { mapping }),
        yUndoPlugin(),
        yCursorPlugin(provider.awareness as Parameters<typeof yCursorPlugin>[0]),
        // A block made here is given its id as it is made, so that it can be named
        // by a comment, a patch or a reference from the moment it exists.
        blockIdPlugin,
        readOnly,
        suggestGuard,
        new Plugin({
          key: new PluginKey('pwEditorShortcuts'),
          props: {
            handleKeyDown: (_view, event) => handleEditorKeyDown(event),
          },
        }),
      ]
    },
  })
  const editor = new PlatformEditor({
    element,
    content: doc as unknown as Content,
    editable,
    editorProps: {
      handlePaste: (view, event) => handlePaste(view, event),
      handleTextInput: (view, from, to, text) =>
        suggesting ? insertSuggestionText(view, from, to, text) : false,
      transformPastedHTML: (html) =>
        sanitizePastedHtml(html, (href) => safeHref(href) !== null),
    },
    extensions: [
      ...createPlatformDocSchemaExtensions({ imageExtension, codeBlockExtension }),
      Placeholder.configure({ placeholder: () => tr('platform.ui.editor.placeholder') }),
      // Chinese punctuation is written as it is typed; the quote pairs are not replaced.
      Typography.configure({
        openDoubleQuote: false,
        closeDoubleQuote: false,
        openSingleQuote: false,
        closeSingleQuote: false,
      }),
      BubbleMenu.configure({
        element: bubble,
        pluginKey: 'pwBubbleMenu',
        appendTo: () => editorPortalOf(element),
        shouldShow: ({ state: shown, editor: instance }) => {
          const mayComment = options.canComment?.() ?? !!options.onComment
          annotateButton.hidden = !mayComment
          const mayEdit = editable && !suggesting
          bubbleBlock.hidden = !mayEdit
          bubbleBlockSep.hidden = !mayEdit
          for (const button of bubbleButtons.values()) button.hidden = !mayEdit
          return (
            (mayEdit || mayComment) &&
            !instance.view.composing &&
            shown.selection instanceof TextSelection &&
            !shown.selection.empty &&
            !shown.selection.$from.parent.type.spec.code
          )
        },
        options: { strategy: 'fixed', placement: 'top', offset: 8 },
      }),
      binding,
      commentsExtension,
    ],
  })
  editorInstance = editor

  let reviewIds: string[] = []
  let reviewIndex = 0
  const reviewMeta = new Map<string, { authorId: string; createdAt: string }>()
  let reviewSignature = ''
  let reviewPos = 0
  editor.on('transaction', () => syncSuggestionReview())
  const hideSuggestionReview = (): void => {
    suggestBox.hidden = true
    suggestBox.remove()
    reviewSignature = ''
  }
  const reviewAtCursor = (): {
    ids: string[]
    current: string | undefined
    pos: number
  } | null => {
    const { state } = editor
    const { selection } = state
    if (!(selection instanceof TextSelection) || !selection.empty) return null
    const $pos = state.doc.resolve(selection.from)
    const here = $pos
      .marks()
      .find((mark) => mark.type.name === SUGGESTION_INSERT || mark.type.name === SUGGESTION_DELETE)
    if (!here) return null
    let block: PMNode | null = null
    let offset = 0
    for (let index = 0; index < state.doc.childCount; index += 1) {
      const node = state.doc.child(index)
      if (selection.from >= offset && selection.from <= offset + node.nodeSize) {
        block = node
        break
      }
      offset += node.nodeSize
    }
    if (!block) return null
    const ids: string[] = []
    block.descendants((node) => {
      if (!node.isText) return true
      for (const mark of node.marks) {
        if (mark.type.name !== SUGGESTION_INSERT && mark.type.name !== SUGGESTION_DELETE)
          continue
        const id = String(mark.attrs.suggestionId ?? '')
        if (!id) continue
        if (!ids.includes(id)) ids.push(id)
        reviewMeta.set(id, {
          authorId: String(mark.attrs.authorId ?? ''),
          createdAt: String(mark.attrs.createdAt ?? ''),
        })
      }
      return false
    })
    if (!ids.length) return null
    return { ids, current: String(here.attrs.suggestionId ?? ''), pos: selection.from }
  }
  const renderSuggestionReview = (): void => {
    const id = reviewIds[reviewIndex]
    if (!id) {
      hideSuggestionReview()
      return
    }
    const known = options.suggestionOf?.(id)
    const meta = reviewMeta.get(id)
    const author = known?.author_id ?? meta?.authorId ?? ''
    const busy = options.suggestionBusy?.(id) ?? false
    const canDecide = options.canDecideSuggestions?.() ?? false
    suggestBox.replaceChildren()
    const header = document.createElement('header')
    header.className = 'pw-suggest-review-head'
    const title = document.createElement('strong')
    title.textContent = tr('platform.ui.suggestion.title')
    header.appendChild(title)
    if (reviewIds.length > 1) {
      const nav = document.createElement('span')
      nav.className = 'pw-suggest-nav'
      const prev = document.createElement('button')
      prev.type = 'button'
      prev.dataset['pwSuggestPrev'] = ''
      prev.textContent = '‹'
      prev.setAttribute('aria-label', tr('platform.ui.suggestion.previous'))
      prev.addEventListener('click', () => {
        reviewIndex = (reviewIndex - 1 + reviewIds.length) % reviewIds.length
        renderSuggestionReview()
      })
      const count = document.createElement('span')
      count.className = 'pw-suggest-count'
      count.dataset['pwSuggestCount'] = ''
      count.textContent = `${reviewIndex + 1} / ${reviewIds.length}`
      const next = document.createElement('button')
      next.type = 'button'
      next.dataset['pwSuggestNext'] = ''
      next.textContent = '›'
      next.setAttribute('aria-label', tr('platform.ui.suggestion.next'))
      next.addEventListener('click', () => {
        reviewIndex = (reviewIndex + 1) % reviewIds.length
        renderSuggestionReview()
      })
      nav.append(prev, count, next)
      header.appendChild(nav)
    }
    const by = document.createElement('p')
    by.className = 'pw-suggest-by'
    by.textContent = tr('platform.ui.suggestion.by', { who: author || '—' })
    suggestBox.appendChild(header)
    suggestBox.appendChild(by)
    if (known?.linked_uri) {
      const linked = document.createElement('p')
      linked.className = 'pw-suggest-linked'
      linked.textContent = `${tr('platform.ui.doc.linked')}: ${known.linked_uri}`
      suggestBox.appendChild(linked)
    }
    const actions = document.createElement('div')
    actions.className = 'pw-suggest-actions'
    const addAction = (
      label: string,
      data: string,
      run: () => void,
    ): HTMLButtonElement => {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'pw-suggest-action'
      button.dataset[data] = ''
      button.textContent = label
      button.disabled = busy || !known
      button.addEventListener('click', run)
      actions.appendChild(button)
      return button
    }
    if (canDecide) {
      addAction(tr('platform.ui.suggestion.accept'), 'pwSuggestAccept', () =>
        options.onDecideSuggestion?.(id, 'accept'),
      )
      addAction(tr('platform.ui.suggestion.reject'), 'pwSuggestReject', () =>
        options.onDecideSuggestion?.(id, 'reject'),
      )
      addAction(tr('platform.ui.suggestion.discuss'), 'pwSuggestDiscuss', () =>
        options.onOpenDiscussion?.(),
      )
    } else if (author && author === options.accountId) {
      addAction(tr('platform.ui.suggestion.withdraw'), 'pwSuggestWithdraw', () =>
        options.onDecideSuggestion?.(id, 'reject'),
      )
    } else {
      const waiting = document.createElement('span')
      waiting.className = 'pw-suggest-waiting'
      waiting.textContent = tr('platform.ui.suggestion.pending')
      actions.appendChild(waiting)
    }
    suggestBox.appendChild(actions)
    editorPortalOf(element).appendChild(suggestBox)
    suggestBox.hidden = false
    placePopup(suggestBox, reviewPos, 320, 160)
  }
  const syncSuggestionReview = (): void => {
    if (!editorInstance) return
    const found = reviewAtCursor()
    if (!found) {
      hideSuggestionReview()
      return
    }
    const signature = `${found.ids.join(',')}|${found.current ?? ''}`
    reviewIds = found.ids
    reviewPos = found.pos
    if (signature !== reviewSignature) {
      reviewSignature = signature
      const preferred =
        found.current && reviewIds.includes(found.current) ? found.current : reviewIds[0]!
      reviewIndex = Math.max(0, reviewIds.indexOf(preferred))
    }
    reviewIndex = Math.max(0, Math.min(reviewIndex, reviewIds.length - 1))
    renderSuggestionReview()
  }
  function setSuggestMode(on: boolean): void {
    suggesting = on
    if (!on) hideSuggestionReview()
    else hideSlash()
    editor.view.dispatch(editor.state.tr.setMeta('pwChromeRefresh', true))
    syncSuggestionReview()
  }
  function refreshSuggestionReview(): void {
    syncSuggestionReview()
  }

  function placePopup(box: HTMLElement, pos: number, width: number, height: number): void {
    const coords = editor.view.coordsAtPos(pos)
    box.style.left = `${Math.max(8, Math.min(coords.left, window.innerWidth - width))}px`
    box.style.top = `${Math.max(8, Math.min(coords.bottom + 8, window.innerHeight - height))}px`
  }

  function closeLinkEditor(): void {
    linkBox.hidden = true
    linkBox.remove()
    linkRange = null
    linkError.textContent = ''
    linkInput.removeAttribute('aria-invalid')
  }

  function openLinkEditor(): void {
    if (!editable) return
    hideSlash()
    const range = linkRangeOf(editor.state)
    linkRange = range
    linkInput.value = range ? linkHrefOf(editor.state, range.from, range.to) : ''
    linkError.textContent = ''
    linkInput.removeAttribute('aria-invalid')
    linkBox.hidden = false
    editorPortalOf(element).appendChild(linkBox)
    placePopup(linkBox, range ? range.from : editor.state.selection.from, 340, 120)
    if (!range) {
      linkError.textContent = tr('platform.ui.editor.linkNoText')
      linkInput.setAttribute('aria-invalid', 'true')
    }
    linkInput.focus()
    linkInput.select()
  }

  function applyLink(): void {
    if (!linkRange) {
      linkError.textContent = tr('platform.ui.editor.linkNoText')
      linkInput.setAttribute('aria-invalid', 'true')
      return
    }
    const href = safeHref(linkInput.value.trim())
    if (!href) {
      linkError.textContent = tr('platform.ui.editor.linkInvalid')
      linkInput.setAttribute('aria-invalid', 'true')
      return
    }
    const type = schema.marks.link!
    const transaction = editor.state.tr
    transaction.removeMark(linkRange.from, linkRange.to, type)
    transaction.addMark(
      linkRange.from,
      linkRange.to,
      type.create({ href, target: null, rel: null }),
    )
    editor.view.dispatch(transaction)
    closeLinkEditor()
    editor.commands.focus()
  }

  function removeLink(): void {
    if (!linkRange) return
    const type = schema.marks.link!
    editor.view.dispatch(editor.state.tr.removeMark(linkRange.from, linkRange.to, type))
    closeLinkEditor()
    editor.commands.focus()
  }

  function hideSlash(): void {
    slashOpen = false
    slashRange = null
    slashIds = []
    slashMenu.hidden = true
    slashMenu.remove()
  }

  function updateSlashSelection(): void {
    const items = slashMenu.querySelectorAll<HTMLButtonElement>('[data-pw-slash-id]')
    items.forEach((item, at) => {
      const on = at === slashSelected
      item.classList.toggle('is-active', on)
      item.setAttribute('aria-selected', String(on))
      if (on) item.scrollIntoView({ block: 'nearest' })
    })
  }

  function renderSlash(query: string): void {
    const q = query.trim().toLowerCase()
    while (slashMenu.firstChild) slashMenu.removeChild(slashMenu.firstChild)
    const matches = SLASH_IDS.filter((id) => {
      const tool = toolById.get(id)
      if (!tool) return false
      const label = `${tr(tool.label)} ${id === 'image' ? tr('platform.ui.editor.slashImage') : ''}`.toLowerCase()
      return !q || id.toLowerCase().includes(q) || label.includes(q)
    })
    slashIds = [...matches]
    slashSelected = 0
    if (!slashIds.length) {
      const empty = document.createElement('p')
      empty.className = 'pw-slash-empty'
      empty.textContent = tr('platform.ui.editor.slashEmpty')
      slashMenu.appendChild(empty)
      return
    }
    for (const id of slashIds) {
      const tool = toolById.get(id)!
      const item = document.createElement('button')
      item.type = 'button'
      item.className = 'pw-slash-item'
      item.dataset['pwSlashId'] = id
      item.setAttribute('role', 'option')
      item.setAttribute('aria-selected', 'false')
      item.appendChild(iconNode(id))
      const label = document.createElement('span')
      label.textContent = tr(id === 'image' ? 'platform.ui.editor.slashImage' : tool.label)
      item.appendChild(label)
      item.addEventListener('mousedown', (event) => event.preventDefault())
      item.addEventListener('click', () => applySlash(id))
      slashMenu.appendChild(item)
    }
    updateSlashSelection()
  }

  function applySlash(id: string): void {
    const range = slashRange
    const tool = toolById.get(id)
    if (!range || !tool) return
    hideSlash()
    slashDismissed = null
    editor.view.dispatch(editor.state.tr.delete(range.from, range.to))
    if (tool.action === 'taskList') toggleTaskList()
    else if (tool.action === 'table') insertTable()
    else if (tool.action === 'hr') insertHorizontalRule()
    else if (tool.action === 'image') options.requestImage?.()
    else runCommand(tool.command)
    editor.commands.focus()
  }

  function toggleTaskList(): void {
    ;(editor.commands as unknown as { toggleTaskList: () => boolean }).toggleTaskList()
  }

  function insertTable(): void {
    ;(
      editor.commands as unknown as {
        insertTable: (options: { rows: number; cols: number; withHeaderRow: boolean }) => boolean
      }
    ).insertTable({ rows: 3, cols: 3, withHeaderRow: true })
  }

  function insertHorizontalRule(): void {
    ;(editor.commands as unknown as { setHorizontalRule: () => boolean }).setHorizontalRule()
  }

  function insertImage(uri: string, alt: string): void {
    ;(
      editor.commands as unknown as {
        insertContent: (content: unknown) => boolean
      }
    ).insertContent({
      type: 'platformImage',
      attrs: { drive_uri: uri, alt: alt || null, caption: null, width: null },
    })
  }

  function annotationOfSelection(): {
    block_id: string
    from: number
    to: number
    quote_text?: string
  } | null {
    const { selection, doc } = editor.state
    if (selection.empty) return null
    let block: PMNode | null = null
    let blockPos = 0
    let offset = 0
    for (let index = 0; index < doc.childCount; index += 1) {
      const node = doc.child(index)
      if (selection.from >= offset && selection.to <= offset + node.nodeSize) {
        block = node
        blockPos = offset
        break
      }
      offset += node.nodeSize
    }
    if (!block) return null
    const words = textUnder(block, AS_IT_STANDS)
    let from = 0
    let to = words.length
    if (block.isTextblock) {
      from = Math.max(0, Math.min(words.length, selection.from - blockPos - 1))
      to = Math.max(from, Math.min(words.length, selection.to - blockPos - 1))
    }
    return {
      block_id: String(block.attrs.block_id),
      from,
      to,
      ...(to > from ? { quote_text: words.slice(from, to) } : {}),
    }
  }

  function focusAnchor(blockId: string, from: number | null, to: number | null): void {
    let target: PMNode | null = null
    let targetPos = 0
    let offset = 0
    for (let index = 0; index < editor.state.doc.childCount; index += 1) {
      const node = editor.state.doc.child(index)
      if (String(node.attrs.block_id) === blockId) {
        target = node
        targetPos = offset
        break
      }
      offset += node.nodeSize
    }
    if (!target) return
    if (from !== null) {
      const start = target.isTextblock
        ? targetPos + 1 + Math.max(0, Math.min(from, target.content.size))
        : targetPos
      const end =
        to !== null && target.isTextblock
          ? targetPos + 1 + Math.max(0, Math.min(to, target.content.size))
          : start
      editor.view.dispatch(
        editor.state.tr
          .setSelection(TextSelection.create(editor.state.doc, start, Math.max(start, end)))
          .scrollIntoView(),
      )
    }
    const shown = [...editor.view.dom.querySelectorAll<HTMLElement>('[block_id]')].find(
      (element) => element.getAttribute('block_id') === blockId,
    )
    shown?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }

  function setComments(comments: readonly ThreadView[]): void {
    fillComments(comments)
    editor.view.dispatch(editor.state.tr.setMeta('pwCommentRefresh', true))
  }

  function tableAction(action: TableAction): void {
    const commands = editor.commands as unknown as Record<string, () => boolean>
    commands[action]?.()
  }

  function codeBlockNode(): { node: PMNode; pos: number } | null {
    const { $from } = editor.state.selection
    for (let depth = $from.depth; depth > 0; depth -= 1) {
      const node = $from.node(depth)
      if (node.type.name === 'codeBlock') return { node, pos: $from.before(depth) }
    }
    return null
  }

  function setCodeLanguage(language: string): void {
    const found = codeBlockNode()
    if (!found) return
    editor.view.dispatch(
      editor.state.tr.setNodeMarkup(found.pos, undefined, {
        ...found.node.attrs,
        language: language || null,
      }),
    )
  }

  function codeBlockText(): string | null {
    return codeBlockNode()?.node.textContent ?? null
  }

  function contextOf(): EditorContext {
    const found = codeBlockNode()
    return {
      inCodeBlock: !!found,
      language: found ? (typeof found.node.attrs.language === 'string' ? found.node.attrs.language : null) : null,
      inTable: nodeActive(editor.state, 'table'),
    }
  }

  function refreshSlash(): void {
    if (!editable || !editorInstance || editorInstance.view.composing || suggesting) {
      hideSlash()
      return
    }
    const match = slashMatchOf(editorInstance.state)
    if (!match) {
      slashDismissed = null
      hideSlash()
      return
    }
    if (slashDismissed === `${match.from}:${match.query}`) {
      hideSlash()
      return
    }
    slashRange = match
    renderSlash(match.query)
    slashOpen = true
    slashMenu.hidden = false
    if (!slashMenu.isConnected) editorPortalOf(element).appendChild(slashMenu)
    placePopup(slashMenu, match.from, 280, 280)
  }

  function handleEditorKeyDown(event: KeyboardEvent): boolean {
    if (event.isComposing) return false
    if (
      (event.ctrlKey || event.metaKey) &&
      event.shiftKey &&
      !event.altKey &&
      event.key.toLowerCase() === 'v'
    ) {
      plainPaste = true
      setTimeout(() => {
        plainPaste = false
      }, 300)
      return false
    }
    if (suggesting) {
      if (event.key === 'Backspace' || event.key === 'Delete') {
        event.preventDefault()
        return deleteAsSuggestion(event.key === 'Backspace' ? 'back' : 'forward')
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        return true
      }
      const mod = event.ctrlKey || event.metaKey
      const key = event.key.toLowerCase()
      if (
        mod &&
        !event.shiftKey &&
        !event.altKey &&
        (key === 'k' || key === 'b' || key === 'i' || key === 'u')
      ) {
        event.preventDefault()
        return true
      }
    }
    if (
      editable &&
      (event.ctrlKey || event.metaKey) &&
      !event.shiftKey &&
      !event.altKey &&
      event.key.toLowerCase() === 'k'
    ) {
      event.preventDefault()
      openLinkEditor()
      return true
    }
    if (!slashOpen) return false
    if (event.key === 'Escape') {
      if (slashRange) slashDismissed = `${slashRange.from}:${slashRange.query}`
      hideSlash()
      return true
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!slashIds.length) return true
      event.preventDefault()
      slashSelected =
        (slashSelected + (event.key === 'ArrowDown' ? 1 : -1) + slashIds.length) %
        slashIds.length
      updateSlashSelection()
      return true
    }
    if (event.key === 'Enter') {
      if (!slashIds.length) return false
      event.preventDefault()
      applySlash(slashIds[slashSelected] ?? slashIds[0]!)
      return true
    }
    return false
  }

  function handlePaste(view: EditorView, event: ClipboardEvent): boolean {
    if (!editable) return false
    const data = event.clipboardData
    if (!data) return false
    const plain = data.getData('text/plain')
    if (suggesting) {
      plainPaste = false
      if (!plain) return true
      return insertSuggestionText(view, view.state.selection.from, view.state.selection.to, plain)
    }
    if (plainPaste) {
      plainPaste = false
      if (!plain) return false
      return view.pasteText(plain, event)
    }
    const types = [...data.types]
    if (!types.includes('text/plain') || types.includes('text/html')) return false
    if (!looksLikeMarkdown(plain)) return false
    const { $from } = view.state.selection
    for (let depth = $from.depth; depth > 0; depth -= 1)
      if ($from.node(depth).type.name === 'codeBlock') return false
    const nodes = blocksFromMarkdown(plain, view.state.schema)
    if (!nodes.length) return false
    view.dispatch(
      view.state.tr.replaceSelection(Slice.maxOpen(Fragment.fromArray(nodes))).scrollIntoView(),
    )
    return true
  }

  function followLink(event: MouseEvent): void {
    const target = event.target
    if (!(target instanceof Element)) return
    const anchor = target.closest('a[href]')
    if (!anchor || !element.contains(anchor)) return
    const href = anchor.getAttribute('href') ?? ''
    if (!href || !parseCanonicalUri(href)) return
    event.preventDefault()
    options.onOpenLink?.(href)
  }

  const compositionEnded = (): void => {
    setTimeout(refreshSlash, 0)
  }
  linkBox.addEventListener('mousedown', (event) => {
    if ((event.target as HTMLElement | null)?.closest('button')) event.preventDefault()
  })
  linkApply.addEventListener('click', applyLink)
  linkRemove.addEventListener('click', removeLink)
  linkInput.addEventListener('keydown', (event) => {
    if (event.isComposing) return
    if (event.key === 'Enter') {
      event.preventDefault()
      applyLink()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      closeLinkEditor()
      editor.commands.focus()
    }
  })
  element.addEventListener('click', followLink)
  element.addEventListener('compositionend', compositionEnded)

  function runCommand(command: Command): void {
    void command(editor.state, editor.view.dispatch)
  }
  const syncTaskBoxes = (): void => {
    element
      .querySelectorAll<HTMLInputElement>('ul[data-type="taskList"] input[type="checkbox"]')
      .forEach((box) => {
        box.disabled = !editable
      })
  }
  const listeners = new Set<() => void>()
  const notify = (): void => {
    for (const [id, button] of bubbleButtons)
      button.setAttribute('aria-pressed', String(toolActive(editor.state, id)))
    bubbleBlockSelect.value = blockTypeIn(editor.state)
    refreshSlash()
    syncTaskBoxes()
    for (const listener of listeners) listener()
  }
  editor.on('transaction', notify)
  notify()

  const paint = (): void => {
    element.setAttribute('data-pw-editable', editable ? 'true' : 'false')
    syncTaskBoxes()
    say(editable ? (provider.isSynced ? 'live' : 'connecting') : 'read-only')
  }
  paint()
  return {
    setEditable(on) {
      const next = upgradeRequired ? false : on
      if (next === editable) return
      editable = next
      editor.setEditable(next, false)
      editor.view.dispatch(editor.state.tr.setMeta('pwChromeRefresh', true))
      if (!next) {
        editor.view.dispatch(editor.state.tr.setMeta('pwBubbleMenu', 'hide'))
        closeLinkEditor()
        hideSlash()
      }
      notify()
      paint()
    },
    run: runCommand,
    isActive: (id) => toolActive(editor.state, id),
    canUndo: () => {
      const manager = yUndoPluginKey.getState(editor.state)?.undoManager as
        | Y.UndoManager
        | undefined
      return !!manager && manager.undoStack.length > 0
    },
    canRedo: () => {
      const manager = yUndoPluginKey.getState(editor.state)?.undoManager as
        | Y.UndoManager
        | undefined
      return !!manager && manager.redoStack.length > 0
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    focusStart() {
      editor.commands.focus('start')
    },
    focus() {
      editor.commands.focus()
    },
    openLink() {
      openLinkEditor()
    },
    context: contextOf,
    insertImage,
    focusAnchor,
    setComments,
    setSuggestMode,
    refreshSuggestionReview,
    toggleTaskList,
    insertTable,
    insertHorizontalRule,
    tableAction,
    setCodeLanguage,
    codeBlockText,
    stop() {
      listeners.clear()
      editor.off('transaction', notify)
      element.removeEventListener('click', followLink)
      element.removeEventListener('compositionend', compositionEnded)
      closeLinkEditor()
      hideSlash()
      provider.setAwarenessField('user', null)
      provider.destroy()
      editor.destroy()
      imageCache.clear()
      suggestBox.remove()
      bubble.remove()
      linkBox.remove()
      slashMenu.remove()
      ydoc.destroy()
    },
  }
}

// ---- What the toolbar asks of the view ---------------------------------------

/** A list: inside one already, the paragraph is lifted out of it; otherwise it is wrapped in one. */
function list(kind: NonNullable<(typeof schema)['nodes'][string]>): Command {
  return (state, dispatch) => {
    const { $from } = state.selection
    for (let at = $from.depth; at > 0; at -= 1)
      if ($from.node(at).type === schema.nodes.listItem)
        return liftListItem(schema.nodes.listItem!)(state, dispatch)
    return wrapIn(kind)(state, dispatch)
  }
}

export interface Tool {
  id: string
  label: string
  command: Command
  /** Whether the button says whether the selection is already in this format. */
  toggle: boolean
  /** What the button opens instead of running a command of its own. */
  action?: 'link' | 'taskList' | 'table' | 'hr' | 'image'
}

/** The toolbar's buttons, each one a thing ProseMirror knows how to do. */
export const TOOLS: Tool[] = [
  { id: 'undo', label: 'platform.ui.editor.undo', command: undo, toggle: false },
  { id: 'redo', label: 'platform.ui.editor.redo', command: redo, toggle: false },
  {
    id: 'paragraph',
    label: 'platform.ui.editor.paragraph',
    command: setBlockType(schema.nodes.paragraph!),
    toggle: true,
  },
  {
    id: 'h1',
    label: 'platform.ui.editor.h1',
    command: setBlockType(schema.nodes.heading!, { level: 1 }),
    toggle: true,
  },
  {
    id: 'h2',
    label: 'platform.ui.editor.h2',
    command: setBlockType(schema.nodes.heading!, { level: 2 }),
    toggle: true,
  },
  {
    id: 'h3',
    label: 'platform.ui.editor.h3',
    command: setBlockType(schema.nodes.heading!, { level: 3 }),
    toggle: true,
  },
  {
    id: 'bold',
    label: 'platform.ui.editor.bold',
    command: toggleMark(schema.marks.bold!),
    toggle: true,
  },
  {
    id: 'italic',
    label: 'platform.ui.editor.italic',
    command: toggleMark(schema.marks.italic!),
    toggle: true,
  },
  {
    id: 'strike',
    label: 'platform.ui.editor.strike',
    command: toggleMark(schema.marks.strike!),
    toggle: true,
  },
  {
    id: 'code',
    label: 'platform.ui.editor.code',
    command: toggleMark(schema.marks.code!),
    toggle: true,
  },
  {
    id: 'underline',
    label: 'platform.ui.editor.underline',
    command: toggleMark(schema.marks.underline!),
    toggle: true,
  },
  {
    id: 'link',
    label: 'platform.ui.editor.link',
    command: () => false,
    toggle: true,
    action: 'link',
  },
  {
    id: 'bullet',
    label: 'platform.ui.editor.bullet',
    command: list(schema.nodes.bulletList!),
    toggle: true,
  },
  {
    id: 'ordered',
    label: 'platform.ui.editor.ordered',
    command: list(schema.nodes.orderedList!),
    toggle: true,
  },
  {
    id: 'taskList',
    label: 'platform.ui.editor.taskList',
    command: () => false,
    toggle: true,
    action: 'taskList',
  },
  {
    id: 'quote',
    label: 'platform.ui.editor.quote',
    command: wrapIn(schema.nodes.blockquote!),
    toggle: true,
  },
  {
    id: 'codeBlock',
    label: 'platform.ui.editor.codeBlock',
    command: setBlockType(schema.nodes.codeBlock!),
    toggle: true,
  },
  {
    id: 'table',
    label: 'platform.ui.editor.table',
    command: () => false,
    toggle: false,
    action: 'table',
  },
  {
    id: 'hr',
    label: 'platform.ui.editor.hr',
    command: () => false,
    toggle: false,
    action: 'hr',
  },
  {
    id: 'image',
    label: 'platform.ui.editor.image',
    command: () => false,
    toggle: false,
    action: 'image',
  },
]

const toolById = new Map(TOOLS.map((tool) => [tool.id, tool]))
const BUBBLE_TOOL_IDS = ['bold', 'italic', 'strike', 'code', 'link', 'underline'] as const
const BLOCK_TOOL_IDS = ['paragraph', 'h1', 'h2', 'h3'] as const
const TOOL_GROUPS: readonly (readonly string[])[] = [
  ['undo', 'redo'],
  ['bold', 'italic', 'strike', 'code', 'link', 'underline'],
  ['bullet', 'ordered', 'taskList', 'quote', 'codeBlock'],
  ['table', 'hr'],
  ['image'],
]

const TABLE_ACTIONS: readonly { id: TableAction; label: string }[] = [
  { id: 'addRowBefore', label: 'platform.ui.editor.tableRowAbove' },
  { id: 'addRowAfter', label: 'platform.ui.editor.tableRowBelow' },
  { id: 'addColumnBefore', label: 'platform.ui.editor.tableColumnLeft' },
  { id: 'addColumnAfter', label: 'platform.ui.editor.tableColumnRight' },
  { id: 'deleteRow', label: 'platform.ui.editor.tableDeleteRow' },
  { id: 'deleteColumn', label: 'platform.ui.editor.tableDeleteColumn' },
  { id: 'deleteTable', label: 'platform.ui.editor.tableDeleteTable' },
]

/** The strokes of the toolbar's icons, in a 24-unit box. */
const TOOL_ICON_PATHS: Readonly<Record<string, readonly string[]>> = {
  bold: ['M7 5h6a3.5 3.5 0 010 7H7z', 'M7 12h7a3.5 3.5 0 010 7H7z'],
  italic: ['M10 5h8', 'M6 19h8', 'M14 5l-4 14'],
  underline: ['M6 4v7a6 6 0 0012 0V4', 'M5 20h14'],
  strike: ['M5 12h14', 'M8 7c.5-1.5 2-2.5 4-2.5 2.5 0 4 1.2 4.5 3', 'M16 16.5c-.6 1.5-2 2.5-4 2.5-2.5 0-4.2-1.2-4.8-3'],
  code: ['M9 7l-5 5 5 5', 'M15 7l5 5-5 5'],
  link: [
    'M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1.5 1.5',
    'M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1.5-1.5',
  ],
  paragraph: ['M13 5h-2a4 4 0 000 8h2', 'M11 5v14', 'M15 5v14'],
  h1: ['M5 5v14', 'M13 5v14', 'M5 12h8', 'M16 9l2-2v12'],
  h2: ['M5 5v14', 'M13 5v14', 'M5 12h8', 'M16 9.5c.5-1 1.5-1.5 2.5-1.5 1.5 0 2.5 1 2.5 2.3 0 1.2-.8 2-2 3.2L16 17h5'],
  h3: ['M5 5v14', 'M13 5v14', 'M5 12h8', 'M16.2 8h4l-2.2 3.3c1.4 0 2.5.9 2.5 2.4 0 1.5-1.2 2.5-2.8 2.5-1.2 0-2.1-.5-2.7-1.4'],
  bullet: ['M5 7h.01', 'M9 7h10', 'M5 12h.01', 'M9 12h10', 'M5 17h.01', 'M9 17h10'],
  ordered: ['M4 7h1.5V4', 'M4 10h3l-2 2', 'M4 16h3l-2 2', 'M8 7h11', 'M8 12h11', 'M8 17h11'],
  quote: ['M7 17H4v-4c0-2 .8-3.5 2.8-4.8', 'M17 17h-3v-4c0-2 .8-3.5 2.8-4.8'],
  codeBlock: ['M4 5h16v14H4z', 'M9 10l-2 2 2 2', 'M13 10l2 2-2 2'],
  taskList: [
    'M4 6l1.5 1.5L8 5',
    'M4 12l1.5 1.5L8 11',
    'M4 18l1.5 1.5L8 17',
    'M11 6h9',
    'M11 12h9',
    'M11 18h9',
  ],
  table: ['M4 5h16v14H4z', 'M4 10h16', 'M4 15h16', 'M10 5v14'],
  hr: ['M4 12h16'],
  image: ['M4 5h16v14H4z', 'M8 15l3-3 2 2 2-2 3 3', 'M8.5 9h.01'],
  copy: ['M9 9h11v11H9z', 'M5 15H4V4h11v1'],
  undo: ['M9 7L4 12l5 5', 'M4 12h10a5 5 0 015 5'],
  redo: ['M15 7l5 5-5 5', 'M20 12H10a5 5 0 00-5 5'],
  chevron: ['M6 9l6 6 6-6'],
  comment: ['M4 5h16v11H9l-5 4z', 'M12 8v4', 'M10 10h4'],
}

function iconNode(name: string): SVGSVGElement {
  const namespace = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(namespace, 'svg')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('width', '16')
  svg.setAttribute('height', '16')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.7')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  for (const d of TOOL_ICON_PATHS[name] ?? []) {
    const path = document.createElementNS(namespace, 'path')
    path.setAttribute('d', d)
    svg.appendChild(path)
  }
  return svg
}

function ToolIcon({ name }: { name: string }) {
  return (
    <svg
      aria-hidden="true"
      width={16}
      height={16}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {(TOOL_ICON_PATHS[name] ?? []).map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  )
}

/** Moves the focus from one toolbar button to the next with the arrow keys. */
function toolbarKeys(event: ReactKeyboardEvent<HTMLDivElement>): void {
  if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return
  const buttons = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'),
  )
  const at = buttons.indexOf(document.activeElement as HTMLButtonElement)
  if (at < 0) return
  let next = at
  if (event.key === 'ArrowRight') next = (at + 1) % buttons.length
  if (event.key === 'ArrowLeft') next = (at - 1 + buttons.length) % buttons.length
  if (event.key === 'Home') next = 0
  if (event.key === 'End') next = buttons.length - 1
  event.preventDefault()
  buttons[next]?.focus()
}

/** The editor of one document, and the toolbar over it while the account may write in it. */
export function CollabEditor({
  client,
  uri,
  editable,
  name,
  accountId,
  variant = 'document',
  onReady,
  onOpenLink,
  onUploadImage,
  onComment,
  comments,
  suggestMode = false,
  suggestions,
  canDecideSuggestions = false,
  suggestionBusy,
  onDecideSuggestion,
  onOpenDiscussion,
  onReport,
  toolbarHost,
  toolbarEnd,
}: {
  client: Platform
  uri: string
  editable: boolean
  name: string
  accountId: string
  /** A page of its own, or the body inside a piece of work. */
  variant?: 'document' | 'embedded'
  /** The handle, once the editor is open, and `null` as it is closed. */
  onReady?: (handle: EditorHandle | null) => void
  /** Where a click on a canonical platform link goes. */
  onOpenLink?: (uri: string) => void
  /** Puts a picked picture in the Space's drive and says where it is. */
  onUploadImage?: (file: File) => Promise<{ uri: string; alt?: string } | null>
  /** A selection somebody wants commented on; the page opens the discussion with it. */
  onComment?: (anchor: {
    block_id: string
    from: number
    to: number
    quote_text?: string
  }) => void
  /** The document's discussions, whose anchors are drawn on the text. */
  comments?: readonly ThreadView[]
  /** Whether edits are suggestions for someone else to decide. */
  suggestMode?: boolean
  /** The open suggestions, for the review at the cursor. */
  suggestions?: readonly SuggestionView[]
  canDecideSuggestions?: boolean
  suggestionBusy?: ReadonlySet<string>
  onDecideSuggestion?: (id: string, decision: 'accept' | 'reject') => void
  onOpenDiscussion?: () => void
  onReport?: (report: EditorReport) => void
  /** Where a document page draws its format bar, above the reading surface. */
  toolbarHost?: HTMLElement | null
  /** The page's own controls at the end of the format bar: its mode and its outline. */
  toolbarEnd?: ReactNode
}) {
  const holder = useRef<HTMLDivElement>(null)
  const imageInput = useRef<HTMLInputElement>(null)
  const editor = useRef<EditorHandle | null>(null)
  const [opened, setOpened] = useState(false)
  const [state, setState] = useState<EditorStateKind>('connecting')
  const [unsaved, setUnsaved] = useState(false)
  const [active, setActive] = useState<Readonly<Record<string, boolean>>>({})
  const [canUndo, setCanUndo] = useState(false)
  const [canRedo, setCanRedo] = useState(false)
  const [schemaUpgrade, setSchemaUpgrade] = useState(false)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const [context, setContext] = useState<EditorContext>({
    inCodeBlock: false,
    language: null,
    inTable: false,
  })
  const latest = useRef(onReport)
  latest.current = onReport
  const openLink = useRef(onOpenLink)
  openLink.current = onOpenLink
  const ready = useRef(onReady)
  ready.current = onReady
  const commenting = useRef(onComment)
  commenting.current = onComment
  const suggestionsRef = useRef(suggestions)
  suggestionsRef.current = suggestions
  const decideSuggestions = useRef(onDecideSuggestion)
  decideSuggestions.current = onDecideSuggestion
  const canDecideNow = useRef(canDecideSuggestions)
  canDecideNow.current = canDecideSuggestions
  const busySuggestions = useRef(suggestionBusy)
  busySuggestions.current = suggestionBusy
  const openDiscussion = useRef(onOpenDiscussion)
  openDiscussion.current = onOpenDiscussion

  // Opened and closed with the element itself, and not a paint later: an
  // editor still watching its words while they are being taken off the page
  // would read their going as a change.
  useLayoutEffect(() => {
    const element = holder.current
    if (!element) return
    let live = true
    let handle: EditorHandle | undefined
    setOpened(false)
    setState('connecting')
    setSchemaUpgrade(false)
    openEditor(element, {
      client,
      uri,
      editable,
      name,
      accountId,
      onOpenLink: (uri) => openLink.current?.(uri),
      requestImage: () => imageInput.current?.click(),
      onComment: (anchor) => commenting.current?.(anchor),
      canComment: () => !!commenting.current,
      suggestMode,
      suggestionOf: (id) =>
        suggestionsRef.current?.find((one) => one.suggestion_id === id),
      canDecideSuggestions: () => !!canDecideNow.current,
      suggestionBusy: (id) => !!busySuggestions.current?.has(id),
      onDecideSuggestion: (id, decision) => decideSuggestions.current?.(id, decision),
      onOpenDiscussion: () => openDiscussion.current?.(),
      report: (found) => {
        if (!live) return
        setState(found.state)
        setUnsaved(found.unsaved)
        setSchemaUpgrade(found.schemaUpgrade)
        latest.current?.(found)
      },
    })
      .then((made) => {
        if (!live) return made.stop()
        handle = made
        editor.current = made
        ready.current?.(made)
        setOpened(true)
      })
      .catch(() => {
        if (live) setState('offline')
      })
    return () => {
      live = false
      editor.current = null
      handle?.stop()
      if (handle) ready.current?.(null)
    }
    // `editable` is followed below as it changes; opening is for a document.
  }, [client, uri, name, accountId])

  // Whether the keyboard may write is asked of the host again whenever the page is told the Space changed; the view follows.
  useLayoutEffect(() => {
    editor.current?.setEditable(editable)
  }, [editable, opened])

  useEffect(() => {
    if (!opened) return
    editor.current?.setComments(comments ?? [])
  }, [opened, comments])

  useEffect(() => {
    if (!opened) return
    editor.current?.setSuggestMode(suggestMode)
  }, [opened, suggestMode])

  useEffect(() => {
    if (!opened) return
    editor.current?.refreshSuggestionReview()
  }, [opened, suggestions, suggestionBusy, canDecideSuggestions])

  // The buttons say what the selection is, as it moves and as anybody changes the document.
  const refresh = useCallback(() => {
    const handle = editor.current
    if (!handle) return
    const next: Record<string, boolean> = {}
    for (const tool of TOOLS) next[tool.id] = tool.toggle ? handle.isActive(tool.id) : false
    setActive(next)
    setCanUndo(handle.canUndo())
    setCanRedo(handle.canRedo())
    setContext(handle.context())
  }, [])
  useLayoutEffect(() => {
    if (!opened) return
    const handle = editor.current
    if (!handle) return
    const unsubscribe = handle.subscribe(refresh)
    refresh()
    return unsubscribe
  }, [opened, refresh])

  const pickImage = (files: FileList | null): void => {
    const file = files?.[0]
    if (!file) return
    setUploadError(null)
    if (!IMAGE_MIME_TYPES.has(file.type.toLowerCase())) {
      setUploadError(tr('platform.ui.editor.imageType'))
      return
    }
    if (file.size > 10 * 1024 * 1024) {
      setUploadError(tr('platform.ui.editor.imageTooLarge'))
      return
    }
    if (!onUploadImage) return
    void onUploadImage(file)
      .then((uploaded) => {
        if (uploaded)
          editor.current?.insertImage(
            uploaded.uri,
            uploaded.alt ?? file.name.replace(/\.[^.]+$/, ''),
          )
      })
      .catch(() => setUploadError(tr('platform.ui.common.notDone')))
  }

  const blockType = active['h1'] ? 'h1' : active['h2'] ? 'h2' : active['h3'] ? 'h3' : 'paragraph'
  const status =
    variant !== 'document'
      ? null
      : unsaved
        ? { tone: 'warn', label: tr('platform.ui.editor.unsavedShort') }
        : state === 'live'
          ? { tone: 'ok', label: tr('platform.ui.editor.synced') }
          : state === 'connecting'
            ? { tone: 'idle', label: tr('platform.ui.editor.connectingShort') }
            : { tone: 'warn', label: tr('platform.ui.editor.offlineShort') }

  const tools = editable ? (
    <div
      className="pw-editor-tools"
      role="toolbar"
      aria-label={tr('platform.ui.editor.tools')}
      aria-orientation="horizontal"
      onKeyDown={toolbarKeys}
    >
      {TOOL_GROUPS.map((group, at) => {
        const shown = group.filter((id) => !suggestMode || id === 'undo' || id === 'redo')
        if (!shown.length) return null
        return (
          <div className="pw-editor-group" role="group" key={at}>
            {at > 0 && <span className="pw-editor-tool-sep" aria-hidden="true" />}
            {at === 1 && !suggestMode && (
              <>
                <span className="pw-editor-block">
                  <select
                    className="pw-editor-block-select"
                    data-pw-block-type
                    aria-label={tr('platform.ui.editor.blockType')}
                    value={blockType}
                    onChange={(event) => {
                      const tool = toolById.get(event.target.value)
                      if (!tool) return
                      editor.current?.run(tool.command)
                      editor.current?.focus()
                    }}
                  >
                    {BLOCK_TOOL_IDS.map((id) => {
                      const tool = toolById.get(id)
                      return (
                        <option key={id} value={id}>
                          {tool ? tr(tool.label) : id}
                        </option>
                      )
                    })}
                  </select>
                  <ToolIcon name="chevron" />
                </span>
                <span className="pw-editor-tool-sep" aria-hidden="true" />
              </>
            )}
            {shown.map((id) => {
              const tool = toolById.get(id)
              if (!tool) return null
              const disabled = id === 'undo' ? !canUndo : id === 'redo' ? !canRedo : false
              const pressed = tool.toggle ? !!active[id] : undefined
              return (
                <button
                  key={id}
                  type="button"
                  className={`pw-editor-tool${pressed ? ' is-active' : ''}`}
                  data-pw-tool-id={id}
                  title={tr(tool.label)}
                  aria-label={tr(tool.label)}
                  aria-pressed={pressed}
                  disabled={disabled}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    if (tool.action === 'link') editor.current?.openLink()
                    else if (tool.action === 'taskList') editor.current?.toggleTaskList()
                    else if (tool.action === 'table') editor.current?.insertTable()
                    else if (tool.action === 'hr') editor.current?.insertHorizontalRule()
                    else if (tool.action === 'image') imageInput.current?.click()
                    else editor.current?.run(tool.command)
                  }}
                >
                  <ToolIcon name={id} />
                </button>
              )
            })}
          </div>
        )
      })}
      {!suggestMode && context.inTable && (
        <div
          className="pw-editor-group pw-table-tools"
          role="group"
          aria-label={tr('platform.ui.editor.tableTools')}
          data-pw-table-tools
        >
          <span className="pw-editor-tool-sep" aria-hidden="true" />
          {TABLE_ACTIONS.map((action) => (
            <button
              key={action.id}
              type="button"
              className="pw-editor-tool pw-table-tool"
              data-pw-table-action={action.id}
              title={tr(action.label)}
              aria-label={tr(action.label)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => editor.current?.tableAction(action.id)}
            >
              {tr(action.label)}
            </button>
          ))}
        </div>
      )}
      {(status || toolbarEnd) && (
        <span className="pw-editor-end">
          {status && (
            <span
              className="pw-editor-status"
              data-pw-editor-status={state}
              data-tone={status.tone}
              title={status.label}
            >
              <span className="pw-editor-status-dot" aria-hidden="true" />
              {status.label}
            </span>
          )}
          {toolbarEnd}
        </span>
      )}
    </div>
  ) : null

  return (
    <div
      className={`pw-editor pw-editor-${variant}`}
      data-pw-editor-state={state}
      data-pw-variant={variant}
    >
      {schemaUpgrade && (
        <p className="pw-editor-upgrade" role="status" data-pw-editor-upgrade>
          {tr('platform.ui.editor.schemaUpgrade')}
        </p>
      )}
      {variant === 'document' && toolbarHost && tools ? createPortal(tools, toolbarHost) : tools}
      {editable && (
        <input
          ref={imageInput}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          className="pw-visually-hidden"
          data-pw-image-input
          aria-label={tr('platform.ui.editor.image')}
          onChange={(event) => {
            pickImage(event.target.files)
            event.target.value = ''
          }}
        />
      )}
      <div className="pw-editor-page" ref={holder} />
      {uploadError && (
        <p className="pw-editor-upload-error" role="alert">
          {uploadError}
        </p>
      )}
      {unsaved && (
        <p className="pw-editor-unsaved" role="status">
          {tr('platform.ui.editor.unsaved')}
        </p>
      )}
      {state === 'refused' && (
        <p className="pw-editor-unsaved" role="status">
          {tr('platform.ui.editor.refused')}
        </p>
      )}
      <span className="pw-visually-hidden" aria-live="polite">
        {state === 'connecting' ? tr('platform.ui.editor.connecting') : ''}
      </span>
    </div>
  )
}
