import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { Save, TriangleAlert } from 'lucide-react'
import {
  NoticeBanner,
  SchemaForm,
  SettingsOverrideStrip,
  SettingsPage,
  StickyActionBar,
  type SchemaFormCard,
  type SchemaFormLabels,
  type SchemaFormSecretStatus,
} from '@coworker/ui/patterns'
import type {
  DeclarativeConfigUi,
  DeclarativeFieldSchema,
  UiManifestPluginEntry,
  WebConfigPatchPayload,
  WebLanguage,
} from '@coworker/web-contracts'
import { t, useAdminI18n } from '../i18n/admin'
import { isPathHotReloadable } from '../provider/configMirror'
import { useNavigationGuard } from '../admin/useAdminNavigation'
import { Loading } from '../admin/primitives'
import { toWebLanguage, useWebPluginHost } from '../runtime/WebPluginHostContext'
import css from './DeclarativeSettingsRenderer.module.css'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function allFields(configUi: DeclarativeConfigUi): DeclarativeFieldSchema[] {
  return configUi.cards.flatMap((card) => card.fields)
}

function bindingSection(
  config: Readonly<Record<string, unknown>>,
  binding: DeclarativeConfigUi['binding'],
): Record<string, unknown> {
  if (binding.mode === 'legacy_group') {
    const section = config[binding.group]
    return isRecord(section) ? section : {}
  }
  const plugins = isRecord(config.plugins) ? config.plugins : {}
  const pluginConfigs = isRecord(plugins.config) ? plugins.config : {}
  const section = pluginConfigs[binding.pluginId]
  return isRecord(section) ? section : {}
}

function fieldDotPath(binding: DeclarativeConfigUi['binding'], key: string): string {
  return binding.mode === 'legacy_group'
    ? `${binding.group}.${key}`
    : `plugins.config.${binding.pluginId}.${key}`
}

function defaultValueForField(field: DeclarativeFieldSchema): unknown {
  switch (field.type) {
    case 'boolean':
      return false
    case 'string_list':
      return []
    case 'json':
      return {}
    default:
      return ''
  }
}

function pickInitialDraft(
  section: Record<string, unknown>,
  fields: readonly DeclarativeFieldSchema[],
): Record<string, unknown> {
  const draft: Record<string, unknown> = {}
  for (const field of fields) {
    if (field.type === 'secret') continue
    draft[field.key] = Object.prototype.hasOwnProperty.call(section, field.key)
      ? structuredClone(section[field.key])
      : defaultValueForField(field)
  }
  return draft
}

function changedDraftFields(
  serverSection: Record<string, unknown>,
  draft: Record<string, unknown>,
  fields: readonly DeclarativeFieldSchema[],
): Record<string, unknown> {
  const diff: Record<string, unknown> = {}
  for (const field of fields) {
    if (field.type === 'secret') continue
    const nextVal = draft[field.key]
    const prevVal = Object.prototype.hasOwnProperty.call(serverSection, field.key)
      ? serverSection[field.key]
      : defaultValueForField(field)
    if (JSON.stringify(nextVal) !== JSON.stringify(prevVal)) {
      diff[field.key] = nextVal
    }
  }
  return diff
}

function patchSummaryMessage(result: unknown): string {
  const rec = isRecord(result) ? result : {}
  const hotCount = Array.isArray(rec.applied_now) ? rec.applied_now.length : 0
  const restartCount = Array.isArray(rec.requires_restart) ? rec.requires_restart.length : 0
  if (hotCount && restartCount) {
    return t('已保存：{{hot}} 项立即生效，{{restart}} 项等待重启。', {
      hot: hotCount,
      restart: restartCount,
    })
  }
  if (hotCount) return t('已保存，{{count}} 项修改已立即生效。', { count: hotCount })
  if (restartCount) {
    return t('已保存，{{count}} 项修改将在安全重启后生效。', { count: restartCount })
  }
  return t('配置没有变化。')
}

