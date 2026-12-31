import os from 'node:os'
import path from 'node:path'
import {
  getLogger,
  hasInboundContent,
  tr,
  type CommunicateDispatchRequest,
  type ConnectionSummary,
} from '@coworker/core'
import {
  CHANNEL_ID_PATTERN,
  DEFAULT_CAPABILITIES,
  attachmentDisplayName,
  filterOutboundByCapabilities,
  type ChannelAccessGate,
  type ChannelAdapter,
  type ChannelDescriptor,
  type ChannelHealthReport,
  type ChannelLocalizedText,
  type ChannelMetadataQuery,
  type ChannelRuntimeContext,
  type ChannelStatusSnapshot,
  type ChannelTrafficDraft,
  type ChannelTrafficSink,
  type InboundChannelMessage,
  type InboundHandler,
  type OutboundChannelMessage,
} from '@coworker/channel-contracts'
import { PluginHostError, type Dispose, type PluginTrustTier } from '@coworker/plugin-sdk'
import {
  ATTACHMENT_EXT_TO_MIME,
  ATTACHMENT_MIME_TO_EXT,
  resolveAttachmentMeta,
  safeAttachmentFilename,
  saveInboundAttachment,
} from './attachments.js'
import { ChannelAccessDeniedError, ChannelAccessPolicy, type AccessDirection } from './access.js'
import {
  CHANNEL_UPLOAD_SOURCE,
  UploadTracker,
  formatUploadToolResult,
  pushUploadStatus,
  resolveOutboundAttachmentPath,
  safeUploadError,
} from './outboundUpload.js'
import type { ChannelProgressCoordinator, ClosePlaceholdersOptions } from './progress.js'
import { ChannelTrafficStore, type ChannelTrafficActor } from './traffic.js'
import { DetailStore } from './detailStore.js'
import { ChannelActivityStore } from './activity.js'
import type { ChannelAccessController, ChannelAdapter as LegacyChannelAdapter } from './types.js'

const log = getLogger('channels.registry')
/** Progress-placeholder failures that surface through the registry's inbound gate. */
const progressLog = log.child('progress')

const PARTICIPANT_SUGGESTION_DISTANCE = 4

/** Renders a descriptor's localized display text in the requested locale. */
function localizeChannelText(text: ChannelLocalizedText, locale: 'zh-CN' | 'en'): string {
  return typeof text === 'string' ? text : (text[locale] ?? text.en)
}

/** Trust-tier and ownership metadata every descriptor-based registration carries. */
export interface ChannelRegistrationMeta {
  readonly trustTier: PluginTrustTier
  readonly pluginId?: string | null
}

/** What is already registered, as the registration guard sees it. */
export interface ExistingChannelsSnapshot {
  readonly descriptors: readonly ChannelDescriptor[]
  /** Prefixes taken by legacy adapters registered without a descriptor. */
  readonly legacyPrefixes?: readonly string[]
  /** Whether a fallback channel exists outside `descriptors`. */
  readonly legacyFallback?: boolean
  /** Legacy adapter names, which descriptor ids must not collide with. */
  readonly legacyNames?: readonly string[]
}

/**
 * Validates one descriptor-based registration against the registered channels:
 * id shape, duplicate id/prefix, and the builtin-only `isFallback` /
 * `channel_managed` capabilities. Throws `PluginHostError` with a stable code.
 */
export function assertChannelRegistration(
  descriptor: ChannelDescriptor,
  trustTier: PluginTrustTier,
  existing: ExistingChannelsSnapshot,
): void {
  if (!CHANNEL_ID_PATTERN.test(descriptor.id)) {
    throw new PluginHostError(
      'invalid_channel_descriptor',
      `Channel id "${descriptor.id}" must match ${CHANNEL_ID_PATTERN}`,
    )
  }
  if (
    existing.descriptors.some((entry) => entry.id === descriptor.id) ||
    existing.legacyNames?.includes(descriptor.id)
  ) {
    throw new PluginHostError(
      'duplicate_channel',
      `Channel "${descriptor.id}" is already registered`,
    )
  }
  const prefixes = (descriptor.prefixes ?? []).filter((prefix) => prefix.length > 0)
  for (const prefix of prefixes) {
    const taken =
      existing.legacyPrefixes?.includes(prefix) ||
      existing.descriptors.some((entry) => (entry.prefixes ?? []).includes(prefix))
    if (taken) {
      throw new PluginHostError(
        'duplicate_channel_prefix',
        `Channel prefix "${prefix}" of "${descriptor.id}" is already registered`,
      )
    }
  }
  if (descriptor.isFallback === true) {
    if (trustTier !== 'builtin') {
      throw new PluginHostError(
        'forbidden_channel_capability',
        `Channel "${descriptor.id}" requires builtin trust for isFallback`,
      )
    }
    const taken =
      existing.legacyFallback === true ||
      existing.descriptors.some((entry) => entry.isFallback === true)
    if (taken) {
      throw new PluginHostError(
        'forbidden_channel_capability',
        `A fallback channel is already registered; "${descriptor.id}" cannot also be the fallback`,
      )
    }
  }
  if (descriptor.spriteAuthorization === 'channel_managed' && trustTier !== 'builtin') {
    throw new PluginHostError(
      'forbidden_channel_capability',
      `Channel "${descriptor.id}" requires builtin trust for spriteAuthorization="channel_managed"`,
    )
  }
}

/**
 * How the host builds a `ChannelRuntimeContext` for one starting channel. The
 * channels provider wires this once from the assembly's storage locations.
 */
