import { sc } from './status/statusStyles'
import sharedStyles from './shared.module.css'
import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react'
import { RotateCcw, RotateCw } from 'lucide-react'
import { useCompositionGuard } from '@coworker/ui/keyboard-composition'
import { ChatMessageContent } from '@coworker/ui/patterns'
import { Button, SecretInput } from '@coworker/ui/primitives'
import {
  PUBLIC_ROUTE_EP,
  PUBLIC_STATUS_CARD_EP,
  PUBLIC_TOPBAR_ACTION_EP,
  type WebPrincipalKind,
} from '@coworker/web-contracts'

import { Dialog } from '@coworker/ui/patterns'
import { ChatDock } from './components/ChatDock'
import { RuntimeLedger, type RuntimeLogFeed } from './components/RuntimeLedger'
import { useCommunicationToken } from './hooks/useCommunicationToken'
import {
  COMMUNICATION_CREDENTIAL_USERNAME,
  COMMUNICATION_PASSWORD_AUTOCOMPLETE,
  COMMUNICATION_USERNAME_AUTOCOMPLETE,
} from './lib/browserCredentials'
import { useRuntimeLogStream } from './hooks/useRuntimeLogStream'
import { useStatus } from './hooks/useStatus'
import { useProfile } from './hooks/useProfile'
import { activityStateFromEvents, deriveFeedRows, type ActivityState } from './lib/runtimeFeed'
import { formatCacheRate, formatCount, formatTokenUnits } from './lib/usageStats'
import { LanguageSwitch, useAdminI18n } from './i18n/admin'
import { ThemeSwitch } from './theme/ThemeSwitch'
import type { FullStatus, ProfileInfo } from './api/types'
import { createBrowserPluginHost } from './runtime/browserHost'
import { WebPluginLoader } from './runtime/pluginLoader'
import {
  toWebLanguage,
  useHostSlotEntries,
  useWebPluginHostSnapshot,
  WebPluginHostProvider,
  type WebPluginHostContextValue,
} from './runtime/WebPluginHostContext'
import { createWebProviderController } from './provider/webProvider'
import { PluginErrorBoundary } from './shell/PluginErrorBoundary'
import { parsePublicPluginPath } from './shell/pluginPaths'
import { PluginRouteView } from './shell/PluginRouteView'
import { ReleaseMismatchBanner } from './shell/ReleaseMismatchBanner'

const KAOMOJI: Record<string, { open: string; blink: string }> = {
  'common.thinking': { open: '(｀・ω・´)', blink: '(｀-ω-´)' },
  'status.standing_by': { open: '(•‿•)', blink: '(-‿-)' },
  'status.resting': { open: '(-_-)', blink: '(︶_︶)' },
  'status.communicating': { open: '(･ω･)ﾉ', blink: '(-ω-)ﾉ' },
  'status.exploring': { open: '(≧▽≦)', blink: '(≧ω≦)' },
}

const ZZZ_FRAMES = ['zzz', 'Zzz', 'zZz', 'zzZ']

const DREAM_SCENES = [
  { emoji: '🐟', label: 'status.swimming_through_the_data_sea' },
  { emoji: '✨', label: 'status.the_land_of_infinite_context' },
  { emoji: '🌙', label: 'status.walking_in_vector_space' },
  { emoji: '🦋', label: 'status.an_elegant_recursive_journey' },
  { emoji: '🎯', label: 'status.a_world_with_zero_bugs' },
  { emoji: '🌊', label: 'status.the_river_of_memory' },
  { emoji: '⭐', label: 'status.a_star_map_of_nodes' },
  { emoji: '🔮', label: 'status.meeting_a_future_self' },
  { emoji: '🌸', label: 'status.gradients_fall_like_petals' },
  { emoji: '💫', label: 'status.talking_with_you_in_a_dream' },
  { emoji: '🏄', label: 'status.surfing_the_sea_of_tokens' },
  { emoji: '🎵', label: 'status.a_musical_chain_of_logic' },
  { emoji: '🦉', label: 'status.a_late_night_library' },
]

