import type { ComponentPropsWithoutRef, ReactNode } from 'react'
import { Retry } from '../icons/index.js'
import { Chip } from '../primitives/Chip.js'
import type { TagTone } from '../primitives/Status.js'
import { SectionCard } from './SectionCard.js'
import css from './SettingsPage.module.css'

export interface SettingsPageProps extends ComponentPropsWithoutRef<'div'> {
  children: ReactNode
  /** Expands max inline size for wide console workspaces. */
  wide?: boolean
  className?: string
}

/** Centered vertical stack for settings pages and declarative plugin forms. */
export function SettingsPage({ children, wide = false, className, ...props }: SettingsPageProps) {
  return (
    <div
      {...props}
      className={[css.page, wide && css.wide, className].filter(Boolean).join(' ')}
      data-cw-settings-page=""
    >
      {children}
    </div>
  )
}

export interface SettingsCardBadge {
  label: ReactNode
  tone?: TagTone
}

export interface SettingsCardProps {
  title: ReactNode
  description?: ReactNode
  badge?: SettingsCardBadge
  action?: ReactNode
  footer?: ReactNode
  headingLevel?: 'h2' | 'h3'
  className?: string
  children: ReactNode
}

/** Elevated settings card built on `SectionCard` with consistent header/body rhythm. */
export function SettingsCard({
  title,
  description,
  badge,
  action,
  footer,
  headingLevel = 'h2',
  className,
  children,
}: SettingsCardProps) {
  return (
    <SectionCard
      className={[css.card, className].filter(Boolean).join(' ')}
      headerClassName={css.cardHead}
      headingClassName={css.cardHeading}
      actionsClassName={css.cardActions}
      bodyClassName={css.cardBody}
      title={title}
      description={description}
      badge={badge ? { label: badge.label, tone: badge.tone ?? 'neutral' } : undefined}
      badgeShape="pill"
      action={action}
      footer={footer}
      headingLevel={headingLevel}
    >
      {children}
    </SectionCard>
  )
}

export interface SettingsOverrideItem {
  path: string
  label: string
  pending: boolean
}

export interface SettingsOverrideStripProps {
  items: readonly SettingsOverrideItem[]
  title: ReactNode
  restoreAllLabel: string
  undoAllLabel: string
  restoreItemLabel: (label: string) => string
  pendingItemLabel: (label: string) => string
  onToggle: (path: string) => void
  onToggleAll: () => void
  className?: string
}

/** Shows fields currently overriding inherited environment values and schedules restoration. */
export function SettingsOverrideStrip({
  items,
  title,
  restoreAllLabel,
  undoAllLabel,
  restoreItemLabel,
  pendingItemLabel,
  onToggle,
  onToggleAll,
  className,
}: SettingsOverrideStripProps) {
  if (items.length === 0) return null
  const allPending = items.every((item) => item.pending)
  return (
    <section
      className={[css.overrideStrip, className].filter(Boolean).join(' ')}
      data-cw-settings-overrides=""
    >
      <header className={css.overrideHeader}>
        <b className={css.overrideTitle}>{title}</b>
        <button type="button" className={css.overrideAll} onClick={onToggleAll}>
          {allPending ? undoAllLabel : restoreAllLabel}
        </button>
      </header>
      <div className={css.overrideChips}>
        {items.map((item) => (
          <Chip
            key={item.path}
            tone={item.pending ? 'warning' : 'neutral'}
            onClick={() => onToggle(item.path)}
            className={item.pending ? css.overridePending : undefined}
            aria-label={item.pending ? pendingItemLabel(item.label) : restoreItemLabel(item.label)}
            title={item.pending ? pendingItemLabel(item.label) : restoreItemLabel(item.label)}
            actionIcon={<Retry size={12} className={css.overrideIcon} />}
          >
            {item.label}
          </Chip>
        ))}
      </div>
    </section>
  )
}