export type ChannelContextFactory = (channelId: string) => ChannelRuntimeContext

/** Storage locations the host hands the context factory. */
export interface ChannelStorageLocations {
  /** Root CoWorker data directory (today's plugin `dataDir` option). */
  readonly dataDir: string
  /** Channel state directory (`memory.db_path`); empty falls back to `<dataDir>/memory`. */
  readonly stateDir?: string
  /** Main-line workspace root for attachment sandboxing. */
  readonly workspaceRoot: string
}

/** One registered channel: declarative descriptor plus a unified adapter. */
interface ChannelEntry {
  descriptor: ChannelDescriptor
  adapter: ChannelAdapter
  trustTier: PluginTrustTier
  pluginId: string | null
  /** The registry-driven legacy adapter this entry wraps, when registered as one. */
  legacy?: LegacyChannelAdapter
  /** Abort controller of the running channel (set by `startOne`). */
  controller?: AbortController
}

/** Whether two health reports say the same thing (state, summary, error, metrics). */
function sameHealthReport(left: ChannelHealthReport, right: ChannelHealthReport): boolean {
  if (left.state !== right.state) return false
  if (left.summary !== right.summary) return false
  if (left.error !== right.error) return false
  return JSON.stringify(left.metrics ?? null) === JSON.stringify(right.metrics ?? null)
}

function resolveOutboundActor(source: {
  actor?: string
  actor_name?: string
}): ChannelTrafficActor | null {
  const actor = typeof source.actor === 'string' ? source.actor.trim() : ''
  if (!actor) return null
  const actorName = typeof source.actor_name === 'string' ? source.actor_name.trim() : ''
  return { actor, ...(actorName ? { actor_name: actorName } : {}) }
}

function boundedEditDistance(left: string, right: string, limit: number): number | null {
  if (Math.abs(left.length - right.length) > limit) return null
  let a = left
  let b = right
  if (a.length > b.length) {
    a = right
    b = left
  }
  let previous = Array.from({ length: a.length + 1 }, (_, i) => i)
  for (let r = 1; r <= b.length; r += 1) {
    const current: number[] = [r]
    let rowMin = r
    for (let l = 1; l <= a.length; l += 1) {
      const cost = Math.min(
        (current[l - 1] ?? 0) + 1,
        (previous[l] ?? 0) + 1,
        (previous[l - 1] ?? 0) + (a[l - 1] === b[r - 1] ? 0 : 1),
      )
      current.push(cost)
      if (cost < rowMin) rowMin = cost
    }
    if (rowMin > limit) return null
    previous = current
  }
  const dist = previous[a.length] ?? limit + 1
  return dist <= limit ? dist : null
}

function idAliases(participantId: string): Set<string> {
  const aliases = new Set([participantId])
  const lastColon = participantId.lastIndexOf(':')
  if (lastColon >= 0) {
    aliases.add(participantId.slice(lastColon + 1))
  }
  return aliases
}

function similarParticipantIds(participantId: string, knownIds: string[]): string[] {
  const reqAliases = idAliases(participantId)
  const exact = knownIds.filter((id) => {
    for (const a of idAliases(id)) {
      if (reqAliases.has(a)) return true
    }
    return false
  })
  if (exact.length > 0) return exact

  const ranked: Array<{ dist: number; id: string }> = []
  for (const id of knownIds) {
    let best: number | null = null
    for (const alias of idAliases(id)) {
      const d = boundedEditDistance(participantId, alias, PARTICIPANT_SUGGESTION_DISTANCE)
      if (d !== null && (best === null || d < best)) {
        best = d
      }
    }
    if (best !== null) {
      ranked.push({ dist: best, id })
    }
  }
  ranked.sort((x, y) => x.dist - y.dist || x.id.localeCompare(y.id))
  return ranked.map((r) => r.id)
}

/**
 * Wraps a legacy registry-driven adapter (`start(onInbound, signal)`) so the
 * registry stores one adapter shape. The interim `stream` fallback adapter is
 * the only legacy speaker left; the builtin channel plugins use the
 * descriptor-based `ChannelAdapter` from `@coworker/channel-contracts`.
 */
function legacyAdapterBridge(
  registry: ChannelRegistry,
  legacy: LegacyChannelAdapter,
): ChannelAdapter {
  return {
    async start(ctx) {
      legacy.setAccessController?.(registry.legacyAccessController())
      await legacy.start((msg) => ctx.publishInbound(msg), ctx.signal)
    },
    async stop() {
      await legacy.stop()
    },
    send: (message) => legacy.send(message),
    // Health is overridden by the registry's report store; the placeholder
    // keeps the contract shape intact.
    status: () => {
      const legacyStatus = legacy.status()
      return {
        name: legacyStatus.name,
        running: legacyStatus.running === true,
        details: legacyStatus.details,
        health: 'healthy',
      }
    },
    ...(legacy.capabilitiesFor
      ? { capabilitiesFor: (participantId: string) => legacy.capabilitiesFor!(participantId) }
      : {}),
    ...(legacy.resolveParticipant
      ? { resolveParticipant: (raw: string) => legacy.resolveParticipant!(raw) }
      : {}),
    ...(legacy.listConnections ? { listConnections: () => legacy.listConnections!() } : {}),
    ...(legacy.knownParticipantIds
      ? { knownParticipantIds: () => legacy.knownParticipantIds!() }
      : {}),
  }
}