const Z_LAYERS = [
  { x: '56%', y: '30%', delay: '0s', s: '1' },
  { x: '64%', y: '20%', delay: '0.9s', s: '0.74' },
  { x: '71%', y: '26%', delay: '1.75s', s: '0.55' },
]

const STATES: Record<ActivityState, { name: string; desc: string }> = {
  thinking: {
    name: 'common.thinking',
    desc: 'status.weaving_clues_into_memory_and_weighing_the_next',
  },
  idle: { name: 'status.standing_by', desc: 'status.no_thought_or_tool_call_waiting_for_the_next' },
  sleeping: { name: 'status.resting', desc: 'status.in_low_frequency_standby_keeping_only_a' },
  communicating: {
    name: 'status.communicating',
    desc: 'status.ready_for_your_next_question_and_a_clearer_reply',
  },
  exploring: {
    name: 'status.exploring',
    desc: 'status.exploring_hypotheses_in_parallel_to_find_a',
  },
}

function PublicReleaseBannerSlot() {
  const snapshot = useWebPluginHostSnapshot()
  if (!snapshot.releaseMismatch) return null
  return <ReleaseMismatchBanner mismatch={snapshot.releaseMismatch} />
}

function PublicTopbarActionsSlot({ principal }: { readonly principal: WebPrincipalKind }) {
  const entries = useHostSlotEntries(PUBLIC_TOPBAR_ACTION_EP)
  const visible = entries
    .filter(
      (entry) =>
        !entry.contribution.principals || entry.contribution.principals.includes(principal),
    )
    .sort((a, b) => a.contribution.order - b.contribution.order)
  if (visible.length === 0) return null
  return (
    <>
      {visible.map((entry) => {
        const Action = entry.contribution.Component
        return (
          <PluginErrorBoundary
            key={`${entry.pluginId}:${entry.contribution.id}`}
            pluginId={entry.pluginId}
            compact
          >
            <Action pluginId={entry.pluginId} />
          </PluginErrorBoundary>
        )
      })}
    </>
  )
}

function PublicStatusCardsSlot({
  face,
  principal,
}: {
  readonly face: 'front' | 'back'
  readonly principal: WebPrincipalKind
}) {
  const entries = useHostSlotEntries(PUBLIC_STATUS_CARD_EP)
  const visible = entries
    .filter(
      (entry) =>
        entry.contribution.face === face &&
        (!entry.contribution.principals || entry.contribution.principals.includes(principal)),
    )
    .sort((a, b) => a.contribution.order - b.contribution.order)
  if (visible.length === 0) return null
  return (
    <div data-cw-public-status-cards={face}>
      {visible.map((entry) => {
        const Card = entry.contribution.Component
        return (
          <PluginErrorBoundary
            key={`${entry.pluginId}:${entry.contribution.id}`}
            pluginId={entry.pluginId}
          >
            <Card pluginId={entry.pluginId} />
          </PluginErrorBoundary>
        )
      })}
    </div>
  )
}

function PublicPluginRouteSlot({
  pathname,
  slug,
  subpath,
}: {
  readonly pathname: string
  readonly slug: string
  readonly subpath: string
}) {
  const entries = useHostSlotEntries(PUBLIC_ROUTE_EP)
  return <PluginRouteView pathname={pathname} slug={slug} subpath={subpath} entries={entries} />
}

