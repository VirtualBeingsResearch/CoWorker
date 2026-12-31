import { forwardRef, type ComponentPropsWithoutRef, type ReactNode } from 'react'
import css from './Data.module.css'

function classes(base: string | undefined, className?: string) {
  return [base, className].filter(Boolean).join(' ')
}

export function StatGrid({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={classes(css.statGrid, className)}>{children}</div>
}

type MetricCardProps = Pick<ComponentPropsWithoutRef<'div'>, 'title'> & {
  className?: string
  icon?: ReactNode
  label: ReactNode
  value: ReactNode
  note?: ReactNode
} & (
    | (Pick<ComponentPropsWithoutRef<'a'>, 'href' | 'onClick'> & { href: string })
    | { href?: undefined; onClick?: never }
  )

export function MetricCard({
  className,
  icon,
  label,
  value,
  note,
  title,
  href,
  onClick,
}: MetricCardProps) {
  const body = (
    <>
      {icon}
      <span>{label}</span>
      <strong>{value}</strong>
      {note != null && <small>{note}</small>}
    </>
  )
  const cardClass = classes(css.metricCard, className)
  return href !== undefined ? (
    <a className={cardClass} href={href} onClick={onClick} title={title}>
      {body}
    </a>
  ) : (
    <div className={cardClass} title={title}>
      {body}
    </div>
  )
}

export const TimelineFeed = forwardRef<
  HTMLDivElement,
  Omit<ComponentPropsWithoutRef<'div'>, 'role'>
>(function TimelineFeed({ className, ...props }, ref) {
  return (
    <div
      aria-live="polite"
      {...props}
      role="log"
      ref={ref}
      className={classes(css.timelineFeed, className)}
    />
  )
})
