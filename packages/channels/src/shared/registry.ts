import {
  getLogger,
  hasInboundContent,
  tr,
  type CommunicateDispatchRequest,
  type ConnectionSummary,
} from '@coworker/core'
import {
  CHANNEL_ID_PATTERN,
  type ChannelDescriptor,
  type ChannelHealthReport,
} from '@coworker/channel-contracts'
import { PluginHostError, type Dispose, type PluginTrustTier } from '@coworker/plugin-sdk'
import { ChannelAccessDeniedError, ChannelAccessPolicy, type AccessDirection } from './access.js'
import { CHANNEL_UPLOAD_SOURCE } from './outboundUpload.js'
import type { ChannelProgressCoordinator, ClosePlaceholdersOptions } from './progress.js'
import { ChannelTrafficStore, type ChannelTrafficActor } from './traffic.js'
import {
  DEFAULT_CAPABILITIES,
  filterOutboundByCapabilities,
  type ChannelAccessController,
  type ChannelAdapter,
  type ChannelManagementProvider,
  type ChannelStatusSnapshot,
  type InboundChannelMessage,
  type InboundHandler,
  type OutboundChannelMessage,
} from './types.js'

const log = getLogger('channels.registry')
/** Progress-placeholder failures that surface through the registry's inbound gate. */
const progressLog = log.child('progress')

const PARTICIPANT_SUGGESTION_DISTANCE = 4