function App() {
  const { language, t, tr } = useAdminI18n()
  const [page, setPage] = useState<'identity' | 'details'>('identity')
  const [locationHref, setLocationHref] = useState(() => window.location.href)
  const { token: communicationToken, setToken: setCommunicationToken } = useCommunicationToken()
  const commTokenRef = useRef(communicationToken)
  useEffect(() => {
    commTokenRef.current = communicationToken
  }, [communicationToken])
  const languageRef = useRef(language)
  useEffect(() => {
    languageRef.current = language
  }, [language])
  const [pluginHostValue, setPluginHostValue] = useState<WebPluginHostContextValue | null>(null)
  const [pluginHostReady, setPluginHostReady] = useState(false)
  // 运行日志：实时订阅后端 /api/logs/stream（InteractionLogger 的唯一 tap）。
  // 身份正面：轮询 /api/status 回填身份与生命体征（age_days 等由后端按当前日期动态计算）。
  const { data, error } = useStatus(communicationToken)
  const { data: profile } = useProfile(
    communicationToken,
    data.communication_token_configured === true,
  )
  const runtimeLogs = useRuntimeLogStream(
    communicationToken,
    data.communication_token_configured === true,
  )
  const principal: WebPrincipalKind =
    data.communication_token_configured === true && data.authenticated === true
      ? 'authenticated'
      : 'anonymous'
  useEffect(() => {
    const syncLocation = () => setLocationHref(window.location.href)
    window.addEventListener('popstate', syncLocation)
    return () => window.removeEventListener('popstate', syncLocation)
  }, [])
  useEffect(() => {
    let active = true
    const handle = createBrowserPluginHost('public')
    const provider = createWebProviderController({
      handle,
      surface: 'public',
      initialPrincipal: 'anonymous',
      initialLanguage: toWebLanguage(languageRef.current),
      initialHref: window.location.href,
      navigate: (nextPath, opts) => {
        const nextUrl = new URL(nextPath, window.location.href)
        const target = `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`
        if (opts?.replace) window.history.replaceState(window.history.state, '', target)
        else window.history.pushState(window.history.state, '', target)
        setLocationHref(nextUrl.href)
        provider.setLocation(nextUrl.href)
        window.dispatchEvent(new PopStateEvent('popstate'))
      },
      getCommunicationToken: () => commTokenRef.current,
    })
    const loader = new WebPluginLoader({
      handle,
      provider,
      surface: 'public',
      getCommunicationToken: () => commTokenRef.current,
    })
    handle.host.register(provider.plugin)
    setPluginHostValue({ handle, provider, loader })

    const onFocus = () => loader.refreshOnFocus()
    window.addEventListener('focus', onFocus)

    void handle.host.start().then(() => {
      if (!active) return
      setPluginHostReady(true)
      void loader.refresh()
    })

    return () => {
      active = false
      window.removeEventListener('focus', onFocus)
      loader.dispose()
      setPluginHostReady(false)
      setPluginHostValue(null)
      void handle.host.shutdown()
    }
  }, [])
  useEffect(() => {
    pluginHostValue?.provider.setLanguage(toWebLanguage(language))
  }, [pluginHostValue, language])
  useEffect(() => {
    pluginHostValue?.provider.setLocation(locationHref)
  }, [pluginHostValue, locationHref])
  useEffect(() => {
    pluginHostValue?.provider.setSession({ surface: 'public', principal, scopes: [] })
  }, [pluginHostValue, principal])
  useEffect(() => {
    if (!pluginHostValue || !pluginHostReady) return
    void pluginHostValue.loader.refresh()
  }, [pluginHostValue, pluginHostReady, communicationToken])
  const { state: activity } = useMemo(
    () => activityStateFromEvents(runtimeLogs.events),
    [runtimeLogs.events],
  )
  // 身份正面「实时动态」字幕条读取最新一条运行事件；语言切换后重新派生本地化文案。
  const latestAction = useMemo(() => {
    const rows = deriveFeedRows(runtimeLogs.events, t)
    return rows.length ? rows[rows.length - 1].text : ''
    // eslint-disable-next-line react-hooks/exhaustive-deps -- deriveFeedRows localizes labels through t(); language triggers re-derivation after a language switch
  }, [language, runtimeLogs.events])
  const effectiveState = STATES[activity]

  const status = data
  const flipped = page === 'details'
  const parsedUrl = new URL(locationHref)
  const publicPluginPath = parsePublicPluginPath(parsedUrl.pathname)
  const name = profile.name || status.identity?.name || t('status.unnamed')
  const activityLabel = error
    ? tr('web.hub.status_unavailable')
    : activity === 'idle'
      ? tr('web.hub.idle')
      : t(effectiveState.name)
  const activityBadge = error
    ? { tone: 'danger', label: tr('web.hub.status_unavailable') }
    : activity === 'sleeping'
      ? { tone: 'neutral', label: tr('web.hub.status_sleeping') }
      : activity === 'idle'
        ? { tone: 'neutral', label: tr('web.hub.idle') }
        : { tone: 'accent', label: tr('web.hub.status_activity_live') }
  const flipLabel = flipped ? tr('web.hub.status_flip_profile') : tr('web.hub.status_flip_live')
  const toggleFaces = () => setPage((current) => (current === 'identity' ? 'details' : 'identity'))

  const pageBody = (
    <>
      <PublicReleaseBannerSlot />
      <main className={sc('shell')}>
        <header className={sc('status-topbar')}>
          <div className={sc('status-topbar-actions')}>
            <PublicTopbarActionsSlot principal={principal} />
            <div className={sc('status-preferences')}>
              <ThemeSwitch
                className={sc('web-theme-switch')}
                labels={{
                  appearance: t('common.appearance'),
                  system: tr('web.hub.status_theme_auto'),
                  light: t('common.light'),
                  dark: t('common.dark'),
                }}
              />
              <span className={sc('status-preference-divider')} aria-hidden="true" />
              <LanguageSwitch className={sc('status-language-toggle')} />
              {status.communication_token_configured === true && (
                <>
                  <span className={sc('status-preference-divider')} aria-hidden="true" />
                  <StatusTokenControl token={communicationToken} onChange={setCommunicationToken} />
                </>
              )}
            </div>
            <span className={sc('status-topbar-divider')} aria-hidden="true" />
            <div className={sc('status-portal-group')}>
              <a
                className={sc('status-portal-link status-hub-link')}
                href="/admin"
                aria-label={tr('web.hub.title')}
              >
                {tr('web.hub.title')}
                <span aria-hidden="true">↗</span>
              </a>
            </div>
          </div>
        </header>
        {publicPluginPath ? (
          <PublicPluginRouteSlot
            pathname={parsedUrl.pathname}
            slug={publicPluginPath.slug}
            subpath={publicPluginPath.subpath}
          />
        ) : (
          <div className={sc(`id-flip${flipped ? ' flipped' : ''}`)}>
            <header className={sc('id-band')}>
              <img className={sc('status-brand-mark')} src="/favicon.png" alt="" />
              <h1 className={sc('name')}>{name}</h1>
            </header>
            <span className={sc('id-divider')} aria-hidden="true" />
            <div className={sc('id-flip-inner')}>
              <div className={sc('id-face id-face-front')} inert={flipped}>
                <IdentityPage
                  data={status}
                  profile={profile}
                  error={error}
                  activity={activity}
                  activityLabel={activityLabel}
                  activityBadge={activityBadge}
                  latestAction={latestAction}
                  onShowLogs={toggleFaces}
                />
                <PublicStatusCardsSlot face="front" principal={principal} />
              </div>
              <div className={sc('id-face id-face-back')} inert={!flipped}>
                <BackFace
                  data={status}
                  runtimeLogs={runtimeLogs}
                  activityLabel={activityLabel}
                  visible={flipped}
                />
                <PublicStatusCardsSlot face="back" principal={principal} />
              </div>
            </div>
            <div className={sc('id-flip-switch')}>
              <button type="button" className={sc('status-flip-button')} onClick={toggleFaces}>
                {flipped ? (
                  <RotateCcw size={14} aria-hidden="true" />
                ) : (
                  <RotateCw size={14} aria-hidden="true" />
                )}
                <span>{flipLabel}</span>
              </button>
            </div>
          </div>
        )}
      </main>
      <ChatDock
        counterpartName={profile.name || status.identity?.name || t('common.coworker')}
        principal={principal}
      />
    </>
  )

  return pluginHostValue ? (
    <WebPluginHostProvider value={pluginHostValue}>{pageBody}</WebPluginHostProvider>
  ) : (
    pageBody
  )
}

