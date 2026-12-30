import { ac } from '../adminStyles'
/**
 * The settings-page surfaces from the "搭档中枢" design: the optional page
 * intro, the stacked white cards with a header/description/status pill, the
 * fact strip, and the admin-override strip. Pages own state and copy; these
 * components only arrange it, so the same rhythm holds across every group.
 */
import { type ReactNode } from 'react'
import { RotateCcw } from 'lucide-react'
import { SectionCard } from '@coworker/ui/patterns'
import { Chip } from '@coworker/ui/primitives'

import { type TranslateFn, useAdminI18n } from '../../i18n/admin'

export function SettingsPage({
  children,
  className = '',
}: {
  children: ReactNode
  className?: string
}) {
  return <div className={ac(`settings-page${className ? ` ${className}` : ''}`)}>{children}</div>
}

/** The 24px page title block the pricing frame places above its cards. */
export function SettingsIntro({ title, note }: { title: ReactNode; note?: ReactNode }) {
  return (
    <header className={ac('settings-intro')}>
      <h2>{title}</h2>
      {note ? <p>{note}</p> : null}
    </header>
  )
}

export type SettingsBadge = {
  label: ReactNode
  tone?: 'success' | 'warning' | 'danger' | 'accent' | 'neutral'
}

export function SettingsCard({
  title,
  description,
  badge,
  action,
  children,
  className = '',
}: {
  title: ReactNode
  description?: ReactNode
  badge?: SettingsBadge
  action?: ReactNode
  children: ReactNode
  className?: string
}) {
  return (
    <SectionCard
      className={ac(`hub-settings-card${className ? ` ${className}` : ''}`)}
      headerClassName={ac('hub-settings-card-head')}
      headingClassName={ac('hub-settings-card-heading')}
      actionsClassName={ac('hub-settings-card-actions')}
      bodyClassName={ac('hub-settings-card-body')}
      title={title}
      description={description}
      badge={badge ? { label: badge.label, tone: badge.tone || 'neutral' } : undefined}
      badgeShape="pill"
      action={action}
    >
      {children}
    </SectionCard>
  )
}

export function SettingsFacts({ facts }: { facts: Array<{ label: ReactNode; value: ReactNode }> }) {
  return (
    <section className={ac('hub-facts-strip')}>
      {facts.map((fact, index) => (
        <div key={index}>
          <span>{fact.label}</span>
          <b>{fact.value}</b>
        </div>
      ))}
    </section>
  )
}

export type SettingsOverrideItem = {
  path: string
  label: string
  pending: boolean
}

/**
 * "管理端覆盖": the fields whose value currently comes from data/admin_config.json
 * rather than the startup environment. Each chip schedules the field back to
 * inheritance; the header action schedules (or cancels) all of them.
 */
export function SettingsOverrideStrip({
  items,
  onToggle,
  onToggleAll,
}: {
  items: SettingsOverrideItem[]
  onToggle: (path: string) => void
  onToggleAll: () => void
}) {
  const { t } = useAdminI18n()
  const allPending = items.length > 0 && items.every((item) => item.pending)
  return (
    <section className={ac('hub-override-strip')}>
      <header>
        <b>{t('common.admin_overrides_count_fields_no_longer_inherit', { count: items.length })}</b>
        <button type="button" className={ac('hub-override-all')} onClick={onToggleAll}>
          {t(allPending ? 'common.undo_all_restores' : 'common.restore_all_to_inherited')}
        </button>
      </header>
      <div className={ac('hub-override-chips')}>
        {items.map((item) => (
          <Chip
            key={item.path}
            onClick={() => onToggle(item.path)}
            className={ac(item.pending ? 'pending' : undefined)}
            aria-label={`${t(item.pending ? 'common.restore_inherited_on_save' : 'common.restore_inherited')}：${item.label}`}
            title={t(
              item.pending ? 'common.restore_inherited_on_save' : 'common.restore_inherited',
            )}
          >
            <span>{item.label}</span>
            <RotateCcw size={12} aria-hidden="true" />
          </Chip>
        ))}
      </div>
    </section>
  )
}

/** A convenience badge for a card whose fields differ in hot-reload support. */
export function hotReloadBadge(
  paths: string[],
  isHot: (path: string) => boolean,
  group: string,
  t: TranslateFn,
): SettingsBadge {
  const hot = paths.filter((key) => isHot(`${group}.${key}`)).length
  if (paths.length > 0 && hot === paths.length)
    return { label: t('common.applies_without_restart'), tone: 'success' }
  if (hot > 0) return { label: t('common.some_changes_apply_immediately'), tone: 'warning' }
  return { label: t('common.requires_a_safe_restart'), tone: 'neutral' }
}
