import css from './Skeleton.module.css'

export interface SkeletonProps {
  rows?: number
  className?: string
}

/** A list's waiting shape. Purely decorative; say what is loading beside it. */
export function Skeleton({ rows = 3, className }: SkeletonProps) {
  return (
    <div
      className={[css.skeleton, className].filter(Boolean).join(' ')}
      data-cw-skeleton
      aria-hidden="true"
    >
      {Array.from({ length: Math.max(0, rows) }, (_, at) => (
        <span key={at} className={css.line} style={{ width: `${Math.max(24, 88 - at * 17)}%` }} />
      ))}
    </div>
  )
}
