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
  action: () => void
  cancelLabel: string
  confirmLabel: string
  disabled?: boolean
  /** Locks both actions and Escape while the request they start is still running. */
  pending?: boolean
  destructive?: boolean
}) {
  const [open, setOpen] = useState(false)
  const { guards: guardComposition } = useCompositionGuard()
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (open) cancel.current?.focus()
  }, [open])
  if (!open)
    return (
      <Button
        type="button"
        ref={trigger}
        className={destructive ? confirmCss.danger : undefined}
        onClick={() => setOpen(true)}
        disabled={disabled || pending}
      >
        {label}
      </Button>
    )
  const dismiss = () => {
    setOpen(false)
    requestAnimationFrame(() => trigger.current?.focus())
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
          pending ||
          guardComposition(event.nativeEvent)
        )
          return
        event.preventDefault()
        event.stopPropagation()
        dismiss()
      }}
    >
      <p id={id}>{question}</p>
      <Button type="button" ref={cancel} onClick={dismiss} disabled={pending}>
        {cancelLabel}
      </Button>
      <Button
        type="button"
        className={destructive ? confirmCss.danger : undefined}
        onClick={() => {
          dismiss()
          action()
        }}
        disabled={disabled || pending}
      >
        {confirmLabel}
      </Button>
    </div>
  )
}