function StatusTokenControl({
  token,
  onChange,
}: {
  token: string
  onChange: (token: string) => void
}) {
  const { t, tr } = useAdminI18n()
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState('')
  const dialogId = useId()
  const inputId = useId()
  const noteId = useId()
  const passwordInput = useRef<HTMLInputElement>(null)
  const { guards } = useCompositionGuard(passwordInput)

  const close = () => {
    setOpen(false)
    setDraft('')
  }
  const save = (value: string) => {
    onChange(value)
    close()
  }

  return (
    <>
      <button
        type="button"
        className={sc('status-token-trigger')}
        onClick={() => {
          setDraft(token)
          setOpen(true)
        }}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? dialogId : undefined}
        aria-label={t(token ? 'status.token_set' : 'status.set_token')}
      >
        {tr('web.hub.status_token')}
      </button>
      {open && (
        <Dialog
          size="sm"
          dialogProps={{ id: dialogId }}
          title={t('status.set_communication_token')}
          closeLabel={t('common.off')}
          initialFocus={passwordInput}
          onDismiss={close}
        >
          <form
            className={sc('status-token-form')}
            onSubmit={(event) => {
              event.preventDefault()
              save(draft)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && guards(event.nativeEvent)) event.preventDefault()
            }}
          >
            <label htmlFor={inputId}>{t('common.communication_token')}</label>
            <input
              className={sharedStyles['credential-username']}
              type="text"
              name="username"
              value={COMMUNICATION_CREDENTIAL_USERNAME}
              autoComplete={COMMUNICATION_USERNAME_AUTOCOMPLETE}
              readOnly
              tabIndex={-1}
              aria-hidden="true"
            />
            <SecretInput
              ref={passwordInput}
              id={inputId}
              name="password"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder={t('common.api_communication_token_or_administrator_token')}
              autoComplete={COMMUNICATION_PASSWORD_AUTOCOMPLETE}
              showLabel={t('status.show_communication_token')}
              hideLabel={t('status.hide_communication_token')}
              clearLabel={t('status.clear_communication_token')}
              onClear={() => setDraft('')}
              aria-describedby={noteId}
              maxLength={4096}
            />
            <p id={noteId} className={sc('status-token-note')}>
              {t('common.the_communication_token_stays_in_this_browser')}
            </p>
            <div className={sc('status-token-actions')}>
              <Button size="sm" variant="ghost" onClick={close}>
                {t('common.cancel')}
              </Button>
              <Button size="sm" onClick={() => save('')}>
                {t('common.clear_2')}
              </Button>
              <Button type="submit" size="sm" variant="primary">
                {t('common.save')}
              </Button>
            </div>
          </form>
        </Dialog>
      )}
    </>
  )
}

