import { useCallback, useEffect, useMemo, useState } from 'react'

import { t } from '../../i18n/admin'
import { pushAdminHistory } from '../adminHistory'
import { validateModelPrices } from './modelPricing'
import { loadSettingsDraft, loadSettingsGroup } from './settingsRowIdentity'
import type { AdminRequest, Json } from './types'

type SaveMessage = {
  kind: 'success' | 'error'
  text: string
}

type SettingsDraftOptions = {
  serverData: Json
  updateServerData: (data: Json) => void
  request: AdminRequest
}

const RETIRED_SETTINGS_GROUPS = new Set(['desktop_updates'])

function isSettingsLocation(): boolean {
  if (/^\/admin\/settings\/?$/.test(window.location.pathname)) return true
  return new URLSearchParams(window.location.search).get('section') === 'settings'
}

function selectedSettingsGroup() {
  const requested = new URLSearchParams(window.location.search).get('group') || 'llm'
  return RETIRED_SETTINGS_GROUPS.has(requested) ? 'llm' : requested
}

export function useSettingsDraft({ serverData, updateServerData, request }: SettingsDraftOptions) {
  const [draft, setDraft] = useState(() => loadSettingsDraft(serverData.config))
  const [syncedServerConfig, setSyncedServerConfig] = useState<Json>(() => serverData.config || {})
  const [group, setGroup] = useState(selectedSettingsGroup)
  const [secretInputs, setSecretInputs] = useState<Record<string, string>>({})
  const [clearOverridePaths, setClearOverridePaths] = useState<Set<string>>(new Set())
  const [message, setMessage] = useState<SaveMessage | null>(null)
  const [invalidJsonDrafts, setInvalidJsonDrafts] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  )
  const [saving, setSaving] = useState(false)

  // Keep clean groups aligned when `/api/admin/config` refreshes externally
  // (for example after saving a Tier 1 declarative panel or SSE config.patched),
  // without discarding edits inside dirty groups.
  useEffect(() => {
    const incoming = serverData.config || {}
    if (incoming === syncedServerConfig) return
    setSyncedServerConfig(incoming)
    setDraft((current) => {
      let next: Json | null = null
      for (const key of new Set([...Object.keys(incoming), ...Object.keys(current)])) {
        const prevGroup = syncedServerConfig[key] || {}
        const curGroup = current[key] || {}
        const nextGroup = incoming[key] || {}
        if (JSON.stringify(prevGroup) === JSON.stringify(nextGroup)) continue
        const hasLocalEdits = Object.keys(changedConfigFields(prevGroup, curGroup)).length > 0
        const hasSecrets = Object.entries(secretInputs).some(
          ([path, value]) => value && path.startsWith(`${key}.`),
        )
        const hasClears = [...clearOverridePaths].some((path) => path.startsWith(`${key}.`))
        if (!hasLocalEdits && !hasSecrets && !hasClears) {
          if (!next) next = { ...current }
          next[key] = loadSettingsGroup(key, nextGroup, curGroup)
        }
      }
      return next ?? current
    })
  }, [serverData.config, syncedServerConfig, secretInputs, clearOverridePaths])

  const dirtyGroups = useMemo(
    () => collectDirtyGroups(serverData, draft, secretInputs, clearOverridePaths),
    [clearOverridePaths, draft, secretInputs, serverData],
  )

  useEffect(() => {
    const warnAboutUnsavedChanges = (event: BeforeUnloadEvent) => {
      if (dirtyGroups.size > 0) event.preventDefault()
    }
    window.addEventListener('beforeunload', warnAboutUnsavedChanges)
    return () => window.removeEventListener('beforeunload', warnAboutUnsavedChanges)
  }, [dirtyGroups])

  useEffect(() => {
    const syncGroupFromLocation = () => {
      if (!isSettingsLocation()) return
      setGroup(selectedSettingsGroup())
      setInvalidJsonDrafts(new Map())
      setMessage(null)
    }
    window.addEventListener('popstate', syncGroupFromLocation)
    return () => window.removeEventListener('popstate', syncGroupFromLocation)
  }, [])

  const setInvalidJsonText = useCallback((path: string, text: string | undefined) => {
    setInvalidJsonDrafts((current) => {
      if (current.get(path) === text) return current
      const next = new Map(current)
      if (text === undefined) next.delete(path)
      else next.set(path, text)
      return next
    })
  }, [])

  const change = useCallback(
    (key: string, value: unknown) => {
      setClearOverridePaths((current) => withoutValue(current, `${group}.${key}`))
      setDraft((current) => ({ ...current, [group]: { ...current[group], [key]: value } }))
    },
    [group],
  )

  const selectGroup = useCallback((nextGroup: string) => {
    setGroup(nextGroup)
    setInvalidJsonDrafts(new Map())
    setMessage(null)
    const params = new URLSearchParams(window.location.search)
    params.delete('section')
    params.set('group', nextGroup)
    const nextPath = window.location.pathname.startsWith('/admin')
      ? '/admin/settings'
      : window.location.pathname
    pushAdminHistory(`${nextPath}?${params.toString()}`)
  }, [])

  const changeProvider = useCallback(
    (index: number, key: string, value: unknown) => {
      const providers = [...(draft.llm?.managed_providers || [])]
      providers[index] = { ...providers[index], [key]: value }
      change('managed_providers', providers)
    },
    [change, draft],
  )

  const toggleClearOverride = useCallback((path: string) => {
    setClearOverridePaths((current) => {
      const next = new Set(current)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }, [])

  const resetGroup = useCallback(() => {
    const restored = loadSettingsGroup(group, serverData.config[group] || {}, draft[group])
    setDraft((current) => ({ ...current, [group]: restored }))
    setSecretInputs((current) => omitGroupEntries(current, group))
    setClearOverridePaths((current) => omitGroupPaths(current, group))
    setInvalidJsonDrafts(new Map())
    setMessage(null)
  }, [draft, group, serverData])

  const save = useCallback(async (): Promise<boolean> => {
    const validationMessage = settingsValidationMessage(group, draft, invalidJsonDrafts)
    if (validationMessage) {
      setMessage({ kind: 'error', text: validationMessage })
      return false
    }
    if (!dirtyGroups.has(group)) return true

    const beforeGroup = structuredClone(serverData.config?.[group] || {})
    const afterGroup = structuredClone(draft[group] || {})
    setSaving(true)
    setMessage(null)
    try {
      const result = await request<Json>('/api/admin/config', {
        method: 'PATCH',
        body: JSON.stringify(
          buildConfigPatch(group, beforeGroup, afterGroup, secretInputs, clearOverridePaths),
        ),
      })
      const savedMessage = configSavedMessage(result)
      setSecretInputs((current) => omitGroupEntries(current, group))
      setClearOverridePaths((current) => omitGroupPaths(current, group))
      setMessage({ kind: 'success', text: savedMessage })
      const refreshed = await request<Json>('/api/admin/config')
      updateServerData(refreshed)
      const restored = loadSettingsGroup(group, refreshed.config[group] || {}, draft[group])
      setDraft((current) => ({ ...current, [group]: restored }))
      setInvalidJsonDrafts(new Map())
      return true
    } catch (saveError) {
      setMessage({
        kind: 'error',
        text: saveError instanceof Error ? saveError.message : t('保存失败'),
      })
      return false
    } finally {
      setSaving(false)
    }
  }, [
    clearOverridePaths,
    dirtyGroups,
    draft,
    group,
    invalidJsonDrafts,
    request,
    secretInputs,
    serverData,
    updateServerData,
  ])

  const isHot = useCallback(
    (path: string) =>
      (serverData?.hot_reloadable || []).some(
        (item: string) => path === item || path.startsWith(`${item}.`),
      ),
    [serverData],
  )

  return {
    change,
    changeProvider,
    clearOverridePaths,
    dirtyGroups,
    draft,
    group,
    invalidJsonDrafts,
    isHot,
    message,
    resetGroup,
    save,
    saving,
    secretInputs,
    selectGroup,
    setInvalidJsonText,
    setSecretInputs,
    toggleClearOverride,
  }
}

function collectDirtyGroups(
  serverData: Json | null,
  draft: Json | null,
  secretInputs: Record<string, string>,
  clearOverridePaths: Set<string>,
) {
  const dirty = new Set<string>()
  if (!serverData || !draft) return dirty
  for (const key of Object.keys(draft)) {
    if (
      Object.keys(changedConfigFields(serverData.config?.[key] || {}, draft[key] || {})).length > 0
    ) {
      dirty.add(key)
    }
  }
  for (const [path, value] of Object.entries(secretInputs)) {
    if (value) dirty.add(path.split('.')[0])
  }
  for (const path of clearOverridePaths) dirty.add(path.split('.')[0])
  return dirty
}

function settingsValidationMessage(
  group: string,
  draft: Json,
  invalidJsonDrafts: ReadonlyMap<string, string>,
) {
  if (invalidJsonDrafts.size > 0) return t('请先修正标出的 JSON 格式。')
  const maxTokens = Number(draft.llm?.max_tokens)
  if (group === 'llm' && (!Number.isInteger(maxTokens) || maxTokens <= 0)) {
    return t('单次输出上限必须是正整数。')
  }
  if (group === 'llm') {
    for (const provider of draft.llm?.managed_providers || []) {
      const models = Array.isArray(provider.model_capabilities) ? provider.model_capabilities : []
      const ids = models.map((item: Json) => String(item.model || '').trim())
      if (ids.some((model: string) => !model)) return t('模型能力声明必须填写模型 ID。')
      if (new Set(ids).size !== ids.length) return t('同一个 Provider 中不能重复声明模型能力。')
      if (models.some((item: Json) => item.video && !item.vision))
        return t('支持视频的模型也必须支持图片理解。')
    }
    const pricingError = validateModelPrices(draft.llm?.model_prices)
    if (pricingError === 'identity') return t('模型定价必须填写 Provider 和模型 ID。')
    if (pricingError === 'currency') return t('模型定价币种必须是三个英文字母。')
    if (pricingError === 'rates') return t('输入价和输出价必须是非负数。')
    if (pricingError === 'cached_rate') return t('缓存输入价必须留空或填写非负数。')
    if (pricingError === 'duplicate') return t('同一个 Provider 中不能重复配置模型价格。')
  }
  return ''
}

function buildConfigPatch(
  group: string,
  before: Json,
  after: Json,
  secretInputs: Record<string, string>,
  clearOverridePaths: Set<string>,
) {
  const changedFields = changedConfigFields(before, after)
  return {
    changes: Object.keys(changedFields).length > 0 ? { [group]: changedFields } : {},
    secrets: Object.fromEntries(
      Object.entries(secretInputs).filter(
        ([path, value]) => path.startsWith(`${group}.`) && value !== '',
      ),
    ),
    clear_overrides: [...clearOverridePaths].filter((path) => path.startsWith(`${group}.`)),
  }
}

function configSavedMessage(result: Json) {
  const hotCount = result.applied_now?.length || 0
  const restartCount = result.requires_restart?.length || 0
  if (hotCount && restartCount) {
    return t('已保存：{{hot}} 项立即生效，{{restart}} 项等待重启。', {
      hot: hotCount,
      restart: restartCount,
    })
  }
  if (hotCount) return t('已保存，{{count}} 项修改已立即生效。', { count: hotCount })
  if (restartCount) {
    return t('已保存，{{count}} 项修改将在安全重启后生效。', {
      count: restartCount,
    })
  }
  return t('配置没有变化。')
}

function changedConfigFields(before: Json, after: Json): Json {
  return Object.fromEntries(
    Object.entries(after).filter(
      ([key, value]) => JSON.stringify(value) !== JSON.stringify(before[key]),
    ),
  )
}

function omitGroupEntries(entries: Record<string, string>, group: string): Record<string, string> {
  return Object.fromEntries(
    Object.entries(entries).filter(([path]) => !path.startsWith(`${group}.`)),
  )
}

function omitGroupPaths(paths: Set<string>, group: string): Set<string> {
  return new Set([...paths].filter((path) => !path.startsWith(`${group}.`)))
}

function withoutValue(values: Set<string>, value: string): Set<string> {
  if (!values.has(value)) return values
  const next = new Set(values)
  next.delete(value)
  return next
}
