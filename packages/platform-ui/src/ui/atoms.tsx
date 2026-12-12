/*
 * The small pieces every page is made of: a button, a mark, an avatar, a
 * dialog, and the six ways a page has of not showing what was asked for.
 *
 * An avatar is a name's first letter on a ground chosen from the account's id.
 * It is the same for everybody in a Space, and there is no way to ask for
 * another one.
 */
import { useEffect, useId, useRef, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { tr } from '../strings.js'
import { hueOf, initialsOf } from '../models.js'
import { PlatformFailure } from '../client/protocol.js'
import { Alert, Close as CloseMark, Move, Retry } from './icons.js'

const GROUNDS = [
  'sky',
  'teal',
  'amber',
  'lime',
  'peach',
  'lavender',
  'cube-blue',
  'cube-green',
  'cube-orange',
  'cube-red',
  'cube-yellow',
  'accent',
] as const

/** A collaborator, as a picture: a letter on a ground, the same for a person and for a partner. */
export function Avatar({ name, id, size = 24 }: { name: string; id: string; size?: number }) {
  const ground = GROUNDS[hueOf(id)] ?? 'sky'
  return (
    <span
      className="pw-avatar"
      style={{
        width: size,
        height: size,
        fontSize: Math.max(11, Math.round(size * 0.46)),
        background: `color-mix(in srgb, var(--cw-alias-${ground}) 34%, var(--cw-alias-panel))`,
      }}
      aria-hidden="true"
    >
      {initialsOf(name)}
    </span>
  )
}

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'default' | 'ghost' | 'danger'
  small?: boolean
}

export function Button({ variant = 'default', small, className, ...rest }: ButtonProps) {
  return (
    <button
      type="button"
      className={`pw-btn pw-btn-${variant}${small ? ' pw-btn-sm' : ''}${className ? ` ${className}` : ''}`}
      {...rest}
    />
  )
}

/** A mark in the place of a button, for the side of a list or a column's head. */
export function Icon(props: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return <button type="button" className="pw-icon" aria-label={props.label} {...props} />
}

/** A status, a kind, a priority: a word in a small rounded ground. */
export function Chip({
  tone = 'neutral',
  children,
  title,
}: {
  tone?: 'neutral' | 'accent' | 'success' | 'warn' | 'danger'
  children: ReactNode
  title?: string
}) {
  return (
    <span className={`pw-chip pw-chip-${tone}`} title={title}>
      {children}
    </span>
  )
}

/** The level of safety what is shown rests on, said in the open: a Space's own lock, or the host it is kept by. */
export function TrustMark({ domain, encrypted }: { domain: string; encrypted?: boolean }) {
  return (
    <span className="pw-trust" title={tr('platform.ui.trust.title')}>
      <span className="pw-trust-mark" aria-hidden="true">
        {encrypted ? '✓' : '◌'}
      </span>
      {encrypted ? tr('platform.ui.trust.encrypted') : tr('platform.ui.trust.host', { domain })}
    </span>
  )
}

export function Spinner({ label }: { label: string }) {
  return <span className="pw-spinner" role="status" aria-label={label} />
}

/** A list's waiting state: the shape of what is coming, and no words that would be wrong if it did not. */
export function Skeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="pw-skeleton" aria-hidden="true">
      {Array.from({ length: rows }, (_, at) => (
        <span key={at} className="pw-skeleton-line" style={{ width: `${88 - at * 17}%` }} />
      ))}
    </div>
  )
}

/** Nothing is here yet. */
export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="pw-empty" role="status">
      <p className="pw-empty-title">{title}</p>
      {children}
    </div>
  )
}