export class ChannelRegistry {
  private readonly entries = new Map<string, ChannelEntry>()
  private readonly healthReports = new Map<string, ChannelHealthReport>()
  private readonly healthListeners = new Set<
    (channelId: string, report: ChannelHealthReport) => void
  >()
  private inboundHandler: InboundHandler | null = null
  private contextFactory: ChannelContextFactory | null = null
  private progressCoordinator: ChannelProgressCoordinator | null = null
  readonly access: ChannelAccessPolicy
  readonly traffic: ChannelTrafficStore
  readonly activity: ChannelActivityStore
  private readonly accessController: ChannelAccessController

  constructor(
    access = new ChannelAccessPolicy(),
    traffic = new ChannelTrafficStore(),
    activity?: ChannelActivityStore,
  ) {
    this.access = access
    this.traffic = traffic
    // One activity store for every channel in the process: several per-channel
    // stores merging into the same file raced each other on Windows renames.
    this.activity = activity ?? new ChannelActivityStore()
    this.accessController = {
      allows: (channel, participantId, direction: AccessDirection) =>
        access.allows(channel, direction, participantId),
      traffic: this.traffic,
    }
  }

  /** The access surface legacy adapters install right before `start()`. */
  legacyAccessController(): ChannelAccessController {
    return this.accessController
  }

  /** Sets how the host builds runtime contexts; required before any start. */
  setContextFactory(factory: ChannelContextFactory | null): void {
    this.contextFactory = factory
  }

  get fallbackChannel(): ChannelAdapter | null {
    return this.fallbackEntry()?.adapter ?? null
  }

  private fallbackEntry(): ChannelEntry | null {
    for (const entry of this.entries.values()) {
      if (entry.descriptor.isFallback === true) return entry
    }
    return null
  }

  setProgressCoordinator(coordinator: ChannelProgressCoordinator | null): void {
    this.progressCoordinator = coordinator
  }

  get progress(): ChannelProgressCoordinator | null {
    return this.progressCoordinator
  }

  private registrationSnapshot(): ExistingChannelsSnapshot {
    const descriptors: ChannelDescriptor[] = []
    const legacyPrefixes: string[] = []
    const legacyNames: string[] = []
    let legacyFallback = false
    for (const entry of this.entries.values()) {
      descriptors.push(entry.descriptor)
      if (entry.legacy) {
        legacyNames.push(entry.legacy.name)
        if (entry.legacy.participantPrefix) legacyPrefixes.push(entry.legacy.participantPrefix)
        if (entry.legacy.participantPrefix === '') legacyFallback = true
      }
    }
    return { descriptors, legacyPrefixes, legacyFallback, legacyNames }
  }

  /**
   * Descriptor-based registration with the unified guards (duplicate
   * id/prefix, builtin-only fallback and `channel_managed`).
   */
  registerDescriptor(
    descriptor: ChannelDescriptor,
    adapter: ChannelAdapter,
    meta: ChannelRegistrationMeta,
  ): void {
    assertChannelRegistration(descriptor, meta.trustTier, this.registrationSnapshot())
    this.entries.set(descriptor.id, {
      descriptor,
      adapter,
      trustTier: meta.trustTier,
      pluginId: meta.pluginId ?? null,
    })
    this.reportHealth(descriptor.id, { state: 'stopped' })
  }

  listChannelDescriptors(): ChannelDescriptor[] {
    return [...this.entries.values()].map((entry) => entry.descriptor)
  }

  /**
   * The sprite authorization model of the channel that owns `participantId`,
   * or `null` when no channel matches. `channel_managed` channels
   * authenticate their actors themselves (the host allowlist never applies).
   */
  spriteAuthorizationFor(participantId: string): 'channel_managed' | 'host_allowlist' | null {
    const { channelId } = this.resolveParticipant(participantId)
    if (!channelId) return null
    const entry = this.entries.get(channelId)
    return entry?.descriptor.spriteAuthorization ?? 'host_allowlist'
  }

  getDescriptorEntry(
    id: string,
  ):
    | { descriptor: ChannelDescriptor; adapter: ChannelAdapter; trustTier: PluginTrustTier }
    | undefined {
    const entry = this.entries.get(id)
    if (!entry) return undefined
    return { descriptor: entry.descriptor, adapter: entry.adapter, trustTier: entry.trustTier }
  }

  /**
   * Legacy registration (registry-driven adapter, e.g. the interim stream
   * fallback). Synthesizes the descriptor and wraps the adapter; re-registering
   * the same legacy name replaces it (tests hot-swap failing adapters), while a
   * legacy name colliding with a descriptor registration is refused. A
   * management provider is no longer part of the registration surface —
   * channels that need one register their admin routes themselves.
   */
  register(adapter: LegacyChannelAdapter): void {
    const existing = this.entries.get(adapter.name)
    if (!existing || !existing.legacy) {
      assertChannelRegistration(
        {
          id: adapter.name,
          displayName: adapter.name,
          ...(adapter.participantPrefix ? { prefixes: [adapter.participantPrefix] } : {}),
          ...(adapter.participantPrefix === '' ? { isFallback: true } : {}),
        },
        'builtin',
        this.registrationSnapshot(),
      )
    }
    this.entries.set(adapter.name, {
      descriptor: {
        id: adapter.name,
        displayName: adapter.name,
        ...(adapter.participantPrefix ? { prefixes: [adapter.participantPrefix] } : {}),
        ...(adapter.participantPrefix === '' ? { isFallback: true } : {}),
        requiresKnownParticipant: adapter.requiresKnownParticipant === true,
      },
      adapter: legacyAdapterBridge(this, adapter),
      trustTier: 'builtin',
      pluginId: null,
      legacy: adapter,
    })
    this.reportHealth(adapter.name, { state: 'stopped' })
  }

