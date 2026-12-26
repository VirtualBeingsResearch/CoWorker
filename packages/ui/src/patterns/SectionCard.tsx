import { useId, type ReactNode } from 'react'
import { Tag, type TagTone } from '../primitives/Status.js'
import { SettingsSection } from './Settings.js'
import css from './SectionCard.module.css'

export type SectionCardProps = {
  title: ReactNode
  description?: ReactNode
  badge?: { label: ReactNode; tone?: TagTone }
  action?: ReactNode
  footer?: ReactNode
  headingLevel?: 'h2' | 'h3'
  className?: string
  headerClassName?: string
  bodyClassName?: string
  children: ReactNode
}

/** A titled settings card built on SettingsSection: heading row with optional
    badge/action, body content, and an optional footer row. */
export function SectionCard({
  title,
  description,
  badge,
  action,
  footer,
  headingLevel = 'h2',
  className,
  headerClassName,
  bodyClassName,
  children,
}: SectionCardProps) {
  const titleId = useId()
  const Heading = headingLevel
  return (
    <SettingsSection
      className={[css.card, className].filter(Boolean).join(' ')}
      aria-labelledby={titleId}
    >
      <header className={[css.header, headerClassName].filter(Boolean).join(' ')}>
        <div className={css.heading}>
          <Heading id={titleId} className={css.title}>
            {title}
            {badge && (
              <Tag tone={badge.tone ?? 'neutral'} className={css.badge}>
                {badge.label}
              </Tag>
            )}
          </Heading>
          {description && <p className={css.description}>{description}</p>}
        </div>
        {action && <div className={css.action}>{action}</div>}
      </header>
      <div className={[css.body, bodyClassName].filter(Boolean).join(' ')}>{children}</div>
      {footer && <footer className={css.footer}>{footer}</footer>}
    </SettingsSection>
  )
}
