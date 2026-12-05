import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AnalyticsStore,
  AttentionRouter,
  CommunicationTokenRegistry,
  COWORKER_A2A_PEER_EXTENSION_URI,
  HeuristicAttentionScorer,
  MailboxStore,
  PeerManager,
  RoomManager,
  buildCoworkerAgentCard,
  encodePairingBundle,
  loadOrCreateNodeIdentity,
  peerDmChannelKey,
  signPeerEnvelope,
  signPeerRequestHeaders,
  tr,
  type NodeIdentity,
} from '@coworker/core'
import { createHarness, mountApp, type Harness } from './helpers/runtimeHarness.js'

const COMM = {
  authorization: 'Bearer comm-tok',
  'content-type': 'application/json',
}
const ADMIN = {
  authorization: 'Bearer adm-tok',
  'content-type': 'application/json',
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

interface Fixture {
  harness: Harness
  mailbox: MailboxStore
  router: AttentionRouter
  rooms: RoomManager
  analytics: AnalyticsStore
  identity: NodeIdentity
  peers: PeerManager
  app: ReturnType<typeof mountApp>
}

async function boot(): Promise<Fixture> {
  const tokens = new CommunicationTokenRegistry({ primaryToken: 'comm-tok', explicit: true })
  const harness = await createHarness({ adminToken: 'adm-tok', tokens })
  const mailbox = new MailboxStore({ dataDir: harness.config.dataDir })
  const router = new AttentionRouter({ mailbox, digestWindowMs: 600_000 })
  const mainScorer = new HeuristicAttentionScorer({
    ownerId: 'main',
    dataDir: harness.config.dataDir,
  })
  router.registerOwner({
    ownerId: 'main',
    shortTerm: harness.runtime.shortTerm,
    inbox: harness.runtime.inboxWatcher,
    scorer: mainScorer,
    getIsSleeping: () => harness.runtime.state.is_sleeping,
  })
  const analytics = new AnalyticsStore({ dataDir: harness.config.dataDir })
  const identity = loadOrCreateNodeIdentity(harness.config.dataDir)
  let roomsRef: RoomManager | null = null
  const peers = new PeerManager({
    dataDir: harness.config.dataDir,
    identity,
    mailbox,
    router,
    analytics,
    rooms: () => roomsRef,
    getMainDisplayName: () => 'Node A',
    listSprites: () => [
      { id: 'spr_secret', name: 'Secret Sprite', role: 'reviewer', status: 'active' },
    ],
    getLocalEndpoints: () => ({ direct_urls: ['https://node-a.example'] }),
  })
  const rooms = new RoomManager({
    dataDir: harness.config.dataDir,
    mailbox,
    router,
    hostNodeId: identity.node_id,
    analytics,
    forwardPeerRoomMessage: async (targetNodeId, event) => {
      await peers.forwardRoomMessageToPeer(targetNodeId, event)
    },
  })
  roomsRef = rooms
  const app = mountApp(harness, {
    mailbox,
    attentionRouter: router,
    rooms,
    analytics,
    nodeIdentity: identity,
    peers,
    adminToken: 'adm-tok',
  })
  cleanups.push(() => harness.close())
  cleanups.push(() => {
    peers.close()
    router.shutdown()
    analytics.close()
    mailbox.close()
  })
  return { harness, mailbox, router, rooms, analytics, identity, peers, app }
}

function makePeerIdentity(label: string): NodeIdentity {
  const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-peer-${label}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return loadOrCreateNodeIdentity(dir)
}

function pairingBundle(identity: NodeIdentity, name: string): string {
  return encodePairingBundle(
    buildCoworkerAgentCard({
      identity,
      displayName: name,
      version: '1.0.0',
      directUrls: [`https://${name.toLowerCase().replace(/\s+/g, '-')}.example`],
      includePeerActors: true,
      exposedSprites: [{ id: 'spr_b', name: 'B Sprite' }],
    }),
  )
}

function signedHeaders(identity: NodeIdentity, body: string): Record<string, string> {
  return {
    ...signPeerRequestHeaders({
      nodeId: identity.node_id,
      body,
      privateKeyPem: identity.private_key_pem,
    }),
    'content-type': 'application/json',
  }
}

function a2aBody(input: {
  text: string
  messageId: string
  contextId?: string
  envelope?: unknown
}): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: `rpc_${input.messageId}`,
    method: 'message/send',
    params: {
      message: {
        role: 'user',
        parts: [{ kind: 'text', text: input.text }],
        messageId: input.messageId,
        contextId: input.contextId ?? 'ctx_1',
        ...(input.envelope
          ? { metadata: { [COWORKER_A2A_PEER_EXTENSION_URI]: input.envelope } }
          : {}),
      },
    },
  })
}

