import { isValidSpriteId, type AttentionControl } from '@coworker/core'
import type { ImRuntime } from '@coworker/im-runtime'
import { trIm as tr } from './i18n.js'
import type { Dispose } from '@coworker/plugin-sdk'
import {
  type NetworkEndpointCandidate,
  type RelayStatusService,
  type TunnelStatusService,
  type PluginHttpRoute,
} from '@coworker/server-contracts'

export interface ImAdminRouteRegistrar {
  registerRoute(route: Omit<PluginHttpRoute, 'allowBeforeSetup'>): Dispose
}

export interface ImAdminRoutesDeps {
  getIm: () => ImRuntime | undefined
  attentionControl?: AttentionControl
  attentionOwnerExists?: (owner: string) => boolean
  getImPublicEndpoint?: () => string | null
  setImPublicEndpoint?: (endpoint: string | null) => void
  /** Read-only network capability views; absent while the net plugins are disabled. */
  readonly getRelayStatus?: () => RelayStatusService | undefined
  readonly getTunnelStatus?: () => TunnelStatusService | undefined
  /** Resolves endpoint candidates from the `server:network.endpoint_candidates` extension point. */
  readonly resolveEndpointCandidates: () => Promise<NetworkEndpointCandidate[]>
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body = (await request.json()) as unknown
    return body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function imUnavailable(): Response {
  return json({ error: { code: 'im_unavailable', message: tr('api.im.unavailable') } }, 503)
}

function imError(error: unknown): Response {
  const status =
    typeof error === 'object' && error !== null && 'status' in error
      ? Number((error as { status: unknown }).status)
      : 400
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code: unknown }).code)
      : 'invalid_request'
  const codeStatus: Record<string, number> = {
    not_room_member: 403,
    unknown_target_actor: 404,
    room_not_found: 404,
    invite_not_found: 404,
    invalid_quota: 422,
    room_upload_limit_exceeded: 422,
    im_pair_invite_invalid: 400,
    im_pair_invite_limit: 429,
    im_pair_invite_expired: 410,
    im_pair_invite_rejected: 401,
    im_pair_request_not_found: 404,
    im_pair_request_expired: 410,
    im_peer_disabled: 409,
    im_pair_queue_full: 429,
  }
  const codeMessageKey: Record<string, string> = {
    im_pair_invite_invalid: 'api.im.pair_invite_invalid',
    im_pair_invite_limit: 'api.im.pair_invite_limit',
    im_pair_invite_expired: 'api.im.pair_invite_expired',
    im_pair_invite_rejected: 'api.im.pair_invite_rejected',
    im_pair_request_not_found: 'api.im.pair_request_not_found',
    im_pair_request_expired: 'api.im.pair_request_expired',
    im_peer_disabled: 'api.im.pair_peer_disabled',
    im_pair_queue_full: 'api.im.pair_queue_full',
  }
  const lowerCode = code.toLowerCase()
  const mappedStatus = codeStatus[lowerCode] ?? status
  const responseStatus = mappedStatus >= 400 && mappedStatus <= 599 ? mappedStatus : 400
  const specificKey = codeMessageKey[lowerCode]
  const message = specificKey
    ? tr(specificKey)
    : responseStatus === 403
      ? tr('api.im.forbidden')
      : responseStatus >= 500
        ? tr('api.im.internal_error')
        : tr('api.im.invalid_request')
  return json({ error: { code, message } }, responseStatus)
}

function validImEndpoint(value: string): boolean {
  try {
    const url = new URL(value)
    if (url.username || url.password || url.hash) return false
    return (
      url.protocol === 'https:' ||
      (url.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname.toLowerCase()))
    )
  } catch {
    return false
  }
}

