import { Editor, Extension, Node } from '@tiptap/core'
import { closeHistory, history, redo, undo } from '@tiptap/pm/history'
import { keymap } from '@tiptap/pm/keymap'
import type { Node as PmNode, Schema } from '@tiptap/pm/model'
import { EditorState, Plugin, TextSelection } from '@tiptap/pm/state'
import {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type Ref,
} from 'react'
import { useActiveOptionScroll } from '../hooks/activeOptionScroll.js'
import { useAnchoredPopup } from '../hooks/anchoredPopup.js'
import popupCss from '../hooks/anchoredPopup.module.css'
import { useCompositionGuard } from '../hooks/keyboard-composition.js'
import { observeOutsideDismiss } from '../hooks/outsideDismiss.js'
import { usePortalContainer } from '../hooks/portal.js'
import { MenuSurface } from '../primitives/MenuSurface.js'
import {
  composerDocumentsEqual,
  composerDocumentToText,
  detectComposerTrigger,
  emptyComposerDocument,
  isComposerDocumentEmpty,
  type ComposerDocument,
  type ComposerSegment,
  type ComposerToken,
  type ComposerTokenKind,
} from './composerDocument.js'
import css from './InlineRichEditor.module.css'

const DocNode = Node.create({
  name: 'doc',
  topNode: true,
  content: 'paragraph+',
})

const ParagraphNode = Node.create({
  name: 'paragraph',
  group: 'block',
  content: 'inline*',
  parseHTML() {
    return [{ tag: 'p' }]
  },
  renderHTML() {
    return ['p', 0]
  },
})

const TextNode = Node.create({
  name: 'text',
  group: 'inline',
})

const HardBreakNode = Node.create({
  name: 'hardBreak',
  inline: true,
  group: 'inline',
  selectable: false,
  parseHTML() {
    return [{ tag: 'br' }]
  },
  renderHTML() {
    return ['br']
  },
  renderText() {
    return '\n'
  },
})

function validTokenKind(value: unknown): ComposerTokenKind {
  return value === 'reference' || value === 'command' ? value : 'mention'
}

const InlineTokenNode = Node.create({
  name: 'inlineToken',
  inline: true,
  group: 'inline',
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      kind: { default: 'mention' },
      tokenId: { default: '' },
      label: { default: '' },
      tokenText: { default: '' },
    }
  },
  parseHTML() {
    return [
      {
        tag: 'span[data-cw-composer-token="true"]',
        getAttrs(dom) {
          if (!(dom instanceof HTMLElement)) return false
          const label = dom.textContent ?? ''
          return {
            kind: validTokenKind(dom.dataset.cwTokenKind),
            tokenId: dom.dataset.cwTokenId ?? '',
            label,
            tokenText: dom.dataset.cwTokenText ?? label,
          }
        },
      },
    ]
  },
  renderHTML({ node }) {
    const kind = validTokenKind(node.attrs['kind'])
    const tokenId = String(node.attrs['tokenId'] ?? '')
    const label = String(node.attrs['label'] ?? '')
    const tokenText = String(node.attrs['tokenText'] ?? label)
    return [
      'span',
      {
        class: css.token ?? '',
        'data-cw-composer-token': 'true',
        'data-cw-token-kind': kind,
        'data-cw-token-id': tokenId,
        'data-cw-token-text': tokenText,
      },
      label,
    ]
  },
  renderText({ node }) {
    return String(node.attrs['tokenText'] ?? node.attrs['label'] ?? '')
  },
})

function pmDocToComposerDocument(doc: PmNode): ComposerDocument {
  const segments: ComposerSegment[] = []

  const pushText = (text: string) => {
    if (!text) return
    const previous = segments[segments.length - 1]
    if (previous?.type === 'text') previous.text += text
    else segments.push({ type: 'text', text })
  }

  doc.forEach((block, _offset, index) => {
    if (index > 0) pushText('\n')
    block.forEach((child) => {
      if (child.type.name === 'inlineToken') {
        const label = String(child.attrs['label'] ?? '')
        segments.push({
          type: 'token',
          kind: validTokenKind(child.attrs['kind']),
          id: String(child.attrs['tokenId'] ?? ''),
          label,
          text: String(child.attrs['tokenText'] ?? label),
        })
      } else if (child.type.name === 'hardBreak') {
        pushText('\n')
      } else if (child.isText && child.text) {
        pushText(child.text)
      }
    })
  })

  return segments.length > 0 ? { segments } : emptyComposerDocument()
}

