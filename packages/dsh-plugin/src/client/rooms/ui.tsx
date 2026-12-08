import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { localizedOutcome, type RoomOutcome, type RoomTranslate } from './types.js'

export function useRoomScope() {
  const owner = useRef<AbortController | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    owner.current = controller
    return () => {
      owner.current = null
      controller.abort()
    }
  }, [])
  return owner
}

export function useOperation(t: RoomTranslate) {
  const owner = useRoomScope()
  const running = useRef(false)
  const [pending, setPending] = useState(false)
  const [feedback, setFeedback] = useState<string>()
  async function run(
    action: (signal: AbortSignal) => Promise<RoomOutcome>,
  ): Promise<RoomOutcome | undefined> {
    const signal = owner.current?.signal
    if (!signal || running.current) return
    running.current = true
    setPending(true)
    setFeedback(undefined)
    try {
      const result = await action(signal)
      if (signal.aborted) return
      setFeedback(localizedOutcome(t, result))
      return result
    } catch (error) {
      if (signal.aborted) return
      const code =
        error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
          ? error.code
          : undefined
      setFeedback(localizedOutcome(t, { status: 'rejected', error_code: code }))
    } finally {
      running.current = false
      if (!signal.aborted) setPending(false)
    }
  }
  return { run, pending, feedback }
}

export function Feedback({ text }: { text?: string }) {
  return (
    <p className="cwr-feedback" role="status">
      {text}
    </p>
  )
}

export function Confirm({
  label,
  question,
  action,
  t,
  disabled,
  destructive = false,
}: {
  label: string
  question: string
  action: () => void
  t: RoomTranslate
  disabled?: boolean
  destructive?: boolean
}) {
  const [open, setOpen] = useState(false)
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (open) cancel.current?.focus()
  }, [open])
  if (!open)
    return (
      <button
        type="button"
        ref={trigger}
        className={destructive ? 'cwim-button cwr-danger' : 'cwim-button'}
        onClick={() => setOpen(true)}
        disabled={disabled}
      >
        {label}
      </button>
    )
  const dismiss = () => {
    setOpen(false)
    requestAnimationFrame(() => trigger.current?.focus())
  }
  return (
    <div
      className="cwr-confirm"
      role="group"
      aria-labelledby={id}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return
        event.stopPropagation()
        dismiss()
      }}
    >
      <p id={id}>{question}</p>
      <button type="button" ref={cancel} className="cwim-button" onClick={dismiss}>
        {t('rooms.cancel')}
      </button>
      <button
        type="button"
        className={destructive ? 'cwim-button cwr-danger' : 'cwim-button'}
        onClick={() => {
          dismiss()
          action()
        }}
        disabled={disabled}
      >
        {t('rooms.confirm')}
      </button>
    </div>
  )
}

export function RoomSection({ title, children }: { title: string; children: ReactNode }) {
  const id = useId()
  return (
    <section className="cwr-section" aria-labelledby={id}>
      <h3 id={id}>{title}</h3>
      {children}
    </section>
  )
}

export function Label({ title, children }: { title: string; children: ReactNode }) {
  return (
    <label className="cwim-field cwr-field">
      {title}
      {children}
    </label>
  )
}

export function Check({
  label,
  checked,
  change,
  disabled,
}: {
  label: string
  checked: boolean
  change: (value: boolean) => void
  disabled?: boolean
}) {
  return (
    <label className="cwr-check">
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => change(event.currentTarget.checked)}
        disabled={disabled}
      />
      {label}
    </label>
  )
}