export function buildDeclarativeSearchTerms(
  entry: UiManifestPluginEntry,
  configUi: DeclarativeConfigUi,
): string[] {
  const terms = new Set<string>([entry.id, configUi.navId])
  const collectKey = (key?: string) => {
    if (!key) return
    terms.add(key)
    const zh = entry.locales?.['zh-CN']?.[key]
    const en = entry.locales?.en?.[key]
    if (zh) terms.add(zh)
    if (en) terms.add(en)
  }
  collectKey(configUi.titleKey)
  collectKey(configUi.descriptionKey)
  for (const card of configUi.cards) {
    collectKey(card.titleKey)
    collectKey(card.descriptionKey)
    for (const field of card.fields) {
      terms.add(field.key)
      collectKey(field.labelKey)
      collectKey(field.hintKey)
    }
  }
  return [...terms]
}

export function DeclarativeSettingsRenderer({ entry }: { readonly entry: UiManifestPluginEntry }) {
  const configUi = entry.declarativeConfig
  const webHost = useWebPluginHost()
  const { language } = useAdminI18n()
  const webLang: WebLanguage = toWebLanguage(language)
  const mirror = webHost?.provider.configMirror

  const snapshot = useSyncExternalStore(
    (listener) => (mirror ? mirror.subscribe(listener) : () => undefined),
    () =>
      mirror
        ? mirror.getSnapshot()
        : {
            loaded: false,
            config: {},
            overrides: {},
            secretStatus: {},
            pendingRestart: false,
            error: null,
            overriddenFields: [],
            hotReloadable: [],
            overridePath: '',
          },
  )

  useEffect(() => {
    if (mirror && !mirror.getSnapshot().loaded) {
      void mirror.refresh()
    }
  }, [mirror])

  const fields = useMemo(() => (configUi ? allFields(configUi) : []), [configUi])
  const hasEditableFields = fields.length > 0

  const serverSection = useMemo(
    () => (configUi ? bindingSection(snapshot.config, configUi.binding) : {}),
    [snapshot.config, configUi],
  )
  const overrideSection = useMemo(
    () => (configUi ? bindingSection(snapshot.overrides, configUi.binding) : {}),
    [snapshot.overrides, configUi],
  )

  const [draft, setDraft] = useState<Record<string, unknown>>({})
  const [initializedFor, setInitializedFor] = useState<string>('')
  const [syncedSection, setSyncedSection] = useState<Record<string, unknown>>({})
  const [syncedSectionJson, setSyncedSectionJson] = useState<string>('')
  const [secretInputs, setSecretInputs] = useState<Record<string, string>>({})
  const [clearOverridePaths, setClearOverridePaths] = useState<Set<string>>(() => new Set())
  const [invalidJsonDrafts, setInvalidJsonDrafts] = useState<Map<string, string>>(() => new Map())
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)
  const [hashTarget, setHashTarget] = useState(() => ({
    hash: window.location.hash,
    seq: 0,
  }))

  const serverSectionJson = useMemo(() => JSON.stringify(serverSection), [serverSection])
  const identityKey = `${entry.id}:${entry.contributionId}:${entry.rev}`
  useEffect(() => {
    if (!snapshot.loaded || !configUi) return
    if (initializedFor !== identityKey) {
      setDraft(pickInitialDraft(serverSection, fields))
      setSyncedSection(serverSection)
      setSyncedSectionJson(serverSectionJson)
      setSecretInputs({})
      setClearOverridePaths(new Set())
      setInvalidJsonDrafts(new Map())
      setNotice(null)
      setInitializedFor(identityKey)
      return
    }
    if (serverSectionJson === syncedSectionJson) return
    const hasDraftDiff = Object.keys(changedDraftFields(syncedSection, draft, fields)).length > 0
    const hasSecrets = Object.values(secretInputs).some((value) => value !== '')
    if (
      !hasDraftDiff &&
      !hasSecrets &&
      clearOverridePaths.size === 0 &&
      invalidJsonDrafts.size === 0
    ) {
      setDraft(pickInitialDraft(serverSection, fields))
      setSyncedSection(serverSection)
      setSyncedSectionJson(serverSectionJson)
    }
  }, [
    snapshot.loaded,
    configUi,
    identityKey,
    initializedFor,
    serverSection,
    serverSectionJson,
    syncedSection,
    syncedSectionJson,
    draft,
    secretInputs,
    clearOverridePaths,
    invalidJsonDrafts,
    fields,
  ])

  useEffect(() => {
    const syncHash = () =>
      setHashTarget((current) => ({ hash: window.location.hash, seq: current.seq + 1 }))
    window.addEventListener('popstate', syncHash)
    window.addEventListener('hashchange', syncHash)
    return () => {
      window.removeEventListener('popstate', syncHash)
      window.removeEventListener('hashchange', syncHash)
    }
  }, [])

  // Highlight `#setting-<field>` deep links from settings search or command palette.
  useEffect(() => {
    const targetId = hashTarget.hash.startsWith('#') ? hashTarget.hash.slice(1) : ''
    if (!targetId.startsWith('setting-')) return
    let timer: number | undefined
    const frame = window.requestAnimationFrame(() => {
      const target = document.getElementById(targetId)
      if (!target) return
      target.scrollIntoView({ behavior: 'smooth', block: 'center' })
      target.classList.add(css.highlightRow)
      timer = window.setTimeout(() => target.classList.remove(css.highlightRow), 2200)
    })
    return () => {
      window.cancelAnimationFrame(frame)
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [entry.id, snapshot.loaded, hashTarget])

  const resolveText = (key: string): string => {
    if (webHost) {
      const translated = webHost.provider.translate(entry.id, key, undefined, webLang)
      if (translated !== key) return translated
    }
    return entry.locales?.[webLang]?.[key] ?? key
  }

  const changedValues = useMemo(
    () => (initializedFor === identityKey ? changedDraftFields(serverSection, draft, fields) : {}),
    [initializedFor, identityKey, serverSection, draft, fields],
  )
  const pendingSecrets = useMemo(
    () => Object.entries(secretInputs).filter(([, value]) => value !== ''),
    [secretInputs],
  )
  const isDirty =
    Object.keys(changedValues).length > 0 ||
    pendingSecrets.length > 0 ||
    clearOverridePaths.size > 0 ||
    invalidJsonDrafts.size > 0

  useNavigationGuard(`declarative:${configUi?.navId ?? entry.id}`, isDirty)

  useEffect(() => {
    if (!isDirty) return
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
    }
    window.addEventListener('beforeunload', warnBeforeUnload)
    return () => window.removeEventListener('beforeunload', warnBeforeUnload)
  }, [isDirty])

  if (!configUi) return null
  if (!snapshot.loaded) {
    return <Loading error={snapshot.error ?? ''} />
  }

  const cards: SchemaFormCard[] = configUi.cards.map((card) => ({
    ...card,
    fields: card.fields.map((field) => ({
      ...field,
      hotReload:
        field.hotReload !== undefined
          ? field.hotReload
          : isPathHotReloadable(snapshot.hotReloadable, fieldDotPath(configUi.binding, field.key)),
    })),
  }))

  const secretStatusByKey: Record<string, SchemaFormSecretStatus | undefined> = {}
  for (const field of fields) {
    if (field.type !== 'secret') continue
    const raw = snapshot.secretStatus[fieldDotPath(configUi.binding, field.key)]
    if (isRecord(raw)) {
      secretStatusByKey[field.key] = {
        configured: Boolean(raw.configured),
        last4: typeof raw.last4 === 'string' ? raw.last4 : '',
      }
    }
  }

  const overrideItems =
    configUi.binding.mode === 'legacy_group'
      ? fields
          .map((field) => {
            const path = fieldDotPath(configUi.binding, field.key)
            const overridden =
              (snapshot.overriddenFields ?? []).includes(path) ||
              Object.prototype.hasOwnProperty.call(overrideSection, field.key)
            if (!overridden) return null
            return {
              path,
              label: resolveText(field.labelKey),
              pending: clearOverridePaths.has(path),
            }
          })
          .filter((item): item is NonNullable<typeof item> => item !== null)
      : []

  const formLabels: SchemaFormLabels = {
    hotReload: t('热更新生效'),
    restartRequired: t('修改后需安全重启'),
    partialHotReload: t('部分修改立即生效'),
    showSecret: t('显示密钥'),
    hideSecret: t('隐藏密钥'),
    clearSecret: t('清除密钥'),
    secretConfigured: (last4) => t('当前已配置 · 尾号 {{last4}}', { last4 }),
    secretUnset: t('当前未配置'),
    secretKeepPlaceholder: (last4) => t('••••••••{{last4}}（留空保留）', { last4 }),
    addListItem: t('添加规则'),
    removeListItem: (value) => t('删除匹配规则 {{item}}', { item: value }),
    emptyList: t('暂无条目'),
    invalidJson: t('JSON 格式无效；修正后才能保存这个字段。'),
    enabled: t('已开启'),
    disabled: t('已关闭'),
    noFieldsHint: t('该插件当前无需额外配置参数。'),
  }

  const toggleClearOverride = (path: string) => {
    setClearOverridePaths((current) => {
      const next = new Set(current)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const handleFieldChange = (key: string, value: unknown) => {
    const path = fieldDotPath(configUi.binding, key)
    setClearOverridePaths((current) => {
      if (!current.has(path)) return current
      const next = new Set(current)
      next.delete(path)
      return next
    })
    setDraft((current) => ({ ...current, [key]: value }))
  }

  const handleDiscard = () => {
    setDraft(pickInitialDraft(serverSection, fields))
    setSecretInputs({})
    setClearOverridePaths(new Set())
    setInvalidJsonDrafts(new Map())
    setNotice(null)
  }

  const handleSave = async () => {
    if (!mirror || !isDirty) return
    if (invalidJsonDrafts.size > 0) {
      setNotice({ kind: 'error', text: t('请先修正标出的 JSON 格式。') })
      return
    }
    const validateFields = (): string | null => {
      for (const field of fields) {
        if (field.visibleWhen && draft[field.visibleWhen.key] !== field.visibleWhen.equals) {
          continue
        }
        const label = resolveText(field.labelKey)
        if (field.type === 'secret') {
          const configured = Boolean(secretStatusByKey[field.key]?.configured)
          if (field.required && !configured && !(secretInputs[field.key] ?? '').trim()) {
            return t('{{field}} 不能为空。', { field: label })
          }
          continue
        }
        const val = draft[field.key]
        if (field.required) {
          if (
            val === '' ||
            val === null ||
            val === undefined ||
            (Array.isArray(val) && val.length === 0)
          ) {
            return t('{{field}} 不能为空。', { field: label })
          }
        }
        if (field.type === 'number' || field.type === 'integer') {
          const hadNumericDefault = typeof serverSection[field.key] === 'number'
          if (
            (val === '' || val === null || val === undefined) &&
            !hadNumericDefault &&
            !field.required
          ) {
            continue
          }
          if (typeof val !== 'number' || !Number.isFinite(val)) {
            return t('{{field}} 必须是有效数字。', { field: label })
          }
          if (field.type === 'integer' && !Number.isInteger(val)) {
            return t('{{field}} 必须是整数。', { field: label })
          }
          if (field.min !== undefined && val < field.min) {
            return t('{{field}} 不能小于 {{min}}。', { field: label, min: field.min })
          }
          if (field.max !== undefined && val > field.max) {
            return t('{{field}} 不能大于 {{max}}。', { field: label, max: field.max })
          }
        }
      }
      return null
    }
    const validationError = validateFields()
    if (validationError) {
      setNotice({ kind: 'error', text: validationError })
      return
    }

    let payload: WebConfigPatchPayload
    if (configUi.binding.mode === 'legacy_group') {
      const secrets: Record<string, string | null> = {}
      for (const [key, value] of pendingSecrets) {
        secrets[fieldDotPath(configUi.binding, key)] = value
      }
      payload = {
        changes:
          Object.keys(changedValues).length > 0 ? { [configUi.binding.group]: changedValues } : {},
        ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
        ...(clearOverridePaths.size > 0 ? { clear_overrides: [...clearOverridePaths] } : {}),
      }
    } else {
      const nextPluginFields: Record<string, unknown> = { ...changedValues }
      for (const [key, value] of pendingSecrets) {
        nextPluginFields[key] = value
      }
      payload = {
        changes:
          Object.keys(nextPluginFields).length > 0
            ? { plugins: { config: { [configUi.binding.pluginId]: nextPluginFields } } }
            : {},
      }
    }

    setSaving(true)
    setNotice(null)
    try {
      const result = await mirror.patch(payload)
      const freshSection = bindingSection(mirror.getSnapshot().config, configUi.binding)
      setDraft(pickInitialDraft(freshSection, fields))
      setSyncedSection(freshSection)
      setSyncedSectionJson(JSON.stringify(freshSection))
      setSecretInputs({})
      setClearOverridePaths(new Set())
      setInvalidJsonDrafts(new Map())
      setNotice({ kind: 'success', text: patchSummaryMessage(result) })
    } catch (error) {
      // Preserve draft, secret inputs, and pending clears so the admin can fix and retry.
      setNotice({
        kind: 'error',
        text: error instanceof Error ? error.message : t('保存失败'),
      })
    } finally {
      setSaving(false)
    }
  }

  return (
    <SettingsPage data-cw-declarative-settings={entry.id}>
      {snapshot.pendingRestart && (
        <NoticeBanner tone="warning" role="status">
          <TriangleAlert size={16} />
          {t('存在等待重启的修改')}
        </NoticeBanner>
      )}
      {overrideItems.length > 0 && (
        <SettingsOverrideStrip
          items={overrideItems}
          title={t('管理端覆盖（{{count}} 项已脱离环境变量继承，可随时恢复）', {
            count: overrideItems.length,
          })}
          restoreAllLabel={t('全部恢复继承')}
          undoAllLabel={t('撤销全部恢复')}
          restoreItemLabel={(label) => `${t('恢复继承')}：${label}`}
          pendingItemLabel={(label) => `${t('保存后恢复继承')}：${label}`}
          onToggle={toggleClearOverride}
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
          }}
        />
      )}
      <SchemaForm
        cards={cards}
        values={draft}
        onChange={handleFieldChange}
        secretInputs={secretInputs}
        onSecretChange={(key, value) =>
          setSecretInputs((current) => ({ ...current, [key]: value }))
        }
        secretStatus={secretStatusByKey}
        invalidJsonDrafts={invalidJsonDrafts}
        onInvalidJsonChange={(key, text) =>
          setInvalidJsonDrafts((current) => {
            if (current.get(key) === text) return current
            const next = new Map(current)
            if (text === undefined) next.delete(key)
            else next.set(key, text)
            return next
          })
        }
        resolveText={resolveText}
        labels={formLabels}
        disabled={saving}
      />
      {snapshot.overridePath && hasEditableFields && (
        <p className={css.pageMeta}>
          {t('有效配置来自 {{env}}{{providers}}，并由 {{override}} 覆盖。', {
            env: '.env',
            providers: '',
            override: snapshot.overridePath,
          })}
        </p>
      )}
      {notice && (
        <NoticeBanner
          tone={notice.kind === 'error' ? 'danger' : 'success'}
          role={notice.kind === 'error' ? 'alert' : 'status'}
        >
          {notice.text}
        </NoticeBanner>
      )}
      {hasEditableFields && (
        <StickyActionBar
          className={css.saveBar}
          sticky
          status={
            <span className={`${css.saveState}${isDirty ? ` ${css.saveStateDirty}` : ''}`}>
              {t(isDirty ? '有未保存修改' : '当前分组已同步')}
            </span>
          }
          save={{
            disabled: saving || !isDirty || invalidJsonDrafts.size > 0,
            onClick: () => void handleSave(),
            children: (
              <>
                <Save size={15} />
                {t(saving ? '正在保存…' : '保存覆盖')}
              </>
            ),
          }}
          cancel={{
            disabled: saving || !isDirty,
            onClick: handleDiscard,
            children: t('放弃本组修改'),
          }}
        />
      )}
    </SettingsPage>
  )
}
