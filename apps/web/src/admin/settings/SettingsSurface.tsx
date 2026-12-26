/**
 * The settings-page surfaces from the "搭档中枢" design: the optional page
 * intro, the stacked white cards with a header/description/status pill, the
 * fact strip, and the admin-override strip. Pages own state and copy; these
 * components only arrange it, so the same rhythm holds across every group.
 */
import { useId, type ReactNode } from 'react'
import { RotateCcw } from 'lucide-react'
import { Chip } from '@coworker/ui/primitives'

import { t } from '../../i18n/admin'

export function SettingsPage({
  children,
  className = '',
}: {
  children: ReactNode
  className?: string
}) {
  return <div className={`settings-page${className ? ` ${className}` : ''}`}>{children}</div>
}

/** The 24px page title block the pricing frame places above its cards. */
export function SettingsIntro({ title, note }: { title: ReactNode; note?: ReactNode }) {
  return (
    <header className="settings-intro">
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
  const titleId = useId()
  return (
    <section
      className={`hub-settings-card${className ? ` ${className}` : ''}`}
      aria-labelledby={titleId}
    >
      <header className="hub-settings-card-head">
        <div className="hub-settings-card-heading">
          <h2 id={titleId}>{title}</h2>
          {description ? <p>{description}</p> : null}
        </div>
        {badge ? (
          <span className="hub-pill" data-tone={badge.tone || 'neutral'}>
            {badge.label}
          </span>
        ) : null}
        {action ? <div className="hub-settings-card-actions">{action}</div> : null}
      </header>
      <div className="hub-settings-card-body">{children}</div>
    </section>
  )
}

export function SettingsFacts({ facts }: { facts: Array<{ label: ReactNode; value: ReactNode }> }) {
  return (
    <section className="hub-facts-strip">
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
  const allPending = items.length > 0 && items.every((item) => item.pending)
  return (
    <section className="hub-override-strip">
      <header>
        <b>
          {t('管理端覆盖（{{count}} 项已脱离环境变量继承，可随时恢复）', { count: items.length })}
        </b>
        <button type="button" className="hub-override-all" onClick={onToggleAll}>
          {t(allPending ? '撤销全部恢复' : '全部恢复继承')}
        </button>
      </header>
      <div className="hub-override-chips">
        {items.map((item) => (
          <Chip
            key={item.path}
            onClick={() => onToggle(item.path)}
            className={item.pending ? 'pending' : undefined}
            aria-label={`${t(item.pending ? '保存后恢复继承' : '恢复继承')}：${item.label}`}
            title={t(item.pending ? '保存后恢复继承' : '恢复继承')}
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
): SettingsBadge {
  const hot = paths.filter((key) => isHot(`${group}.${key}`)).length
  if (paths.length > 0 && hot === paths.length) return { label: t('热更新生效'), tone: 'success' }
  if (hot > 0) return { label: t('部分修改立即生效'), tone: 'warning' }
  return { label: t('修改后需安全重启'), tone: 'neutral' }
}