/** Trust-tier metadata every descriptor-based registration must carry. */
export interface ChannelRegistrationMeta {
  readonly trustTier: PluginTrustTier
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

function resolveOutboundActor(source: {
  actor?: string
  actor_name?: string
}): ChannelTrafficActor | null {
  const actor = typeof source.actor === 'string' ? source.actor.trim() : ''
  if (!actor) return null
  const actorName = typeof source.actor_name === 'string' ? source.actor_name.trim() : ''
  return { actor, ...(actorName ? { actor_name: actorName } : {}) }
}

/** Whether two health reports say the same thing (state, summary, error, metrics). */
function sameHealthReport(left: ChannelHealthReport, right: ChannelHealthReport): boolean {
  if (left.state !== right.state) return false
  if (left.summary !== right.summary) return false
  if (left.error !== right.error) return false
  return JSON.stringify(left.metrics ?? null) === JSON.stringify(right.metrics ?? null)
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

export class ChannelRegistry {
  private readonly adapters = new Map<string, ChannelAdapter>()
  private readonly managementProviders = new Map<string, ChannelManagementProvider>()
  private readonly controllers = new Map<string, AbortController>()
  /** Descriptor-based registrations; the runtime wiring arrives with the unified channel service. */
  private readonly descriptorEntries = new Map<
    string,
    { descriptor: ChannelDescriptor; adapter: ChannelAdapter; trustTier: PluginTrustTier }
  >()
  private readonly healthReports = new Map<string, ChannelHealthReport>()
  private readonly healthListeners = new Set<
    (channelId: string, report: ChannelHealthReport) => void
  >()
  private inboundHandler: InboundHandler | null = null
  private fallbackAdapter: ChannelAdapter | null = null
  private descriptorFallbackId: string | null = null
  private progressCoordinator: ChannelProgressCoordinator | null = null
  readonly access: ChannelAccessPolicy
  readonly traffic: ChannelTrafficStore
  private readonly accessController: ChannelAccessController

  constructor(access = new ChannelAccessPolicy(), traffic = new ChannelTrafficStore()) {
    this.access = access
    this.traffic = traffic
    this.accessController = {
      allows: (channel, participantId, direction: AccessDirection) =>
        access.allows(channel, direction, participantId),
      traffic: this.traffic,
    }
  }

  get fallbackChannel(): ChannelAdapter | null {
    return this.fallbackAdapter
  }

  setProgressCoordinator(coordinator: ChannelProgressCoordinator | null): void {
    this.progressCoordinator = coordinator
  }

  get progress(): ChannelProgressCoordinator | null {
    return this.progressCoordinator
  }

  register(adapter: ChannelAdapter, management?: ChannelManagementProvider): void {
    this.adapters.set(adapter.name, adapter)
    if (management) {
      this.managementProviders.set(adapter.name, management)
    } else {
      this.managementProviders.delete(adapter.name)
    }
    if (adapter.participantPrefix === '') {
      this.fallbackAdapter = adapter
    }
  }

  /** Descriptor id → adapter name for the legacy adapters registered so far. */
  private legacyRegistrationSnapshot(): ExistingChannelsSnapshot {
    return {
      descriptors: [...this.descriptorEntries.values()].map((entry) => entry.descriptor),
      legacyPrefixes: [...this.adapters.values()]
        .map((adapter) => adapter.participantPrefix)
        .filter((prefix): prefix is string => Boolean(prefix)),
      legacyFallback: this.fallbackAdapter !== null,
      legacyNames: [...this.adapters.keys()],
    }
  }

  /**
   * Descriptor-based registration with the unified guards (duplicate
   * id/prefix, builtin-only fallback and `channel_managed`). The descriptor
   * entry is stored for the unified service; lifecycle wiring follows in the
   * `ChannelRuntimeContext` integration.
   */
  registerDescriptor(
    descriptor: ChannelDescriptor,
    adapter: ChannelAdapter,
    meta: ChannelRegistrationMeta,
  ): void {
    assertChannelRegistration(descriptor, meta.trustTier, this.legacyRegistrationSnapshot())
    this.descriptorEntries.set(descriptor.id, { descriptor, adapter, trustTier: meta.trustTier })
    if (descriptor.isFallback === true) {
      this.descriptorFallbackId = descriptor.id
    }
  }

  unregisterDescriptor(id: string): boolean {
    if (this.descriptorFallbackId === id) {
      this.descriptorFallbackId = null
    }
    return this.descriptorEntries.delete(id)
  }

  listChannelDescriptors(): ChannelDescriptor[] {
    return [...this.descriptorEntries.values()].map((entry) => entry.descriptor)
  }

  getDescriptorEntry(
    id: string,
  ):
    | { descriptor: ChannelDescriptor; adapter: ChannelAdapter; trustTier: PluginTrustTier }
    | undefined {
    return this.descriptorEntries.get(id)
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

  unregister(name: string): boolean {
    this.managementProviders.delete(name)
    const adapter = this.adapters.get(name)
    if (!adapter) return false
    if (this.fallbackAdapter === adapter) {
      this.fallbackAdapter = null
    }
    return this.adapters.delete(name)
  }

  getManagement(name: string): ChannelManagementProvider | undefined {
    return this.managementProviders.get(name)
  }

  isStarted(): boolean {
    return this.inboundHandler !== null
  }

  get(name: string): ChannelAdapter | undefined {
    return this.adapters.get(name)
  }

  listStatus(): ChannelStatusSnapshot[] {
    return [...this.adapters.values()].map((a) => a.status())
  }

  agentInstructions(): string[] {
    // Deterministic order independent of registration timing: plugin hot
    // start/stop or startup races must never reorder the shared prompt (it
    // would invalidate the model's prompt prefix cache).
    return [...this.adapters.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, adapter]) => adapter.agentInstructions?.().trim() ?? '')
      .filter((text) => text.length > 0)
  }

  listConnections(): ConnectionSummary[] {
    const out: ConnectionSummary[] = []
    for (const adapter of this.adapters.values()) {
      const list = adapter.listConnections?.() ?? []
      for (const conn of list) {
        const accessChannel = conn.channel || adapter.name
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
  } {
    // 1. Longest prefix match
    let matched: ChannelAdapter | null = null
    for (const adapter of this.adapters.values()) {
      const prefix = adapter.participantPrefix
      if (prefix && participantId.startsWith(prefix)) {
        if (!matched || prefix.length > (matched.participantPrefix?.length ?? 0)) {
          matched = adapter
        }
      }
    }
    if (matched) {
      return { canonical: participantId, adapter: matched }
    }

    // 2. Shorthand resolution across channels
    const resolved = new Map<ChannelAdapter, string>()
    for (const adapter of this.adapters.values()) {
      const canonical = adapter.resolveParticipant?.(participantId)
      if (canonical) {
        resolved.set(adapter, canonical)
      }
    }
    if (resolved.size === 1) {
      const entry = resolved.entries().next().value
      if (entry) return { canonical: entry[1], adapter: entry[0] }
    }
    if (resolved.size > 1) {
      const options = [...resolved.entries()]
        .map(([ch, id]) =>
          tr('tool_result.communicate.option', {
            id,
            prefix: ch.participantPrefix || ch.name,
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

    return { canonical: participantId, adapter: null }
  }

  /**
   * Unified `communicate` dispatch matching Python's `ChannelRegistry.send()`:
   * prefix/shorthand resolution, known-participant Levenshtein hints, access policy,
   * and capability filtering with omitted-field notices.
   */
  async dispatch(request: CommunicateDispatchRequest): Promise<string> {
    const actorMeta = resolveOutboundActor(request) ?? {}
    const { canonical, adapter } = this.resolveParticipant(request.participant_id)
    const target = adapter ?? this.fallbackAdapter
    if (!target) {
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

    if (target.requiresKnownParticipant) {
      // Every channel contributes the participants it can vouch for: its own
      // `knownParticipantIds()` when it defines one, otherwise its listed
      // connections (Python `BaseChannel.known_participant_ids`).
      const knownSet = new Set<string>()
      for (const ch of this.adapters.values()) {
        const known =
          ch.knownParticipantIds?.() ??
          (ch.listConnections?.() ?? []).map((conn) => conn.participant_id)
        for (const id of known) {
          if (id) knownSet.add(id)
        }
      }
      if (!knownSet.has(canonical)) {
        this.traffic.record({
          direction: 'outbound',
          channel: target.name,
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

    const outboundAccessChannel =
      target.name === 'stream' && canonical.startsWith('coworker-desktop:')
        ? 'desktop'
        : target.name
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
        channel: target.name,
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
      channel: target.name,
      participant_id: canonical,
      status: 'sent',
      source: 'agent',
      ...actorMeta,
    })
    const baseText =
      typeof res === 'string' && res ? res : `Message sent to ${canonical} via ${target.name}.`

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
    for (const adapter of this.adapters.values()) {
      await this.startOne(adapter.name)
    }
  }

  async startOne(name: string): Promise<void> {
    const adapter = this.adapters.get(name)
    const onInbound = this.inboundHandler
    if (!adapter || !onInbound || this.controllers.has(name)) return
    const controller = new AbortController()
    this.controllers.set(name, controller)
    adapter.setAccessController?.(this.accessController)
    try {
      await adapter.start((msg) => this.deliverInbound(adapter, onInbound, msg), controller.signal)
    } catch (err) {
      this.controllers.delete(name)
      log.error('Channel runtime exited with error:', err, { channel: adapter.name })
      throw err
    }
  }

  async stopOne(name: string): Promise<void> {
    // Close this channel's open placeholders first: once the adapter stopped,
    // nobody can rewrite the "thinking" message it left behind.
    await this.progressCoordinator
      ?.closeChannelPlaceholders(name, { reason: 'channel_stopped' })
      .catch((err) => {
        log.warn(`failed to close placeholders of channel ${name}:`, err)
      })
    const controller = this.controllers.get(name)
    if (controller) {
      controller.abort(new Error(`channel ${name} stopping`))
      this.controllers.delete(name)
    }
    const adapter = this.adapters.get(name)
    if (adapter) {
      await adapter.stop()
    }
  }

  /**
   * Policy gate and bookkeeping for one inbound message
   * (Python `BaseChannel.publish_inbound`).
   *
   * A sender the inbound policy rejects surfaces as a typed
   * `ChannelAccessDeniedError`, so the channel that delivered the message can
   * answer with the localized rejection notice. Channel event entries always
   * catch it, so a denial never becomes an unhandled rejection.
   */
  private async deliverInbound(
    adapter: ChannelAdapter,
    onInbound: InboundHandler,
    msg: InboundChannelMessage,
  ): Promise<void> {
    const inboundSource = msg.source ?? msg.channel
    if (inboundSource === CHANNEL_UPLOAD_SOURCE) {
      await onInbound(msg)
      return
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
      return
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
    adapter.recordReceived?.(msg.participant_id)
  }

  async send(channelName: string, message: OutboundChannelMessage): Promise<string | void> {
    const adapter = this.adapters.get(channelName)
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
    for (const [name, controller] of this.controllers.entries()) {
      controller.abort(new Error('channel registry stopping'))
      const adapter = this.adapters.get(name)
      if (adapter) await adapter.stop()
    }
    this.controllers.clear()
  }
}
