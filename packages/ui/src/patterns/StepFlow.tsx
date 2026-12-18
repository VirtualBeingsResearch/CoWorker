import type { ComponentProps, ReactNode } from 'react'

/** An ordered sequence of steps whose layout and state styling belong to the caller. */
export function StepFlow({
  label,
  className,
  children,
}: {
  label?: string
  className?: string
  children: ReactNode
}) {
  return (
    <ol className={className} aria-label={label}>
      {children}
    </ol>
  )
}

/** One step in a StepFlow, optionally with a leading marker. */
export function StepItem({
  marker,
  markerClassName,
  children,
  ...props
}: ComponentProps<'li'> & { marker?: ReactNode; markerClassName?: string }) {
  return (
    <li {...props}>
      {marker !== undefined && (
        <span className={markerClassName} aria-hidden="true">
          {marker}
        </span>
      )}
      {children}
    </li>
  )
}
