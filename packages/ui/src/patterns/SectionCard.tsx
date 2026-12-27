import { useId, type ReactNode } from 'react'
import { Tag, type TagTone } from '../primitives/Status.js'
import { SettingsSection } from './Settings.js'
import css from './SectionCard.module.css'

export type SectionCardProps = {
  title: ReactNode
  description?: ReactNode
  badge?: { label: ReactNode; tone?: TagTone }
  badgeShape?: 'tag' | 'pill'
  action?: ReactNode
  footer?: ReactNode
  headingLevel?: 'h2' | 'h3'
  className?: string
  headerClassName?: string
  headingClassName?: string
  actionsClassName?: string
  bodyClassName?: string
  children: ReactNode
}

/** A titled settings card built on SettingsSection: heading row with optional
    badge/action, body content, and an optional footer row. */
export function SectionCard({
  title,
  description,
  badge,
  badgeShape = 'tag',
  action,
  footer,
  headingLevel = 'h2',
  className,
  headerClassName,
  headingClassName,
  actionsClassName,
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
        <div className={[css.heading, headingClassName].filter(Boolean).join(' ')}>
          <Heading id={titleId} className={css.title}>
            {title}
          </Heading>
          {description && <p className={css.description}>{description}</p>}
        </div>
        {badge && (
          <Tag shape={badgeShape} tone={badge.tone ?? 'neutral'} className={css.badge}>
            {badge.label}
          </Tag>
        )}
        {action && (
          <div className={[css.action, actionsClassName].filter(Boolean).join(' ')}>{action}</div>
        )}
      </header>
      <div className={[css.body, bodyClassName].filter(Boolean).join(' ')}>{children}</div>
      {footer && <footer className={css.footer}>{footer}</footer>}
    </SettingsSection>
  )
}