function buildPlainTextNodes(schema: Schema, text: string): PmNode[] {
  const nodes: PmNode[] = []
  const normalized = text.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  const hardBreak = schema.nodes['hardBreak']!
  for (let i = 0; i < lines.length; i += 1) {
    if (i > 0) nodes.push(hardBreak.create())
    const line = lines[i]!
    if (line) nodes.push(schema.text(line))
  }
  return nodes
}

function createInlineTokenPmNode(schema: Schema, token: ComposerToken): PmNode {
  return schema.nodes['inlineToken']!.create({
    kind: token.kind,
    tokenId: token.id,
    label: token.label,
    tokenText: token.text,
  })
}

function composerDocumentToPmDoc(schema: Schema, doc: ComposerDocument): PmNode {
  const inlineNodes: PmNode[] = []
  for (const segment of doc.segments) {
    if (segment.type === 'token') {
      inlineNodes.push(createInlineTokenPmNode(schema, segment))
    } else if (segment.text) {
      inlineNodes.push(...buildPlainTextNodes(schema, segment.text))
    }
  }
  return schema.nodes['doc']!.create(null, [schema.nodes['paragraph']!.create(null, inlineNodes)])
}

export type ComposerTriggerOption = {
  id: string
  kind: ComposerTokenKind
  label: string
  text?: string
  description?: string
  keywords?: readonly string[]
}

export type ComposerTrigger = {
  char: string
  label: string
  emptyMessage?: string
  options: readonly ComposerTriggerOption[]
}

export type InlineRichEditorHandle = {
  focus: () => void
  insertTrigger: (char: string) => void
  insertToken: (token: ComposerToken) => void
}

export type InlineRichEditorProps = {
  id?: string
  className?: string
  value: ComposerDocument
  onChange: (value: ComposerDocument) => void
  onSubmit?: () => void
  onPasteFiles?: (files: readonly File[]) => void
  submitShortcut?: 'enter' | 'mod-enter'
  triggers?: readonly ComposerTrigger[]
  placeholder?: string
  disabled?: boolean
  readOnly?: boolean
  maxLength?: number
  'aria-label'?: string
  'aria-labelledby'?: string
  'aria-describedby'?: string
  'aria-invalid'?: boolean
  editorRef?: Ref<InlineRichEditorHandle | null>
}

type ActiveTriggerState = {
  triggerIndex: number
  char: string
  query: string
  from: number
  to: number
}

function filterTriggerOptions(
  options: readonly ComposerTriggerOption[],
  query: string,
): ComposerTriggerOption[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return [...options]
  return options.filter((option) => {
    const fields = [option.label, option.id, option.description ?? '', ...(option.keywords ?? [])]
    return fields.some((field) => field.toLowerCase().includes(needle))
  })
}

function setOptionalAttribute(element: HTMLElement, name: string, value: string | undefined) {
  if (value === undefined) element.removeAttribute(name)
  else element.setAttribute(name, value)
}

