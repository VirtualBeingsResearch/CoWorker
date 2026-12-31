import type { PluginHostContext } from '@coworker/plugin-sdk'
import {
  WEB_API_SERVICE,
  WEB_CONFIG_SERVICE,
  WEB_I18N_SERVICE,
  WEB_ROUTER_SERVICE,
  formatChannelMetrics,
  useChannelHealth,
  usePluginI18n,
  useWebConfig,
  type WebConfigPatchPayload,
} from '@coworker/web-contracts'
import {
  ChannelStatusCard,
  Drawer,
  NoticeBanner,
  SettingsOverrideStrip,
  SettingsPage,
  StickyActionBar,
  useConfirm,
} from '@coworker/ui/patterns'
import {
  Button,
  EmptyState,
  Field,
  IconButton,
  Input,
  SecretInput,
  Switch,
  Tag,
  useToast,
} from '@coworker/ui/primitives'
import { Bot, Plus, RadioTower, Save, Trash2, TriangleAlert } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  defaultTelegramDisplayName,
  generateTelegramInstanceId,
  TELEGRAM_INSTANCE_ID_PATTERN,
} from './telegramInstanceId.js'
import styles from './telegram.module.css'

export const TELEGRAM_PLUGIN_ID = 'builtin:channel-telegram'

type BotRecord = Record<string, unknown>

interface BotDraft {
  readonly display_name: string
  readonly token: string
  readonly api_base_url: string
  readonly local_mode: boolean
  readonly max_download_mb: number
  readonly max_upload_mb: number
  readonly upload_timeout_seconds: number
  readonly poll_timeout_seconds: number
}

interface SecretStatusEntry {
  readonly configured?: boolean
  readonly last4?: string
}

