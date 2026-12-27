import { useId, cloneElement, isValidElement, type ReactElement, type ReactNode } from 'react'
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

type ControlledProps = {
  id?: string
  'aria-label'?: string
  'aria-labelledby'?: string
}

/** A labeled field row. The row is a plain div — labels must not nest around
    composite controls such as the switch. The name stays associated by
    `htmlFor`, or by injecting an id and `aria-labelledby` into a single
    control child that has none of its own. */
export function SettingsRow({
  id,
  children,
  label,
  hint,
  className,
  htmlFor,
}: {
  id?: string
  children: ReactNode
  label: ReactNode
  hint?: ReactNode
  className?: string
  htmlFor?: string
}) {
  const generatedId = useId()
  const labelId = `${generatedId}-label`
  let control = children
  if (!htmlFor && isValidElement(children)) {
    const owned = children.props as ControlledProps
    if (!owned.id && !owned['aria-label'] && !owned['aria-labelledby']) {
      control = cloneElement(children as ReactElement<ControlledProps>, {
        id: generatedId,
        'aria-labelledby': labelId,
      })
    } else if (!owned.id) {
      control = cloneElement(children as ReactElement<ControlledProps>, { id: generatedId })
    }
  }
  return (
    <div id={id} className={classes(css.row, className)} data-cw-settings-row>
      <span id={htmlFor || !isValidElement(children) ? undefined : labelId}>{label}</span>
      {control}
      {hint ? <small>{hint}</small> : null}
    </div>
  )
}
