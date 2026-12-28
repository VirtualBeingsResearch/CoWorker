import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { AGENT_USER_ID, type TriggerKind, type TriggerRecord } from '@coworker/contracts'
import { spriteMemoryOwner } from '@coworker/memory'
import type {
  ChannelProgressCoordinator,
  ChannelRegistry,
  ChannelTrafficStore,
  OpenAIChannel,
  TelegramChannelManager,
  WeComChannelManager,
  WeixinChannelManager,
} from '@coworker/channels'
import {
  type AgentRuntime,
  AlarmStore,
  BubbleManager,
  bubbleToDict,
  type CommunicationTokenRegistry,
  CommandProbeTriggerSource,
  completedBubbleSummaries,
  CronTriggerSource,
  estimateMessageTokens,
  FileWatchTriggerSource,
  getLogger,
  HttpPollTriggerSource,
  IdleTriggerSource,
  InboxWatcher,
  InteractionLogStore,
  isValidSpriteId,
  LifecycleTriggerSource,
  loadAdminOverrides,
  loadMarkdownAsset,
  loadTriggerRuntimeConfig,
  MessageTriggerSource,
  type ModelPriceSpec,
  NoReplyTriggerSource,
  readIdentityField,
  type RelayClient,
  renderQrPng,
  resolveSpriteWorkspace,
  type RuntimeConfig,
  saveAdminOverrides,
  ShortTermMemory,
  SpriteError,
  type SpriteManager,
  type SpriteManifest,
  spriteAlarmsPath,
  spriteBubbleLogsDir,
  spriteIdentityDir,
  spriteLogsDir,
  spriteParticipantId,
  spriteShortTermSnapshotPath,
  spriteUsageStatsPath,
  spriteTasksPath,
  SubconsciousModeLoader,
  type SubconsciousScheduler,
  type UsageReportSubjectMeta,
  UsageStatsStore,
  TaskStore,
  TimeTriggerSource,
  tr,
  TriggerEngine,
  type TunnelManager,
  WebhookTriggerSource,
} from '@coworker/core'
import type { CoworkerPluginHost } from '@coworker/plugin-host'
import type { WebSearchProviderConfig } from '@coworker/plugin-tool-web-search'
import { ADMIN_CONFIG_PATCHED_EVENT } from '@coworker/server-contracts'
import { WEIXIN_MANAGER_SERVICE, WEIXIN_PLUGIN_ID } from '../../plugins/weixinPlugin.js'
import type { ServerPluginDispatchers } from '../../plugins/serverRuntimeDispatchers.js'
import {
  AdminConfigError,
  buildEffectiveConfig,
  type AdminConfigHotHooks,
} from '../../adminConfigSnapshot.js'
import { AdminAuditStore } from '../../auditLog.js'
import { locateBackupFile, memoryDbDirOf, resolveBackupSearchDirs } from '../../backupHelpers.js'
import type { StreamHub } from '../../streamHub.js'
import {
  CONTENT_FILENAME,
  EDITABLE_CONTENT_SUFFIXES,
  MAX_CONTENT_FILE_BYTES,
  requestSourceIp,
  SAFE_SLUG,
  adminText,
  formatShortTermMessages,
} from './helpers.js'

const log = getLogger('server.adminRoutes')

export interface AdminRouterOptions {
  config: RuntimeConfig
  inheritedConfig?: RuntimeConfig
  runtime: AgentRuntime
  tokens: CommunicationTokenRegistry
  streamHub: StreamHub
  channels?: ChannelRegistry
  progressCoordinator?: ChannelProgressCoordinator
  openaiChannel?: OpenAIChannel
  telegramManager?: TelegramChannelManager
  wecomManager?: WeComChannelManager
  weixinManager?: WeixinChannelManager
  alarms?: AlarmStore
  bubbles?: BubbleManager
  subconscious?: SubconsciousScheduler
  sprites?: SpriteManager
  auditStore?: AdminAuditStore
  /** Directories searched for emergency backups; derived from the config when omitted. */
  backupDirs?: readonly string[]
  trafficStore?: ChannelTrafficStore
  interactionLogStore?: InteractionLogStore
  workspaceRoot?: string
  adminToken?: string
  resolvedDirs?: {
    identityDir?: string
    skillsDir?: string
    palacesDir?: string
    subconsciousDir?: string
    logsDir?: string
  }
  relayClient?: RelayClient
  tunnelManager?: TunnelManager
  pluginHost?: CoworkerPluginHost
  pluginDispatchers?: ServerPluginDispatchers
  getTunnelUrl?: () => string
  onWebSearchChange?: (next: WebSearchProviderConfig) => void | Promise<void>
  onBubbleThinkingChange?: (thinking: boolean) => void
}

/** The main line or one sprite, as resolved from the admin `?sprite=` query. */
export type AdminSubject =
  | {
      kind: 'main'
      spriteId: null
      manifest: null
      archived: false
      runtime: AgentRuntime
      memoryOwner: string
      tasks: TaskStore | null
      alarms: AlarmStore
      bubbles: BubbleManager
      subconscious: SubconsciousScheduler | null
      logsDir: string
      interactionLogStore: InteractionLogStore
    }
  | {
      kind: 'sprite'
      spriteId: string
      manifest: SpriteManifest
      archived: boolean
      runtime: AgentRuntime | null
      memoryOwner: string
      tasks: TaskStore | null
      alarms: AlarmStore | null
      bubbles: BubbleManager | null
      subconscious: SubconsciousScheduler | null
      logsDir: string
      interactionLogStore: InteractionLogStore
    }