  unregister(id: string): boolean {
    const entry = this.entries.get(id)
    if (!entry) return false
    entry.controller?.abort(new Error(`channel ${id} unregistered`))
    this.healthReports.delete(id)
    return this.entries.delete(id)
  }

  /** The unified adapter of one channel (legacy adapters come back bridged). */
  get(id: string): ChannelAdapter | undefined {
    return this.entries.get(id)?.adapter
  }

  isStarted(): boolean {
    return this.inboundHandler !== null
  }

  /** Legacy-shaped status rows (name/running/details) for existing clients. */
  listStatus(): { name: string; running: boolean; details?: Record<string, unknown> }[] {
    return [...this.entries.values()].map((entry) => {
      const status = entry.adapter.status()
      return {
        name: status.name ?? entry.descriptor.id,
        running: status.running === true,
        ...(status.details !== undefined ? { details: status.details } : {}),
      }
    })
  }

  /** Runtime status of every registered channel in the contract shape. */
  listStatuses(): ChannelStatusSnapshot[] {
    const now = new Date().toISOString()
    return [...this.entries.values()].map((entry) => {
      const legacyStatus = entry.adapter.status()
      const health = this.healthReports.get(entry.descriptor.id)
      return {
        id: entry.descriptor.id,
        name: entry.descriptor.id,
        pluginId: entry.pluginId,
        displayName: entry.descriptor.displayName,
        running: legacyStatus.running === true,
        health: health?.state ?? legacyStatus.health ?? 'stopped',
        ...(health?.summary !== undefined
          ? { summary: health.summary }
          : legacyStatus.summary !== undefined
            ? { summary: legacyStatus.summary }
            : {}),
        ...(health?.error !== undefined
          ? { error: health.error }
          : legacyStatus.error !== undefined
            ? { error: legacyStatus.error }
            : {}),
        ...(health?.metrics !== undefined
          ? { metrics: health.metrics }
          : legacyStatus.metrics !== undefined
            ? { metrics: legacyStatus.metrics }
            : {}),
        details: legacyStatus.details,
        updatedAt: now,
      }
    })
  }

  /**
   * Stores one channel health report and notifies listeners when anything
   * changed, so the server can push `channel.status_changed` events.
   */
  reportHealth(channelId: string, report: ChannelHealthReport): void {
    const previous = this.healthReports.get(channelId)
    this.healthReports.set(channelId, report)
    if (previous && sameHealthReport(previous, report)) return
    for (const listener of this.healthListeners) {
      try {
        listener(channelId, report)
      } catch (err) {
        log.warn('channel health listener failed:', err)
      }
    }
  }

  getHealth(channelId: string): ChannelHealthReport | null {
    return this.healthReports.get(channelId) ?? null
  }

  /** Subscribes to health changes; returns an unsubscribe dispose. */
  onHealthChange(listener: (channelId: string, report: ChannelHealthReport) => void): Dispose {
    this.healthListeners.add(listener)
    return () => {
      this.healthListeners.delete(listener)
    }
  }

  /**
   * The channel metadata surface the base consumes (`ChannelMetadataQuery`):
   * localized source labels, participant channel inference, control-address
   * recognition, and default handoff transparency — all descriptor-driven, so
   * no module outside the channel layer needs to know channel names.
   */
  metadataQuery(): ChannelMetadataQuery {
    const resolveEntry = (participantId: string): ChannelEntry | null => {
      try {
        const { channelId } = this.resolveParticipant(participantId)
        return channelId ? (this.entries.get(channelId) ?? null) : null
      } catch {
        return null
      }
    }
    return {
      resolveSourceLabel: (source, locale) => {
        const entry = this.entries.get(source)
        return entry ? localizeChannelText(entry.descriptor.displayName, locale) : null
      },
      inferChannelFromParticipant: (participantId) => {
        try {
          return this.resolveParticipant(participantId).channelId
        } catch {
          return null
        }
      },
      isControlParticipant: (participantId) => {
        // Generic host rule: any `*:control` address is host-controlled.
        if (participantId.trim().toLowerCase().endsWith(':control')) return true
        const entry = resolveEntry(participantId)
        if (!entry) return false
        const control = entry.descriptor.controlParticipants
        if (!control) return false
        return typeof control === 'function'
          ? control(participantId)
          : control.includes(participantId)
      },
      hasDefaultHandoffTransparency: (participantId) =>
        resolveEntry(participantId)?.descriptor.defaultHandoffTransparency === true,
      listDescriptors: () => this.listChannelDescriptors(),
    }
  }

  /** Resolves the id of the channel an inbound message belongs to. */
  private resolveInboundChannelId(participantId: string, explicit?: string): string | null {
    if (explicit && this.entries.has(explicit)) return explicit
    try {
      const { channelId } = this.resolveParticipant(participantId)
      if (channelId) return channelId
    } catch {
      // An ambiguous shorthand falls back to the fallback channel.
    }
    return this.fallbackEntry()?.descriptor.id ?? null
  }

  /**
   * The policy channel gating `participantId`'s inbound traffic
   * (`descriptor.accessChannelFor` or the channel id).
   */
  inboundAccessChannel(participantId: string, options?: { channelId?: string }): string {
    const channelId = this.resolveInboundChannelId(participantId, options?.channelId)
    const entry = channelId ? this.entries.get(channelId) : undefined
    if (!entry) {
      throw new PluginHostError(
        'channel_not_available',
        `No channel available for inbound traffic from "${participantId}"`,
      )
    }
    return entry.descriptor.accessChannelFor?.(participantId) ?? entry.descriptor.id
  }