function validImSettingsPatch(body: Record<string, unknown>): boolean {
  const boolKeys = ['allow_auto_join_rooms', 'allow_relay', 'relay_locked']
  if (boolKeys.some((key) => body[key] !== undefined && typeof body[key] !== 'boolean')) {
    return false
  }
  if (
    body['max_auto_hops'] !== undefined &&
    (!Number.isInteger(body['max_auto_hops']) ||
      Number(body['max_auto_hops']) < 0 ||
      Number(body['max_auto_hops']) > 1000)
  ) {
    return false
  }
  if (
    body['wait_timeout_ms'] !== undefined &&
    (typeof body['wait_timeout_ms'] !== 'number' ||
      !Number.isFinite(body['wait_timeout_ms']) ||
      Number(body['wait_timeout_ms']) < 0 ||
      Number(body['wait_timeout_ms']) > 60_000)
  ) {
    return false
  }
  const sprites = body['exposed_sprites']
  if (
    sprites !== undefined &&
    sprites !== 'all' &&
    sprites !== 'none' &&
    (!Array.isArray(sprites) || sprites.some((item) => typeof item !== 'string' || !item.trim()))
  ) {
    return false
  }
  const capabilities = body['capabilities']
  if (capabilities !== undefined) {
    if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) {
      return false
    }
    const record = capabilities as Record<string, unknown>
    if (Object.keys(record).some((key) => !['participant', 'relay', 'host'].includes(key))) {
      return false
    }
    if (Object.values(record).some((value) => typeof value !== 'boolean')) return false
  }
  return true
}

function redactPeerRelayToken(peer: unknown): unknown {
  if (!peer || typeof peer !== 'object' || Array.isArray(peer)) return peer
  const record = { ...(peer as Record<string, unknown>) }
  const hadToken = typeof record['relay_token'] === 'string' && Boolean(record['relay_token'])
  delete record['relay_token']
  record['relay_token_configured'] =
    typeof record['relay_token_configured'] === 'boolean'
      ? record['relay_token_configured']
      : hadToken
  return record
}

export function normalizeImA2aEndpoint(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim()
  if (!trimmed || !trimmed.toLowerCase().startsWith('https://')) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.username || parsed.password) return null
    const base = parsed.pathname.replace(/\/+$/u, '')
    parsed.pathname = base.endsWith('/a2a') ? base : `${base}/a2a`
    return parsed.href
  } catch {
    return null
  }
}

function isValidAttentionOwner(owner: string): boolean {
  return owner === 'main' || (owner.startsWith('sprite:') && isValidSpriteId(owner.slice(7)))
}

/**
 * Registers all `/im/*` admin routes (mounted under `/api/admin`) on a plugin
 * admin registrar. Used both by `builtin:im` in production and by the legacy
 * `createApp({ im })` compatibility bridge in unit tests.
 */