/**
 * The shared state and helpers behind createAdminRouter. One instance is
 * created per router and the returned functions/collections keep their identity
 * across requests (and later, across the extracted route modules).
 */
export function createAdminContext(options: AdminRouterOptions) {
  const {
    config,
    runtime,
    tokens,
    streamHub,
    channels,
    progressCoordinator,
    openaiChannel,
    telegramManager,
    wecomManager,
    weixinManager,
    relayClient,
    tunnelManager,
    pluginHost,
    pluginDispatchers,
  } = options
  const inheritedConfig = structuredClone(options.inheritedConfig ?? config)
  const alarms = options.alarms ?? runtime.alarms ?? new AlarmStore(':memory:')
  const bubbles = options.bubbles ?? runtime.bubbles ?? new BubbleManager()
  const subconscious = options.subconscious ?? runtime.subconscious ?? undefined
  const sprites = options.sprites
  const workspaceRoot =
    options.workspaceRoot ?? process.env['COWORKER_WORKSPACE_PATH']?.trim() ?? process.cwd()
  const identityDir = options.resolvedDirs?.identityDir ?? path.join(config.dataDir, 'identity')
  const logsDir = options.resolvedDirs?.logsDir ?? path.join(config.dataDir, 'logs')
  const auditStore =
    options.auditStore ?? new AdminAuditStore(path.join(logsDir, 'admin_audit.jsonl'))
  const trafficStore = options.trafficStore ?? channels?.traffic
  const interactionLogStore = options.interactionLogStore ?? new InteractionLogStore(logsDir)
  const adminToken = (options.adminToken ?? process.env['ADMIN__TOKEN'] ?? '').trim()
  const startedAt = new Date().toISOString()
  const pendingRestartReasons = new Set<string>()
  // Emergency backups are read next to the short-term snapshot and, for
  // installations that ran earlier TypeScript versions, from `<dataDir>/backups`.
  const backupDirs =
    options.backupDirs ??
    resolveBackupSearchDirs({
      dataDir: config.dataDir,
      memoryDbDir: memoryDbDirOf({
        config: inheritedConfig,
        adminToken,
        workspaceRoot,
      }),
    })
  const remoteCatalogCache = new Map<
    string,
    { models: string[]; fetchedAt: string | null; error: string | null }
  >()

  const isRestartPending = (): boolean =>
    runtime.state.restart_requested || pendingRestartReasons.size > 0

  /**
   * Live hooks shared by every path that applies a configuration patch (config,
   * model, bootstrap, pause/resume), so hot-apply behaves the same everywhere.
   */
  const configPatchHooks = (): AdminConfigHotHooks => ({
    liveConfig: config,
    adminToken,
    tokens,
    channels,
    bubbles,
    progressCoordinator: progressCoordinator ?? channels?.progress ?? undefined,
    telegramManager,
    wecomManager,
    onWeixinEnabledChange: (enabled) => {
      const liveWeixin = pluginHost?.has(WEIXIN_PLUGIN_ID)
        ? pluginHost.getService(WEIXIN_MANAGER_SERVICE)
        : weixinManager
      return liveWeixin?.reconfigure(enabled)
    },
    onWeixinConfigChange: (next) => {
      const liveWeixin = pluginHost?.has(WEIXIN_PLUGIN_ID)
        ? pluginHost.getService(WEIXIN_MANAGER_SERVICE)
        : weixinManager
      return liveWeixin?.reconfigure(next)
    },
    onWebSearchChange: options.onWebSearchChange,
    onBubbleThinkingChange: options.onBubbleThinkingChange,
    onPluginConfigChange: (pluginId, next) =>
      pluginHost?.has(pluginId) ? pluginHost.updateConfig(pluginId, next) : undefined,
    onAdminConfigPatched: (event) => {
      pluginHost?.events.emit(ADMIN_CONFIG_PATCHED_EVENT, event)
    },
    pluginSecretDescriptors: pluginHost?.listSecretConfigDescriptors(),
    onCompatTimeoutChange: (seconds) => openaiChannel?.setTimeoutSeconds(seconds),
    // Reasons accumulate across patches: a path that still differs from the
    // running process keeps requiring a restart until the process restarts,
    // even when a later patch only touches hot-reloadable values.
    onRestartReasons: (reasons) => {
      for (const r of reasons) pendingRestartReasons.add(r)
    },
    pendingRestart: isRestartPending(),
  })

  /** Configuration rejections answer with the status Python's `ConfigUpdateError` carries. */
  const configErrorResponse = (
    err: unknown,
    fallback: 400 | 422 = 422,
  ): { status: ContentfulStatusCode; detail: unknown } =>
    err instanceof AdminConfigError
      ? { status: err.status, detail: err.detail }
      : { status: fallback, detail: err instanceof Error ? err.message : String(err) }

  const expectedConfirmationName = (): string => {
    const diskName = readIdentityField(identityDir, 'name')
    return (diskName || runtime.identity.name || 'Coworker').trim() || 'Coworker'
  }

  /** Python `_require_name_confirmation`: the trimmed name must match exactly. */
  const checkConfirmName = (rawConfirm: unknown): string | null => {
    const expected = expectedConfirmationName()
    const got = typeof rawConfirm === 'string' ? rawConfirm.trim() : ''
    return got === expected ? null : tr('api.admin.confirm_name', { name: expected })
  }

  const buildModelResponse = (): Record<string, unknown> => {
    const snap = runtime.brain.modelConfigSnapshot()
    const memExtract = runtime.brain.getMemoryExtractConfig()
    const { effective } = buildEffectiveConfig(inheritedConfig, adminToken)
    const effMem =
      effective['memory'] &&
      typeof effective['memory'] === 'object' &&
      !Array.isArray(effective['memory'])
        ? (effective['memory'] as Record<string, unknown>)
        : {}
    const effBackend = effMem['backend'] === 'file' ? 'file' : config.memory.backend
    return {
      providers: runtime.brain.listProviders(),
      active: {
        provider: snap.provider,
        model: snap.model,
        thinking: snap.thinking_effort !== null && snap.thinking_effort !== 'none',
        thinking_effort: snap.thinking_effort,
      },
      thinking_effort: snap.thinking_effort,
      summary: {
        provider: snap.summary.provider ?? '',
        model: snap.summary.model ?? '',
        thinking: Boolean(snap.summary.thinking),
        thinking_effort: snap.summary.thinking_effort ?? '',
      },
      fallbacks: snap.fallbacks,
      vision: {
        provider: snap.vision.provider ?? '',
        model: snap.vision.model ?? '',
        thinking: Boolean(snap.vision.thinking),
        thinking_effort: snap.vision.thinking_effort ?? '',
        enabled: Boolean(snap.vision.provider && snap.vision.model),
      },
      mem0: {
        backend: effBackend,
        provider: memExtract.provider ?? '',
        model: memExtract.model ?? '',
        thinking: Boolean(memExtract.thinking),
      },
    }
  }

  /** The model view of one sprite (`subject: sprite:<id>`) for the shared Model Settings page. */
  const buildSpriteModelResponse = (
    spriteId: string,
  ): { ok: true; body: Record<string, unknown> } | { ok: false; body: Record<string, unknown> } => {
    if (!sprites) {
      return { ok: false, body: spriteFail('api.admin.sprite_manager_unavailable') }
    }
    const snapshot = sprites.modelSnapshot(spriteId)
    if (!snapshot) {
      return { ok: false, body: spriteFail('api.admin.sprite_missing') }
    }
    const manifest = snapshot.manifest
    const host = runtime.brain.modelConfigSnapshot()
    const handle = sprites.get(manifest.id)
    const status =
      manifest.status === 'archived'
        ? 'archived'
        : handle && !handle.runtime.state.is_sleeping
          ? 'active'
          : 'sleeping'
    return {
      ok: true,
      body: {
        subject: spriteParticipantId(manifest.id),
        sprite: { id: manifest.id, name: manifest.name, status },
        active: { provider: snapshot.provider, model: snapshot.model },
        configured: {
          provider: manifest.provider,
          model: manifest.model,
          thinking_effort: manifest.thinking_effort,
        },
        inherits_model: !manifest.provider.trim() && !manifest.model.trim(),
        inherits_thinking_effort: manifest.thinking_effort === null,
        thinking_effort: snapshot.thinkingEffort,
        host_active: { provider: host.provider, model: host.model },
        host_thinking_effort: host.thinking_effort,
        providers: runtime.brain.listProviders(),
      },
    }
  }

  const buildCatalogPayload = () => {
    return {
      providers: runtime.brain.listProviders().map((name) => {
        const prov = runtime.brain.getProvider(name)
        const staticModels = [
          ...new Set(
            [
              ...(prov?.listModels?.() ?? []),
              prov?.defaultModel ?? '',
              name === runtime.brain.currentProvider ? runtime.brain.currentModel : '',
            ].filter(Boolean),
          ),
        ].sort()
        const cached = remoteCatalogCache.get(name)
        const remoteModels = cached?.models ?? []
        const merged = [...new Set([...staticModels, ...remoteModels])]
        const capabilities: Record<string, { vision: boolean; video: boolean; tools: boolean }> = {}
        for (const modelId of merged) {
          capabilities[modelId] = {
            vision: prov?.canUseVision ? prov.canUseVision(modelId) : true,
            video: prov?.canUseVideo ? prov.canUseVideo(modelId) : false,
            tools: prov?.canUseTools ? prov.canUseTools(modelId) : true,
          }
        }
        return {
          name,
          type: prov?.type ?? name,
          provider: name,
          provider_type: prov?.type ?? name,
          static_models: staticModels.length > 0 ? staticModels : ['default'],
          remote_models: remoteModels,
          models: merged.length > 0 ? merged : ['default'],
          capabilities,
          fetched_at: cached?.fetchedAt ?? null,
          remote_fetched_at: cached?.fetchedAt ?? null,
          error: cached?.error ?? null,
          remote_error: cached?.error ?? null,
        }
      }),
    }
  }

  const resolveBackupFile = (name: string) => locateBackupFile(backupDirs, name)

  const parseContentKind = (kind: string): 'skills' | 'palaces' | 'subconscious' | null => {
    if (kind === 'skills' || kind === 'palaces' || kind === 'subconscious') return kind
    return null
  }

  const resolveContentRoot = (kind: 'skills' | 'palaces' | 'subconscious'): string => {
    const configured =
      kind === 'skills'
        ? options.resolvedDirs?.skillsDir
        : kind === 'palaces'
          ? options.resolvedDirs?.palacesDir
          : options.resolvedDirs?.subconsciousDir
    if (configured) return path.resolve(configured)
    const wsDir = path.join(workspaceRoot, '.coworker', kind)
    if (existsSync(wsDir)) return path.resolve(wsDir)
    const dataKindDir = path.join(config.dataDir, kind)
    return existsSync(dataKindDir) ? path.resolve(dataKindDir) : path.resolve(wsDir)
  }

  const resolveContentSlugDir = (
    kind: 'skills' | 'palaces' | 'subconscious',
    slug: string,
  ): string | null => {
    // `.` and `..` are excluded like in Python; a name made of dots only is never a
    // content directory and is refused so a recursive delete cannot target one.
    if (!SAFE_SLUG.test(slug) || /^\.+$/.test(slug) || slug === 'archived') {
      return null
    }
    const root = resolveContentRoot(kind)
    const dir = path.resolve(root, slug)
    if (!dir.startsWith(root + path.sep)) return null
    return dir
  }

  const resolveContentSubFile = (
    slugDir: string,
    relRaw: string,
  ):
    | { ok: true; filePath: string; relative: string }
    | { ok: false; status: 400 | 415; detail: string } => {
    const normalized = relRaw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    const parts = normalized ? normalized.split('/') : []
    if (parts.length === 0 || parts.some((p) => !p || p === '.' || p === '..')) {
      return { ok: false, status: 400, detail: tr('api.admin.file_path_invalid') }
    }
    const resolvedRoot = path.resolve(slugDir)
    const target = path.resolve(resolvedRoot, normalized)
    if (!target.startsWith(resolvedRoot + path.sep)) {
      return { ok: false, status: 400, detail: tr('api.admin.file_outside_root') }
    }
    const ext = path.extname(target).toLowerCase()
    if (!EDITABLE_CONTENT_SUFFIXES.has(ext)) {
      return { ok: false, status: 415, detail: tr('api.admin.file_type_unsupported') }
    }
    return { ok: true, filePath: target, relative: parts.join('/') }
  }

  /** Strict UTF-8 decode; Python reads with `encoding="utf-8"` and rejects other bytes. */
  const readUtf8Content = (filePath: string): string | null => {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(filePath))
    } catch {
      return null
    }
  }

  const collectContentFiles = (
    kind: 'skills' | 'palaces' | 'subconscious',
    slugDir: string,
  ): Array<Record<string, unknown>> => {
    if (!existsSync(slugDir)) return []
    const primaryName = CONTENT_FILENAME[kind]
    const resolvedRoot = path.resolve(slugDir)
    const out: Array<Record<string, unknown>> = []
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '__pycache__' || entry.isSymbolicLink()) continue
        const full = path.join(dir, entry.name)
        let lst: ReturnType<typeof lstatSync>
        try {
          lst = lstatSync(full)
        } catch {
          continue
        }
        if (lst.isSymbolicLink()) continue
        if (entry.isDirectory()) {
          walk(full)
          continue
        }
        if (!entry.isFile()) continue
        const relative = path.relative(resolvedRoot, full).replace(/\\/g, '/')
        const ext = path.extname(entry.name).toLowerCase()
        out.push({
          path: relative,
          name: entry.name,
          size_bytes: lst.size,
          updated_at: new Date(lst.mtimeMs).toISOString(),
          editable: EDITABLE_CONTENT_SUFFIXES.has(ext) && lst.size <= MAX_CONTENT_FILE_BYTES,
          primary: relative === primaryName,
        })
      }
    }
    walk(resolvedRoot)
    // Python `_content_files`: the primary definition file first, then a case-insensitive path order.
    out.sort((a, b) => {
      const aPrimary = a['primary'] ? 0 : 1
      const bPrimary = b['primary'] ? 0 : 1
      if (aPrimary !== bPrimary) return aPrimary - bPrimary
      return String(a['path']).toLowerCase().localeCompare(String(b['path']).toLowerCase())
    })
    return out
  }

  const validatePrimaryContentFile = (
    kind: 'skills' | 'palaces' | 'subconscious',
    filePath: string,
  ): { valid: boolean; name: string; warning: string; protectedMode?: boolean } => {
    if (kind === 'subconscious') {
      const tmpDir = path.dirname(path.dirname(filePath))
      const slug = path.basename(path.dirname(filePath))
      const loader = new SubconsciousModeLoader(tmpDir, config.locale)
      const asset = loadMarkdownAsset(filePath, config.locale)
      if (!asset) {
        return { valid: false, name: slug, warning: 'Invalid MODE.md frontmatter or missing name' }
      }
      loader.loadAll()
      const mode = loader.get(asset.name)
      return {
        valid: true,
        name: asset.name,
        warning: '',
        protectedMode: mode?.protected ?? Boolean(asset.frontMatter['protected']),
      }
    }
    const asset = loadMarkdownAsset(filePath, config.locale)
    if (!asset) {
      return {
        valid: false,
        name: path.basename(path.dirname(filePath)),
        warning: `Invalid ${CONTENT_FILENAME[kind]} frontmatter or missing name`,
      }
    }
    return { valid: true, name: asset.name, warning: '' }
  }

  /** Runtime facts the sprite list/detail views expose for each manifest. */
  const spriteRuntimeView = (manifest: SpriteManifest): Record<string, unknown> => {
    const handle = sprites?.get(manifest.id) ?? null
    const runtime = handle?.runtime ?? null
    const status =
      manifest.status === 'archived'
        ? 'archived'
        : runtime?.state.is_sleeping
          ? 'sleeping'
          : manifest.status
    return {
      status,
      loaded: Boolean(runtime),
      sleeping: Boolean(runtime?.state.is_sleeping),
      active_bubbles: runtime?.bubbles?.activeCount() ?? 0,
      task_count: runtime?.tasks?.list().length ?? 0,
      alarm_count: runtime?.alarms?.listRecords().length ?? 0,
      short_term_messages: runtime?.shortTerm.all().length ?? 0,
      memory_tree_nodes: runtime?.shortTerm.listTreeNodes().length ?? 0,
      cycle_count: runtime?.state.cycle_count ?? 0,
      current_provider: runtime?.brain.currentProvider || manifest.provider,
      current_model: runtime?.brain.currentModel || manifest.model,
      thinking: Boolean(runtime?.isThinking),
    }
  }

  const spriteListItem = (manifest: SpriteManifest): Record<string, unknown> => {
    const runtime = spriteRuntimeView(manifest)
    // The summary is mirrored at the top level as well, so a caller can read
    // `active_bubbles` or `thinking` without knowing about `runtime`.
    return { manifest, runtime, ...runtime }
  }

  /** Bubbles spawned by a sprite: live store entries plus persisted summaries. */
  const spriteDerivedBubbles = (manifest: SpriteManifest): Array<Record<string, unknown>> => {
    const byId = new Map<string, Record<string, unknown>>()
    const handle = sprites?.get(manifest.id) ?? null
    for (const bubble of handle?.runtime.bubbles?.store.listAll() ?? []) {
      byId.set(bubble.id, bubbleToDict(bubble))
    }
    for (const summary of completedBubbleSummaries(
      spriteBubbleLogsDir(config.dataDir, manifest.id),
    )) {
      if (!byId.has(summary.id)) byId.set(summary.id, { ...summary })
    }
    return [...byId.values()]
      .sort((a, b) => String(b['created_at'] ?? '').localeCompare(String(a['created_at'] ?? '')))
      .slice(0, 100)
  }

  const spriteDetailItem = (manifest: SpriteManifest): Record<string, unknown> => {
    const handle = sprites?.get(manifest.id) ?? null
    const runtime = handle?.runtime ?? null
    let shortTerm = runtime?.shortTerm ?? null
    let tasks = runtime?.tasks?.list() ?? null
    let alarms = runtime?.alarms?.list(false) ?? null
    let loadedShortTerm: ShortTermMemory | null = null
    if (!runtime) {
      // Archived sprites have no live runtime; their independent memory, tasks,
      // and alarms still live on disk and remain inspectable by the caretaker.
      try {
        const snapshotPath = spriteShortTermSnapshotPath(config.dataDir, manifest.id)
        if (existsSync(snapshotPath)) {
          loadedShortTerm = new ShortTermMemory(snapshotPath)
          shortTerm = loadedShortTerm
        }
      } catch {
        // A corrupt snapshot must not hide the rest of the detail view.
      }
      try {
        const store = new TaskStore(spriteTasksPath(config.dataDir, manifest.id))
        tasks = store.list()
        store.close()
      } catch {
        // Keep the task list empty when its file cannot be read.
      }
      try {
        const store = new AlarmStore(spriteAlarmsPath(config.dataDir, manifest.id))
        alarms = store.list(false)
        store.close()
      } catch {
        // Keep the alarm list empty when its file cannot be read.
      }
    }
    try {
      const messages = shortTerm ? formatShortTermMessages({ shortTerm }) : []
      const tokenEstimate = shortTerm
        ? shortTerm.all().reduce((total, message) => total + estimateMessageTokens(message), 0)
        : 0
      const runtimeView = spriteRuntimeView(manifest)
      return {
        manifest,
        runtime: runtimeView,
        ...runtimeView,
        short_term: {
          message_count: shortTerm?.all().length ?? 0,
          token_estimate: tokenEstimate,
          tree_nodes: shortTerm?.listTreeNodes().length ?? 0,
          recent_messages: messages.slice(-20),
        },
        tasks: tasks ?? [],
        alarms: alarms ?? [],
        bubbles: spriteDerivedBubbles(manifest),
      }
    } finally {
      loadedShortTerm?.close()
    }
  }

  /** 400 for traversal or malformed ids; route callers return it before any write. */
  const spriteIdParam = (raw: string): string | null => (isValidSpriteId(raw) ? raw.trim() : null)

  /** Body of a refused sprite operation: the message and the stable reason code. */
  const spriteErrorBody = (err: unknown): Record<string, unknown> =>
    err instanceof SpriteError
      ? { detail: err.message, code: err.code, params: err.params }
      : { detail: err instanceof Error ? err.message : String(err) }
  /** A name that collides with a sibling or with the host is a conflict, not a bad request. */
  const spriteErrorStatus = (err: unknown): 400 | 409 =>
    err instanceof SpriteError &&
    (err.code === 'sprite.name_taken' || err.code === 'sprite.name_is_host')
      ? 409
      : 400
  /**
   * A refusal the console can word in its own language: the message follows the
   * server's locale, the code and its parameters do not.
   */
  const spriteFail = (
    code: string,
    params: Record<string, string> = {},
  ): Record<string, unknown> => ({
    detail: tr(code, params),
    code,
    params,
  })

  /**
   * Resolves the subject of a Runtime or MemoryCenter route from `?sprite=`.
   * Without the query param it returns the main line; with one it returns the
   * sprite's stores (live when loaded, or disk-backed read-only when archived).
   */
  const resolveAdminSubject = (
    rawSprite: string | undefined,
  ):
    | { ok: true; subject: AdminSubject }
    | { ok: false; status: ContentfulStatusCode; body: Record<string, unknown> } => {
    const trimmed = typeof rawSprite === 'string' ? rawSprite.trim() : ''
    if (!trimmed) {
      return {
        ok: true,
        subject: {
          kind: 'main',
          spriteId: null,
          manifest: null,
          archived: false,
          runtime,
          memoryOwner: AGENT_USER_ID,
          tasks: runtime.tasks ?? null,
          alarms,
          bubbles,
          subconscious: subconscious ?? null,
          logsDir,
          interactionLogStore,
        },
      }
    }
    if (!sprites) {
      return { ok: false, status: 503, body: spriteFail('api.admin.sprite_manager_unavailable') }
    }
    const id = spriteIdParam(trimmed)
    if (!id) {
      return { ok: false, status: 400, body: spriteFail('api.admin.sprite_invalid_id') }
    }
    const manifest = sprites.getManifest(id)
    if (!manifest) {
      return { ok: false, status: 404, body: spriteFail('api.admin.sprite_missing') }
    }
    const handle = sprites.get(id)
    const dir = spriteLogsDir(config.dataDir, id)
    return {
      ok: true,
      subject: {
        kind: 'sprite',
        spriteId: id,
        manifest,
        archived: manifest.status === 'archived' || !handle,
        runtime: handle?.runtime ?? null,
        memoryOwner: spriteMemoryOwner(id),
        tasks: handle?.tasks ?? null,
        alarms: handle?.alarms ?? null,
        bubbles: handle?.bubbles ?? null,
        subconscious: handle?.subconscious ?? null,
        logsDir: dir,
        interactionLogStore: new InteractionLogStore(dir),
      },
    }
  }

  /** Runs a callback against the subject's short-term memory, closing any temporary archived handle. */
  const withSubjectShortTerm = <T>(
    subject: AdminSubject,
    fn: (shortTerm: ShortTermMemory | null) => T,
  ): T => {
    if (subject.runtime) return fn(subject.runtime.shortTerm)
    if (subject.kind !== 'sprite') return fn(null)
    const snapshotPath = spriteShortTermSnapshotPath(config.dataDir, subject.spriteId)
    if (!existsSync(snapshotPath)) return fn(null)
    let loaded: ShortTermMemory | null = null
    try {
      loaded = new ShortTermMemory(snapshotPath)
      return fn(loaded)
    } catch {
      return fn(null)
    } finally {
      loaded?.close()
    }
  }

  const readSubjectTasks = (subject: AdminSubject) => {
    if (subject.tasks) return subject.tasks.list()
    if (subject.kind !== 'sprite') return []
    let store: TaskStore | null = null
    try {
      store = new TaskStore(spriteTasksPath(config.dataDir, subject.spriteId))
      return store.list()
    } catch {
      return []
    } finally {
      store?.close()
    }
  }

  const readSubjectAlarms = (
    subject: AdminSubject,
    filter: { status?: 'active' | 'paused' | 'all'; kind?: TriggerKind } = {},
  ): TriggerRecord[] => {
    if (subject.alarms) return subject.alarms.listRecords(filter)
    if (subject.kind !== 'sprite') return []
    let store: AlarmStore | null = null
    try {
      store = new AlarmStore(spriteAlarmsPath(config.dataDir, subject.spriteId))
      return store.listRecords(filter)
    } catch {
      return []
    } finally {
      store?.close()
    }
  }

  /** Workspace a subject's `file` triggers are resolved against. */
  const subjectWorkspaceRoot = (subject: AdminSubject): string =>
    subject.kind === 'main'
      ? workspaceRoot
      : resolveSpriteWorkspace(subject.manifest.workspace_path, workspaceRoot)

  /** Guardrails that will execute this subject's trigger sources. */
  const subjectTriggerConfig = (subject: AdminSubject) =>
    subject.runtime?.triggerEngine?.config ?? loadTriggerRuntimeConfig()

  const subjectWatchOptions = (
    subject: AdminSubject,
  ): {
    workspaceRoot: string
    allowOutsideWorkspace: boolean
    dataDir: string
    logsDirs: string[]
    triggerConfig: ReturnType<typeof subjectTriggerConfig>
  } => ({
    workspaceRoot: subjectWorkspaceRoot(subject),
    // A sprite's workspace is advisory: file triggers may watch any path the
    // process user can access, just like its file tools.
    allowOutsideWorkspace: subject.kind === 'sprite',
    dataDir: config.dataDir,
    logsDirs: [...new Set([logsDir, subject.logsDir])],
    triggerConfig: subjectTriggerConfig(subject),
  })

  /**
   * A trigger engine for routes whose runtime did not construct one (for
   * example an admin store injected by tests). The real main line and loaded
   * sprites always expose their own engine.
   */
  const fallbackTriggerEngines = new WeakMap<AlarmStore, TriggerEngine>()
  const triggerEngineFor = (subject: AdminSubject): TriggerEngine | null => {
    if (subject.runtime?.triggerEngine) return subject.runtime.triggerEngine
    if (!subject.alarms) return null
    let engine = fallbackTriggerEngines.get(subject.alarms)
    if (!engine) {
      const store = subject.alarms
      engine = new TriggerEngine({ store, onDeliver: () => {} })
      // Advertise and validate the M1/M2 kinds even without a runtime engine
      // so the admin API can create them.
      const inbox = subject.runtime?.inboxWatcher ?? new InboxWatcher()
      engine.registerSource(new TimeTriggerSource(store, engine))
      engine.registerSource(new CronTriggerSource(store, engine))
      engine.registerSource(new MessageTriggerSource(inbox, store, engine))
      engine.registerSource(new NoReplyTriggerSource(inbox, store, engine))
      engine.registerSource(new IdleTriggerSource(inbox, engine))
      engine.registerSource(
        new LifecycleTriggerSource(
          {
            tasks: subject.tasks ?? undefined,
            bubbles: subject.bubbles?.store,
            codeJobs: subject.runtime?.codeJobs ?? undefined,
          },
          engine,
        ),
      )
      engine.registerSource(
        new FileWatchTriggerSource({
          ...subjectWatchOptions(subject),
          sink: engine,
        }),
      )
      // Advertise the M3 sources too when they are enabled, so an injected
      // admin store can create and immediately route those triggers.
      const runtimeConfig = engine.config
      if (runtimeConfig.enableWebhook) {
        engine.registerSource(
          new WebhookTriggerSource({ sink: engine, store, config: runtimeConfig }),
        )
      }
      if (runtimeConfig.enableHttpPoll) {
        engine.registerSource(
          new HttpPollTriggerSource({ store, sink: engine, config: runtimeConfig }),
        )
      }
      if (runtimeConfig.enableCommandProbe) {
        engine.registerSource(
          new CommandProbeTriggerSource({
            store,
            sink: engine,
            config: runtimeConfig,
            workspaceRoot: subjectWorkspaceRoot(subject),
          }),
        )
      }
      fallbackTriggerEngines.set(store, engine)
    }
    return engine
  }

  const supportedTriggerKinds = (subject: AdminSubject): TriggerKind[] => {
    const fromEngine = triggerEngineFor(subject)?.supportedKinds() ?? []
    return fromEngine.length > 0 ? fromEngine : ['time']
  }

  const audit = (
    c: { req: { path: string; header: (name: string) => string | undefined }; env?: unknown },
    action: string,
    target: string,
    result = 'ok',
    detail = '',
  ) => {
    auditStore.record({
      action,
      target,
      result,
      source: requestSourceIp(c),
      detail,
    })
  }

  /** Host display name for usage reports; falls back to the runtime identity name. */
  const hostUsageName = (): string => (runtime.identity.name || '').trim() || 'Coworker'

  /** Status label used by the per-subject usage breakdown. */
  const spriteUsageStatus = (manifest: SpriteManifest): 'active' | 'sleeping' | 'archived' => {
    if (manifest.status === 'archived') return 'archived'
    return sprites?.get(manifest.id)?.runtime?.state.is_sleeping ? 'sleeping' : 'active'
  }

  /**
   * Opens one sprite's usage store: the live instance when loaded, its
   * persisted `usage_stats.json` on disk when archived/unloaded, or an empty
   * in-memory store when the sprite has not recorded any usage yet.
   */
  const openSpriteUsageStore = (
    manifest: SpriteManifest,
    prices: readonly ModelPriceSpec[],
  ): { store: UsageStatsStore; owned: boolean } => {
    const live = sprites?.get(manifest.id)?.usageStats ?? null
    if (live) return { store: live, owned: false }
    const storePath = spriteUsageStatsPath(config.dataDir, manifest.id)
    if (existsSync(storePath)) {
      try {
        return { store: new UsageStatsStore(storePath, { modelPrices: prices }), owned: true }
      } catch (err) {
        log.warn(`Sprite ${manifest.id} usage stats could not be read:`, err)
      }
    }
    return { store: new UsageStatsStore(':memory:', { modelPrices: prices }), owned: true }
  }

  const usageSubjectMeta = (
    mode: 'all' | 'main' | 'sprite',
    spriteId: string | null = null,
  ): UsageReportSubjectMeta => {
    if (mode === 'sprite' && spriteId) {
      const manifest = sprites?.getManifest(spriteId)
      return {
        mode,
        sprite_id: spriteId,
        name: manifest?.name || spriteId,
        archived: manifest ? manifest.status === 'archived' : false,
      }
    }
    if (mode === 'all') {
      const manifests = sprites?.list() ?? []
      return {
        mode,
        sprite_id: null,
        name: hostUsageName(),
        sprite_count: manifests.length,
        active_sprite_count: manifests.filter((m) => m.status !== 'archived').length,
      }
    }
    return { mode: 'main', sprite_id: null, name: hostUsageName() }
  }

  const spriteIdentityView = (manifest: SpriteManifest): Record<string, unknown> => {
    const spriteDir = spriteIdentityDir(config.dataDir, manifest.id)
    const currentLocation = readIdentityField(spriteDir, 'current_location')
    const personality = readIdentityField(spriteDir, 'personality')
    return {
      name: manifest.name,
      name_meaning: manifest.name_meaning,
      role: manifest.role,
      system_prompt_overlay: manifest.system_prompt_overlay,
      location: currentLocation,
      current_location: currentLocation,
      personality,
      content: personality,
      persona: personality,
    }
  }

  /** A conversation the caretaker hands to a sprite, or takes back from one. */
  const spriteConversationRequest = async (
    c: { req: { param: (name: string) => string | undefined; json: () => Promise<unknown> } },
    respond: (body: Record<string, unknown>, status: 400) => Response,
  ): Promise<
    | {
        id: string
        participant: string
        conversation: string | null
        note: string
      }
    | Response
  > => {
    const id = spriteIdParam(c.req.param('sprite_id') ?? '')
    if (!id) {
      return respond(spriteFail('api.admin.sprite_invalid_id'), 400)
    }
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return respond({ detail: tr('api.admin.expected_json_object') }, 400)
    }
    return {
      id,
      participant: adminText(body['participant_id']),
      conversation: adminText(body['conversation_id']) || null,
      note: adminText(body['handover_note']),
    }
  }

  const spriteConversationErrorStatus = (err: unknown, id: string): 400 | 404 | 409 => {
    if (err instanceof Error && err.message === tr('sprite.not_found', { id })) return 404
    if (err instanceof SpriteError) {
      if (
        err.code === 'sprite.transfer_bubble_owns' ||
        err.code === 'sprite.transfer_other_sprite' ||
        err.code === 'sprite.transfer_archived'
      ) {
        return 409
      }
    }
    return 400
  }

  const extractSubFilePath = (reqPath: string, kind: string, slug: string): string => {
    const idx = reqPath.indexOf('/files/')
    if (idx >= 0) {
      const raw = reqPath.slice(idx + '/files/'.length)
      // `c.req.path` is already percent-decoded; decode again only for a still-encoded path.
      try {
        return decodeURIComponent(raw)
      } catch {
        return raw
      }
    }
    void kind
    void slug
    return ''
  }

  const tunnelPrerequisites = () => ({
    communication_token: tokens.isExplicit,
    setup_complete: !runtime.state.setup_mode,
  })

  const checkTunnelPrerequisites = (): string | null => {
    const pre = tunnelPrerequisites()
    if (!pre.setup_complete) {
      return tr('api.tunnel.setup_incomplete')
    }
    if (!pre.communication_token) {
      return tr('api.tunnel.communication_token_required')
    }
    return null
  }

  const persistTunnelSettings = (opts: {
    mode: 'off' | 'quick' | 'named'
    token?: string
    public_url?: string
    allowed_emails?: string[]
  }) => {
    const overrides = loadAdminOverrides(config.admin.configFile)
    const current =
      overrides['tunnel'] &&
      typeof overrides['tunnel'] === 'object' &&
      !Array.isArray(overrides['tunnel'])
        ? ({ ...(overrides['tunnel'] as Record<string, unknown>) } as Record<string, unknown>)
        : {}
    const emails = (opts.allowed_emails ?? []).map((s) => String(s).trim()).filter(Boolean)
    current['mode'] = opts.mode
    current['quick_allowed_emails'] = emails
    if (opts.mode === 'named') {
      current['public_url'] = (opts.public_url ?? '').trim().replace(/\/+$/, '')
      if (opts.token?.trim()) {
        current['token'] = opts.token.trim()
      }
    } else {
      current['public_url'] = ''
      delete current['token']
    }
    overrides['tunnel'] = current
    saveAdminOverrides(config.admin.configFile, overrides)
    config.tunnel.mode = opts.mode
    config.tunnel.publicUrl = String(current['public_url'] ?? '')
    config.tunnel.quickAllowedEmails = emails
    if (opts.mode === 'named' && opts.token?.trim()) {
      config.tunnel.token = opts.token.trim()
    } else if (opts.mode !== 'named') {
      config.tunnel.token = ''
    }
  }

  const serveQr = async (c: { json: (data: unknown, status: 404) => Response }) => {
    const url = (tunnelManager?.url || options.getTunnelUrl?.() || '').trim()
    if (!url) {
      return c.json({ detail: 'Tunnel URL is not active' }, 404)
    }
    const png = await renderQrPng(url)
    return new Response(new Uint8Array(png), {
      status: 200,
      headers: {
        'content-type': 'image/png',
        'content-length': String(png.length),
        'cache-control': 'no-store',
      },
    })
  }

  const getTunnelUrl = options.getTunnelUrl

  return {
    config,
    runtime,
    tokens,
    streamHub,
    channels,
    progressCoordinator,
    openaiChannel,
    telegramManager,
    wecomManager,
    weixinManager,
    relayClient,
    tunnelManager,
    pluginHost,
    pluginDispatchers,
    inheritedConfig,
    alarms,
    bubbles,
    subconscious,
    sprites,
    workspaceRoot,
    identityDir,
    logsDir,
    auditStore,
    trafficStore,
    interactionLogStore,
    adminToken,
    startedAt,
    pendingRestartReasons,
    backupDirs,
    remoteCatalogCache,
    isRestartPending,
    configPatchHooks,
    configErrorResponse,
    expectedConfirmationName,
    checkConfirmName,
    buildModelResponse,
    buildSpriteModelResponse,
    buildCatalogPayload,
    resolveBackupFile,
    parseContentKind,
    resolveContentRoot,
    resolveContentSlugDir,
    resolveContentSubFile,
    readUtf8Content,
    collectContentFiles,
    validatePrimaryContentFile,
    spriteRuntimeView,
    spriteListItem,
    spriteDerivedBubbles,
    spriteDetailItem,
    spriteIdParam,
    spriteErrorBody,
    spriteErrorStatus,
    spriteFail,
    resolveAdminSubject,
    withSubjectShortTerm,
    readSubjectTasks,
    readSubjectAlarms,
    subjectWorkspaceRoot,
    subjectTriggerConfig,
    subjectWatchOptions,
    fallbackTriggerEngines,
    triggerEngineFor,
    supportedTriggerKinds,
    audit,
    hostUsageName,
    spriteUsageStatus,
    openSpriteUsageStore,
    usageSubjectMeta,
    spriteIdentityView,
    spriteConversationRequest,
    spriteConversationErrorStatus,
    extractSubFilePath,
    tunnelPrerequisites,
    checkTunnelPrerequisites,
    persistTunnelSettings,
    serveQr,
    log,
    getTunnelUrl,
  }
}

export type AdminContext = ReturnType<typeof createAdminContext>