describe('F2F / A2A HTTP surface', () => {
  it('serves a 404 public card by default and exposes no private skills once enabled', async () => {
    const { app, identity, peers } = await boot()
    expect((await app.request('/.well-known/agent-card.json')).status).toBe(404)
    expect((await app.request('/.well-known/agent.json')).status).toBe(404)

    const patched = await app.request('/api/admin/peers/settings', {
      method: 'PATCH',
      headers: ADMIN,
      body: JSON.stringify({
        public_card_enabled: true,
        default_exposed_sprites: 'all',
      }),
    })
    expect(patched.status).toBe(200)
    const settings = (await patched.json()) as Record<string, unknown>
    expect(settings['public_card_enabled']).toBe(true)
    expect(peers.getSettings().public_card_enabled).toBe(true)

    const status = await app.request('/status', { headers: COMM })
    expect(((await status.json()) as Record<string, unknown>)['node_id']).toBe(identity.node_id)

    const publicCard = await app.request('/.well-known/agent-card.json')
    expect(publicCard.status).toBe(200)
    const cardText = await publicCard.text()
    const card = JSON.parse(cardText) as Record<string, unknown>
    expect(card['skills']).toEqual([])
    expect(cardText).not.toContain('spr_secret')
    expect(cardText).not.toContain('Secret Sprite')
    const capabilities = card['capabilities'] as Record<string, unknown>
    const extensions = capabilities['extensions'] as Array<Record<string, unknown>>
    const peerExtension = extensions.find((item) => item['uri'] === COWORKER_A2A_PEER_EXTENSION_URI)
    expect(peerExtension).toBeTruthy()
    expect((peerExtension!['params'] as Record<string, unknown>)['actors']).toBeUndefined()
    expect((await app.request('/.well-known/agent.json')).status).toBe(200)

    // The trusted peer card is protected and may advertise actors.
    expect((await app.request('/api/peer/card')).status).toBe(401)
    const peerCard = await app.request('/api/peer/card', { headers: COMM })
    expect(peerCard.status).toBe(200)
    const peerCardText = await peerCard.text()
    expect(peerCardText).toContain('sprite:spr_secret')
    expect((JSON.parse(peerCardText) as Record<string, unknown>)['skills']).toEqual([])
  })

  it('pairs peers through the admin API and verifies signed /a2a senders', async () => {
    const { app, identity, mailbox, harness } = await boot()
    const b = makePeerIdentity('b')
    const bundle = pairingBundle(b, 'Node B')

    const adminCard = await app.request('/api/admin/peers/card', { headers: ADMIN })
    expect(adminCard.status).toBe(200)
    const adminCardBody = (await adminCard.json()) as Record<string, unknown>
    expect(String(adminCardBody['pairing_bundle'])).toMatch(/^coworker-card:v1:/)

    const paired = await app.request('/api/admin/peers', {
      method: 'POST',
      headers: ADMIN,
      body: JSON.stringify({ pairing_bundle: bundle }),
    })
    expect(paired.status).toBe(201)
    const pairedPeer = (await paired.json()) as Record<string, unknown>
    expect(pairedPeer['node_id']).toBe(b.node_id)
    expect(pairedPeer['kind']).toBe('coworker')

    const list = await app.request('/api/admin/peers', { headers: ADMIN })
    const listBody = (await list.json()) as Record<string, unknown>
    expect(listBody['node_id']).toBe(identity.node_id)
    expect((listBody['peers'] as unknown[]).length).toBe(1)

    const standardBody = a2aBody({ text: 'hello from B', messageId: 'msg_b_1' })
    const standard = await app.request('/a2a', {
      method: 'POST',
      headers: signedHeaders(b, standardBody),
      body: standardBody,
    })
    expect(standard.status).toBe(200)
    const standardResult = (await standard.json()) as Record<string, unknown>
    const result = standardResult['result'] as Record<string, unknown>
    expect((result['status'] as Record<string, unknown>)['state']).toBe('submitted')
    const pending = harness.runtime.inboxWatcher.getPending()
    expect(pending.some((event) => event.content === 'hello from B')).toBe(true)

    const untrusted = makePeerIdentity('c')
    const untrustedBody = a2aBody({ text: 'forged node', messageId: 'msg_c_1' })
    expect(
      (
        await app.request('/a2a', {
          method: 'POST',
          headers: signedHeaders(untrusted, untrustedBody),
          body: untrustedBody,
        })
      ).status,
    ).toBe(403)

    const forgedBody = a2aBody({ text: 'forged signature', messageId: 'msg_c_2' })
    expect(
      (
        await app.request('/a2a', {
          method: 'POST',
          headers: {
            ...signPeerRequestHeaders({
              nodeId: b.node_id,
              body: forgedBody,
              privateKeyPem: untrusted.private_key_pem,
            }),
            'content-type': 'application/json',
          },
          body: forgedBody,
        })
      ).status,
    ).toBe(401)

    const dmEnvelope = signPeerEnvelope(
      {
        event_id: 'evt_signed_dm',
        from_node_id: b.node_id,
        timestamp: new Date().toISOString(),
        type: 'peer.dm',
        payload: {
          from_actor: 'main',
          from_name: 'Node B',
          to_actor: 'main',
          content: 'signed direct hello',
        },
      },
      b.private_key_pem,
    )
    const dmBody = a2aBody({
      text: 'signed direct hello',
      messageId: 'msg_b_dm',
      envelope: dmEnvelope,
    })
    const delivered = await app.request('/a2a', {
      method: 'POST',
      headers: signedHeaders(b, dmBody),
      body: dmBody,
    })
    expect(delivered.status).toBe(200)
    const dmMessages = mailbox.listMessages(peerDmChannelKey(b.node_id, 'main'))
    expect(dmMessages).toHaveLength(1)
    expect(dmMessages[0]!.content).toBe('signed direct hello')

    const forgedEnvelope = signPeerEnvelope(
      {
        event_id: 'evt_forged_envelope',
        from_node_id: b.node_id,
        timestamp: new Date().toISOString(),
        type: 'peer.dm',
        payload: {
          from_actor: 'main',
          from_name: 'Forged',
          to_actor: 'main',
          content: 'forged envelope',
        },
      },
      untrusted.private_key_pem,
    )
    const forgedEnvelopeBody = a2aBody({
      text: 'forged envelope',
      messageId: 'msg_b_forged',
      envelope: forgedEnvelope,
    })
    expect(
      (
        await app.request('/a2a', {
          method: 'POST',
          headers: signPeerRequestHeaders({
            nodeId: b.node_id,
            body: forgedEnvelopeBody,
            privateKeyPem: b.private_key_pem,
          }),
          body: forgedEnvelopeBody,
        })
      ).status,
    ).toBe(403)
  })

  it('enforces allow_member_dm on the room member DM route', async () => {
    const { app, mailbox } = await boot()
    const created = await app.request('/api/rooms', {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify({
        id: 'member-dm-room',
        name: 'Member DM room',
        members: [
          { id: 'alice', kind: 'user', display_name: 'Alice' },
          { id: 'main', kind: 'main', display_name: 'Main' },
        ],
        allow_member_dm: false,
      }),
    })
    expect(created.status).toBe(201)
    const denied = await app.request('/api/rooms/member-dm-room/member-dm', {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify({ sender_id: 'alice', member_id: 'main', content: 'hi' }),
    })
    expect(denied.status).toBe(400)
    expect(String(((await denied.json()) as Record<string, unknown>)['detail'])).toBe(
      tr('room.member_dm_disabled', { room: 'Member DM room' }),
    )

    const patched = await app.request('/api/rooms/member-dm-room', {
      method: 'PATCH',
      headers: COMM,
      body: JSON.stringify({ allow_member_dm: true }),
    })
    expect(patched.status).toBe(200)
    const allowed = await app.request('/api/rooms/member-dm-room/member-dm', {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify({ sender_id: 'alice', member_id: 'main', content: 'hi' }),
    })
    expect(allowed.status).toBe(201)
    const result = (await allowed.json()) as Record<string, unknown>
    expect(result['delivered']).toBe('local')
    const channelKey = String(result['channel_key'])
    expect(channelKey.startsWith('room_dm:member-dm-room:')).toBe(true)
    expect(mailbox.listMessages(channelKey)).toHaveLength(1)
  })

  it('lists, accepts, and declines pending peer room invites end-to-end', async () => {
    const { app, peers } = await boot()
    const b = makePeerIdentity('invite-b')
    const paired = await app.request('/api/admin/peers', {
      method: 'POST',
      headers: ADMIN,
      body: JSON.stringify({ pairing_bundle: pairingBundle(b, 'Invite B') }),
    })
    expect(paired.status).toBe(201)

    const makeInvite = (inviteId: string, eventId: string): string => {
      const now = new Date().toISOString()
      const envelope = signPeerEnvelope(
        {
          event_id: eventId,
          from_node_id: b.node_id,
          timestamp: now,
          type: 'peer.room.invite',
          payload: {
            invite_id: inviteId,
            room_id: 'remote-room',
            room_name: 'Remote room',
            room_kind: 'group',
            host_node_id: b.node_id,
            host_endpoints: ['https://node-b.example'],
            inviter_node_id: b.node_id,
            inviter_name: 'Invite B',
            target_actor: 'user',
            history_visible_from_seq: 0,
            status: 'pending',
            created_at: now,
            updated_at: now,
          },
        },
        b.private_key_pem,
      )
      return a2aBody({
        text: 'room invite',
        messageId: `msg_${inviteId}`,
        envelope,
      })
    }

    for (const [inviteId, eventId] of [
      ['inv_http_accept', 'evt_http_accept'],
      ['inv_http_decline', 'evt_http_decline'],
    ] as const) {
      const body = makeInvite(inviteId, eventId)
      const response = await app.request('/a2a', {
        method: 'POST',
        headers: signedHeaders(b, body),
        body,
      })
      expect(response.status).toBe(200)
    }

    expect((await app.request('/api/peer/invites')).status).toBe(401)
    const list = await app.request('/api/peer/invites', { headers: COMM })
    expect(list.status).toBe(200)
    const invites = ((await list.json()) as Record<string, unknown>)['invites'] as Array<
      Record<string, unknown>
    >
    expect(invites).toHaveLength(2)
    expect(invites.every((invite) => invite['status'] === 'pending')).toBe(true)

    const accepted = await app.request('/api/peer/invites/inv_http_accept/accept', {
      method: 'POST',
      headers: COMM,
    })
    expect(accepted.status).toBe(200)
    const acceptedInvite = ((await accepted.json()) as Record<string, unknown>)['invite'] as Record<
      string,
      unknown
    >
    expect(acceptedInvite['status']).toBe('accepted')
    expect(peers.listJoinedRemoteRooms()).toHaveLength(1)

    const declined = await app.request('/api/peer/invites/inv_http_decline/decline', {
      method: 'POST',
      headers: COMM,
    })
    expect(declined.status).toBe(200)
    const declinedInvite = ((await declined.json()) as Record<string, unknown>)['invite'] as Record<
      string,
      unknown
    >
    expect(declinedInvite['status']).toBe('declined')

    expect(
      (
        await app.request('/api/peer/invites/inv_missing/accept', {
          method: 'POST',
          headers: COMM,
        })
      ).status,
    ).toBe(404)
  })
})