export function registerImAdminRoutes(
  admin: ImAdminRouteRegistrar,
  deps: ImAdminRoutesDeps,
): Dispose[] {
  const disposers: Dispose[] = []
  const register = (route: Omit<PluginHttpRoute, 'allowBeforeSetup'>) => {
    disposers.push(admin.registerRoute(route))
  }

  const imDiagnoseContext = () => {
    const relaySnap = deps.getRelayStatus?.()?.snapshot()
    const relayConnected = relaySnap?.connected === true
    const relayUrl = relaySnap?.public_base_url || null
    const tunnelUrl = deps.getTunnelStatus?.()?.snapshot().url ?? null
    return { tunnelUrl, relayConnected, relayUrl }
  }

  const inferTunnelMode = (tunnelUrl: string | null): 'named' | 'quick' | null => {
    if (!tunnelUrl) return null
    const snapMode = deps.getTunnelStatus?.()?.snapshot().mode
    if (snapMode === 'quick' || snapMode === 'named') return snapMode
    try {
      return new URL(tunnelUrl).hostname.toLowerCase().endsWith('.trycloudflare.com')
        ? 'quick'
        : 'named'
    } catch {
      return 'named'
    }
  }

  const buildImNetworkView = async (im: ImRuntime) => {
    const ctx = imDiagnoseContext()
    const diagnosis = await im.diagnose(ctx)
    const manualEndpoint = deps.getImPublicEndpoint?.() ?? null
    const autoTunnelEndpoint = normalizeImA2aEndpoint(ctx.tunnelUrl)
    const effectiveEndpoint = manualEndpoint ?? autoTunnelEndpoint ?? null
    const endpointSource: 'manual' | 'tunnel' | 'none' = manualEndpoint
      ? 'manual'
      : autoTunnelEndpoint
        ? 'tunnel'
        : 'none'
    // The tunnel candidate is stitched below with A2A normalization, so the
    // generic tunnel candidate contributed by builtin:net-tunnel is dropped
    // here to avoid double-listing the same endpoint.
    const tailscaleCandidates = (await deps.resolveEndpointCandidates())
      .filter((c) => c.kind !== 'tunnel')
      .filter((c) => c.url !== effectiveEndpoint)
    const candidates = [
      ...(autoTunnelEndpoint && manualEndpoint && manualEndpoint !== autoTunnelEndpoint
        ? [
            {
              kind: 'tunnel' as const,
              label: 'Cloudflare Tunnel',
              url: autoTunnelEndpoint,
            },
          ]
        : []),
      ...tailscaleCandidates,
    ]
    return {
      public_endpoint: manualEndpoint,
      effective_endpoint: effectiveEndpoint,
      endpoint_source: endpointSource,
      endpoints: diagnosis.node.endpoints,
      scope: diagnosis.node.scope,
      reachability: diagnosis.node.reachability,
      tunnel_url: ctx.tunnelUrl,
      tunnel_mode: inferTunnelMode(ctx.tunnelUrl),
      relay_connected: ctx.relayConnected,
      relay_url: ctx.relayUrl,
      candidates,
    }
  }

  register({
    method: 'GET',
    path: '/im/node',
    handler: async () => {
      const im = deps.getIm()
      if (!im) return imUnavailable()
      return json({
        identity: im.publicIdentity,
        name: im.name,
        settings: im.settings(),
        card: await im.card(),
      })
    },
  })

  register({
    method: 'GET',
    path: '/im/pairing',
    handler: async () => {
      const im = deps.getIm()
      if (!im) return imUnavailable()
      try {
        return json({ pairing_code: await im.pairingCode(), card: await im.card() })
      } catch (error) {
        return imError(error)
      }
    },
  })

  register({
    method: 'POST',
    path: '/im/inspect',
    handler: async ({ request }) => {
      const im = deps.getIm()
      if (!im) return imUnavailable()
      const body = await readJsonObject(request)
      if (!body || typeof body['pairing_code'] !== 'string') {
        return json(
          { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
          400,
        )
      }
      return json(await im.inspectPairingCode(body['pairing_code']))
    },
  })

  register({
    method: 'GET',
    path: '/im/diagnose',
    handler: async () => {
      const im = deps.getIm()
      if (!im) return imUnavailable()
      return json(await im.diagnose(imDiagnoseContext()))
    },
  })

  register({
    method: 'GET',
    path: '/im/network',
    handler: async () => {
      const im = deps.getIm()
      if (!im) return imUnavailable()
      return json(await buildImNetworkView(im))
    },
  })

  register({
    method: 'PATCH',
    path: '/im/network',
    handler: async ({ request }) => {
      const im = deps.getIm()
      if (!im) return imUnavailable()
      const body = await readJsonObject(request)
      if (!body || !('public_endpoint' in body)) {
        return json(
          { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
          400,
        )
      }
      const raw = body['public_endpoint']
      let normalized: string | null = null
      if (raw !== null && raw !== '') {
        if (typeof raw !== 'string') {
          return json(
            { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
            400,
          )
        }
        const trimmed = raw.trim()
        if (!validImEndpoint(trimmed) || !trimmed.toLowerCase().startsWith('https://')) {
          return json(
            { error: { code: 'invalid_endpoint', message: tr('api.im.invalid_request') } },
            400,
          )
        }
        const parsed = new URL(trimmed)
        const base = parsed.pathname.replace(/\/+$/u, '')
        parsed.pathname = base.endsWith('/a2a') ? base : `${base}/a2a`
        normalized = parsed.href
      }
      deps.setImPublicEndpoint?.(normalized)
      return json({
        ...(await buildImNetworkView(im)),
        pairing_code: await im.pairingCode(),
        card: await im.card(),
      })
    },
  })

  register({
    method: 'PATCH',
    path: '/im/settings',
    handler: async ({ request }) => {
      const im = deps.getIm()
      if (!im) return imUnavailable()
      const body = await readJsonObject(request)
      if (!body) {
        return json(
          { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
          400,
        )
      }
      const allowed = new Set([
        'capabilities',
        'exposed_sprites',
        'allow_auto_join_rooms',
        'allow_relay',
        'relay_locked',
        'max_auto_hops',
        'wait_timeout_ms',
      ])
      if (Object.keys(body).some((key) => !allowed.has(key)) || !validImSettingsPatch(body)) {
        return json(
          { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
          400,
        )
      }
      try {
        return json(await im.configure(body as Parameters<ImRuntime['configure']>[0]))
      } catch (error) {
        return imError(error)
      }
    },
  })

  register({
    method: 'GET',
    path: '/im/peers',
    handler: async () => {
      const im = deps.getIm()
      if (!im) return imUnavailable()
      return json({ peers: (await im.peers.list()).map(redactPeerRelayToken) })
    },
  })

  register({
    method: 'POST',
    path: '/im/peers',
    handler: async ({ request }) => {
      const im = deps.getIm()
      if (!im) return imUnavailable()
      const body = await readJsonObject(request)
      if (
        !body ||
        typeof body['pairing_code'] !== 'string' ||
        (body['note'] !== undefined && typeof body['note'] !== 'string')
      ) {
        return json(
          { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
          400,
        )
      }
      try {
        const result = await im.addPairingCode(body['pairing_code'], {
          ...(typeof body['note'] === 'string' ? { note: body['note'] } : {}),
        })
        return json(
          { peer: redactPeerRelayToken(result.peer), pair_status: result.pair_status },
          201,
        )
      } catch (error) {
        return imError(error)
      }
    },
  })

  register({
    method: 'POST',
    path: '/im/peers/:node_id/resend-pairing',
    handler: async ({ params }) => {
      const im = deps.getIm()
      if (!im) return imUnavailable()
      try {
        const result = await im.resendPairingRequest(params['node_id'] ?? '')
        return json({ peer: redactPeerRelayToken(result.peer), pair_status: result.pair_status })
      } catch (error) {
        return imError(error)
      }
    },
  })

  register({
    method: 'GET',
    path: '/im/pair-invites',
    handler: async () => {
      const im = deps.getIm()
      if (!im) return imUnavailable()
      return json({ invites: await im.listPairInvites() })
    },
  })

  register({
    method: 'POST',
    path: '/im/pair-invites',
    handler: async ({ request }) => {
      const im = deps.getIm()
      if (!im) return imUnavailable()
      const body = (await readJsonObject(request)) ?? {}
      const allowed = new Set(['label', 'ttl_ms', 'max_uses', 'mode'])
      if (
        Object.keys(body).some((key) => !allowed.has(key)) ||
        (body['label'] !== undefined && typeof body['label'] !== 'string') ||
        (body['ttl_ms'] !== undefined && typeof body['ttl_ms'] !== 'number') ||
        (body['max_uses'] !== undefined && typeof body['max_uses'] !== 'number') ||
        (body['mode'] !== undefined && body['mode'] !== 'confirm' && body['mode'] !== 'auto_accept')
      ) {
        return json(
          { error: { code: 'invalid_request', message: tr('api.im.pair_invite_invalid') } },
          400,
        )
      }
      try {
        const created = await im.createPairInvite({
          ...(typeof body['label'] === 'string' ? { label: body['label'] } : {}),
          ...(typeof body['ttl_ms'] === 'number' ? { ttl_ms: body['ttl_ms'] } : {}),
          ...(typeof body['max_uses'] === 'number' ? { max_uses: body['max_uses'] } : {}),
          ...(body['mode'] === 'confirm' || body['mode'] === 'auto_accept'
            ? { mode: body['mode'] }
            : {}),
        })
        return json(created, 201)
      } catch (error) {
        return imError(error)
      }
    },
  })

  register({
    method: 'DELETE',
    path: '/im/pair-invites/:token_id',
    handler: async ({ params }) => {
      const im = deps.getIm()
      if (!im) return imUnavailable()
      const revoked = await im.revokePairInvite(params['token_id'] ?? '')
      if (!revoked) {
        return json({ error: { code: 'not_found', message: tr('api.im.invalid_request') } }, 404)
      }
      return json({ revoked: true })
    },
  })

  register({
    method: 'GET',
    path: '/im/pair-requests',
    handler: async () => {
      const im = deps.getIm()
      if (!im) return imUnavailable()
      return json({ requests: await im.listPairRequests() })
    },
  })

  register({
    method: 'POST',
    path: '/im/pair-requests/:request_id/respond',
    handler: async ({ request, params }) => {
      const im = deps.getIm()
      if (!im) return imUnavailable()
      const body = await readJsonObject(request)
      if (
        !body ||
        (body['decision'] !== 'accept' && body['decision'] !== 'decline') ||
        (body['re_enable'] !== undefined && typeof body['re_enable'] !== 'boolean') ||
        (body['keep_loopback_endpoint'] !== undefined &&
          typeof body['keep_loopback_endpoint'] !== 'boolean')
      ) {
        return json(
          { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
          400,
        )
      }
      const requestId = params['request_id'] ?? ''
      try {
        if (body['decision'] === 'decline') {
          const req = await im.declinePairRequest(requestId)
          return json({ request: req })
        }
        const approved = await im.approvePairRequest(requestId, {
          ...(body['re_enable'] === true ? { reEnable: true } : {}),
          ...(body['keep_loopback_endpoint'] === true ? { keepLoopbackEndpoint: true } : {}),
        })
        return json({
          request: approved.request,
          peer: redactPeerRelayToken(approved.peer),
        })
      } catch (error) {
        return imError(error)
      }
    },
  })

  register({
    method: 'PATCH',
    path: '/im/peers/:node_id',
    handler: async ({ request, params }) => {
      const im = deps.getIm()
      if (!im) return imUnavailable()
      const body = await readJsonObject(request)
      if (!body) {
        return json(
          { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
          400,
        )
      }
      const patch: Record<string, unknown> = {}
      for (const key of ['enabled', 'allow_relay']) {
        if (body[key] !== undefined) {
          if (typeof body[key] !== 'boolean') {
            return json(
              { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
              400,
            )
          }
          patch[key] = body[key]
        }
      }
      for (const key of ['endpoint', 'via_node_id', 'relay_url']) {
        if (body[key] !== undefined) {
          if (typeof body[key] !== 'string' || !(body[key] as string).trim()) {
            return json(
              { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
              400,
            )
          }
          if (
            (key === 'endpoint' || key === 'relay_url') &&
            !validImEndpoint((body[key] as string).trim())
          ) {
            return json(
              { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
              400,
            )
          }
          patch[key] = (body[key] as string).trim()
        }
      }
      if (body['relay_token'] !== undefined) {
        if (
          body['relay_token'] !== null &&
          (typeof body['relay_token'] !== 'string' || !body['relay_token'].trim())
        ) {
          return json(
            { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
            400,
          )
        }
        patch['relay_token'] =
          body['relay_token'] === null ? null : (body['relay_token'] as string).trim()
      }
      try {
        const peer = await im.peers.update(
          params['node_id'] ?? '',
          patch as Parameters<ImRuntime['peers']['update']>[1],
        )
        return json(redactPeerRelayToken(peer))
      } catch (error) {
        return imError(error)
      }
    },
  })

  register({
    method: 'DELETE',
    path: '/im/peers/:node_id',
    handler: async ({ params }) => {
      const im = deps.getIm()
      if (!im) return imUnavailable()
      try {
        // Unbind settles the room graph (memberships, owned rooms, remote views)
        // before the peer is removed, and reports what it cleaned up.
        const result = await im.removePeer(params['node_id'] ?? '')
        return json({ deleted: true, ...result })
      } catch (error) {
        return imError(error)
      }
    },
  })

  register({
    method: 'GET',
    path: '/im/rooms',
    handler: async () => {
      const im = deps.getIm()
      if (!im) return imUnavailable()
      const rooms = await im.rooms.listHosted()
      return json({
        rooms: rooms.map((room) => ({
          ...room,
          attachment_bytes: im.attachments.usageBytes(room.room_id),
        })),
      })
    },
  })

  register({
    method: 'GET',
    path: '/im/rooms/:room_id/audit',
    handler: async ({ params, query }) => {
      const im = deps.getIm()
      if (!im) return imUnavailable()
      const actor = query.get('actor')
      if (!actor) {
        return json(
          { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
          400,
        )
      }
      try {
        return json(await im.rooms.audit(params['room_id'] ?? '', actor))
      } catch (error) {
        return imError(error)
      }
    },
  })

  register({
    method: 'PATCH',
    path: '/im/rooms/:room_id/quota',
    handler: async ({ request, params }) => {
      const im = deps.getIm()
      if (!im) return imUnavailable()
      const body = await readJsonObject(request)
      const bytes = body?.['quota_bytes']
      if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) {
        return json(
          { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
          400,
        )
      }
      try {
        return json(await im.rooms.setQuota(params['room_id'] ?? '', bytes))
      } catch (error) {
        return imError(error)
      }
    },
  })

  register({
    method: 'POST',
    path: '/im/rooms/:room_id/retire',
    handler: async ({ params }) => {
      const im = deps.getIm()
      if (!im) return imUnavailable()
      try {
        return json({ eviction_at: await im.rooms.retire(params['room_id'] ?? '') })
      } catch (error) {
        return imError(error)
      }
    },
  })

  register({
    method: 'POST',
    path: '/im/rooms/:room_id/purge',
    handler: ({ params }) => {
      const im = deps.getIm()
      if (!im) return imUnavailable()
      return json({
        removed_chunks: im.attachments.purgeExpired(params['room_id'] ?? ''),
      })
    },
  })

  register({
    method: 'GET',
    path: '/im/relay',
    handler: async () => {
      const im = deps.getIm()
      if (!im) return imUnavailable()
      return json({
        health: await im.health(),
        attachment_bytes: im.attachments.usageBytes(),
      })
    },
  })

  register({
    method: 'POST',
    path: '/im/relay/flush',
    handler: async () => {
      const im = deps.getIm()
      if (!im) return imUnavailable()
      try {
        await im.flush()
        return json({ flushed: true })
      } catch (error) {
        return imError(error)
      }
    },
  })

  register({
    method: 'POST',
    path: '/im/relay/drop-expired-chat',
    handler: async () => {
      const im = deps.getIm()
      if (!im) return imUnavailable()
      try {
        await im.dropExpiredChat()
        return json({ dropped: true })
      } catch (error) {
        return imError(error)
      }
    },
  })

  register({
    method: 'GET',
    path: '/im/attention/:actor',
    handler: ({ params }) => {
      const actor = params['actor'] ?? ''
      const exists = deps.attentionOwnerExists ? deps.attentionOwnerExists(actor) : actor === 'main'
      if (!isValidAttentionOwner(actor) || !exists) {
        return json({ error: { code: 'not_found', message: tr('api.im.invalid_request') } }, 404)
      }
      const im = deps.getIm()
      if (!im || !deps.attentionControl) return imUnavailable()
      return json({
        policy: deps.attentionControl.inspectOwner(actor),
        rooms: im.rooms.list(actor),
      })
    },
  })

  register({
    method: 'GET',
    path: '/im/attention/:actor/invites',
    handler: async ({ params }) => {
      const im = deps.getIm()
      if (!im) return imUnavailable()
      return json({ invites: await im.rooms.listInvites(params['actor'] ?? '') })
    },
  })

  return disposers
}
