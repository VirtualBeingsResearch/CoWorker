import { pwClass } from '../classes.js'
import { useId, type ReactNode } from 'react'
import { Button, EmptyState, IconButton, Modal } from '../../primitives/index.js'
import { Alert, Close, Move, Retry } from '../../icons/index.js'
import { useTr } from '../../i18n.js'
import type { PlatformFailure } from '../failure.js'

export const isAState = (failure: PlatformFailure): boolean =>
  ['moving', 'gone', 'forbidden', 'missing'].includes(failure.kind)

/** What could not be shown, and why — in the one way the page has for each reason. */
export function Failure({ failure, again }: { failure: PlatformFailure; again?: () => void }) {
  const tr = useTr()
  if (failure.code === 'response_lost')
    return (
      <p className={pwClass('pw-error')} role="alert">
        {tr('platform.ui.context.unknown')}
      </p>
    )
  if (failure.code === 'unresolved_space' || failure.code === 'choose_account')
    return (
      <EmptyState
        message={tr(
          failure.code === 'choose_account'
            ? 'platform.ui.context.ambiguous'
            : 'platform.ui.context.unresolved',
        )}
      />
    )
  switch (failure.kind) {
    case 'offline':
      return (
        <div className={pwClass('pw-state pw-state-warn')} role="alert">
          <Alert />
          <span>{tr('platform.ui.state.offline')}</span>
          {again && (
            <Button size="sm" variant="ghost" onClick={again}>
              <Retry /> {tr('platform.ui.state.again')}
            </Button>
          )}
        </div>
      )
    case 'auth':
      return (
        <div className={pwClass('pw-state')} role="alert">
          <span>{tr('platform.ui.state.signedOut')}</span>
        </div>
      )
    case 'forbidden':
      return (
        <div className={pwClass('pw-state')} role="alert">
          <span>{tr('platform.ui.state.forbidden')}</span>
        </div>
      )
    case 'missing':
      return (
        <div className={pwClass('pw-state')} role="alert">
          <span>{tr('platform.ui.state.missing')}</span>
        </div>
      )
    case 'moving': {
      const who = typeof failure.details['by'] === 'string' ? String(failure.details['by']) : null
      return (
        <div className={pwClass('pw-state pw-state-warn')} role="status" data-pw-state="moving">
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
        <div className={pwClass('pw-state pw-state-warn')} role="status" data-pw-state="gone">
          <Move />
          <span>{tr('platform.ui.state.gone', { host: host ? String(host) : '' })}</span>
        </div>
      )
    }
    case 'conflict':
      return (
        <div className={pwClass('pw-state pw-state-warn')} role="alert">
          <Alert />
          <span>{tr('platform.ui.state.conflict')}</span>
          {again && (
            <Button size="sm" variant="ghost" onClick={again}>
              <Retry /> {tr('platform.ui.state.again')}
            </Button>
          )}
        </div>
      )
    case 'invalid':
      return (
        <div className={pwClass('pw-state pw-state-warn')} role="alert">
          <Alert />
          <span>{failure.message || tr('platform.ui.state.invalid')}</span>
        </div>
      )
    default:
      return (
        <div className={pwClass('pw-state')} role="alert">
          <Alert />
          <span>{failure.message || tr('platform.ui.state.failed')}</span>
          <span className={pwClass('pw-muted')}>{failure.code}</span>
          {again && (
            <Button size="sm" variant="ghost" onClick={again}>
              <Retry /> {tr('platform.ui.state.again')}
            </Button>
          )}
        </div>
      )
  }
}

/** The level of safety what is shown rests on, said in the open. */
export function TrustMark({ domain, encrypted }: { domain: string; encrypted?: boolean }) {
  const tr = useTr()
  return (
    <span className={pwClass('pw-trust')} data-cw-trust title={tr('platform.ui.trust.title')}>
      <span className={pwClass('pw-trust-mark')} data-cw-trust-mark aria-hidden="true">
        {encrypted ? '✓' : '◌'}
      </span>
      {encrypted ? tr('platform.ui.trust.encrypted') : tr('platform.ui.trust.host', { domain })}
    </span>
  )
}

/** A platform dialog composed from the shared native modal. */
export function PlatformDialog({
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
  const tr = useTr()
  const label = useId()
  return (
    <Modal
      aria-labelledby={label}
      aria-modal="true"
      role="dialog"
      onDismiss={close}
      dismissOnBackdrop
      className={pwClass(wide ? 'pw-dialog pw-dialog-wide' : 'pw-dialog')}
    >
      <header className={pwClass('pw-dialog-head')}>
        <h2 id={label}>{title}</h2>
        <IconButton
          aria-label={tr('platform.ui.common.close')}
          onClick={close}
          data-autofocus-close
        >
          <Close />
        </IconButton>
      </header>
      <div className={pwClass('pw-dialog-body')}>{children}</div>
      {footer ? <footer className={pwClass('pw-dialog-foot')}>{footer}</footer> : null}
    </Modal>
  )
}
