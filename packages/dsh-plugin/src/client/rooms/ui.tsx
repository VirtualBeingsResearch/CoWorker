import { useCompositionGuard } from '@coworker/ui/keyboard-composition'
import { SettingsRow, SettingsSection } from '@coworker/ui/patterns'
import { Button, Checkbox } from '@coworker/ui/primitives'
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
        className={destructive ? 'cwr-danger' : undefined}
        onClick={() => setOpen(true)}
        disabled={disabled}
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
      className="cwr-confirm"
      role="group"
      aria-labelledby={id}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented || guardComposition(event.nativeEvent))
          return
        event.preventDefault()
        event.stopPropagation()
        dismiss()
      }}
    >
      <p id={id}>{question}</p>
      <Button type="button" ref={cancel} onClick={dismiss}>
        {t('rooms.cancel')}
      </Button>
      <Button
        type="button"
        className={destructive ? 'cwr-danger' : undefined}
        onClick={() => {
          dismiss()
          action()
        }}
        disabled={disabled}
      >
        {t('rooms.confirm')}
      </Button>
    </div>
  )
}

export function RoomSection({
  title,
  children,
  card = false,
}: {
  title: string
  children: ReactNode
  card?: boolean
}) {
  const id = useId()
  const content = (
    <>
      <h3 id={id}>{title}</h3>
      {children}
    </>
  )
  return card ? (
    <SettingsSection aria-labelledby={id}>{content}</SettingsSection>
  ) : (
    <section className="cwr-section" aria-labelledby={id}>
      {content}
    </section>
  )
}

export function Label({ title, children }: { title: string; children: ReactNode }) {
  return <SettingsRow label={title}>{children}</SettingsRow>
}

export function ChoiceChecklist({
  label,
  options,
  selected,
  onChange,
  disabled,
}: {
  label: string
  options: readonly { value: string; label: string }[]
  selected: readonly string[]
  onChange: (next: string[]) => void
  disabled?: boolean
}) {
  return (
    <fieldset disabled={disabled}>
      <legend>{label}</legend>
      <div className="cwr-stack" style={{ maxBlockSize: '12rem', overflowY: 'auto' }}>
        {options.map((option) => (
          <Check
            key={option.value}
            label={option.label}
            checked={selected.includes(option.value)}
            change={(checked) =>
              onChange(
                options
                  .filter(({ value }) =>
                    value === option.value ? checked : selected.includes(value),
                  )
                  .map(({ value }) => value),
              )
            }
          />
        ))}
      </div>
    </fieldset>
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
      <Checkbox
        checked={checked}
        onChange={(event) => change(event.currentTarget.checked)}
        disabled={disabled}
      />
      {label}
    </label>
  )
}