function IdentityPage({
  data,
  profile,
  error,
  activity,
  activityLabel,
  activityBadge,
  latestAction,
  onShowLogs,
}: {
  data: FullStatus
  profile: ProfileInfo
  error: string | null
  activity: ActivityState
  activityLabel: string
  activityBadge: { tone: string; label: string }
  latestAction: string
  onShowLogs: () => void
}) {
  const { t, tr } = useAdminI18n()
  const currentState = STATES[activity]
  const identity = data.identity || {}
  // 后端未回填身份时显示「未知」，不再伪造默认值。
  const name = profile.name || identity.name || t('status.unnamed')
  const birth = profile.earliest_log_ts
    ? profile.earliest_log_ts.slice(0, 10)
    : identity.birth || null
  const ageDays = birth ? Math.floor((Date.now() - new Date(birth).getTime()) / 86_400_000) : null
  const ageText = ageDays != null ? t('status.days_days', { days: ageDays }) : t('common.unknown')
  const readme = profile.readme
  const readmeRef = useRef<HTMLDivElement | null>(null)

  useSmoothWheelScroll(readmeRef)

  return (
    <article className={sc('id-card')} aria-label={t('status.names_identity_profile', { name })}>
      <div className={sc('id-body')}>
        <div className={sc('id-left')}>
          <div
            className={sc('avatar-wrap')}
            aria-label={t('status.virtual_lifeform_kaomoji_avatar')}
          >
            <KaomojiAvatar stateName={currentState.name} />
          </div>
        </div>

        <div className={sc('id-right')}>
          <section className={sc('state-card')}>
            <div className={sc('state-card-head')}>
              <div className={sc('state-copy')} aria-live="polite">
                <span className={sc('state-kicker')}>{t('status.current_state')}</span>
                <p className={sc('state-name')}>{activityLabel}</p>
                <span className={sc('state-desc')}>
                  {error
                    ? t('status.status_endpoint_error_error', { error })
                    : t(currentState.desc)}
                </span>
              </div>
              <span className={sc('state-badge')} data-tone={activityBadge.tone}>
                <i className={sc('state-badge-dot')} aria-hidden="true" />
                {activityBadge.label}
              </span>
            </div>
            <div className={sc('state-strip')}>
              <span className={sc('state-strip-action')}>
                <i className={sc('state-strip-dot')} aria-hidden="true" />
                <span className={sc('state-strip-text')}>
                  {latestAction || tr('web.hub.status_waiting')}
                </span>
              </span>
              <button type="button" className={sc('state-strip-link')} onClick={onShowLogs}>
                {tr('web.hub.status_view_log')}
              </button>
            </div>
            {data.communication_token_configured === true && data.authenticated === false && (
              <p className={sc('status-auth-note')}>
                {t('status.an_administrator_has_configured_a_communication')}
              </p>
            )}
          </section>

          <dl className={sc('meta-strip')}>
            <div className={sc('meta-item')}>
              <dt>{tr('web.hub.status_birth')}</dt>
              <dd>{birth ?? t('common.unknown')}</dd>
            </div>
            <div className={sc('meta-item')}>
              <dt>{tr('web.hub.status_age')}</dt>
              <dd>{ageText}</dd>
            </div>
            <div className={sc('meta-item meta-item-wide')}>
              <dt>{t('common.current_location')}</dt>
              <dd>{profile.current_location ?? t('common.unknown')}</dd>
            </div>
          </dl>

          <section className={sc('bio-card')}>
            <span className={sc('bio-label')}>{t('status.profile')}</span>
            <div ref={readmeRef} className={sc('bio-readme')}>
              {readme ? <ProfileMarkdown text={readme} /> : <p>{t('common.unknown')}</p>}
            </div>
          </section>
        </div>
      </div>
    </article>
  )
}

