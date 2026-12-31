import { roomClass } from './classes.js'
import { ConfirmAction, SettingsRow, SettingsSection } from '../../patterns/index.js'
import { Checkbox } from '../../primitives/index.js'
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

export function useOperation(
  t: RoomTranslate,
  { successFeedback = true }: { successFeedback?: boolean } = {},
) {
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
      const message = localizedOutcome(t, result)
      setFeedback(!successFeedback && message === t('rooms.saved') ? undefined : message)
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

export { Feedback } from '../../patterns/index.js'

export function Confirm({
  label,
  question,
  action,
  t,
  disabled,
  pending = false,
  destructive = false,
}: {
  label: string
  question: string
  action: () => void | Promise<unknown>
  t: RoomTranslate
  disabled?: boolean
  pending?: boolean
  destructive?: boolean
}) {
  return (
    <ConfirmAction
      label={label}
      question={question}
      action={action}
      cancelLabel={t('rooms.cancel')}
      confirmLabel={t('rooms.confirm')}
      disabled={disabled}
      pending={pending}
      destructive={destructive}
    />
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
    <section className={roomClass('cwr-section')} aria-labelledby={id}>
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
      <div className={roomClass('cwr-stack')} style={{ maxBlockSize: '12rem', overflowY: 'auto' }}>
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
    <label className={roomClass('cwr-check')}>
      <Checkbox
        checked={checked}
        onChange={(event) => change(event.currentTarget.checked)}
        disabled={disabled}
      />
      {label}
    </label>
  )
}
