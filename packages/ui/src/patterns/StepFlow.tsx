import type { ComponentProps, ReactNode } from 'react'
import css from './StepFlow.module.css'

export type StepFlowVariant = 'inline' | 'cards'
export type StepStatus = 'pending' | 'current' | 'done' | 'failed'

export type StepFlowProps = {
  label?: string
  variant?: StepFlowVariant
  className?: string
  children?: ReactNode
}

/** An ordered sequence of steps, rendered either as an inline progress strip or as numbered cards. */
export function StepFlow({ label, variant = 'inline', className, children }: StepFlowProps) {
  return (
    <ol
      className={[css.list, css[variant], className].filter(Boolean).join(' ')}
      data-cw-step-flow={variant}
      aria-label={label}
    >
      {children}
    </ol>
  )
}

export type StepItemProps = ComponentProps<'li'> & {
  status?: StepStatus
  marker?: ReactNode
  markerClassName?: string
}

/** One step in a StepFlow, optionally carrying a status and leading marker. */
export function StepItem({
  status,
  marker,
  markerClassName,
  className,
  children,
  ...props
}: StepItemProps) {
  return (
    <li
      {...props}
      className={[css.item, className].filter(Boolean).join(' ')}
      data-cw-step-status={status}
      aria-current={props['aria-current'] ?? (status === 'current' ? 'step' : undefined)}
    >
      {marker !== undefined && (
        <span
          className={[css.marker, markerClassName].filter(Boolean).join(' ')}
          aria-hidden="true"
        >
          {marker}
        </span>
      )}
      {children}
    </li>
  )
}