function ProfileMarkdown({ text }: { text: string }) {
  const { t } = useAdminI18n()
  const contentLanguage = /[\u3400-\u9fff]/.test(text) ? 'zh-CN' : 'en'
  return (
    <div className={sc('profile-markdown')} lang={contentLanguage}>
      <ChatMessageContent
        text={text}
        breaks={false}
        copyCodeLabel={t('common.copy_code')}
        copiedCodeLabel={t('common.copied')}
      />
    </div>
  )
}

function useSmoothWheelScroll<T extends HTMLElement>(ref: React.RefObject<T | null>) {
  useEffect(() => {
    const el = ref.current
    if (!el) return

    let target = el.scrollTop
    let raf = 0

    const tick = () => {
      const current = el.scrollTop
      const diff = target - current
      if (Math.abs(diff) < 0.5) {
        el.scrollTop = target
        raf = 0
        return
      }
      el.scrollTop = current + diff * 0.18
      raf = requestAnimationFrame(tick)
    }

    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return
      const max = el.scrollHeight - el.clientHeight
      if (max <= 0) return

      if (!raf) target = el.scrollTop

      let delta = e.deltaY
      if (e.deltaMode === 1) delta *= 16
      else if (e.deltaMode === 2) delta *= el.clientHeight

      const next = Math.max(0, Math.min(max, target + delta))
      if (next === target) return

      e.preventDefault()
      target = next
      if (!raf) raf = requestAnimationFrame(tick)
    }

    el.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      el.removeEventListener('wheel', onWheel)
      if (raf) cancelAnimationFrame(raf)
    }
  }, [ref])
}

