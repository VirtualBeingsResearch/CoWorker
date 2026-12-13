import { createEmptyHistoryState, registerHistory } from '@lexical/history'
import { registerPlainText } from '@lexical/plain-text'
import {
  $createLineBreakNode,
  $createParagraphNode,
  $createTextNode,
  $getNodeByKey,
  $getRoot,
  $getSelection,
  $isLineBreakNode,
  $isParagraphNode,
  $isRangeSelection,
  $isTextNode,
  CLEAR_HISTORY_COMMAND,
  COMMAND_PRIORITY_HIGH,
  createEditor,
  KEY_DOWN_COMMAND,
  KEY_ENTER_COMMAND,
  TextNode,
  type EditorConfig,
  type LexicalEditor,
  type LexicalNode,
  type NodeKey,
  type SerializedTextNode,
  type Spread,
} from 'lexical'
import {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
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

type SerializedInlineTokenNode = Spread<
  {
    kind: ComposerTokenKind
    tokenId: string
    tokenText: string
  },
  SerializedTextNode
>

export class InlineTokenNode extends TextNode {
  __kind: ComposerTokenKind
  __tokenId: string
  __tokenText: string

  static override getType(): string {
    return 'cw-inline-token'
  }

  static override clone(node: InlineTokenNode): InlineTokenNode {
    return new InlineTokenNode(
      node.__kind,
      node.__tokenId,
      node.__text,
      node.__tokenText,
      node.__key,
    )
  }

  static override importJSON(serialized: SerializedInlineTokenNode): InlineTokenNode {
    const node = $createInlineTokenNode(
      serialized.kind,
      serialized.tokenId,
      serialized.text,
      serialized.tokenText,
    )
    node.setFormat(serialized.format)
    node.setDetail(serialized.detail)
    node.setStyle(serialized.style)
    return node
  }

  constructor(
    kind: ComposerTokenKind,
    tokenId: string,
    label: string,
    tokenText: string,
    key?: NodeKey,
  ) {
    super(label, key)
    this.__kind = kind
    this.__tokenId = tokenId
    this.__tokenText = tokenText
    this.__mode = 1 // TokenMode: atomic deletion, cursor skips, non-splittable
  }

  override exportJSON(): SerializedInlineTokenNode {
    return {
      ...super.exportJSON(),
      type: 'cw-inline-token',
      kind: this.__kind,
      tokenId: this.__tokenId,
      tokenText: this.__tokenText,
      version: 1,
    }
  }

  override createDOM(config: EditorConfig): HTMLElement {
    const dom = super.createDOM(config)
    dom.className = css.token ?? ''
    dom.dataset.cwComposerToken = 'true'
    dom.dataset.cwTokenKind = this.__kind
    return dom
  }

  override updateDOM(prevNode: this, dom: HTMLElement, config: EditorConfig): boolean {
    const updated = super.updateDOM(prevNode, dom, config)
    if (prevNode.__kind !== this.__kind) {
      dom.dataset.cwTokenKind = this.__kind
    }
    return updated
  }

  override canInsertTextBefore(): boolean {
    return false
  }

  override canInsertTextAfter(): boolean {
    return false
  }

  override isTextEntity(): boolean {
    return true
  }

  getTokenKind(): ComposerTokenKind {
    return this.getLatest().__kind
  }

  getTokenId(): string {
    return this.getLatest().__tokenId
  }

  getSerializedText(): string {
    return this.getLatest().__tokenText
  }
}

function $createInlineTokenNode(
  kind: ComposerTokenKind,
  tokenId: string,
  label: string,
  tokenText: string,
): InlineTokenNode {
  const node = new InlineTokenNode(kind, tokenId, label, tokenText)
  node.setMode('token')
  return node
}

function $isInlineTokenNode(node: LexicalNode | null | undefined): node is InlineTokenNode {
  return node instanceof InlineTokenNode
}

function readDocumentFromRoot(): ComposerDocument {
  const root = $getRoot()
  const children = root.getChildren()
  const segments: ComposerSegment[] = []

  const pushText = (text: string) => {
    if (!text) return
    const previous = segments[segments.length - 1]
    if (previous?.type === 'text') previous.text += text
    else segments.push({ type: 'text', text })
  }

  for (let i = 0; i < children.length; i += 1) {
    if (i > 0) pushText('\n')
    const block = children[i]!
    if ($isParagraphNode(block)) {
      for (const child of block.getChildren()) {
        if ($isInlineTokenNode(child)) {
          segments.push({
            type: 'token',
            kind: child.getTokenKind(),
            id: child.getTokenId(),
            label: child.getTextContent(),
            text: child.getSerializedText(),
          })
        } else if ($isLineBreakNode(child)) {
          pushText('\n')
        } else if ($isTextNode(child)) {
          pushText(child.getTextContent())
        }
      }
    } else {
      pushText(block.getTextContent())
    }
  }

  return segments.length > 0 ? { segments } : emptyComposerDocument()
}

function applyDocumentToRoot(doc: ComposerDocument) {
  const root = $getRoot()
  root.clear()
  const paragraph = $createParagraphNode()
  for (const segment of doc.segments) {
    if (segment.type === 'token') {
      paragraph.append(
        $createInlineTokenNode(segment.kind, segment.id, segment.label, segment.text),
      )
    } else if (segment.text) {
      const lines = segment.text.split('\n')
      for (let i = 0; i < lines.length; i += 1) {
        if (i > 0) paragraph.append($createLineBreakNode())
        const line = lines[i]!
        if (line) paragraph.append($createTextNode(line))
      }
    }
  }
  root.append(paragraph)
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
  start: number
  endOffset: number
  nodeKey: NodeKey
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
  const rootRef = useRef<HTMLDivElement>(null)
  const wrapperRef = useRef<HTMLDivElement>(null)
  const surfaceRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const editorInstanceRef = useRef<LexicalEditor | null>(null)
  const lastEmittedRef = useRef<ComposerDocument>(value)
  const onChangeRef = useRef(onChange)
  const onSubmitRef = useRef(onSubmit)
  const triggersRef = useRef(triggers)
  const submitShortcutRef = useRef(submitShortcut)
  const maxLengthRef = useRef(maxLength)
  const disabledRef = useRef(disabled)
  const readOnlyRef = useRef(readOnly)
  const listboxId = useId()
  const portal = usePortalContainer(wrapperRef.current)
  const { guards: guardComposition } = useCompositionGuard(rootRef)

  onChangeRef.current = onChange
  onSubmitRef.current = onSubmit
  triggersRef.current = triggers
  submitShortcutRef.current = submitShortcut
  maxLengthRef.current = maxLength
  disabledRef.current = disabled
  readOnlyRef.current = readOnly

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

  const selectOption = useCallback((option: ComposerTriggerOption) => {
    const editor = editorInstanceRef.current
    const match = activeTriggerRef.current
    if (!editor || !match) return
    editor.update(() => {
      const node = $getNodeByKey(match.nodeKey)
      if (!$isTextNode(node) || $isInlineTokenNode(node)) return
      const fullText = node.getTextContent()
      const before = fullText.slice(0, match.start)
      const after = fullText.slice(match.endOffset)
      const tokenNode = $createInlineTokenNode(
        option.kind,
        option.id,
        option.label,
        option.text ?? option.label,
      )
      const trailing = after.startsWith(' ') ? after : ` ${after}`
      const afterNode = $createTextNode(trailing)
      if (before) {
        node.setTextContent(before)
        node.insertAfter(tokenNode)
      } else {
        node.replace(tokenNode)
      }
      tokenNode.insertAfter(afterNode)
      afterNode.select(1, 1)
    })
    setActiveTrigger(null)
    setActiveIndex(0)
    rootRef.current?.focus()
  }, [])

  const selectOptionRef = useRef(selectOption)
  selectOptionRef.current = selectOption

  useImperativeHandle(
    editorRef,
    () => ({
      focus() {
        rootRef.current?.focus()
      },
      insertTrigger(char: string) {
        const editor = editorInstanceRef.current
        if (!editor || disabledRef.current || readOnlyRef.current) return
        rootRef.current?.focus()
        editor.update(() => {
          let selection = $getSelection()
          if (!$isRangeSelection(selection)) {
            const root = $getRoot()
            root.selectEnd()
            selection = $getSelection()
          }
          if (!$isRangeSelection(selection)) return
          const anchorNode = selection.anchor.getNode()
          let needsSpace = false
          if ($isInlineTokenNode(anchorNode)) {
            needsSpace = true
          } else if ($isTextNode(anchorNode)) {
            const before = anchorNode.getTextContent().slice(0, selection.anchor.offset)
            if (before.length > 0 && !/[\s\n]$/.test(before)) needsSpace = true
          }
          selection.insertText(needsSpace ? ` ${char}` : char)
        })
      },
      insertToken(token: ComposerToken) {
        const editor = editorInstanceRef.current
        if (!editor || disabledRef.current || readOnlyRef.current) return
        rootRef.current?.focus()
        editor.update(() => {
          let selection = $getSelection()
          if (!$isRangeSelection(selection)) {
            $getRoot().selectEnd()
            selection = $getSelection()
          }
          if (!$isRangeSelection(selection)) return
          const tokenNode = $createInlineTokenNode(token.kind, token.id, token.label, token.text)
          const spaceNode = $createTextNode(' ')
          selection.insertNodes([tokenNode, spaceNode])
          spaceNode.select(1, 1)
        })
      },
    }),
    [],
  )

  // Mount Lexical editor instance once and attach DOM root.
  useEffect(() => {
    const rootElement = rootRef.current
    if (!rootElement) return

    const editor = createEditor({
      namespace: 'cw-inline-composer',
      editable: !disabledRef.current && !readOnlyRef.current,
      nodes: [InlineTokenNode],
      onError(error) {
        throw error
      },
    })
    editorInstanceRef.current = editor
    editor.setRootElement(rootElement)

    const unregisterPlainText = registerPlainText(editor)
    const unregisterHistory = registerHistory(editor, createEmptyHistoryState(), 300)

    editor.update(
      () => {
        applyDocumentToRoot(lastEmittedRef.current)
      },
      { tag: 'cw-sync' },
    )

    const unregisterUpdate = editor.registerUpdateListener(({ editorState, tags }) => {
      editorState.read(() => {
        const nextDoc = readDocumentFromRoot()
        const limit = maxLengthRef.current
        if (
          !tags.has('cw-sync') &&
          limit !== undefined &&
          composerDocumentToText(nextDoc).length > limit
        ) {
          editor.update(
            () => {
              applyDocumentToRoot(lastEmittedRef.current)
              $getRoot().selectEnd()
            },
            { tag: 'cw-sync' },
          )
          return
        }
        if (!tags.has('cw-sync') && !composerDocumentsEqual(lastEmittedRef.current, nextDoc)) {
          lastEmittedRef.current = nextDoc
          onChangeRef.current(nextDoc)
        }

        const currentTriggers = triggersRef.current
        if (!currentTriggers?.length || disabledRef.current || readOnlyRef.current) {
          setActiveTrigger(null)
          return
        }
        const selection = $getSelection()
        if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
          setActiveTrigger(null)
          return
        }
        const anchorNode = selection.anchor.getNode()
        if (!$isTextNode(anchorNode) || $isInlineTokenNode(anchorNode)) {
          setActiveTrigger(null)
          return
        }
        const textBefore = anchorNode.getTextContent().slice(0, selection.anchor.offset)
        const match = detectComposerTrigger(textBefore, currentTriggers)
        if (!match) {
          setActiveTrigger(null)
          return
        }
        const triggerIndex = currentTriggers.findIndex((item) => item.char === match.char)
        if (triggerIndex === -1) {
          setActiveTrigger(null)
          return
        }
        setActiveTrigger((previous) => {
          if (
            previous &&
            previous.triggerIndex === triggerIndex &&
            previous.query === match.query &&
            previous.start === match.start &&
            previous.endOffset === selection.anchor.offset &&
            previous.nodeKey === anchorNode.getKey()
          ) {
            return previous
          }
          setActiveIndex(0)
          return {
            triggerIndex,
            char: match.char,
            query: match.query,
            start: match.start,
            endOffset: selection.anchor.offset,
            nodeKey: anchorNode.getKey(),
          }
        })
      })
    })

    const unregisterKeyDown = editor.registerCommand(
      KEY_DOWN_COMMAND,
      (event: KeyboardEvent) => {
        if (guardComposition(event)) {
          return event.key === 'Enter' || event.key === 'Escape'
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
        }
        return false
      },
      COMMAND_PRIORITY_HIGH,
    )

    const unregisterEnter = editor.registerCommand(
      KEY_ENTER_COMMAND,
      (event: KeyboardEvent | null) => {
        if (!event) return false
        if (guardComposition(event)) {
          event.preventDefault()
          return true
        }
        const openTrigger = activeTriggerRef.current
        if (openTrigger) {
          const chosen = filteredOptionsRef.current[clampedIndexRef.current]
          if (chosen) {
            event.preventDefault()
            selectOptionRef.current(chosen)
            return true
          }
        }
        const mod = event.metaKey || event.ctrlKey
        const shouldSubmit =
          submitShortcutRef.current === 'mod-enter'
            ? mod
            : (!event.shiftKey && !event.altKey) || mod
        if (shouldSubmit) {
          event.preventDefault()
          if (onSubmitRef.current) {
            onSubmitRef.current()
          } else {
            rootRef.current?.closest('form')?.requestSubmit()
          }
          return true
        }
        return false
      },
      COMMAND_PRIORITY_HIGH,
    )

    return () => {
      unregisterEnter()
      unregisterKeyDown()
      unregisterUpdate()
      unregisterHistory()
      unregisterPlainText()
      editor.setRootElement(null)
      editorInstanceRef.current = null
    }
  }, [guardComposition])

  // Keep editable flag synced with disabled / readOnly.
  useEffect(() => {
    editorInstanceRef.current?.setEditable(!disabled && !readOnly)
  }, [disabled, readOnly])

  // Sync external document updates (clear after send, target switch, restore on failure).
  useEffect(() => {
    const editor = editorInstanceRef.current
    if (!editor) return
    if (composerDocumentsEqual(lastEmittedRef.current, value)) return
    lastEmittedRef.current = value
    editor.update(
      () => {
        applyDocumentToRoot(value)
      },
      { tag: 'cw-sync' },
    )
    editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined)
  }, [value])

  const dismissMenu = useCallback(() => {
    setActiveTrigger(null)
  }, [])

  const revealRef = useRef(true)
  const popupContainer =
    menuOpen && typeof document !== 'undefined'
      ? (portal ?? rootRef.current?.ownerDocument.body ?? document.body)
      : null
  const activeOptionId =
    menuOpen && filteredOptions.length > 0 ? `${listboxId}-opt-${clampedIndex}` : undefined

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
    const doc = rootRef.current?.ownerDocument ?? globalThis.document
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

  const handlePaste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (disabled || readOnly || !onPasteFiles) return
    const files = Array.from(event.clipboardData?.files ?? [])
    if (files.length === 0) return
    event.preventDefault()
    onPasteFiles(files)
  }

  const empty = isComposerDocumentEmpty(value)

  return (
    <div ref={wrapperRef} className={css.wrapper} data-cw-inline-editor-wrap="true">
      <div className={css.field}>
        <div
          ref={rootRef}
          id={id}
          role="textbox"
          aria-multiline="true"
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledby}
          aria-describedby={ariaDescribedby}
          aria-invalid={ariaInvalid || undefined}
          aria-readonly={readOnly || undefined}
          aria-disabled={disabled || undefined}
          aria-expanded={menuOpen || undefined}
          aria-controls={menuOpen ? listboxId : undefined}
          aria-activedescendant={activeOptionId}
          contentEditable={!disabled && !readOnly}
          suppressContentEditableWarning
          tabIndex={disabled ? -1 : 0}
          dir="auto"
          data-cw-inline-editor="true"
          data-disabled={disabled || undefined}
          data-readonly={readOnly || undefined}
          className={[css.editor, className].filter(Boolean).join(' ')}
          onPaste={handlePaste}
        />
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