export function InlineRichEditor({
  id,
  className,
  value,
  onChange,
  onSubmit,
  onPasteFiles,
  submitShortcut = 'enter',
  triggers,
  placeholder,
  disabled = false,
  readOnly = false,
  maxLength,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledby,
  'aria-describedby': ariaDescribedby,
  'aria-invalid': ariaInvalid,
  editorRef,
}: InlineRichEditorProps) {
  const mountRef = useRef<HTMLDivElement>(null)
  const wrapperRef = useRef<HTMLDivElement>(null)
  const surfaceRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const editorInstanceRef = useRef<Editor | null>(null)
  const lastEmittedRef = useRef<ComposerDocument>(value)
  const onChangeRef = useRef(onChange)
  const onSubmitRef = useRef(onSubmit)
  const onPasteFilesRef = useRef(onPasteFiles)
  const triggersRef = useRef(triggers)
  const submitShortcutRef = useRef(submitShortcut)
  const maxLengthRef = useRef(maxLength)
  const disabledRef = useRef(disabled)
  const readOnlyRef = useRef(readOnly)
  const listboxId = useId()
  const portal = usePortalContainer(wrapperRef.current)
  const { guards: guardComposition } = useCompositionGuard(wrapperRef)

  onChangeRef.current = onChange
  onSubmitRef.current = onSubmit
  onPasteFilesRef.current = onPasteFiles
  triggersRef.current = triggers
  submitShortcutRef.current = submitShortcut
  maxLengthRef.current = maxLength
  disabledRef.current = disabled
  readOnlyRef.current = readOnly

  const [mounted, setMounted] = useState(false)
  const [activeTrigger, setActiveTrigger] = useState<ActiveTriggerState | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)

  const currentTrigger = activeTrigger ? triggers?.[activeTrigger.triggerIndex] : undefined
  const filteredOptions = useMemo(() => {
    if (!activeTrigger || !currentTrigger) return []
    return filterTriggerOptions(currentTrigger.options, activeTrigger.query)
  }, [activeTrigger, currentTrigger])

  const clampedIndex =
    filteredOptions.length > 0 ? Math.min(activeIndex, filteredOptions.length - 1) : 0
  const menuOpen = Boolean(activeTrigger && currentTrigger && !disabled && !readOnly)

  const activeTriggerRef = useRef<ActiveTriggerState | null>(null)
  const filteredOptionsRef = useRef<ComposerTriggerOption[]>([])
  const clampedIndexRef = useRef(0)
  activeTriggerRef.current = menuOpen ? activeTrigger : null
  filteredOptionsRef.current = filteredOptions
  clampedIndexRef.current = clampedIndex

  const syncTriggerFromState = useCallback((state: EditorState) => {
    const currentTriggers = triggersRef.current
    if (!currentTriggers?.length || disabledRef.current || readOnlyRef.current) {
      setActiveTrigger(null)
      return
    }
    const { selection } = state
    if (!selection.empty) {
      setActiveTrigger(null)
      return
    }
    const { $from } = selection
    const beforeNode = $from.nodeBefore
    if (!beforeNode?.isText || !beforeNode.text) {
      setActiveTrigger(null)
      return
    }
    const match = detectComposerTrigger(beforeNode.text, currentTriggers)
    if (!match) {
      setActiveTrigger(null)
      return
    }
    const triggerIndex = currentTriggers.findIndex((item) => item.char === match.char)
    if (triggerIndex === -1) {
      setActiveTrigger(null)
      return
    }
    const textStart = $from.pos - beforeNode.nodeSize
    const from = textStart + match.start
    const to = $from.pos
    setActiveTrigger((previous) => {
      if (
        previous &&
        previous.triggerIndex === triggerIndex &&
        previous.query === match.query &&
        previous.from === from &&
        previous.to === to
      ) {
        return previous
      }
      setActiveIndex(0)
      return { triggerIndex, char: match.char, query: match.query, from, to }
    })
  }, [])

  const selectOption = useCallback((option: ComposerTriggerOption) => {
    const editor = editorInstanceRef.current
    const match = activeTriggerRef.current
    if (!editor || !match) return
    const { view } = editor
    const { state } = view
    if (match.from < 0 || match.to > state.doc.content.size || match.from > match.to) return
    const tokenNode = createInlineTokenPmNode(state.schema, {
      kind: option.kind,
      id: option.id,
      label: option.label,
      text: option.text ?? option.label,
    })
    const charAfter = state.doc.textBetween(
      match.to,
      Math.min(match.to + 1, state.doc.content.size),
    )
    const nodes = charAfter === ' ' ? [tokenNode] : [tokenNode, state.schema.text(' ')]
    const tr = closeHistory(state.tr.replaceWith(match.from, match.to, nodes))
    const caretPos = Math.min(match.from + tokenNode.nodeSize + 1, tr.doc.content.size)
    tr.setSelection(TextSelection.create(tr.doc, caretPos))
    view.dispatch(tr.scrollIntoView())
    setActiveTrigger(null)
    setActiveIndex(0)
    view.focus()
  }, [])

  const selectOptionRef = useRef(selectOption)
  selectOptionRef.current = selectOption

  useImperativeHandle(
    editorRef,
    () => ({
      focus() {
        editorInstanceRef.current?.view.focus()
      },
      insertTrigger(char: string) {
        const editor = editorInstanceRef.current
        if (!editor || disabledRef.current || readOnlyRef.current) return
        const { view } = editor
        view.focus()
        const { state } = view
        const { $from } = state.selection
        const beforeNode = $from.nodeBefore
        let needsSpace = false
        if (beforeNode?.type.name === 'inlineToken') {
          needsSpace = true
        } else if (beforeNode?.isText && beforeNode.text) {
          if (!/[\s\n]$/.test(beforeNode.text)) needsSpace = true
        }
        const tr = state.tr.insertText(needsSpace ? ` ${char}` : char)
        view.dispatch(tr.scrollIntoView())
      },
      insertToken(token: ComposerToken) {
        const editor = editorInstanceRef.current
        if (!editor || disabledRef.current || readOnlyRef.current) return
        const { view } = editor
        view.focus()
        const { state } = view
        const { from, to } = state.selection
        const tokenNode = createInlineTokenPmNode(state.schema, token)
        const tr = closeHistory(state.tr.replaceWith(from, to, [tokenNode, state.schema.text(' ')]))
        const caretPos = Math.min(from + tokenNode.nodeSize + 1, tr.doc.content.size)
        tr.setSelection(TextSelection.create(tr.doc, caretPos))
        view.dispatch(tr.scrollIntoView())
      },
    }),
    [],
  )

  const editorClassName = ['ProseMirror', css.editor, className].filter(Boolean).join(' ')
  const activeOptionId =
    menuOpen && filteredOptions.length > 0 ? `${listboxId}-opt-${clampedIndex}` : undefined

  const syncDomAttributes = useCallback(
    (dom: HTMLElement) => {
      setOptionalAttribute(dom, 'id', id)
      dom.setAttribute('role', 'textbox')
      dom.setAttribute('aria-multiline', 'true')
      setOptionalAttribute(dom, 'aria-label', ariaLabel)
      setOptionalAttribute(dom, 'aria-labelledby', ariaLabelledby)
      setOptionalAttribute(dom, 'aria-describedby', ariaDescribedby)
      setOptionalAttribute(dom, 'aria-invalid', ariaInvalid ? 'true' : undefined)
      setOptionalAttribute(dom, 'aria-readonly', readOnly ? 'true' : undefined)
      setOptionalAttribute(dom, 'aria-disabled', disabled ? 'true' : undefined)
      setOptionalAttribute(dom, 'aria-expanded', menuOpen ? 'true' : undefined)
      setOptionalAttribute(dom, 'aria-controls', menuOpen ? listboxId : undefined)
      setOptionalAttribute(dom, 'aria-activedescendant', activeOptionId)
      dom.setAttribute('tabindex', disabled ? '-1' : '0')
      dom.setAttribute('dir', 'auto')
      dom.setAttribute('data-cw-inline-editor', 'true')
      setOptionalAttribute(dom, 'data-disabled', disabled ? 'true' : undefined)
      setOptionalAttribute(dom, 'data-readonly', readOnly ? 'true' : undefined)
      dom.className = editorClassName
    },
    [
      activeOptionId,
      ariaDescribedby,
      ariaInvalid,
      ariaLabel,
      ariaLabelledby,
      disabled,
      editorClassName,
      id,
      listboxId,
      menuOpen,
      readOnly,
    ],
  )
  const syncDomAttributesRef = useRef(syncDomAttributes)
  syncDomAttributesRef.current = syncDomAttributes

  // Mount TipTap/ProseMirror editor instance once and attach it inside mountRef.
  useEffect(() => {
    const hostElement = mountRef.current
    if (!hostElement) return

    const ComposerBehavior = Extension.create({
      name: 'cwComposerBehavior',
      addProseMirrorPlugins() {
        return [
          history({ newGroupDelay: 300 }),
          keymap({
            'Mod-z': undo,
            'Shift-Mod-z': redo,
            'Mod-y': redo,
          }),
          new Plugin({
            filterTransaction(tr) {
              const limit = maxLengthRef.current
              if (limit === undefined || !tr.docChanged) return true
              return composerDocumentToText(pmDocToComposerDocument(tr.doc)).length <= limit
            },
          }),
        ]
      },
    })

    const editor = new Editor({
      element: hostElement,
      editable: !disabledRef.current && !readOnlyRef.current,
      extensions: [
        DocNode,
        ParagraphNode,
        TextNode,
        HardBreakNode,
        InlineTokenNode,
        ComposerBehavior,
      ],
      editorProps: {
        handleKeyDown(view, event) {
          if (guardComposition(event) || view.composing) {
            if (event.key === 'Enter' || event.key === 'Escape') {
              event.preventDefault()
              return true
            }
            return false
          }

          const openTrigger = activeTriggerRef.current
          if (openTrigger) {
            const options = filteredOptionsRef.current
            if (event.key === 'ArrowDown' && options.length > 0) {
              event.preventDefault()
              setActiveIndex((index) => (index + 1) % options.length)
              return true
            }
            if (event.key === 'ArrowUp' && options.length > 0) {
              event.preventDefault()
              setActiveIndex((index) => (index - 1 + options.length) % options.length)
              return true
            }
            if (event.key === 'Tab' && options.length > 0) {
              event.preventDefault()
              const chosen = options[clampedIndexRef.current]
              if (chosen) selectOptionRef.current(chosen)
              return true
            }
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              setActiveTrigger(null)
              return true
            }
            if (event.key === 'Enter') {
              const chosen = options[clampedIndexRef.current]
              if (chosen) {
                event.preventDefault()
                selectOptionRef.current(chosen)
                return true
              }
            }
          }

          if (event.key === 'Enter') {
            const mod = event.metaKey || event.ctrlKey
            const shouldSubmit =
              submitShortcutRef.current === 'mod-enter'
                ? mod
                : (!event.shiftKey && !event.altKey) || mod
            event.preventDefault()
            if (shouldSubmit) {
              if (onSubmitRef.current) {
                onSubmitRef.current()
              } else {
                mountRef.current?.closest('form')?.requestSubmit()
              }
              return true
            }
            const hardBreak = view.state.schema.nodes['hardBreak']!
            view.dispatch(view.state.tr.replaceSelectionWith(hardBreak.create()).scrollIntoView())
            return true
          }

          if (
            event.key === 'Backspace' &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.altKey &&
            view.state.selection.empty
          ) {
            const { $from } = view.state.selection
            if ($from.nodeBefore?.type.name === 'inlineToken') {
              event.preventDefault()
              view.dispatch(closeHistory(view.state.tr))
              view.dispatch(
                closeHistory(
                  view.state.tr.delete($from.pos - $from.nodeBefore.nodeSize, $from.pos),
                ).scrollIntoView(),
              )
              return true
            }
          }

          if (
            event.key === 'Delete' &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.altKey &&
            view.state.selection.empty
          ) {
            const { $from } = view.state.selection
            if ($from.nodeAfter?.type.name === 'inlineToken') {
              event.preventDefault()
              view.dispatch(closeHistory(view.state.tr))
              view.dispatch(
                closeHistory(
                  view.state.tr.delete($from.pos, $from.pos + $from.nodeAfter.nodeSize),
                ).scrollIntoView(),
              )
              return true
            }
          }

          return false
        },
        handlePaste(view, event) {
          if (disabledRef.current || readOnlyRef.current) return true
          const files = Array.from(event.clipboardData?.files ?? [])
          if (files.length > 0 && onPasteFilesRef.current) {
            event.preventDefault()
            onPasteFilesRef.current(files)
            return true
          }
          const html = event.clipboardData?.getData('text/html') ?? ''
          if (html.includes('data-cw-composer-token')) return false
          const plain = event.clipboardData?.getData('text/plain')
          if (!plain) return false
          event.preventDefault()
          const nodes = buildPlainTextNodes(view.state.schema, plain)
          const { from, to } = view.state.selection
          const tr = view.state.tr.replaceWith(from, to, nodes)
          view.dispatch(tr.scrollIntoView())
          return true
        },
      },
      onUpdate({ editor: current }) {
        const nextDoc = pmDocToComposerDocument(current.state.doc)
        if (!composerDocumentsEqual(lastEmittedRef.current, nextDoc)) {
          lastEmittedRef.current = nextDoc
          onChangeRef.current(nextDoc)
        }
        syncTriggerFromState(current.state)
      },
      onSelectionUpdate({ editor: current }) {
        syncTriggerFromState(current.state)
      },
    })

    const initialDoc = composerDocumentToPmDoc(editor.schema, lastEmittedRef.current)
    editor.view.updateState(
      EditorState.create({
        schema: editor.schema,
        doc: initialDoc,
        plugins: editor.state.plugins,
      }),
    )
    syncDomAttributesRef.current(editor.view.dom)
    editorInstanceRef.current = editor
    setMounted(true)

    return () => {
      editorInstanceRef.current = null
      editor.destroy()
    }
  }, [guardComposition, syncTriggerFromState])

  // Keep editable flag and accessible DOM attributes synchronized.
  useEffect(() => {
    const editor = editorInstanceRef.current
    if (!editor) return
    editor.setEditable(!disabled && !readOnly, false)
    syncDomAttributes(editor.view.dom)
  }, [disabled, readOnly, syncDomAttributes])

  // Sync external document updates (clear after send, target switch, restore on failure).
  useEffect(() => {
    const editor = editorInstanceRef.current
    if (!editor) return
    if (composerDocumentsEqual(lastEmittedRef.current, value)) return
    lastEmittedRef.current = value
    const nextDoc = composerDocumentToPmDoc(editor.schema, value)
    editor.view.updateState(
      EditorState.create({
        schema: editor.schema,
        doc: nextDoc,
        plugins: editor.state.plugins,
      }),
    )
    syncDomAttributesRef.current(editor.view.dom)
  }, [value])

  const dismissMenu = useCallback(() => {
    setActiveTrigger(null)
  }, [])

  const revealRef = useRef(true)
  const popupContainer =
    menuOpen && typeof document !== 'undefined'
      ? (portal ?? wrapperRef.current?.ownerDocument.body ?? document.body)
      : null

  useAnchoredPopup({
    container: popupContainer,
    anchorRef: wrapperRef,
    surfaceRef,
    listRef,
    minMenuWidth: 224,
    content: `${activeTrigger?.query ?? ''}:${filteredOptions.length}`,
    onAnchorClipped: dismissMenu,
  })

  useEffect(() => {
    if (!menuOpen) return
    const doc = wrapperRef.current?.ownerDocument ?? globalThis.document
    if (!doc) return
    const observer = observeOutsideDismiss(doc, {
      surfaces: () => [wrapperRef.current, surfaceRef.current],
      onDismiss: dismissMenu,
    })
    return () => observer.dispose()
  }, [menuOpen, dismissMenu])

  useActiveOptionScroll({
    container: popupContainer,
    listRef,
    revealRef,
    activeId: activeOptionId,
    content: filteredOptions.length,
  })

  const empty = isComposerDocumentEmpty(value)

  return (
    <div ref={wrapperRef} className={css.wrapper} data-cw-inline-editor-wrap="true">
      <div className={css.field}>
        <div ref={mountRef} />
        {!mounted && (
          <div
            id={id}
            role="textbox"
            aria-multiline="true"
            aria-label={ariaLabel}
            aria-labelledby={ariaLabelledby}
            aria-describedby={ariaDescribedby}
            aria-invalid={ariaInvalid || undefined}
            aria-readonly={readOnly || undefined}
            aria-disabled={disabled || undefined}
            tabIndex={disabled ? -1 : 0}
            dir="auto"
            data-cw-inline-editor="true"
            data-disabled={disabled ? 'true' : undefined}
            data-readonly={readOnly ? 'true' : undefined}
            className={editorClassName}
          />
        )}
        {empty && placeholder && (
          <span className={css.placeholder} aria-hidden="true">
            {placeholder}
          </span>
        )}
      </div>
      {menuOpen && currentTrigger && (
        <MenuSurface
          ref={surfaceRef}
          container={popupContainer ?? undefined}
          className={[popupCss.anchored, css.popup].filter(Boolean).join(' ')}
        >
          <ul
            ref={listRef}
            id={listboxId}
            role="listbox"
            aria-label={currentTrigger.label}
            className={css.listbox}
          >
            {filteredOptions.length > 0 ? (
              filteredOptions.map((option, index) => (
                <li
                  key={`${option.kind}:${option.id}`}
                  id={`${listboxId}-opt-${index}`}
                  role="option"
                  aria-selected={index === clampedIndex}
                  data-active={index === clampedIndex || undefined}
                  className={css.option}
                  onMouseEnter={() => setActiveIndex(index)}
                  onMouseDown={(event) => {
                    event.preventDefault()
                    selectOption(option)
                  }}
                >
                  <span className={css.optionLabel}>{option.label}</span>
                  {option.description && (
                    <span className={css.optionDescription}>{option.description}</span>
                  )}
                </li>
              ))
            ) : (
              <li className={css.empty} role="presentation">
                {currentTrigger.emptyMessage ?? 'No matches'}
              </li>
            )}
          </ul>
        </MenuSurface>
      )}
    </div>
  )
}
