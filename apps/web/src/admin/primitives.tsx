import { ac } from './adminStyles'
/**
 * Building blocks shared by the console pages: the API client, the panel
 * frame, the small state pieces, and a tab bar whose choice lives in the URL.
 * A page file then stays about its own content.
 */
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { NoticeBanner, SectionCard, SettingsRow } from '@coworker/ui/patterns'
import { EmptyState, LoadingState, Tabs } from '@coworker/ui/primitives'
import { Wrench } from 'lucide-react'
import { adminApi, AdminApiError } from '../api/client'
import type { Json } from './settings/types'
import { useAdminI18n } from '../i18n/admin'
import { replaceAdminHistory } from './adminHistory'

export { AdminApiError as ApiError }

/** Authenticated JSON request to the administration API. */
export function api<T = Json>(path: string, init: RequestInit = {}): Promise<T> {
  return adminApi<T>(path, init)
}

export function useLoad<T>(loader: () => Promise<T>, deps: unknown[] = []) {
  const { t } = useAdminI18n()
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const requestId = useRef(0)
  // A request that finishes after a newer one started must not overwrite it.
  const reload = useCallback(async () => {
    const currentRequest = ++requestId.current
    setLoading(true)
    setError('')
    try {
      const result = await loader()
      if (requestId.current === currentRequest) setData(result)
    } catch (e) {
      if (requestId.current === currentRequest)
        setError(e instanceof Error ? e.message : t('common.failed_to_load'))
    } finally {
      if (requestId.current === currentRequest) setLoading(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
  useEffect(() => {
    void reload()
    return () => {
      requestId.current += 1
    }
  }, [reload])
  return { data, error, loading, reload, setData }
}

export function Panel({
  title,
  note,
  action,
  children,
  className = '',
}: {
  title: string
  note?: ReactNode
  action?: ReactNode
  children: ReactNode
  className?: string
}) {
  const { t } = useAdminI18n()
  return (
    <SectionCard
      className={ac(`admin-panel ${className}`)}
      title={t(title)}
      description={typeof note === 'string' ? t(note) : note}
      action={action}
    >
      {children}
    </SectionCard>
  )
}

export function Loading({ error }: { error?: string }) {
  const { t } = useAdminI18n()
  // Delegates to the shared states; the admin frame classes keep the visuals.
  if (error)
    return (
      <NoticeBanner tone="danger" role="alert" className={ac('state-box error')}>
        <span>{t(error)}</span>
      </NoticeBanner>
    )
  return (
    <LoadingState
      className={ac('state-box')}
      message={
        <>
          <span className={ac('state-pulse')} aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <span>{t('common.reading_vitals')}</span>
        </>
      }
    />
  )
}

export function Empty({ text }: { text: string }) {
  const { t } = useAdminI18n()
  return (
    <EmptyState
      className={ac('empty')}
      message={
        <>
          <Wrench size={23} aria-hidden="true" />
          <p>{t(text)}</p>
        </>
      }
    />
  )
}

export function Field({
  id,
  label,
  children,
  hint,
  hot = false,
  effectBadge,
  defaultLabel,
  className = '',
}: {
  id?: string
  label: string
  children: ReactNode
  hint?: string
  hot?: boolean
  effectBadge?: 'hot' | 'restart'
  defaultLabel?: string
  className?: string
}) {
  const { t } = useAdminI18n()
  const badge = effectBadge ?? (hot ? 'hot' : undefined)
  return (
    <SettingsRow
      id={id}
      className={ac(`field${className ? ` ${className}` : ''}`)}
      label={
        <>
          {t(label)}
          {defaultLabel && (
            <span className={ac('field-default-badge')}>
              {t('common.default_value_label', { value: defaultLabel })}
            </span>
          )}
          {badge === 'hot' && <em className={ac('effect-badge hot')}>{t('common.applies_now')}</em>}
          {badge === 'restart' && (
            <em className={ac('effect-badge restart')}>{t('common.restart_required_short')}</em>
          )}
        </>
      }
      hint={hint ? t(hint) : undefined}
    >
      {children}
    </SettingsRow>
  )
}

export type TabItem<T extends string> = { id: T; label: string; icon?: typeof Wrench }

export function TabBar<T extends string>({
  items,
  value,
  onChange,
  className = '',
  label,
}: {
  items: readonly TabItem<T>[]
  value: T
  onChange: (next: T) => void
  className?: string
  label?: string
}) {
  const { t } = useAdminI18n()
  return (
    <Tabs
      variant="compact"
      className={ac(`tabbar${className ? ` ${className}` : ''}`)}
      label={label ? t(label) : t('common.view_tabs')}
      value={value}
      onChange={onChange}
      options={items.map((item) => {
        const Icon = item.icon
        return {
          value: item.id,
          label: t(item.label),
          icon: Icon ? <Icon size={14} /> : undefined,
        }
      })}
    />
  )
}

/** The tab a URL parameter names, or `fallback` when it names none of the allowed ones. */
export function tabFromLocation<T extends string>(
  param: string,
  allowed: readonly T[],
  fallback: T,
): T {
  const value = new URLSearchParams(window.location.search).get(param)
  return allowed.includes(value as T) ? (value as T) : fallback
}

/** Records a URL parameter in place: `fallback` is stored as its absence. */
export function writeLocationParam(param: string, value: string, fallback = '') {
  const url = new URL(window.location.href)
  if (value === fallback) url.searchParams.delete(param)
  else url.searchParams.set(param, value)
  replaceAdminHistory(`${url.pathname}${url.search}${url.hash}`)
}

/** A tab kept in a URL parameter, in step with back and forward as well. */
export function useUrlTab<T extends string>(
  param: string,
  allowed: readonly T[],
  fallback: T,
  adjust?: (url: URL) => void,
): [T, (next: T) => void] {
  const [tab, setTab] = useState<T>(() => tabFromLocation(param, allowed, fallback))
  useEffect(() => {
    const sync = () => setTab(tabFromLocation(param, allowed, fallback))
    window.addEventListener('popstate', sync)
    return () => window.removeEventListener('popstate', sync)
  }, [allowed, fallback, param])
  const select = (next: T) => {
    const url = new URL(window.location.href)
    if (next === fallback) url.searchParams.delete(param)
    else url.searchParams.set(param, next)
    adjust?.(url)
    replaceAdminHistory(`${url.pathname}${url.search}${url.hash}`)
    setTab(next)
  }
  return [tab, select]
}

/** A URL parameter kept in step with back and forward; empty means absent. */
export function useUrlParam(param: string, pattern: RegExp): [string, (next: string) => void] {
  const read = () => {
    const value = new URLSearchParams(window.location.search).get(param) || ''
    return pattern.test(value) ? value : ''
  }
  const [value, setValue] = useState(read)
  useEffect(() => {
    const sync = () => setValue(read())
    window.addEventListener('popstate', sync)
    return () => window.removeEventListener('popstate', sync)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [param, pattern])
  const select = (next: string) => {
    writeLocationParam(param, next)
    setValue(next)
  }
  return [value, select]
}

/** The message of a failed request; a refusal the server named keeps its code for the page to word. */
export function errorText(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message
  return fallback
}
