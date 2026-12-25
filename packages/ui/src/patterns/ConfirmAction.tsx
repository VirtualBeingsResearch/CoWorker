import { useCompositionGuard } from '../hooks/keyboard-composition.js'
import { Button } from '../primitives/index.js'
import { useEffect, useId, useRef, useState } from 'react'
import confirmCss from './ConfirmAction.module.css'

export function ConfirmAction({
  label,
  question,
  action,
  cancelLabel,
  confirmLabel,
  disabled,
  pending = false,
  destructive = false,
}: {
  label: string
  question: string
  action: () => void | Promise<unknown>
  cancelLabel: string
  confirmLabel: string
  disabled?: boolean
  /** Locks both actions and Escape while the request they start is still running. */
  pending?: boolean
  destructive?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [waiting, setWaiting] = useState(false)
  const { guards: guardComposition } = useCompositionGuard()
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  const restoreFocus = useRef(false)
  useEffect(() => {
    if (open) cancel.current?.focus()
    else if (restoreFocus.current) {
      restoreFocus.current = false
      trigger.current?.focus()
    }
  }, [open])
  const busy = pending || waiting
  if (!open)
    return (
      <Button
        type="button"
        ref={trigger}
        className={destructive ? confirmCss.danger : undefined}
        onClick={() => setOpen(true)}
        disabled={disabled || busy}
      >
        {label}
      </Button>
    )
  const dismiss = () => {
    restoreFocus.current = true
    setOpen(false)
  }
  return (
    <div
      className={confirmCss.confirm}
      role="group"
      aria-labelledby={id}
      onKeyDown={(event) => {
        if (
          event.key !== 'Escape' ||
          event.defaultPrevented ||
          busy ||
          guardComposition(event.nativeEvent)
        )
          return
        event.preventDefault()
        event.stopPropagation()
        dismiss()
      }}
    >
      <p id={id}>{question}</p>
      <Button type="button" ref={cancel} onClick={dismiss} disabled={busy}>
        {cancelLabel}
      </Button>
      <Button
        type="button"
        className={destructive ? confirmCss.danger : undefined}
        onClick={() => {
          if (busy) return
          const result = action()
          if (!(result instanceof Promise)) {
            dismiss()
            return
          }
          setWaiting(true)
          const settle = () => {
            setWaiting(false)
            dismiss()
          }
          void result.then(settle, settle)
        }}
        disabled={disabled || busy}
        aria-busy={waiting || undefined}
      >
        {confirmLabel}
      </Button>
    </div>
  )
}