function tokenPath(instanceId: string): string {
  return `telegram.bots.${instanceId}.bot_token`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readBots(config: Readonly<Record<string, unknown>>): Record<string, BotRecord> {
  const section = isRecord(config.telegram) ? config.telegram : {}
  const bots = isRecord(section.bots) ? section.bots : {}
  const out: Record<string, BotRecord> = {}
  for (const [id, entry] of Object.entries(bots)) {
    if (isRecord(entry)) out[id] = entry
  }
  return out
}

function readSecretStatus(
  raw: Readonly<Record<string, unknown>>,
): Record<string, SecretStatusEntry> {
  const out: Record<string, SecretStatusEntry> = {}
  for (const [key, entry] of Object.entries(raw)) {
    if (isRecord(entry)) {
      out[key] = {
        configured: entry.configured === true,
        ...(typeof entry.last4 === 'string' ? { last4: entry.last4 } : {}),
      }
    }
  }
  return out
}

function draftFromBot(bot: BotRecord, token: string): BotDraft {
  return {
    display_name: String(bot.display_name ?? ''),
    token,
    api_base_url: String(bot.api_base_url ?? 'https://api.telegram.org'),
    local_mode: Boolean(bot.local_mode),
    max_download_mb: Number(bot.max_download_mb ?? 20),
    max_upload_mb: Number(bot.max_upload_mb ?? 50),
    upload_timeout_seconds: Number(bot.upload_timeout_seconds ?? 60),
    poll_timeout_seconds: Number(bot.poll_timeout_seconds ?? 30),
  }
}

function formatPatchMessage(
  result: unknown,
  t: (key: string, values?: Readonly<Record<string, string | number>>) => string,
): string {
  const rec = isRecord(result) ? result : {}
  const hot = Array.isArray(rec.applied_now) ? rec.applied_now.length : 0
  const restart = Array.isArray(rec.requires_restart) ? rec.requires_restart.length : 0
  if (hot && restart) return t('notice.saved_mixed', { hot, restart })
  if (hot) return t('notice.saved_hot', { count: hot })
  if (restart) return t('notice.saved_restart', { count: restart })
  return t('notice.no_changes')
}

export function TelegramSummaryCard({ ctx }: { readonly ctx: PluginHostContext }) {
  const { t } = usePluginI18n(ctx, TELEGRAM_PLUGIN_ID)
  const health = useChannelHealth(ctx, 'telegram')
  const snapshot = useWebConfig(ctx)
  if (health) {
    // Real runtime state from the server snapshot + SSE stream.
    return (
      <ChannelStatusCard
        title={t('card.title')}
        health={health.state}
        healthLabel={ctx.services
          .require(WEB_I18N_SERVICE)
          .t('common', `channel_health_${health.state}`)}
        summary={health.summary ?? health.error}
        detail={formatChannelMetrics(health)}
        testId="telegram"
      />
    )
  }
  const bots = Object.values(readBots(snapshot.config))
  const activeCount = bots.filter((bot) => bot.enabled !== false).length
  return (
    <article className={styles.summaryCard} data-cw-channel-card="telegram">
      <header className={styles.summaryHeader}>
        <b className={styles.summaryTitle}>{t('card.title')}</b>
        <Tag shape="pill" tone={activeCount ? 'accent' : 'neutral'} dot>
          {t(activeCount ? 'card.status.active' : 'card.status.disabled')}
        </Tag>
      </header>
      <small className={styles.summaryHint}>
        {bots.length ? t('card.count', { count: bots.length }) : t('card.empty')}
      </small>
    </article>
  )
}

export function TelegramBootstrapStep({ ctx }: { readonly ctx: PluginHostContext }) {
  const { t } = usePluginI18n(ctx, TELEGRAM_PLUGIN_ID)
  return (
    <div className={styles.bootstrapCard} data-cw-bootstrap-step="telegram">
      <p className={styles.bootstrapBody}>{t('bootstrap.body')}</p>
    </div>
  )
}

export function TelegramSettingsPage({ ctx }: { readonly ctx: PluginHostContext }) {
  const { t } = usePluginI18n(ctx, TELEGRAM_PLUGIN_ID)
  const configSnapshot = useWebConfig(ctx)
  const webConfig = useMemo(() => ctx.services.require(WEB_CONFIG_SERVICE), [ctx])
  const webApi = useMemo(() => ctx.services.require(WEB_API_SERVICE), [ctx])
  const router = useMemo(() => ctx.services.require(WEB_ROUTER_SERVICE), [ctx])
  const confirmRequest = useConfirm()
  const notify = useToast()

  const serverBots = useMemo(() => readBots(configSnapshot.config), [configSnapshot.config])
  const serverBotsJson = useMemo(() => JSON.stringify(serverBots), [serverBots])
  const secretStatus = useMemo(
    () => readSecretStatus(configSnapshot.secretStatus),
    [configSnapshot.secretStatus],
  )

  const [bots, setBots] = useState<Record<string, BotRecord>>(() => structuredClone(serverBots))
  const [syncedJson, setSyncedJson] = useState(serverBotsJson)
  const [secretInputs, setSecretInputs] = useState<Record<string, string>>({})
  const [clearOverridePaths, setClearOverridePaths] = useState<Set<string>>(() => new Set())
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)

  const [instanceId, setInstanceId] = useState(() =>
    generateTelegramInstanceId(Object.keys(serverBots)),
  )
  const [editorOpen, setEditorOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState<BotDraft | null>(null)
  const [idError, setIdError] = useState('')

  const botsDirty = JSON.stringify(bots) !== serverBotsJson
  const hasSecrets = Object.values(secretInputs).some((v) => v.length > 0)
  const isDirty = botsDirty || hasSecrets || clearOverridePaths.size > 0
  const isDirtyRef = useRef(isDirty)
  useEffect(() => {
    isDirtyRef.current = isDirty
  }, [isDirty])

  useEffect(() => {
    if (!configSnapshot.loaded) void webConfig.refresh()
  }, [configSnapshot.loaded, webConfig])

  useEffect(() => {
    if (serverBotsJson === syncedJson || isDirtyRef.current) return
    setBots(structuredClone(serverBots))
    setSyncedJson(serverBotsJson)
  }, [serverBots, serverBotsJson, syncedJson])

  useEffect(() => {
    const dispose = router.registerDirtyGuard('telegram', () => isDirtyRef.current)
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!isDirtyRef.current) return
      event.preventDefault()
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload)
      void dispose()
    }
  }, [router])

  const entries = useMemo(() => Object.entries(bots), [bots])
  const normalizedId = instanceId.trim()

  const updateBot = (id: string, patch: BotRecord) => {
    setBots((current) => ({ ...current, [id]: { ...current[id], ...patch } }))
    setNotice(null)
  }

  const closeEditor = () => {
    setEditorOpen(false)
    setDraft(null)
    setEditingId(null)
    setIdError('')
  }

  const openCreate = () => {
    const generated = generateTelegramInstanceId(Object.keys(bots))
    setEditingId(null)
    setInstanceId(generated)
    setDraft({ ...draftFromBot({}, ''), display_name: defaultTelegramDisplayName(generated) })
    setIdError('')
    setEditorOpen(true)
  }

  const openEdit = (id: string) => {
    setEditingId(id)
    setDraft(draftFromBot(bots[id] ?? {}, secretInputs[tokenPath(id)] ?? ''))
    setIdError('')
    setEditorOpen(true)
  }

  const liveIdError = !editingId
    ? normalizedId && !TELEGRAM_INSTANCE_ID_PATTERN.test(normalizedId)
      ? t('field.instance_id.invalid')
      : normalizedId && bots[normalizedId]
        ? t('field.instance_id.duplicate')
        : ''
    : ''
  const resolvedIdError = liveIdError || idError

  const applyBot = () => {
    if (!draft) return
    const targetId = editingId ?? normalizedId
    if (!editingId) {
      if (!TELEGRAM_INSTANCE_ID_PATTERN.test(normalizedId)) {
        setIdError(t('field.instance_id.invalid'))
        return
      }
      if (bots[normalizedId]) {
        setIdError(t('field.instance_id.duplicate'))
        return
      }
    }
    setBots((current) => ({
      ...current,
      [targetId]: {
        ...(editingId ? (current[targetId] ?? {}) : {}),
        enabled: current[targetId]?.enabled !== false,
        display_name: draft.display_name.trim() || defaultTelegramDisplayName(targetId),
        bot_token: editingId ? (current[targetId]?.bot_token ?? '') : '',
        api_base_url: draft.api_base_url,
        local_mode: draft.local_mode,
        max_download_mb: draft.max_download_mb,
        max_upload_mb: draft.max_upload_mb,
        upload_timeout_seconds: draft.upload_timeout_seconds,
        poll_timeout_seconds: draft.poll_timeout_seconds,
      },
    }))
    setSecretInputs((current) => {
      const next = { ...current }
      if (draft.token.trim()) next[tokenPath(targetId)] = draft.token.trim()
      else delete next[tokenPath(targetId)]
      return next
    })
    setNotice(null)
    notify({ message: t('notice.draft_applied') })
    closeEditor()
  }

  const removeBot = (id: string) => {
    void (async () => {
      const ok = await confirmRequest({
        title: t('confirm.remove', { id }),
        tone: 'danger',
        confirmLabel: t('action.remove_bot'),
      })
      if (!ok) return
      setBots((current) =>
        Object.fromEntries(Object.entries(current).filter(([key]) => key !== id)),
      )
      setSecretInputs((current) => {
        const next = { ...current }
        delete next[tokenPath(id)]
        return next
      })
      setNotice(null)
    })()
  }

  const handleDiscard = () => {
    setBots(structuredClone(serverBots))
    setSecretInputs({})
    setClearOverridePaths(new Set())
    setNotice(null)
  }

  const handleSave = async () => {
    if (saving || !isDirty) return
    const secrets: Record<string, string | null> = {}
    for (const [dotPath, value] of Object.entries(secretInputs)) {
      if (value) secrets[dotPath] = value
    }
    const payload: WebConfigPatchPayload = {
      changes: botsDirty ? { telegram: { bots } } : {},
      ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
      ...(clearOverridePaths.size > 0 ? { clear_overrides: [...clearOverridePaths] } : {}),
    }
    setSaving(true)
    setNotice(null)
    try {
      const result = webConfig.patch
        ? await webConfig.patch(payload)
        : await (async () => {
            const res = await webApi.request('/api/admin/config', {
              method: 'PATCH',
              body: JSON.stringify(payload),
            })
            await webConfig.refresh()
            return res
          })()
      const freshBots = readBots(webConfig.getSnapshot().config)
      setBots(structuredClone(freshBots))
      setSyncedJson(JSON.stringify(freshBots))
      setSecretInputs({})
      setClearOverridePaths(new Set())
      setNotice({ kind: 'success', text: formatPatchMessage(result, t) })
    } catch (error) {
      setNotice({
        kind: 'error',
        text: error instanceof Error ? error.message : t('notice.save_failed'),
      })
    } finally {
      setSaving(false)
    }
  }

  const overrideItems = useMemo(
    () =>
      (configSnapshot.overriddenFields ?? [])
        .filter((dotPath) => dotPath.startsWith('telegram.'))
        .map((dotPath) => ({
          path: dotPath,
          label: dotPath.slice('telegram.'.length),
          pending: clearOverridePaths.has(dotPath),
        })),
    [configSnapshot.overriddenFields, clearOverridePaths],
  )

  const toggleOverride = (dotPath: string) => {
    setClearOverridePaths((current) => {
      const next = new Set(current)
      if (next.has(dotPath)) next.delete(dotPath)
      else next.add(dotPath)
      return next
    })
    setNotice(null)
  }

  return (
    <SettingsPage data-cw-plugin-panel={TELEGRAM_PLUGIN_ID}>
      {configSnapshot.pendingRestart && (
        <NoticeBanner tone="warning" role="status">
          <TriangleAlert size={16} />
          {t('warning.pending_restart')}
        </NoticeBanner>
      )}
      <section className={styles.panelCard}>
        <header className={styles.panelHeader}>
          <h2 className={styles.panelTitle}>{t('panel.title')}</h2>
          <p className={styles.panelNote}>{t('panel.note')}</p>
        </header>
        {overrideItems.length > 0 && (
          <SettingsOverrideStrip
            items={overrideItems}
            title={t('override.title', { count: overrideItems.length })}
            restoreAllLabel={t('override.restore_all')}
            undoAllLabel={t('override.undo_all')}
            restoreItemLabel={(label) => t('override.restore_item', { label })}
            pendingItemLabel={(label) => t('override.pending_item', { label })}
            onToggle={toggleOverride}
            onToggleAll={() => {
              const allPending = overrideItems.every((item) => item.pending)
              setClearOverridePaths((current) => {
                const next = new Set(current)
                for (const item of overrideItems) {
                  if (allPending) next.delete(item.path)
                  else next.add(item.path)
                }
                return next
              })
              setNotice(null)
            }}
          />
        )}
        <div className={styles.settings}>
          <section className={styles.overview}>
            <div className={styles.overviewMeta}>
              <RadioTower size={20} />
              <b className={styles.overviewTitle}>
                {entries.length
                  ? t('overview.count', { count: entries.length })
                  : t('overview.empty')}
              </b>
            </div>
            <div className={styles.overviewActions}>
              <Tag tone="accent">{t('badge.hot_reload')}</Tag>
              <Button variant="outline" size="sm" onClick={openCreate}>
                <Plus size={14} />
                {t('action.add_bot')}
              </Button>
            </div>
          </section>

          {entries.length ? (
            <div className={styles.botList}>
              {entries.map(([id, bot]) => {
                const secretPath = tokenPath(id)
                const status = secretStatus[secretPath]
                return (
                  <article className={styles.botCard} key={id}>
                    <header className={styles.botHeader}>
                      <div className={styles.botMark}>
                        <Bot size={19} />
                      </div>
                      <span className={styles.botTitle}>
                        <b className={styles.botName}>{String(bot.display_name || id)}</b>
                        <code className={styles.botAddress}>
                          tg:{id}:{'{chat_id}'}
                        </code>
                      </span>
                      <Switch
                        checked={bot.enabled !== false}
                        onChange={(event) => updateBot(id, { enabled: event.target.checked })}
                      >
                        {t('action.enable')}
                      </Switch>
                      <Button size="sm" variant="ghost" onClick={() => openEdit(id)}>
                        {t('action.edit')}
                      </Button>
                      <IconButton
                        size="sm"
                        variant="ghost"
                        aria-label={t('action.remove_bot')}
                        title={t('action.remove_bot')}
                        onClick={() => removeBot(id)}
                      >
                        <Trash2 size={15} />
                      </IconButton>
                    </header>
                    <small className={styles.botStatus}>
                      {secretInputs[secretPath]
                        ? t('secret.pending')
                        : status?.configured
                          ? t('secret.configured', { last4: status.last4 ?? '' })
                          : t('secret.empty')}
                      {bot.local_mode ? ` · ${t('field.local_mode.label')}` : ''}
                    </small>
                  </article>
                )
              })}
            </div>
          ) : (
            <EmptyState className={styles.emptyState} message={t('empty.list')} />
          )}

          <div className={styles.note}>
            <b className={styles.noteTitle}>{t('note.title')}</b>
            <span className={styles.noteBody}>{t('note.body')}</span>
          </div>
        </div>
        {configSnapshot.overridePath && (
          <p className={styles.sourceNote}>
            {t('notice.config_meta', { env: '.env', override: configSnapshot.overridePath })}
          </p>
        )}
      </section>

      {notice && (
        <NoticeBanner
          tone={notice.kind === 'error' ? 'danger' : 'success'}
          role={notice.kind === 'error' ? 'alert' : 'status'}
        >
          {notice.text}
        </NoticeBanner>
      )}

      <StickyActionBar
        className={`${styles.saveBar} settings-save-bar`}
        sticky
        status={
          <span className={`${styles.saveState}${isDirty ? ` ${styles.saveStateDirty}` : ''}`}>
            {t(isDirty ? 'notice.dirty' : 'notice.synced')}
          </span>
        }
        save={{
          disabled: saving || !isDirty,
          onClick: () => void handleSave(),
          children: (
            <>
              <Save size={15} />
              {t(saving ? 'action.saving' : 'action.save_apply')}
            </>
          ),
        }}
        cancel={{
          disabled: saving || !isDirty,
          onClick: handleDiscard,
          children: t('action.discard'),
        }}
      />

      {editorOpen && draft && (
        <Drawer
          size="md"
          eyebrow={t('drawer.eyebrow')}
          title={t(editingId ? 'drawer.title.edit' : 'drawer.title.create')}
          description={t(editingId ? 'drawer.desc.edit' : 'drawer.desc.create')}
          closeLabel={t('action.close')}
          footer={
            <>
              <Button variant="ghost" onClick={closeEditor}>
                {t('action.cancel')}
              </Button>
              <Button variant="primary" onClick={applyBot}>
                {t('action.apply_draft')}
              </Button>
            </>
          }
          onDismiss={closeEditor}
        >
          <div className={styles.botFields}>
            {!editingId ? (
              <Field
                label={t('field.instance_id.label')}
                required
                error={resolvedIdError || undefined}
              >
                {(control) => (
                  <Input
                    {...control}
                    value={instanceId}
                    onChange={(event) => {
                      setInstanceId(event.target.value)
                      if (idError) setIdError('')
                    }}
                    aria-label={t('field.instance_id.label')}
                  />
                )}
              </Field>
            ) : (
              <Field label={t('field.instance_id.label')}>
                {(control) => <Input {...control} value={editingId} readOnly />}
              </Field>
            )}
            <Field label={t('field.display_name.label')}>
              {(control) => (
                <Input
                  {...control}
                  value={draft.display_name}
                  maxLength={80}
                  onChange={(event) => setDraft({ ...draft, display_name: event.target.value })}
                  placeholder={t('field.display_name.placeholder')}
                />
              )}
            </Field>
            <Field
              label={t('field.token.label')}
              hint={
                editingId && secretStatus[tokenPath(editingId)]?.configured
                  ? t('secret.configured', {
                      last4: secretStatus[tokenPath(editingId)]?.last4 ?? '',
                    })
                  : t('secret.empty')
              }
            >
              {(control) => (
                <SecretInput
                  {...control}
                  value={draft.token}
                  onChange={(event) => setDraft({ ...draft, token: event.target.value })}
                  showLabel={t('field.token.show')}
                  hideLabel={t('field.token.hide')}
                  clearLabel={t('field.token.clear')}
                  onClear={() => setDraft({ ...draft, token: '' })}
                  placeholder={
                    editingId && secretStatus[tokenPath(editingId)]?.configured
                      ? t('field.token.placeholder_configured', {
                          last4: secretStatus[tokenPath(editingId)]?.last4 ?? '',
                        })
                      : t('field.token.placeholder_empty')
                  }
                />
              )}
            </Field>
            <Field label={t('field.api_base_url.label')}>
              {(control) => (
                <Input
                  {...control}
                  value={draft.api_base_url}
                  onChange={(event) => setDraft({ ...draft, api_base_url: event.target.value })}
                />
              )}
            </Field>
            <Field label={t('field.poll_timeout_seconds.label')}>
              {(control) => (
                <Input
                  {...control}
                  type="number"
                  min={1}
                  max={50}
                  step={1}
                  value={draft.poll_timeout_seconds}
                  onChange={(event) =>
                    setDraft({ ...draft, poll_timeout_seconds: Number(event.target.value) })
                  }
                />
              )}
            </Field>
            <div className={styles.localModeWrap}>
              <Switch
                checked={draft.local_mode}
                onChange={(event) => setDraft({ ...draft, local_mode: event.target.checked })}
              >
                {t('field.local_mode.label')}
              </Switch>
              <small className={styles.localModeHint}>{t('field.local_mode.hint')}</small>
            </div>
            <Field label={t('field.max_download_mb.label')} hint={t('field.max_download_mb.hint')}>
              {(control) => (
                <Input
                  {...control}
                  type="number"
                  min={1}
                  max={2000}
                  step={1}
                  value={draft.max_download_mb}
                  onChange={(event) =>
                    setDraft({ ...draft, max_download_mb: Number(event.target.value) })
                  }
                />
              )}
            </Field>
            <Field label={t('field.max_upload_mb.label')} hint={t('field.max_upload_mb.hint')}>
              {(control) => (
                <Input
                  {...control}
                  type="number"
                  min={1}
                  max={2000}
                  step={1}
                  value={draft.max_upload_mb}
                  onChange={(event) =>
                    setDraft({ ...draft, max_upload_mb: Number(event.target.value) })
                  }
                />
              )}
            </Field>
            <Field
              label={t('field.upload_timeout_seconds.label')}
              hint={t('field.upload_timeout_seconds.hint')}
            >
              {(control) => (
                <Input
                  {...control}
                  type="number"
                  min={1}
                  max={3600}
                  step={1}
                  value={draft.upload_timeout_seconds}
                  onChange={(event) =>
                    setDraft({ ...draft, upload_timeout_seconds: Number(event.target.value) })
                  }
                />
              )}
            </Field>
          </div>
        </Drawer>
      )}
    </SettingsPage>
  )
}

export default TelegramSettingsPage
