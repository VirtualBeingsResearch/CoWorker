import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { useCompositionGuard } from '../hooks/keyboard-composition.js'
import { useHintPosition } from '../hooks/hintPosition.js'
import { usePortalContainer } from '../hooks/portal.js'
import css from './Hint.module.css'

type PointerHandlers = {
  onPointerEnter: (event: PointerEvent<HTMLElement>) => void
  onPointerLeave: (event: PointerEvent<HTMLElement>) => void
}

type TooltipTrigger = PointerHandlers & {
  ref: (element: HTMLElement | null) => void
  'aria-describedby': string | undefined
  onFocus: (event: FocusEvent<HTMLElement>) => void
  onBlur: () => void
  onClick: () => void
  onPointerDown: (event: PointerEvent<HTMLElement>) => void
}

function useHint() {
  const id = useId()
  const anchor = useRef<HTMLElement | null>(null)
  const { guards: guardComposition } = useCompositionGuard(anchor)
  const panel = useRef<HTMLDivElement>(null)
  const hovered = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [open, setOpen] = useState(false)
  const ref = useCallback((element: HTMLElement | null) => {
    anchor.current = element
  }, [])
  const cancelTimer = useCallback(() => clearTimeout(timer.current), [])
  const close = useCallback(() => {
    cancelTimer()
    hovered.current = false
    setOpen(false)
  }, [cancelTimer])
  const container = usePortalContainer(open ? anchor.current : null)
  const position = useHintPosition(anchor, panel, open && container !== null, close)

  useEffect(() => cancelTimer, [cancelTimer])
  useEffect(() => {
    if (!open) return
    const document = anchor.current?.ownerDocument
    function dismiss(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || guardComposition(event)) return
      event.preventDefault()
      close()
    }
    document?.addEventListener('keydown', dismiss)
    return () => document?.removeEventListener('keydown', dismiss)
  }, [open, close, guardComposition])

  return {
    id,
    anchor,
    panel,
    container,
    position,
    ref,
    open,
    setOpen,
    close,
    hovered,
    timer,
    cancelTimer,
  }
}

export function Tooltip({
  content,
  children,
}: {
  content: ReactNode
  children: (trigger: TooltipTrigger) => ReactNode
}) {
  const hint = useHint()
  const focused = useRef(false)
  const pointerKind = useRef<string>('')
  const { anchor, close, panel } = hint
  // Touch has no hover: without this, tap never opens and the click handler
  // would only ever dismiss. A tap toggles; a tap outside closes.
  useEffect(() => {
    if (!hint.open) return
    const document = anchor.current?.ownerDocument
    function outside(event: globalThis.PointerEvent) {
      const paths = event.composedPath()
      if (anchor.current && paths.includes(anchor.current)) return
      if (panel.current && paths.includes(panel.current)) return
      close()
    }
    document?.addEventListener('pointerdown', outside)
    return () => document?.removeEventListener('pointerdown', outside)
  }, [anchor, close, hint.open, panel])
  const panelHover: PointerHandlers = {
    onPointerEnter: (event) => {
      if (event.pointerType === 'touch') return
      hint.hovered.current = true
      hint.cancelTimer()
    },
    onPointerLeave: (event) => {
      if (event.pointerType === 'touch') return
      hint.hovered.current = false
      hint.cancelTimer()
      if (!focused.current) hint.timer.current = setTimeout(hint.close, 160)
    },
  }
  return (
    <>
      {children({
        ref: hint.ref,
        'aria-describedby': hint.open && hint.container ? hint.id : undefined,
        onFocus: (event) => {
          if (!event.currentTarget.matches(':focus-visible')) return
          focused.current = true
          hint.cancelTimer()
          hint.setOpen(true)
        },
        onBlur: () => {
          focused.current = false
          if (!hint.hovered.current) hint.close()
        },
        onClick: () => {
          if (pointerKind.current === 'touch') {
            hint.cancelTimer()
            if (hint.open) hint.close()
            else hint.setOpen(true)
            return
          }
          hint.close()
        },
        onPointerDown: (event) => {
          pointerKind.current = event.pointerType
        },
        onPointerEnter: (event) => {
          panelHover.onPointerEnter(event)
          if (event.pointerType !== 'touch') {
            hint.timer.current = setTimeout(() => hint.setOpen(true), 350)
          }
        },
        onPointerLeave: panelHover.onPointerLeave,
      })}
      {hint.open &&
        hint.container &&
        createPortal(
          <div
            {...panelHover}
            ref={hint.panel}
            id={hint.id}
            role="tooltip"
            className={css.tooltip}
            style={hint.position ?? { visibility: 'hidden' }}
          >
            {content}
          </div>,
          hint.container,
        )}
    </>
  )
}

type HoverCardTrigger = PointerHandlers & {
  ref: (element: HTMLElement | null) => void
  onClick: () => void
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void
  'aria-expanded': boolean
  'aria-controls': string | undefined
  'aria-describedby': string | undefined
}

/** A preview of supplemental information. Put interactive content in a dialog instead. */
export function HoverCard({
  content,
  children,
}: {
  content: ReactNode
  children: (trigger: HoverCardTrigger) => ReactNode
}) {
  const hint = useHint()
  const pinned = useRef(false)
  const { anchor, close, open, panel } = hint
  useEffect(() => {
    if (!open) {
      pinned.current = false
      return
    }
    const document = anchor.current?.ownerDocument
    function outside(event: globalThis.PointerEvent) {
      const paths = event.composedPath()
      if (anchor.current && paths.includes(anchor.current)) return
      if (panel.current && paths.includes(panel.current)) return
      close()
    }
    document?.addEventListener('pointerdown', outside)
    return () => document?.removeEventListener('pointerdown', outside)
  }, [anchor, close, open, panel])

  function enter(event: PointerEvent<HTMLElement>, fromPanel = false) {
    if (event.pointerType !== 'mouse') return
    hint.cancelTimer()
    if (!fromPanel && !open) hint.timer.current = setTimeout(() => hint.setOpen(true), 350)
  }
  function leave(event: PointerEvent<HTMLElement>) {
    if (event.pointerType !== 'mouse' || pinned.current) return
    hint.cancelTimer()
    hint.timer.current = setTimeout(close, 160)
  }
  return (
    <>
      {children({
        ref: hint.ref,
        'aria-expanded': open,
        'aria-controls': open && hint.container ? hint.id : undefined,
        'aria-describedby': open && hint.container ? hint.id : undefined,
        onClick: () => {
          hint.cancelTimer()
          if (open && pinned.current) {
            pinned.current = false
            close()
          } else {
            pinned.current = true
            hint.setOpen(true)
          }
        },
        onKeyDown: (event) => {
          if (event.key === 'Tab') close()
        },
        onPointerEnter: enter,
        onPointerLeave: leave,
      })}
      {open &&
        hint.container &&
        createPortal(
          <div
            ref={hint.panel}
            id={hint.id}
            className={css.card}
            style={hint.position ?? { visibility: 'hidden' }}
            onPointerEnter={(event) => enter(event, true)}
            onPointerLeave={leave}
          >
            {content}
          </div>,
          hint.container,
        )}
    </>
  )
}
