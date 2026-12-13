import {
  useId,
  useRef,
  type ComponentPropsWithRef,
  type MouseEventHandler,
  type ReactNode,
} from 'react'
import { Button, Input, Modal } from '../primitives/index.js'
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

export function ConfirmDialog({
  title,
  children,
  confirmLabel,
  cancelLabel,
  onConfirm,
  onDismiss,
  busy,
  confirmDisabled,
  className,
}: {
  title: ReactNode
  children?: ReactNode
  confirmLabel: ReactNode
  cancelLabel: ReactNode
  onConfirm: MouseEventHandler<HTMLButtonElement>
  onDismiss: () => void
  busy?: boolean
  confirmDisabled?: boolean
  className?: string
}) {
  const id = useId()
  const cancel = useRef<HTMLButtonElement>(null)
  function dismiss() {
    if (!busy) onDismiss()
  }
  return (
    <Modal
      aria-labelledby={id}
      aria-busy={busy}
      onDismiss={dismiss}
      initialFocus={cancel}
      className={className}
    >
      <h2 id={id} className={css.title}>
        {title}
      </h2>
      {children}
      <div className={css.footer}>
        <Button ref={cancel} disabled={busy} onClick={dismiss}>
          {cancelLabel}
        </Button>
        <Button variant="danger" disabled={busy || confirmDisabled} onClick={onConfirm}>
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