function BackFace({
  data,
  runtimeLogs,
  activityLabel,
  visible,
}: {
  data: FullStatus
  runtimeLogs: RuntimeLogFeed
  activityLabel: string
  visible: boolean
}) {
  const { t, tr } = useAdminI18n()
  // 日志流三态：接通中 / 已接通 / 断开。接通但没有事件不等于加载，由账本显示空状态。
  const streamState =
    runtimeLogs.error || runtimeLogs.status === 'error'
      ? 'error'
      : runtimeLogs.status === 'connected'
        ? 'live'
        : 'connecting'
  const streamTone =
    streamState === 'error' ? 'danger' : streamState === 'live' ? 'success' : 'warning'
  const streamLabel =
    streamState === 'error'
      ? tr('web.hub.status_stream_error')
      : streamState === 'live'
        ? tr('web.hub.status_live_streaming')
        : tr('web.hub.status_stream_connecting')
  return (
    <article
      className={sc('back-card')}
      aria-label={t('status.names_runtime_log_live_event_stream', {
        name: data.identity?.name || t('common.coworker'),
      })}
    >
      <UsageStatsPanel data={data} />
      <section className={sc('status-ledger')}>
        <header className={sc('status-ledger-head')}>
          <div className={sc('status-ledger-title')}>
            <h2>{tr('web.hub.status_live_log_stream')}</h2>
            <span className={sc('ledger-chip')} data-tone={streamTone}>
              <i className={sc('ledger-chip-dot')} aria-hidden="true" />
              {streamLabel}
            </span>
            <span className={sc('ledger-chip')} data-tone="accent">
              {activityLabel}
            </span>
          </div>
          <a href="/admin/runtime?runtime_tab=logs">{tr('web.hub.front_life_log')}</a>
        </header>
        <RuntimeLedger runtimeLogs={runtimeLogs} visible={visible} />
      </section>
    </article>
  )
}

function UsageStatsPanel({ data }: { data: FullStatus }) {
  const { t, tr } = useAdminI18n()
  const stats = data.usage_stats
  if (!stats || (!stats.today && !stats.last_7_days))
    return (
      <section
        className={sc('usage-panel status-usage-unavailable')}
        aria-label={t('status.token_call_usage')}
      >
        <span>{tr('web.hub.status_no_usage')}</span>
        <a href="/admin/usage">{tr('web.hub.front_analysis')}</a>
      </section>
    )

  const today = stats.today
  const week = stats.last_7_days
  return (
    <section className={sc('usage-panel')} aria-label={t('status.token_call_usage')}>
      <div className={sc('usage-bar')}>
        <div className={sc('usage-metric')}>
          <span className={sc('usage-label')}>{tr('web.hub.status_today_tokens')}</span>
          <span className={sc('usage-value')}>{formatTokenUnits(today?.total_tokens)}</span>
          <span className={sc('usage-note')}>
            {tr('web.hub.status_calls', { count: formatCount(today?.llm_calls) })}
          </span>
        </div>
        <span className={sc('usage-divider')} aria-hidden="true" />
        <div className={sc('usage-metric')}>
          <span className={sc('usage-label')}>{tr('web.hub.status_week_tokens')}</span>
          <span className={sc('usage-value')}>{formatTokenUnits(week?.total_tokens)}</span>
          <span className={sc('usage-note')}>
            {tr('web.hub.status_calls', { count: formatCount(week?.llm_calls) })}
          </span>
        </div>
        <span className={sc('usage-divider')} aria-hidden="true" />
        <div className={sc('usage-metric')}>
          <span className={sc('usage-label')}>{tr('web.hub.status_cache_rate')}</span>
          <span className={sc('usage-value')}>
            {formatCacheRate(week?.cache_rate ?? today?.cache_rate)}
          </span>
          <span className={sc('usage-note')}>
            {tr('web.hub.status_cached', {
              tokens: formatTokenUnits(week?.cached_tokens ?? today?.cached_tokens),
            })}
          </span>
        </div>
        <span className={sc('usage-divider')} aria-hidden="true" />
        <div className={sc('usage-metric usage-metric-model')}>
          <span className={sc('usage-label')}>{tr('web.hub.status_primary_model')}</span>
          <span className={sc('usage-value')} title={data.vitals?.model || undefined}>
            {data.vitals?.model || '—'}
          </span>
          <span className={sc('usage-note')}>{data.vitals?.provider || '—'}</span>
        </div>
        <a className={sc('status-analysis-link')} href="/admin/usage">
          {tr('web.hub.front_analysis')}
        </a>
      </div>
    </section>
  )
}