  /**
   * Access gate for host-owned transports that preprocess frames before
   * submitting them (desktop dedup, REST rendering). Throws
   * `ChannelAccessDeniedError` — after recording the denied traffic row — when
   * the inbound policy refuses the sender.
   */
  checkInboundAccess(
    participantId: string,
    options?: { channelId?: string; source?: string },
  ): string {
    const accessChannel = this.inboundAccessChannel(participantId, options)
    if (!this.access.allows(accessChannel, 'inbound', participantId)) {
      this.traffic.record({
        direction: 'inbound',
        channel: accessChannel,
        participant_id: participantId,
        status: 'denied',
        source: options?.source ?? accessChannel,
        reason: 'policy',
      })
      log.info(
        tr('channel.access.inbound_denied', {
          channel: accessChannel,
          participant: participantId,
        }),
      )
      throw new ChannelAccessDeniedError(accessChannel, participantId)
    }
    return accessChannel
  }

  /**
   * External inbound submission for host-owned transports (the stream
   * fallback's WebSocket and REST frames): the same gate, traffic accounting,
   * and activity bookkeeping as channel-published messages.
   */
  async submitInbound(
    msg: Omit<InboundChannelMessage, 'channel'> & { channel?: string },
    options?: { channelId?: string },
  ): Promise<{ status: 'delivered' | 'denied' | 'empty'; accessChannel: string }> {
    const onInbound = this.inboundHandler
    if (!onInbound) {
      throw new PluginHostError(
        'channels_not_started',
        'Cannot submit inbound before the registry started',
      )
    }
    const channelId = this.resolveInboundChannelId(msg.participant_id, options?.channelId)
    if (!channelId) {
      throw new PluginHostError(
        'channel_not_available',
        `No channel available for inbound traffic from "${msg.participant_id}"`,
      )
    }
    const entry = this.entries.get(channelId)
    const accessChannel = entry
      ? (entry.descriptor.accessChannelFor?.(msg.participant_id) ?? entry.descriptor.id)
      : msg.channel || channelId
    const normalized: InboundChannelMessage = { ...msg, channel: accessChannel }
    try {
      return { status: await this.deliverInbound(channelId, onInbound, normalized), accessChannel }
    } catch (err) {
      if (err instanceof ChannelAccessDeniedError) return { status: 'denied', accessChannel }
      throw err
    }
  }

  async listConnections(actor?: string): Promise<ConnectionSummary[]> {
    const out: ConnectionSummary[] = []
    for (const entry of this.entries.values()) {
      const list = (await entry.adapter.listConnections?.(actor ? { actor } : undefined)) ?? []
      for (const conn of list) {
        const accessChannel = conn.channel || entry.descriptor.id
        if (this.access.allows(accessChannel, 'outbound', conn.participant_id)) {
          out.push(conn)
        }
      }
    }
    return out
  }

  resolveParticipant(participantId: string): {
    canonical: string
    adapter: ChannelAdapter | null
    channelId: string | null
  } {
    // 1. Longest prefix match across descriptors.
    let matched: ChannelEntry | null = null
    let matchedLength = 0
    for (const entry of this.entries.values()) {
      for (const prefix of entry.descriptor.prefixes ?? []) {
        if (prefix && participantId.startsWith(prefix) && prefix.length > matchedLength) {
          matched = entry
          matchedLength = prefix.length
        }
      }
    }
    if (matched) {
      return {
        canonical: participantId,
        adapter: matched.adapter,
        channelId: matched.descriptor.id,
      }
    }

    // 2. Descriptor matchers, highest priority first (builtin:im = 100).
    const matcherCandidates = [...this.entries.values()]
      .filter((entry) => entry.descriptor.matches)
      .sort(
        (a, b) =>
          (b.descriptor.priority ?? 0) - (a.descriptor.priority ?? 0) ||
          a.descriptor.id.localeCompare(b.descriptor.id),
      )
    for (const entry of matcherCandidates) {
      if (entry.descriptor.matches?.(participantId)) {
        return {
          canonical: participantId,
          adapter: entry.adapter,
          channelId: entry.descriptor.id,
        }
      }
    }

    // 3. Shorthand resolution across channels.
    const resolved = new Map<ChannelEntry, string>()
    for (const entry of this.entries.values()) {
      const canonical = entry.adapter.resolveParticipant?.(participantId)
      if (canonical) {
        resolved.set(entry, canonical)
      }
    }
    if (resolved.size === 1) {
      const entry = resolved.keys().next().value
      if (entry) {
        return {
          canonical: resolved.get(entry) ?? participantId,
          adapter: entry.adapter,
          channelId: entry.descriptor.id,
        }
      }
    }
    if (resolved.size > 1) {
      const options = [...resolved.entries()]
        .map(([entry, id]) =>
          tr('tool_result.communicate.option', {
            id,
            prefix: entry.descriptor.prefixes?.[0] || entry.descriptor.id,
          }),
        )
        .join('\n')
      throw new Error(
        tr('tool_result.communicate.ambiguous', {
          participant: participantId,
          options,
        }),
      )
    }

    return { canonical: participantId, adapter: null, channelId: null }
  }

