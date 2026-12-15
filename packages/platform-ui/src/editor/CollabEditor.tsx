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
import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { HocuspocusProvider } from '@hocuspocus/provider'
import { Editor, Extension, type Content } from '@tiptap/core'
import { BubbleMenu } from '@tiptap/extension-bubble-menu'
import { Placeholder } from '@tiptap/extension-placeholder'
import { Typography } from '@tiptap/extension-typography'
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
    default:
      return false
  }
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
    button.appendChild(iconNode(id))
    button.addEventListener('mousedown', (event) => event.preventDefault())
    button.addEventListener('click', () => runCommand(tool.command))
    bubble.appendChild(button)
    bubbleButtons.set(id, button)
  }
  bubble.addEventListener('mousedown', (event) => event.preventDefault())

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
    extensions: [
      ...createPlatformDocSchemaExtensions(),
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
        shouldShow: ({ state: shown, editor: instance }) =>
          editable &&
          !instance.view.composing &&
          shown.selection instanceof TextSelection &&
          !shown.selection.empty &&
          !shown.selection.$from.parent.type.spec.code,
        options: { strategy: 'fixed', placement: 'top', offset: 8 },
      }),
      binding,
    ],
  })
  function runCommand(command: Command): void {
    void command(editor.state, editor.view.dispatch)
  }
  const listeners = new Set<() => void>()
  const notify = (): void => {
    for (const [id, button] of bubbleButtons)
      button.setAttribute('aria-pressed', String(toolActive(editor.state, id)))
    for (const listener of listeners) listener()
  }
  editor.on('transaction', notify)
  notify()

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
      if (!on) editor.view.dispatch(editor.state.tr.setMeta('pwBubbleMenu', 'hide'))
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
    stop() {
      stopped = true
      listeners.clear()
      editor.off('transaction', notify)
      provider.setAwarenessField('user', null)
      provider.destroy()
      editor.destroy()
      bubble.remove()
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
]

const toolById = new Map(TOOLS.map((tool) => [tool.id, tool]))
const BUBBLE_TOOL_IDS = ['bold', 'italic', 'strike', 'code'] as const
const TOOL_GROUPS: readonly (readonly string[])[] = [
  ['undo', 'redo'],
  ['paragraph', 'h1', 'h2', 'h3'],
  ['bold', 'italic', 'strike', 'code'],
  ['bullet', 'ordered', 'quote', 'codeBlock'],
]

/** The strokes of the toolbar's icons, in a 24-unit box. */
const TOOL_ICON_PATHS: Readonly<Record<string, readonly string[]>> = {
  bold: ['M7 5h6a3.5 3.5 0 010 7H7z', 'M7 12h7a3.5 3.5 0 010 7H7z'],
  italic: ['M10 5h8', 'M6 19h8', 'M14 5l-4 14'],
  strike: ['M5 12h14', 'M8 7c.5-1.5 2-2.5 4-2.5 2.5 0 4 1.2 4.5 3', 'M16 16.5c-.6 1.5-2 2.5-4 2.5-2.5 0-4.2-1.2-4.8-3'],
  code: ['M9 7l-5 5 5 5', 'M15 7l5 5-5 5'],
  paragraph: ['M13 5h-2a4 4 0 000 8h2', 'M11 5v14', 'M15 5v14'],
  h1: ['M5 5v14', 'M13 5v14', 'M5 12h8', 'M16 9l2-2v12'],
  h2: ['M5 5v14', 'M13 5v14', 'M5 12h8', 'M16 9.5c.5-1 1.5-1.5 2.5-1.5 1.5 0 2.5 1 2.5 2.3 0 1.2-.8 2-2 3.2L16 17h5'],
  h3: ['M5 5v14', 'M13 5v14', 'M5 12h8', 'M16.2 8h4l-2.2 3.3c1.4 0 2.5.9 2.5 2.4 0 1.5-1.2 2.5-2.8 2.5-1.2 0-2.1-.5-2.7-1.4'],
  bullet: ['M5 7h.01', 'M9 7h10', 'M5 12h.01', 'M9 12h10', 'M5 17h.01', 'M9 17h10'],
  ordered: ['M4 7h1.5V4', 'M4 10h3l-2 2', 'M4 16h3l-2 2', 'M8 7h11', 'M8 12h11', 'M8 17h11'],
  quote: ['M7 17H4v-4c0-2 .8-3.5 2.8-4.8', 'M17 17h-3v-4c0-2 .8-3.5 2.8-4.8'],
  codeBlock: ['M4 5h16v14H4z', 'M9 10l-2 2 2 2', 'M13 10l2 2-2 2'],
  undo: ['M9 7L4 12l5 5', 'M4 12h10a5 5 0 015 5'],
  redo: ['M15 7l5 5-5 5', 'M20 12H10a5 5 0 00-5 5'],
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
  onReport,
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
  onReport?: (report: EditorReport) => void
}) {
  const holder = useRef<HTMLDivElement>(null)
  const editor = useRef<EditorHandle | null>(null)
  const [opened, setOpened] = useState(false)
  const [state, setState] = useState<EditorStateKind>('connecting')
  const [unsaved, setUnsaved] = useState(false)
  const [active, setActive] = useState<Readonly<Record<string, boolean>>>({})
  const [canUndo, setCanUndo] = useState(false)
  const [canRedo, setCanRedo] = useState(false)
  const latest = useRef(onReport)
  latest.current = onReport
  const ready = useRef(onReady)
  ready.current = onReady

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

  // The buttons say what the selection is, as it moves and as anybody changes the document.
  const refresh = useCallback(() => {
    const handle = editor.current
    if (!handle) return
    const next: Record<string, boolean> = {}
    for (const tool of TOOLS) next[tool.id] = tool.toggle ? handle.isActive(tool.id) : false
    setActive(next)
    setCanUndo(handle.canUndo())
    setCanRedo(handle.canRedo())
  }, [])
  useLayoutEffect(() => {
    if (!opened) return
    const handle = editor.current
    if (!handle) return
    const unsubscribe = handle.subscribe(refresh)
    refresh()
    return unsubscribe
  }, [opened, refresh])

  return (
    <div
      className={`pw-editor pw-editor-${variant}`}
      data-pw-editor-state={state}
      data-pw-variant={variant}
    >
      {editable && (
        <div
          className="pw-editor-tools"
          role="toolbar"
          aria-label={tr('platform.ui.editor.tools')}
          aria-orientation="horizontal"
          onKeyDown={toolbarKeys}
        >
          {TOOL_GROUPS.map((group, at) => (
            <div className="pw-editor-group" role="group" key={at}>
              {at > 0 && <span className="pw-editor-tool-sep" aria-hidden="true" />}
              {group.map((id) => {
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
                    onClick={() => editor.current?.run(tool.command)}
                  >
                    <ToolIcon name={id} />
                  </button>
                )
              })}
            </div>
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
