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
import { useLayoutEffect, useRef, useState } from 'react'
import { HocuspocusProvider } from '@hocuspocus/provider'
import { Editor, Extension, type Content } from '@tiptap/core'
import {
  blockIdPlugin,
  createPlatformDocSchema,
  createPlatformDocSchemaExtensions,
  DOCUMENT_FRAGMENT,
  SUGGESTION_DELETE,
  SUGGESTION_INSERT,
} from '@coworker/platform-core/doc-schema'
import { setBlockType, toggleMark, wrapIn } from '@tiptap/pm/commands'
import { liftListItem } from '@tiptap/pm/schema-list'
import { Plugin, PluginKey, type Transaction } from '@tiptap/pm/state'
import * as Y from 'yjs'
import {
  initProseMirrorDoc,
  redo,
  undo,
  yCursorPlugin,
  ySyncPlugin,
  yUndoPlugin,
  yUndoPluginKey,
} from 'y-prosemirror'
import type { Platform } from '../client/accounts.js'
import type { PlatformClient } from '../client/client.js'
import { bearerProtocol, PLATFORM_PROTOCOL } from '../client/protocol.js'
import { tr } from '../strings.js'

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

export interface EditorHandle {
  /** Whether the keyboard may change the document. Changes from everybody else are always taken. */
  setEditable(on: boolean): void
  /** Carries out one of the toolbar's commands in the document. */
  run(command: Command): void
  /** Whether the document's own undo stack has something to take back. */
  canUndo(): boolean
  /** Whether the document's own undo stack has something to do again. */
  canRedo(): boolean
  stop(): void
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
  // Set as the editor is closed, and before anything of it is taken apart.
  let stopped = false
  /** Changes of this page's own that are on their way to the host, or with it, and not yet answered. */
  let ours = 0
  let unkept = false
  const say = (next: EditorStateKind): void => {
    state = next
    // A page that may not write is reading, whatever the socket is doing, unless it is refused or gone.
    const shown: EditorStateKind =
      !editable && (next === 'live' || next === 'connecting') ? 'read-only' : next
    options.report({ state: shown, unsaved: unkept })
  }

  const provider = new HocuspocusProvider({
    url: own.collabUrl(),
    name: options.uri,
    document: ydoc,
    token: () => own.bearer.token(),
    ...(desktop ? { WebSocketPolyfill: desktopSocket(token) } : {}),
    onSynced: () => say('live'),
    onAuthenticationFailed: () => say('refused'),
    onStatus: ({ status }) =>
      say(status === 'disconnected' ? 'offline' : provider.isSynced ? 'live' : 'connecting'),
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
    onClose: () => {
      if (ours === 0 || unkept) return
      unkept = true
      say(state)
    },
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
      ]
    },
  })
  const editor = new PlatformEditor({
    element,
    content: doc as unknown as Content,
    editable,
    enableInputRules: false,
    enablePasteRules: false,
    extensions: [...createPlatformDocSchemaExtensions(), binding],
  })
  const paint = (): void => {
    element.setAttribute('data-pw-editable', editable ? 'true' : 'false')
    say(editable ? (provider.isSynced ? 'live' : 'connecting') : 'read-only')
  }
  paint()
  return {
    setEditable(on) {
      if (on === editable) return
      editable = on
      editor.setEditable(on, false)
      paint()
    },
    run: (command) => void command(editor.state, editor.view.dispatch),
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
    stop() {
      stopped = true
      provider.setAwarenessField('user', null)
      provider.destroy()
      editor.destroy()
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

/** The toolbar's buttons, each one a thing ProseMirror knows how to do. */
export const TOOLS: { id: string; label: string; command: Command }[] = [
  { id: 'bold', label: 'platform.ui.editor.bold', command: toggleMark(schema.marks.bold!) },
  { id: 'italic', label: 'platform.ui.editor.italic', command: toggleMark(schema.marks.italic!) },
  { id: 'strike', label: 'platform.ui.editor.strike', command: toggleMark(schema.marks.strike!) },
  { id: 'code', label: 'platform.ui.editor.code', command: toggleMark(schema.marks.code!) },
  {
    id: 'paragraph',
    label: 'platform.ui.editor.paragraph',
    command: setBlockType(schema.nodes.paragraph!),
  },
  {
    id: 'h1',
    label: 'platform.ui.editor.h1',
    command: setBlockType(schema.nodes.heading!, { level: 1 }),
  },
  {
    id: 'h2',
    label: 'platform.ui.editor.h2',
    command: setBlockType(schema.nodes.heading!, { level: 2 }),
  },
  {
    id: 'h3',
    label: 'platform.ui.editor.h3',
    command: setBlockType(schema.nodes.heading!, { level: 3 }),
  },
  { id: 'bullet', label: 'platform.ui.editor.bullet', command: list(schema.nodes.bulletList!) },
  { id: 'ordered', label: 'platform.ui.editor.ordered', command: list(schema.nodes.orderedList!) },
  { id: 'quote', label: 'platform.ui.editor.quote', command: wrapIn(schema.nodes.blockquote!) },
  {
    id: 'codeBlock',
    label: 'platform.ui.editor.codeBlock',
    command: setBlockType(schema.nodes.codeBlock!),
  },
  { id: 'undo', label: 'platform.ui.editor.undo', command: undo },
  { id: 'redo', label: 'platform.ui.editor.redo', command: redo },
]

/** The editor of one document, and the toolbar over it while the account may write in it. */
export function CollabEditor({
  client,
  uri,
  editable,
  name,
  accountId,
  onReport,
}: {
  client: Platform
  uri: string
  editable: boolean
  name: string
  accountId: string
  onReport?: (report: EditorReport) => void
}) {
  const holder = useRef<HTMLDivElement>(null)
  const editor = useRef<EditorHandle | null>(null)
  const [opened, setOpened] = useState(false)
  const [state, setState] = useState<EditorStateKind>('connecting')
  const [unsaved, setUnsaved] = useState(false)
  const latest = useRef(onReport)
  latest.current = onReport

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
    openEditor(element, {
      client,
      uri,
      editable,
      name,
      accountId,
      report: (found) => {
        if (!live) return
        setState(found.state)
        setUnsaved(found.unsaved)
        latest.current?.(found)
      },
    })
      .then((made) => {
        if (!live) return made.stop()
        handle = made
        editor.current = made
        setOpened(true)
      })
      .catch(() => {
        if (live) setState('offline')
      })
    return () => {
      live = false
      editor.current = null
      handle?.stop()
    }
    // `editable` is followed below as it changes; opening is for a document.
  }, [client, uri, name, accountId])

  // Whether the keyboard may write is asked of the host again whenever the page is told the Space changed; the view follows.
  useLayoutEffect(() => {
    editor.current?.setEditable(editable)
  }, [editable, opened])

  return (
    <div className="pw-editor" data-pw-editor-state={state}>
      {editable && (
        <div className="pw-editor-tools" role="toolbar" aria-label={tr('platform.ui.editor.tools')}>
          {TOOLS.map((tool) => (
            <button
              key={tool.id}
              type="button"
              className="pw-editor-tool"
              data-pw-tool-id={tool.id}
              title={tr(tool.label)}
              aria-label={tr(tool.label)}
              onClick={() => editor.current?.run(tool.command)}
            >
              {tr(tool.label)}
            </button>
          ))}
        </div>
      )}
      <div className="pw-editor-page" ref={holder} />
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
