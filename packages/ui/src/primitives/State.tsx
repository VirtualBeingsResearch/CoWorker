import type { ReactNode } from 'react'
import css from './State.module.css'

type StateProps = {
  message: ReactNode
  align?: 'start' | 'center'
  className?: string
}

export type EmptyStateProps = StateProps & {
  action?: ReactNode
  /** Announce an empty result that changes in response to user input. */
  announce?: boolean
}

export function EmptyState({
  message,
  action,
  announce,
  align = 'start',
  className,
}: EmptyStateProps) {
  return (
    <div
      data-cw-empty-state
      data-align={align}
      className={[css.state, className].filter(Boolean).join(' ')}
    >
      <div role={announce ? 'status' : undefined}>{message}</div>
      {action}
    </div>
  )
}

export type LoadingStateProps = StateProps

export function LoadingState({ message, align = 'start', className }: LoadingStateProps) {
  return (
    <div
      data-cw-loading-state
      data-align={align}
      className={[css.state, className].filter(Boolean).join(' ')}
      role="status"
    >
      {message}
    </div>
  )
}