  /**
   * Unified `communicate` dispatch matching Python's `ChannelRegistry.send()`:
   * prefix/matcher/shorthand resolution, known-participant hints, access policy,
   * capability filtering with omitted-field notices, and traffic bookkeeping.
   */
  async dispatch(request: CommunicateDispatchRequest): Promise<string> {
    const actorMeta = resolveOutboundActor(request) ?? {}
    const { canonical, channelId } = this.resolveParticipant(request.participant_id)
    const entry = (channelId ? this.entries.get(channelId) : null) ?? this.fallbackEntry()
    if (!entry) {
      this.traffic.record({
        direction: 'outbound',
        channel: 'unknown',
        participant_id: request.participant_id,
        status: 'failed',
        source: 'agent',
        reason: 'no_channel',
        ...actorMeta,
      })
      throw new Error(
        tr('tool_result.communicate.no_channel', { participant: request.participant_id }),
      )
    }
    const target = entry.adapter
    const targetId = entry.descriptor.id

    if (entry.descriptor.requiresKnownParticipant === true) {
      // Every channel contributes the participants it can vouch for: its own
      // `knownParticipantIds()` when it defines one, otherwise its listed
      // connections (Python `BaseChannel.known_participant_ids`).
      const knownSet = new Set<string>()
      for (const candidate of this.entries.values()) {
        const listed = (await candidate.adapter.listConnections?.()) ?? []
        const known =
          candidate.adapter.knownParticipantIds?.() ?? listed.map((conn) => conn.participant_id)
        for (const id of known) {
          if (id) knownSet.add(id)
        }
      }
      if (!knownSet.has(canonical)) {
        this.traffic.record({
          direction: 'outbound',
          channel: targetId,
          participant_id: canonical,
          status: 'failed',
          source: 'agent',
          reason: 'participant_validation',
          ...actorMeta,
        })
        const knownIds = [...knownSet].sort()
        const suggestions = similarParticipantIds(request.participant_id, knownIds)
        if (suggestions.length > 0) {
          throw new Error(
            tr('tool_result.communicate.participant_similar', {
              participant: request.participant_id,
              max_distance: PARTICIPANT_SUGGESTION_DISTANCE,
              options: suggestions.map((id) => `  - ${id}`).join('\n'),
            }),
          )
        }
        throw new Error(
          tr('tool_result.communicate.participant_unknown', {
            participant: request.participant_id,
          }),
        )
      }
    }

    const outboundAccessChannel = entry.descriptor.accessChannelFor?.(canonical) ?? targetId
    if (!this.access.allows(outboundAccessChannel, 'outbound', canonical)) {
      this.traffic.record({
        direction: 'outbound',
        channel: outboundAccessChannel,
        participant_id: canonical,
        status: 'denied',
        source: 'agent',
        reason: 'policy',
        ...actorMeta,
      })
      log.info(
        tr('channel.access.outbound_denied', {
          channel: outboundAccessChannel,
          participant: canonical,
        }),
      )
      throw new Error(
        tr('tool_result.communicate.channel_access_denied', {
          channel: outboundAccessChannel,
          participant: canonical,
        }),
      )
    }

    const caps = target.capabilitiesFor?.(canonical) ?? DEFAULT_CAPABILITIES
    const outboundRaw: OutboundChannelMessage = {
      participant_id: canonical,
      conversation_id: request.conversation_id ?? null,
      content: request.message,
      attachments: request.attachments,
      extra: request.extra,
      ...(request.workspace_root ? { workspace_root: request.workspace_root } : {}),
      ...actorMeta,
    }
    const { filtered, omitted } = filterOutboundByCapabilities(caps, outboundRaw)
    let res: string | void
    try {
      res = this.progressCoordinator
        ? await this.progressCoordinator.overwriteOrSend(canonical, target, filtered)
        : await target.send(filtered)
    } catch (err) {
      this.traffic.record({
        direction: 'outbound',
        channel: targetId,
        participant_id: canonical,
        status: 'failed',
        source: 'agent',
        reason: 'delivery',
        ...actorMeta,
      })
      throw err
    }
    this.traffic.record({
      direction: 'outbound',
      channel: targetId,
      participant_id: canonical,
      status: 'sent',
      source: 'agent',
      ...actorMeta,
    })
    this.activity.recordSent(canonical)
    const baseText =
      typeof res === 'string' && res ? res : `Message sent to ${canonical} via ${targetId}.`

    if (omitted.length === 0) return baseText
    const onlyMessage =
      Boolean(filtered.content) &&
      !filtered.conversation_id &&
      !(filtered.attachments && filtered.attachments.length > 0) &&
      !(filtered.extra && Object.keys(filtered.extra).length > 0)
    const noticeKey = onlyMessage
      ? 'tool_result.communicate.unsupported_message_only'
      : 'tool_result.communicate.unsupported_omitted'
    const notice = tr(noticeKey, { fields: omitted.join(', ') })
    return `${baseText}\n${notice}`
  }

  async startAll(onInbound: InboundHandler): Promise<void> {
    this.inboundHandler = onInbound
    this.progressCoordinator?.start()
    for (const entry of [...this.entries.values()]) {
      try {
        await this.startOne(entry.descriptor.id)
      } catch (err) {
        // One broken channel must not keep the others from starting: the
        // failure surfaces as the channel's health, not as a lost startup.
        log.error('Channel runtime exited with error:', err, { channel: entry.descriptor.id })
      }
    }
  }