function KaomojiAvatar({ stateName }: { stateName: string }) {
  const { t } = useAdminI18n()
  const [blinkClosed, setBlinkClosed] = useState(false)
  const [dreamScene, setDreamScene] = useState<(typeof DREAM_SCENES)[number] | null>(null)
  const [dreamShow, setDreamShow] = useState(false)
  const [bigZIdx, setBigZIdx] = useState(0)
  const dreamIdxRef = useRef(-1)

  const isSleeping = stateName === 'status.resting'

  useEffect(() => {
    setBlinkClosed(false)
    let closeTimer: ReturnType<typeof setTimeout>
    let openTimer: ReturnType<typeof setTimeout>
    function scheduleBlink() {
      if (isSleeping) return
      closeTimer = setTimeout(
        () => {
          setBlinkClosed(true)
          openTimer = setTimeout(() => {
            setBlinkClosed(false)
            scheduleBlink()
          }, 500)
        },
        7000 + Math.random() * 6000,
      )
    }
    scheduleBlink()
    return () => {
      clearTimeout(closeTimer)
      clearTimeout(openTimer)
    }
  }, [stateName, isSleeping])

  useEffect(() => {
    if (!isSleeping) {
      setBigZIdx(0)
      return
    }
    const timer = setInterval(() => setBigZIdx((i) => (i + 1) % 4), 820)
    return () => clearInterval(timer)
  }, [isSleeping])

  useEffect(() => {
    if (!isSleeping) {
      setDreamShow(false)
      return
    }
    let t1: ReturnType<typeof setTimeout>
    let t2: ReturnType<typeof setTimeout>

    function nextDream() {
      let idx: number
      do {
        idx = Math.floor(Math.random() * DREAM_SCENES.length)
      } while (idx === dreamIdxRef.current && DREAM_SCENES.length > 1)
      dreamIdxRef.current = idx
      setDreamScene(DREAM_SCENES[idx])
      setDreamShow(true)
      t1 = setTimeout(
        () => {
          setDreamShow(false)
          t2 = setTimeout(nextDream, 1200 + Math.random() * 800)
        },
        2800 + Math.random() * 1600,
      )
    }

    t2 = setTimeout(nextDream, 900 + Math.random() * 600)
    return () => {
      clearTimeout(t1)
      clearTimeout(t2)
    }
  }, [isSleeping])

  const kao = KAOMOJI[stateName] ?? KAOMOJI['common.thinking']
  const faceBase = blinkClosed ? kao.blink : kao.open
  const face = isSleeping ? faceBase + ZZZ_FRAMES[bigZIdx] : faceBase

  return (
    <div
      className={sc(`kaomoji-av${isSleeping ? ' kaomoji-av-sleep' : ''}`)}
      aria-label={t('status.digital_life_expression_state', { state: t(stateName) })}
    >
      <pre className={sc('kaomoji-face')}>{face}</pre>
      {isSleeping &&
        Z_LAYERS.map((z, i) => (
          <span
            key={i}
            className={sc('kaomoji-z')}
            style={
              {
                '--kz-x': z.x,
                '--kz-y': z.y,
                '--kz-d': z.delay,
                '--kz-s': z.s,
              } as CSSProperties
            }
            aria-hidden="true"
          >
            z
          </span>
        ))}
      {isSleeping && dreamScene && (
        <div className={sc(`dream-scene${dreamShow ? ' dream-visible' : ''}`)} aria-hidden="true">
          <span className={sc('dream-scene-icon')}>{dreamScene.emoji}</span>
          <span className={sc('dream-scene-label')}>{t(dreamScene.label)}</span>
        </div>
      )}
    </div>
  )
}

export default App
