import type { ReactNode } from 'react'
import css from './Settings.module.css'

function classes(base: string | undefined, provided: string | undefined) {
  return [base, provided].filter(Boolean).join(' ')
}

export function PageHeader({
  title,
  titleId,
  level: Heading = 'h1',
  description,
  actions,
  className,
}: {
  title: ReactNode
  titleId?: string
  level?: 'h1' | 'h2' | 'h3'
  description?: ReactNode
  actions?: ReactNode
  className?: string
}) {
  return (
    <header className={classes(css.header, className)} data-cw-page-header>
      <div className={css.headings}>
        <Heading id={titleId}>{title}</Heading>
        {description ? <div className={css.description}>{description}</div> : null}
      </div>
      {actions}
    </header>
  )
}

export function SettingsSection({
  children,
  className,
  as: Surface = 'section',
  'aria-labelledby': labelledBy,
}: {
  children: ReactNode
  className?: string
  as?: 'section' | 'div'
  'aria-labelledby'?: string
}) {
  return (
    <Surface
      className={classes(css.section, className)}
      aria-labelledby={labelledBy}
      data-cw-settings-section
    >
      {children}
    </Surface>
  )
}

export function SettingsRow({
  children,
  label,
  hint,
  className,
  htmlFor,
}: {
  children: ReactNode
  label: ReactNode
  hint?: ReactNode
  className?: string
  htmlFor?: string
}) {
  return (
    <label className={classes(css.row, className)} htmlFor={htmlFor} data-cw-settings-row>
      <span>{label}</span>
      {children}
      {hint ? <small>{hint}</small> : null}
    </label>
  )
}
