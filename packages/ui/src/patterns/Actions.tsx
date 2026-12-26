import {
  useId,
  useRef,
  useState,
  type ComponentPropsWithRef,
  type MouseEventHandler,
  type ReactNode,
} from 'react'
import { Button, Input, Modal } from '../primitives/index.js'
import { useCompositionGuard } from '../hooks/keyboard-composition.js'
import { SettingsSection } from './Settings.js'
import css from './Actions.module.css'

export function CopyableField({
  label,
  value,
  copyLabel,
  onCopy,
}: {
  label: ReactNode
  value: string
  copyLabel: ReactNode
  onCopy: (value: string) => void
}) {
  return (
    <div className={css.copyable}>
      <label>
        <span>{label}</span>
        <Input
          readOnly
          value={value}
          dir="auto"
          onFocus={(event) => event.currentTarget.select()}
        />
      </label>
      <Button size="sm" disabled={!value} onClick={() => onCopy(value)}>
        {copyLabel}
      </Button>
    </div>
  )
}

export type ConfirmDialogInput = {
  /** The exact non-empty value the user must type before confirming unlocks. */
  expected: string
  label: ReactNode
  placeholder?: string
}

export type ConfirmDialogProps = {
  title: ReactNode
  description?: ReactNode
  children?: ReactNode
  confirmLabel: ReactNode
  cancelLabel: ReactNode
  /** Paints the confirm action; defaults to `danger`. */
  tone?: 'danger' | 'primary'
  onConfirm: MouseEventHandler<HTMLButtonElement>
  onDismiss: () => void
  busy?: boolean
  confirmDisabled?: boolean
  /** Requires typing `expected` before the confirm action unlocks. */
  confirmInput?: ConfirmDialogInput
  /** Rendered inline with role="alert" while present. */
  error?: ReactNode
  className?: string
}

/** The high-risk confirmation contract: focus starts on the cancel action,
    busy locks every escape path, and typed confirmation gates the button. */
export function ConfirmDialog({
  title,
  description,
  children,
  confirmLabel,
  cancelLabel,
  tone = 'danger',
  onConfirm,
  onDismiss,
  busy,
  confirmDisabled,
  confirmInput,
  error,
  className,
}: ConfirmDialogProps) {
  const id = useId()
  const descriptionId = useId()
  const errorId = useId()
  const inputId = useId()
  const cancel = useRef<HTMLButtonElement>(null)
  const confirmButton = useRef<HTMLButtonElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const { guards: guardComposition } = useCompositionGuard(input)
  const [typed, setTyped] = useState('')
  const matched = !confirmInput || (typed.length > 0 && typed === confirmInput.expected)
  const locked = Boolean(busy)
  const disabled = locked || Boolean(confirmDisabled) || !matched
  function dismiss() {
    if (!locked) onDismiss()
  }
  return (
    <Modal
      aria-labelledby={id}
      aria-describedby={
        [error ? errorId : '', description ? descriptionId : ''].filter(Boolean).join(' ') ||
        undefined
      }
      aria-busy={busy}
      onDismiss={dismiss}
      initialFocus={cancel}
      dismissible={!locked}
      className={className}
    >
      <h2 id={id} className={css.title}>
        {title}
      </h2>
      {description && (
        <p id={descriptionId} className={css.description}>
          {description}
        </p>
      )}
      {children}
      {confirmInput && (
        <div className={css.field}>
          <label htmlFor={inputId}>{confirmInput.label}</label>
          <Input
            ref={input}
            id={inputId}
            type="text"
            disabled={busy}
            placeholder={confirmInput.placeholder}
            value={typed}
            autoComplete="off"
            onChange={(event) => setTyped(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (guardComposition(event.nativeEvent)) return
              if (event.key !== 'Enter') return
              event.preventDefault()
              // The disabled button swallows the activation, so gating stays exact.
              confirmButton.current?.click()
            }}
          />
        </div>
      )}
      {error && (
        <p id={errorId} className={css.error} role="alert">
          {error}
        </p>
      )}
      <div className={css.footer}>
        <Button ref={cancel} disabled={busy} onClick={dismiss}>
          {cancelLabel}
        </Button>
        <Button
          ref={confirmButton}
          variant={tone === 'primary' ? 'primary' : 'danger'}
          disabled={disabled}
          onClick={onConfirm}
        >
          {confirmLabel}
        </Button>
      </div>
    </Modal>
  )
}

export function DangerZone({
  title,
  description,
  children,
}: {
  title: ReactNode
  description?: ReactNode
  children: ReactNode
}) {
  const id = useId()
  return (
    <SettingsSection className={css.danger} aria-labelledby={id}>
      <h3 id={id} className={css.title}>
        {title}
      </h3>
      {description && <p>{description}</p>}
      <div className={css.actions}>{children}</div>
    </SettingsSection>
  )
}

type ActionProps = ComponentPropsWithRef<typeof Button>

export function StickyActionBar({
  save,
  cancel,
  status,
  sticky = true,
  className,
}: {
  save: ActionProps
  cancel?: ActionProps
  status?: ReactNode
  sticky?: boolean
  className?: string
}) {
  return (
    <div
      className={className ? `${css.bar} ${className}` : css.bar}
      data-sticky={sticky || undefined}
    >
      {status && <span role="status">{status}</span>}
      <div className={css.footer}>
        {cancel && <Button variant="ghost" {...cancel} />}
        <Button variant="primary" {...save} />
      </div>
    </div>
  )
}
