import { ac } from './adminStyles'
/**
 * Shared main-line / sprite subject switcher used by Identity, Runtime, and
 * MemoryCenter. Syncs the chosen sprite id with the URL `subject` parameter
 * so switching sections or reloading keeps the same subject in view.
 */
import { useMemo } from 'react'
import { Sparkles } from 'lucide-react'
import { Select, type SelectEntry } from '@coworker/ui/primitives'
import { api, useLoad, useUrlParam } from './primitives'
import { SPRITE_ID_PATTERN, sortSprites, type SpriteListItem } from './sprites'
import { useAdminI18n } from '../i18n/admin'
import { NoticeBanner } from '@coworker/ui/patterns'

/** Appends `?sprite=<id>` (or `&sprite=<id>`) to an admin API path when scoped to a sprite. */
export function withSpriteQuery(pathname: string, spriteId?: string | null): string {
  const id = (spriteId || '').trim()
  if (!id) return pathname
  const sep = pathname.includes('?') ? '&' : '?'
  return `${pathname}${sep}sprite=${encodeURIComponent(id)}`
}

export type AdminSubjectState = {
  /** Empty string for the main line, otherwise the selected sprite's id. */
  subjectId: string
  setSubjectId: (next: string) => void
  sprites: SpriteListItem[]
  selectedSprite: SpriteListItem | null
  archived: boolean
  unavailable: boolean
  /** Display name of the active subject (sprite name or host name). */
  subjectName: string
  options: SelectEntry[]
}

export function useAdminSubject(hostName: string): AdminSubjectState {
  const { t } = useAdminI18n()
  const [urlSubject, setUrlSubject] = useUrlParam('subject', SPRITE_ID_PATTERN)
  const spritesLoad = useLoad(
    () => api<{ sprites: SpriteListItem[] }>('/api/admin/sprites').catch(() => ({ sprites: [] })),
    [],
  )
  const sprites = useMemo(
    () => sortSprites(spritesLoad.data?.sprites || []),
    [spritesLoad.data?.sprites],
  )
  const selectedSprite = useMemo(
    () => (urlSubject ? (sprites.find((item) => item.manifest.id === urlSubject) ?? null) : null),
    [sprites, urlSubject],
  )
  // A missing sprite is not permission to fall back to the host's records.
  const subjectId = urlSubject
  const unavailable = Boolean(urlSubject && !spritesLoad.loading && !selectedSprite)
  const options = useMemo<SelectEntry[]>(() => {
    const entries: SelectEntry[] = [
      {
        value: '',
        label: hostName ? t('common.main_line_name', { name: hostName }) : t('common.primary'),
      },
    ]
    if (sprites.length > 0) {
      entries.push({
        label: t('common.sprite'),
        options: sprites.map((item) => ({
          value: item.manifest.id,
          label:
            item.manifest.status === 'archived'
              ? t('common.name_archived', { name: item.manifest.name })
              : item.manifest.name,
        })),
      })
    }
    if (urlSubject && !selectedSprite)
      entries.push({ value: urlSubject, label: urlSubject, disabled: true })
    return entries
  }, [hostName, sprites, urlSubject, selectedSprite, t])
  return {
    subjectId,
    setSubjectId: setUrlSubject,
    sprites,
    selectedSprite,
    archived: selectedSprite?.manifest.status === 'archived',
    unavailable,
    subjectName: selectedSprite?.manifest.name || hostName,
    options,
  }
}

export function SubjectBar({
  subject,
  onChange,
  extraLinks,
}: {
  subject: AdminSubjectState
  /** Optional custom change handler (e.g. unsaved-changes confirmation). */
  onChange?: (next: string) => void
  extraLinks?: Array<{ href: string; label: string }>
}) {
  const { t } = useAdminI18n()
  const handleChange = onChange ?? subject.setSubjectId
  return (
    <>
      <div className={ac('subject-bar')}>
        <div className={ac('subject-picker')}>
          <span>{t('shell.subject')}</span>
          <Select
            aria-label={t('shell.choose_subject')}
            value={subject.subjectId}
            onChange={handleChange}
            options={subject.options}
          />
        </div>
        <div className={ac('row-actions')}>
          {subject.subjectId &&
            !subject.unavailable &&
            extraLinks?.map((link) => (
              <a key={link.href} className={ac('ghost mini')} href={link.href}>
                {t(link.label)}
              </a>
            ))}
          {subject.subjectId && !subject.unavailable && (
            <a
              className={ac('ghost mini')}
              href={`/admin/sprites?sprite=${encodeURIComponent(subject.subjectId)}`}
            >
              <Sparkles size={13} />
              {t('shell.open_sprite_page')}
            </a>
          )}
        </div>
      </div>
      {subject.unavailable && (
        <NoticeBanner tone="danger" role="alert">
          {t('web.hub.sprite_unavailable')}
        </NoticeBanner>
      )}
    </>
  )
}

/**
 * The topbar guardrail for a sprite-scoped page: a lavender identity capsule and
 * a one-click return to the main line. Nothing renders while the main line is in
 * view, so pages never show a redundant "current subject" control.
 */
export function SubjectPill({ subject }: { subject: AdminSubjectState }) {
  const { t } = useAdminI18n()
  if (!subject.subjectId) return null
  const status = subject.selectedSprite?.manifest.status
  return (
    <>
      <span className={ac('subject-pill')}>
        <Sparkles size={13} />
        <span>{t('common.sprite_name', { name: subject.subjectName })}</span>
        {status && status !== 'active' ? (
          <em>{t(status === 'archived' ? 'common.archived' : 'common.sleeping')}</em>
        ) : null}
      </span>
      <button
        type="button"
        className={ac('subject-reset')}
        onClick={() => subject.setSubjectId('')}
      >
        {t('common.back_to_main_line')}
      </button>
    </>
  )
}

/** The lavender banner that keeps a sprite-scoped page from being mistaken for the main line. */
export function SubjectContextBar({ subject }: { subject: AdminSubjectState }) {
  const { t } = useAdminI18n()
  if (!subject.subjectId || subject.unavailable) return null
  return (
    <div className={ac('hub-subject-banner')}>
      <span>
        {t('shell.you_are_viewing_sprite_name_in_its_own_context', { name: subject.subjectName })}
      </span>
      <a href={`/admin/sprites?sprite=${encodeURIComponent(subject.subjectId)}`}>
        {t('shell.open_sprite_workbench')} ↗
      </a>
    </div>
  )
}
