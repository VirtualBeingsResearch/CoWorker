/**
 * `local:channel-canary` — the external-channel acceptance fixture.
 *
 * A standalone local plugin that depends ONLY on the public contract packages
 * (`@coworker/channel-contracts`, `@coworker/plugin-sdk`): no `@coworker/core`,
 * no `@coworker/channels`, no server imports. It proves an external channel
 * plugin gets unified gating, traffic/activity auditing, multi-instance secret
 * config (`plugins.config.<id>`), atomic instance tables, progress
 * placeholders, prompt instructions, and live health reporting without the
 * base knowing anything about it.
 *
 * The module also exports `testHooks` so the E2E test can drive the adapter
 * (publish inbound, read the outbound log and captured runtime context) after
 * loading the very same module through `loadExternalPlugins`.
 */

import { CHANNEL_SERVICE, DEFAULT_CAPABILITIES } from '@coworker/channel-contracts'
import { PLUGIN_API_VERSION } from '@coworker/plugin-sdk'

/** Shared bridge the E2E test reads after loading this module. */
export const testHooks = {
  adapter: null,
  ctx: null,
  started: false,
  outbound: [],
  progressEvents: [],
  lastConfig: null,
}

const CANARY_PLUGIN_ID = 'local:channel-canary'

const descriptor = {
  id: 'canary',
  displayName: { 'zh-CN': '金丝雀信道', en: 'Canary Channel' },
  prefixes: ['canary:'],
  // External channels opt into bubble handoff transparency declaratively.
  defaultHandoffTransparency: true,
}

const INSTANCE_KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/

function normalizeInstances(raw) {
  const out = {}
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  for (const [id, value] of Object.entries(source)) {
    if (!INSTANCE_KEY_RE.test(id)) {
      return { error: `instance id "${id}" must match [a-zA-Z0-9_-]{1,64}` }
    }
    const rec = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
    const apiKey = typeof rec['api_key'] === 'string' ? rec['api_key'] : ''
    const endpoint = typeof rec['endpoint'] === 'string' ? rec['endpoint'] : ''
    out[id] = { enabled: rec['enabled'] !== false, api_key: apiKey, endpoint }
  }
  return { instances: out }
}

const configSchema = {
  validate(raw) {
    if (raw === undefined || raw === null) {
      return { ok: true, value: { instances: {} } }
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, reason: 'canary plugin configuration must be an object' }
    }
    const normalized = normalizeInstances(raw['instances'])
    if (normalized.error) {
      return { ok: false, reason: normalized.error }
    }
    return { ok: true, value: { instances: normalized.instances } }
  },
}

function createCanaryAdapter(initialInstances) {
  let ctx = null
  let instances = initialInstances
  const outbound = testHooks.outbound
  const progressEvents = testHooks.progressEvents
  const openHandles = new Map()

  const adapter = {
    async start(runtimeCtx) {
      ctx = runtimeCtx
      testHooks.ctx = runtimeCtx
      testHooks.started = true
      // Live health reporting through the injected runtime context.
      runtimeCtx.reportHealth({ state: 'healthy', summary: 'canary instances up' })
    },
    async stop() {
      ctx = null
      testHooks.started = false
    },
    capabilitiesFor: () => ({ ...DEFAULT_CAPABILITIES, attachments: true, progress: true }),
    async send(message) {
      // Outbound attachment paths resolve through the attachment sandbox.
      const attachments = []
      for (const att of message.attachments ?? []) {
        const rawPath = String(att['path'] ?? '')
        attachments.push({
          ...att,
          resolved: ctx ? ctx.attachments.resolveOutboundPath(rawPath) : rawPath,
        })
      }
      outbound.push({
        participant_id: message.participant_id,
        content: message.content,
        actor: message.actor ?? null,
        attachments,
      })
      return 'canary-ok'
    },
    listConnections: () =>
      Object.keys(instances).map((id) => ({
        participant_id: `canary:${id}`,
        channel: 'canary',
        kind: 'canary-instance',
        active: true,
      })),
    knownParticipantIds: () => Object.keys(instances).map((id) => `canary:${id}`),
    status: () => ({
      name: 'canary',
      running: true,
      health: 'healthy',
      details: { instances: Object.keys(instances).length },
    }),
    progress: {
      async open(msg, text) {
        // The state stays channel-private: the host only ever carries it opaquely.
        const handle = {
          channel: 'canary',
          participant_id: msg.participant_id,
          state: { marker: `canary-${msg.participant_id}`, source: msg.source ?? 'canary' },
          restorable: true,
        }
        openHandles.set(msg.participant_id, handle)
        progressEvents.push({
          kind: 'open',
          participant: msg.participant_id,
          text,
          state: handle.state,
        })
        return handle
      },
      async overwrite(handle, outboundMsg) {
        progressEvents.push({
          kind: 'overwrite',
          participant: handle.participant_id,
          content: outboundMsg.content,
        })
        return { ok: true, result: 'canary-overwrite-ok' }
      },
      async update(handle, text) {
        progressEvents.push({ kind: 'update', participant: handle.participant_id, text })
        return true
      },
      async close(handle, text) {
        progressEvents.push({ kind: 'close', participant: handle.participant_id, text: text ?? '' })
        openHandles.delete(handle.participant_id)
      },
    },
    validateRestoredState: (state) =>
      Boolean(state && typeof state === 'object' && typeof state['marker'] === 'string'),
    reconfigure(nextInstances) {
      instances = nextInstances
    },
    /** Driven by the E2E test: one inbound message through the unified gate. */
    async publishInbound(msg) {
      if (!ctx) throw new Error('canary channel is not started')
      // Like every real channel: persist inbound attachments through the
      // attachment sandbox before publishing the message.
      const attachments = []
      for (const att of msg.attachments ?? []) {
        attachments.push(
          ctx.attachments.saveInbound({
            buffer: att['buffer'],
            filename: att['filename'],
            mediaType: att['media_type'],
          }),
        )
      }
      return ctx.publishInbound({
        ...msg,
        ...(attachments.length > 0 ? { attachments } : {}),
      })
    },
  }
  return adapter
}

export default {
  manifest: {
    id: CANARY_PLUGIN_ID,
    version: '0.6.1',
    apiVersion: PLUGIN_API_VERSION,
    trustTier: 'local',
    displayName: 'Canary Channel',
    description: 'External-channel acceptance fixture: unified bus, secrets, progress, health',
    requires: [CHANNEL_SERVICE.id],
    secretConfigPaths: ['instances.*.api_key'],
    atomicConfigPaths: ['instances'],
    defaultEnabled: true,
  },
  configSchema,
  async apply(ctx) {
    const channels = ctx.services.require(CHANNEL_SERVICE)
    const live = ctx.config.get()
    const adapter = createCanaryAdapter(live.instances)
    testHooks.adapter = adapter
    testHooks.publish = (msg) => adapter.publishInbound(msg)
    await channels.register(descriptor, adapter, {
      // Rides the unified `core:prompt.instructions` rail into [CHANNELS].
      promptInstructions: () => 'Canary channel: address participants as canary:<instance>.',
    })
    ctx.config.onUpdate((next) => {
      testHooks.lastConfig = next
      adapter.reconfigure(next.instances)
    })
  },
}