  async startOne(id: string): Promise<void> {
    const entry = this.entries.get(id)
    if (!entry || entry.controller) return
    const controller = new AbortController()
    entry.controller = controller
    let reportedDuringStart = false
    const baseCtx = this.buildContext(entry)
    const trackedCtx: ChannelRuntimeContext = {
      ...baseCtx,
      reportHealth: (report) => {
        reportedDuringStart = true
        baseCtx.reportHealth(report)
      },
    }
    this.reportHealth(id, { state: 'degraded', summary: 'starting' })
    try {
      await entry.adapter.start(trackedCtx)
      // Preserve whatever health the adapter explicitly reported during start()
      // (including summaries, metrics, or a `stopped` state when zero accounts
      // are configured); fall back to `adapter.status()` only when silent.
      if (!reportedDuringStart) {
        const status = entry.adapter.status()
        this.reportHealth(id, {
          state: status.health ?? (status.running ? 'healthy' : 'stopped'),
          ...(status.summary !== undefined ? { summary: status.summary } : {}),
          ...(status.error !== undefined ? { error: status.error } : {}),
          ...(status.metrics !== undefined ? { metrics: status.metrics } : {}),
        })
      }
    } catch (err) {
      entry.controller = undefined
      this.reportHealth(id, {
        state: 'error',
        error: err instanceof Error ? err.message : String(err),
      })
      log.error('Channel runtime exited with error:', err, { channel: id })
      throw err
    }
  }

  async stopOne(id: string): Promise<void> {
    // Close this channel's open placeholders first: once the adapter stopped,
    // nobody can rewrite the "thinking" message it left behind.
    await this.progressCoordinator
      ?.closeChannelPlaceholders(id, { reason: 'channel_stopped' })
      .catch((err) => {
        log.warn(`failed to close placeholders of channel ${id}:`, err)
      })
    const entry = this.entries.get(id)
    const controller = entry?.controller
    if (controller && entry) {
      controller.abort(new Error(`channel ${id} stopping`))
      entry.controller = undefined
    }
    if (entry) {
      this.reportHealth(id, { state: 'stopped' })
      await entry.adapter.stop()
    }
  }

  /** Builds the runtime context the host injects into `adapter.start()`. */
  private buildContext(entry: ChannelEntry): ChannelRuntimeContext {
    if (this.contextFactory) {
      return this.contextFactory(entry.descriptor.id)
    }
    // No host factory (plain-registry tests, embedded runs): a self-contained
    // context that still routes inbound through the unified gate. Legacy
    // adapters only consume `publishInbound` and `signal` — the rest surfaces
    // through `setAccessController` and the registry stores.
    return this.createContext(entry.descriptor.id, {
      dataDir: path.join(os.tmpdir(), 'coworker-channel-standalone'),
      workspaceRoot: '',
    })
  }

  /**
   * The context factory body the channels provider wires in: one shared
   * implementation per registry so every channel sees the same gate, traffic,
   * activity, attachment, and upload surfaces.
   */
  createContext(channelId: string, storage: ChannelStorageLocations): ChannelRuntimeContext {
    const entry = this.entries.get(channelId)
    const descriptor: ChannelDescriptor = entry?.descriptor ?? {
      id: channelId,
      displayName: channelId,
    }
    const accessChannelFor = (participantId: string): string =>
      descriptor.accessChannelFor?.(participantId) ?? channelId
    const publishInbound = async (msg: InboundChannelMessage): Promise<void> => {
      const onInbound = this.inboundHandler
      if (!onInbound) {
        throw new PluginHostError(
          'channels_not_started',
          `Cannot publish inbound for channel "${channelId}" before the registry started`,
        )
      }
      // The descriptor owns the policy namespace: an adapter publishing a
      // desktop participant under the stream channel is gated as `desktop`.
      await this.deliverInbound(channelId, onInbound, {
        ...msg,
        channel: accessChannelFor(msg.participant_id),
      })
    }
    const access: ChannelAccessGate = {
      allows: (direction, participantId, channelOverride) =>
        this.access.allows(
          channelOverride ?? accessChannelFor(participantId),
          direction,
          participantId,
        ),
      deniedReplyMessage: () => tr('channel.access.inbound_denied_reply'),
    }
    const traffic: ChannelTrafficSink = {
      record: (draft: ChannelTrafficDraft) => {
        this.traffic.record({
          channel: channelId,
          participant_id: draft.participant_id,
          direction: draft.direction,
          status: draft.status,
          source: draft.source ?? channelId,
          reason: draft.reason ?? '',
          ...(draft.conversation_id !== undefined
            ? { conversation_id: draft.conversation_id }
            : {}),
          ...(draft.actor ? { actor: draft.actor } : {}),
          ...(draft.actor_name ? { actor_name: draft.actor_name } : {}),
        })
      },
    }
    return {
      channelId,
      signal: entry?.controller?.signal ?? new AbortController().signal,
      logger: log,
      publishInbound,
      access,
      traffic,
      activity: {
        get: (participantId) => this.activity.activityFor(participantId),
        recordSent: (participantId) => this.activity.recordSent(participantId),
        recordReceived: (participantId) => this.activity.recordReceived(participantId),
      },
      attachments: {
        saveInbound: (options) =>
          saveInboundAttachment({
            dataDir: options.dataDir ?? storage.dataDir,
            buffer: options.buffer,
            filename: options.filename,
            mediaType: options.mediaType,
            ...(options.inlineBase64LimitBytes !== undefined
              ? { inlineBase64LimitBytes: options.inlineBase64LimitBytes }
              : {}),
          }),
        resolveOutboundPath: (rawPath) =>
          resolveOutboundAttachmentPath(rawPath, storage.workspaceRoot),
        resolveMeta: (options) => resolveAttachmentMeta(options),
        safeFilename: (value, fallback) => safeAttachmentFilename(value, fallback),
        extToMime: ATTACHMENT_EXT_TO_MIME,
        mimeToExt: ATTACHMENT_MIME_TO_EXT,
      },
      uploads: {
        createTracker: () => new UploadTracker(),
        displayName: (attachment) => attachmentDisplayName(attachment),
        safeError: (error) => safeUploadError(error),
        formatToolResult: (options) => formatUploadToolResult(options),
        pushStatus: async (options) => {
          await pushUploadStatus((msg) => publishInbound(msg), options)
        },
      },
      storage: {
        pluginDataDir: storage.dataDir,
        legacyStateDir: storage.stateDir ?? '',
        workspaceRoot: storage.workspaceRoot,
        openDetailStore: (subdir) =>
          new DetailStore(path.join(storage.dataDir, 'channel_details', subdir ?? '')),
      },
      reportHealth: (report) => this.reportHealth(channelId, report),
    }
  }