/** What could not be shown, and why — in the one way the page has for each reason. */
export function Failure({ failure, again }: { failure: PlatformFailure; again?: () => void }) {
  if (failure.code === 'response_lost')
    return (
      <p className="pw-error" role="alert">
        {tr('platform.ui.context.unknown')}
      </p>
    )
  if (failure.code === 'unresolved_space' || failure.code === 'choose_account')
    return (
      <Empty
        title={tr(
          failure.code === 'choose_account'
            ? 'platform.ui.context.ambiguous'
            : 'platform.ui.context.unresolved',
        )}
      />
    )
  switch (failure.kind) {
    case 'offline':
      return (
        <div className="pw-state pw-state-warn" role="alert">
          <Alert />
          <span>{tr('platform.ui.state.offline')}</span>
          {again && (
            <Button small variant="ghost" onClick={again}>
              <Retry /> {tr('platform.ui.state.again')}
            </Button>
          )}
        </div>
      )
    case 'auth':
      return (
        <div className="pw-state" role="alert">
          <span>{tr('platform.ui.state.signedOut')}</span>
        </div>
      )
    case 'forbidden':
      return (
        <div className="pw-state" role="alert">
          <span>{tr('platform.ui.state.forbidden')}</span>
        </div>
      )
    case 'missing':
      return (
        <div className="pw-state" role="alert">
          <span>{tr('platform.ui.state.missing')}</span>
        </div>
      )
    case 'moving': {
      const who = typeof failure.details['by'] === 'string' ? String(failure.details['by']) : null
      return (
        <div className="pw-state pw-state-warn" role="status" data-pw-state="moving">
          <Move />
          <span>{tr('platform.ui.state.moving', { who: who ?? '' })}</span>
        </div>
      )
    }
    case 'gone': {
      const to = failure.details['to']
      const host =
        to && typeof to === 'object'
          ? ((to as Record<string, unknown>)['public_url'] ??
            (to as Record<string, unknown>)['domain'])
          : undefined
      return (
        <div className="pw-state pw-state-warn" role="status" data-pw-state="gone">
          <Move />
          <span>{tr('platform.ui.state.gone', { host: host ? String(host) : '' })}</span>
        </div>
      )
    }
    case 'conflict':
      return (
        <div className="pw-state pw-state-warn" role="alert">
          <Alert />
          <span>{tr('platform.ui.state.conflict')}</span>
          {again && (
            <Button small variant="ghost" onClick={again}>
              <Retry /> {tr('platform.ui.state.again')}
            </Button>
          )}
        </div>
      )
    case 'invalid':
      return (
        <div className="pw-state pw-state-warn" role="alert">
          <Alert />
          <span>{failure.message || tr('platform.ui.state.invalid')}</span>
        </div>
      )
    default:
      return (
        <div className="pw-state" role="alert">
          <Alert />
          <span>{failure.message || tr('platform.ui.state.failed')}</span>
          <span className="pw-muted">{failure.code}</span>
          {again && (
            <Button small variant="ghost" onClick={again}>
              <Retry /> {tr('platform.ui.state.again')}
            </Button>
          )}
        </div>
      )
  }
}

/** Says whether a failure is one a page shows in place of its content, and not as an error: the Space is moving, or has left, or this account may not see it. */
export const isAState = (failure: PlatformFailure): boolean =>
  ['moving', 'gone', 'forbidden', 'missing'].includes(failure.kind)

/** A dialog: one thing at a time, in front of everything else. It closes on Escape, and keeps its focus inside. */
export function Dialog({
  title,
  close,
  children,
  wide,
  footer,
}: {
  title: string
  close: () => void
  children: ReactNode
  wide?: boolean
  footer?: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const onClose = useRef(close)
  onClose.current = close
  const label = useId()
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null
    const box = ref.current
    if (!box?.contains(document.activeElement)) box?.focus()
    const kept = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose.current()
      }
      if (event.key !== 'Tab' || !box) return
      const focusable = box.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      )
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (!first || !last) return
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', kept, true)
    return () => {
      document.removeEventListener('keydown', kept, true)
      before?.focus?.()
    }
  }, [])
  return (
    <div
      className="pw-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close()
      }}
    >
      <div
        className={`pw-dialog${wide ? ' pw-dialog-wide' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={label}
        tabIndex={-1}
        ref={ref}
      >
        <header className="pw-dialog-head">
          <h2 id={label}>{title}</h2>
          <Icon label={tr('platform.ui.common.close')} onClick={close} data-autofocus-close>
            <CloseMark />
          </Icon>
        </header>
        <div className="pw-dialog-body">{children}</div>
        {footer && <footer className="pw-dialog-foot">{footer}</footer>}
      </div>
    </div>
  )
}

/** A label and what it names. */
export function Field({
  label,
  hint,
  children,
}: {
  label: string
  hint?: string
  children: (props: { id: string; 'aria-describedby'?: string }) => ReactNode
}) {
  const id = useId()
  const note = useId()
  return (
    <div className="pw-field">
      <label htmlFor={id}>{label}</label>
      {children({ id, ...(hint ? { 'aria-describedby': note } : {}) })}
      {hint && (
        <p className="pw-muted" id={note}>
          {hint}
        </p>
      )}
    </div>
  )
}
