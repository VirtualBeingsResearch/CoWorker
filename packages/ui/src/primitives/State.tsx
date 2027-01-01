import type { ReactNode } from 'react'
import css from './State.module.css'

type StateProps = {
  message: ReactNode
  align?: 'start' | 'center'
  className?: string
}

export type EmptyStateProps = StateProps & {
  action?: ReactNode
  /** Icon or illustration shown above the message in a framed badge. */
  icon?: ReactNode
  /** Secondary hint line or extra guidance rendered below the action. */
  hint?: ReactNode
  /** Renders a bordered, filled card surface around the empty state. */
  bordered?: boolean
  /** Announce an empty result that changes in response to user input. */
  announce?: boolean
}

export function EmptyState({
  message,
  action,
  icon,
  hint,
  bordered = false,
  announce,
  align = 'start',
  className,
}: EmptyStateProps) {
  return (
    <div
      data-cw-empty-state=""
      data-align={align}
      data-bordered={bordered || undefined}
      className={[css.state, bordered && css.bordered, className].filter(Boolean).join(' ')}
    >
      {icon && <span className={css.icon}>{icon}</span>}
      <div className={css.copy} role={announce ? 'status' : undefined}>
        {message}
      </div>
      {action && <div className={css.action}>{action}</div>}
      {hint && <div className={css.hint}>{hint}</div>}
    </div>
  )
}

export type LoadingStateProps = StateProps

export function LoadingState({ message, align = 'start', className }: LoadingStateProps) {
  return (
    <div
      data-cw-loading-state=""
      data-align={align}
      className={[css.state, className].filter(Boolean).join(' ')}
      role="status"
    >
      {message}
    </div>
  )
}