  /**
   * Policy gate and bookkeeping for one inbound message
   * (Python `BaseChannel.publish_inbound`).
   *
   * A sender the inbound policy rejects surfaces as a typed
   * `ChannelAccessDeniedError`, so the channel that delivered the message can
   * answer with the localized rejection notice. Channel event entries always
   * catch it, so a denial never becomes an unhandled rejection. Returns
   * whether the message was delivered or dropped as empty.
   */
  private async deliverInbound(
    channelId: string,
    onInbound: InboundHandler,
    msg: InboundChannelMessage,
  ): Promise<'delivered' | 'empty'> {
    const entry = this.entries.get(channelId)
    const inboundSource = msg.source ?? msg.channel
    if (inboundSource === CHANNEL_UPLOAD_SOURCE) {
      await onInbound(msg)
      return 'delivered'
    }
    if (!this.access.allows(msg.channel, 'inbound', msg.participant_id)) {
      this.traffic.record({
        direction: 'inbound',
        channel: msg.channel,
        participant_id: msg.participant_id,
        status: 'denied',
        source: inboundSource,
        reason: 'policy',
      })
      log.info(
        tr('channel.access.inbound_denied', {
          channel: msg.channel,
          participant: msg.participant_id,
        }),
      )
      throw new ChannelAccessDeniedError(msg.channel, msg.participant_id)
    }
    if (!hasInboundContent(msg.content, msg.attachments)) {
      // An empty frame is not a message (a keepalive, a mutation-only
      // envelope): recording it as received keeps the traffic readable while
      // nothing reaches the model.
      this.traffic.record({
        direction: 'inbound',
        channel: msg.channel,
        participant_id: msg.participant_id,
        status: 'received',
        source: inboundSource,
        reason: 'empty',
      })
      log.debug(`Dropped empty inbound message from ${msg.participant_id} via ${msg.channel}`)
      return 'empty'
    }
    if (this.progressCoordinator) {
      void this.progressCoordinator.onInbound(msg).catch((err) => {
        progressLog.warn('inbound error:', err)
      })
    }
    try {
      await onInbound(msg)
    } catch (err) {
      this.traffic.record({
        direction: 'inbound',
        channel: msg.channel,
        participant_id: msg.participant_id,
        status: 'failed',
        source: inboundSource,
        reason: err instanceof Error ? err.name : typeof err,
      })
      throw err
    }
    this.traffic.record({
      direction: 'inbound',
      channel: msg.channel,
      participant_id: msg.participant_id,
      conversation_id: msg.conversation_id ?? null,
      status: 'received',
      source: inboundSource,
    })
    this.activity.recordReceived(msg.participant_id)
    entry?.legacy?.recordReceived?.(msg.participant_id)
    return 'delivered'
  }

  async send(channelName: string, message: OutboundChannelMessage): Promise<string | void> {
    const adapter = this.get(channelName)
    if (!adapter) throw new Error(`Unknown channel: ${channelName}`)
    const actorMeta = resolveOutboundActor(message) ?? {}
    try {
      this.access.assertAllowed(channelName, message.participant_id, 'outbound')
    } catch (err) {
      this.traffic.record({
        direction: 'outbound',
        channel: channelName,
        participant_id: message.participant_id,
        status: 'denied',
        source: 'agent',
        reason: 'policy',
        ...actorMeta,
      })
      throw err
    }
    try {
      const res = await adapter.send(message)
      this.traffic.record({
        direction: 'outbound',
        channel: channelName,
        participant_id: message.participant_id,
        status: 'sent',
        source: 'agent',
        ...actorMeta,
      })
      this.activity.recordSent(message.participant_id)
      return res
    } catch (err) {
      this.traffic.record({
        direction: 'outbound',
        channel: channelName,
        participant_id: message.participant_id,
        status: 'failed',
        source: 'agent',
        reason: 'delivery',
        ...actorMeta,
      })
      throw err
    }
  }

  async stopAll(options?: ClosePlaceholdersOptions): Promise<void> {
    this.inboundHandler = null
    this.progressCoordinator?.stop()
    await this.progressCoordinator?.closeAllPlaceholders(options).catch(() => {})
    for (const [id, entry] of this.entries.entries()) {
      entry.controller?.abort(new Error('channel registry stopping'))
      this.reportHealth(id, { state: 'stopped' })
      await entry.adapter.stop()
      entry.controller = undefined
    }
  }
}

// `invokeInboundSafely` stays re-exported through `./types.js` for callers of
// the package root; the registry itself delivers inbound only on awaited turns.
