import {
  readDescription,
  isOfferer,
  validDescription,
  voiceKey,
  type VoiceIdentity,
  type VoicePresence,
  type VoiceSignal,
  type VoiceSignalInput,
} from './protocol.js'

export const mediaKinds = ['microphone', 'camera', 'screen'] as const
export type MediaKind = (typeof mediaKinds)[number]
export type MediaSlots<T> = Partial<Record<MediaKind, T>>

type PeerState = 'connecting' | 'connected' | 'disconnected'
export interface MediaPeer {
  presence: VoicePresence
  state: PeerState
  streams: MediaSlots<MediaStream>
}

interface Peer extends MediaPeer {
  pc: RTCPeerConnection
  controller: AbortController
  timeout?: ReturnType<typeof setTimeout>
  senders: MediaSlots<RTCRtpSender>
  handlingDescription: boolean
  descriptionHandled: boolean
}

const CONNECT_TIMEOUT_MS = 20_000
const DISCONNECT_TIMEOUT_MS = 6_000
const ICE_GATHER_MS = 4_000
const SIGNAL_RETRY_MS = 1_500

async function retryDelay(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timeout)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timeout = setTimeout(finish, SIGNAL_RETRY_MS)
    signal.addEventListener('abort', finish, { once: true })
  })
  signal.throwIfAborted()
}

async function gatherIce(pc: RTCPeerConnection, signal: AbortSignal): Promise<void> {
  if (pc.iceGatheringState === 'complete') return
  await new Promise<void>((resolve) => {
    const complete = () => {
      clearTimeout(timeout)
      pc.removeEventListener('icegatheringstatechange', onChange)
      signal.removeEventListener('abort', complete)
      resolve()
    }
    const timeout = setTimeout(complete, ICE_GATHER_MS)
    const onChange = () => {
      if (pc.iceGatheringState === 'complete') complete()
    }
    pc.addEventListener('icegatheringstatechange', onChange)
    signal.addEventListener('abort', complete, { once: true })
    onChange()
    if (signal.aborted) complete()
  })
}

export class VoiceMesh {
  private readonly peers = new Map<string, Peer>()
  private readonly tracks: MediaSlots<MediaStreamTrack> = {}
  private closed = false

  constructor(
    private readonly local: VoiceIdentity,
    private readonly sessionId: string,
    private readonly iceServers: readonly RTCIceServer[],
    private readonly send: (input: VoiceSignalInput, signal: AbortSignal) => Promise<unknown>,
    private readonly onPeers: (peers: MediaPeer[]) => void,
  ) {}

  reconcile(presence: readonly VoicePresence[], signals: readonly VoiceSignal[]): void {
    if (this.closed) return
    const active = new Set(presence.map(voiceKey))
    for (const [key, peer] of this.peers) {
      if (!active.has(key)) {
        this.closePeer(peer)
        this.peers.delete(key)
      }
    }
    for (const row of presence) {
      const key = voiceKey(row)
      const peer = this.peers.get(key) ?? this.openPeer(key, row)
      if (!peer) continue
      peer.presence = row
      if (peer.controller.signal.aborted || peer.handlingDescription || peer.descriptionHandled)
        continue
      for (const signal of signals) {
        const description = readDescription(signal, row, this.local, this.sessionId)
        if (!description) continue
        peer.handlingDescription = true
        void this.receiveDescription(peer, description).catch(() => this.fail(peer))
        break
      }
    }
    this.notify()
  }

  setTrack(kind: MediaKind, track: MediaStreamTrack | undefined): void {
    if (this.closed) return
    if (track) this.tracks[kind] = track
    else delete this.tracks[kind]
    for (const peer of this.peers.values()) {
      const sender = peer.senders[kind]
      if (sender && !peer.controller.signal.aborted) {
        void sender.replaceTrack(track ?? null).catch(() => this.fail(peer))
      }
    }
  }

  async switchTrack(
    kind: MediaKind,
    track: MediaStreamTrack,
    signal: AbortSignal,
    commit: () => boolean,
  ): Promise<boolean> {
    const previous = this.tracks[kind]
    const current = () => !this.closed && this.tracks[kind] === previous
    const usable = () => current() && !signal.aborted && track.readyState === 'live'
    const attempted = new Set<RTCRtpSender>()
    const replaced = new Map<RTCRtpSender, Peer>()
    let failed = false
    while (usable() && !failed) {
      const batch: Promise<void>[] = []
      for (const peer of this.peers.values()) {
        const sender = peer.senders[kind]
        if (!sender || peer.controller.signal.aborted || attempted.has(sender)) continue
        attempted.add(sender)
        batch.push(
          (async () => {
            try {
              await sender.replaceTrack(track)
              replaced.set(sender, peer)
            } catch {
              if (!peer.controller.signal.aborted) failed = true
            }
          })(),
        )
      }
      if (!batch.length) {
        if (commit()) {
          this.tracks[kind] = track
          return true
        }
        break
      }
      // A peer can negotiate its senders while earlier replacements are pending.
      // New senders start with the committed track and join the next batch.
      await Promise.all(batch)
    }
    if (current()) {
      await Promise.all(
        [...replaced].map(async ([sender, peer]) => {
          if (peer.controller.signal.aborted) return
          try {
            await sender.replaceTrack(previous ?? null)
          } catch {
            if (current()) this.fail(peer)
          }
        }),
      )
    }
    return false
  }

  close(): void {
    this.closed = true
    for (const peer of this.peers.values()) this.closePeer(peer)
    this.peers.clear()
    for (const kind of mediaKinds) delete this.tracks[kind]
  }

  private openPeer(key: string, presence: VoicePresence): Peer | undefined {
    let pc: RTCPeerConnection
    try {
      pc = new RTCPeerConnection({
        iceServers: [...this.iceServers],
        bundlePolicy: 'max-bundle',
        iceCandidatePoolSize: 0,
      })
    } catch {
      return undefined
    }
    const peer: Peer = {
      presence,
      pc,
      controller: new AbortController(),
      state: 'connecting',
      streams: {},
      senders: {},
      handlingDescription: false,
      descriptionHandled: false,
    }
    this.peers.set(key, peer)
    const signal = peer.controller.signal
    peer.timeout = setTimeout(() => this.fail(peer), CONNECT_TIMEOUT_MS)
    pc.addEventListener('connectionstatechange', () => this.updatePeerState(peer), { signal })
    pc.addEventListener('track', (event) => this.receiveTrack(peer, event), { signal })
    if (isOfferer(this.local, presence)) {
      void this.offer(peer).catch(() => this.fail(peer))
    }
    return peer
  }

  private updatePeerState(peer: Peer): void {
    const state = peer.pc.connectionState
    if (state === 'failed' || state === 'closed') {
      this.fail(peer)
      return
    }
    if (state === 'connected') {
      clearTimeout(peer.timeout)
      peer.state = 'connected'
    } else if (state === 'disconnected' && peer.state === 'connected') {
      clearTimeout(peer.timeout)
      peer.timeout = setTimeout(() => this.fail(peer), DISCONNECT_TIMEOUT_MS)
      peer.state = 'connecting'
    }
    this.notify()
  }

  private async offer(peer: Peer): Promise<void> {
    for (const kind of mediaKinds) {
      const transceiver = peer.pc.addTransceiver(kind === 'microphone' ? 'audio' : 'video', {
        direction: 'sendrecv',
      })
      this.attachSender(peer, kind, transceiver.sender)
    }
    await peer.pc.setLocalDescription(await peer.pc.createOffer())
    await this.signalDescription(peer, 'offer')
  }

  private attachSender(peer: Peer, kind: MediaKind, sender: RTCRtpSender): void {
    peer.senders[kind] = sender
    const track = this.tracks[kind]
    if (track) void sender.replaceTrack(track).catch(() => this.fail(peer))
  }

  private async receiveDescription(peer: Peer, description: RTCSessionDescriptionInit) {
    // Guard overlapping offers and answers, including stale signals from another join.
    if (description.type === 'answer' && peer.pc.signalingState !== 'have-local-offer') {
      peer.handlingDescription = false
      return
    }
    await peer.pc.setRemoteDescription(description)
    peer.controller.signal.throwIfAborted()
    if (description.type === 'offer') {
      const transceivers = peer.pc.getTransceivers()
      if (transceivers.length !== mediaKinds.length) throw new Error('invalid_transceivers')
      for (const [index, kind] of mediaKinds.entries()) {
        const transceiver = transceivers[index]!
        transceiver.direction = 'sendrecv'
        this.attachSender(peer, kind, transceiver.sender)
      }
      await peer.pc.setLocalDescription(await peer.pc.createAnswer())
      await this.signalDescription(peer, 'answer')
    }
    peer.descriptionHandled = true
    peer.handlingDescription = false
  }

  private async signalDescription(peer: Peer, signalType: 'offer' | 'answer') {
    const { signal } = peer.controller
    await gatherIce(peer.pc, signal)
    signal.throwIfAborted()
    const sdp = peer.pc.localDescription?.sdp
    if (!sdp || !validDescription(sdp)) throw new Error('invalid_sdp')
    const input = {
      sessionId: this.sessionId,
      targetSessionId: peer.presence.session_id,
      targetNodeId: peer.presence.node_id,
      targetActor: peer.presence.actor_id,
      signalType,
      data: { sdp },
    }
    try {
      await this.send(input, signal)
    } catch {
      // Presence can arrive at the two nodes at different times. Retry once
      // within the same session and let reconciliation cancel stale peers.
      await retryDelay(signal)
      await this.send(input, signal)
    }
  }

  private receiveTrack(peer: Peer, { transceiver, track }: RTCTrackEvent): void {
    const index = peer.pc.getTransceivers().indexOf(transceiver)
    const kind = mediaKinds[index]
    if (!kind || track.kind !== (kind === 'microphone' ? 'audio' : 'video')) return
    const signal = peer.controller.signal
    // A reserved transceiver can raise a track event before the sender starts
    // capture. Wait for its first packets, and remove the tile when it stops.
    const update = () => {
      if (track.muted || track.readyState === 'ended') delete peer.streams[kind]
      else peer.streams[kind] ??= new MediaStream([track])
      this.notify()
    }
    for (const name of ['mute', 'unmute', 'ended']) track.addEventListener(name, update, { signal })
    update()
  }

  private notify(): void {
    if (!this.closed)
      this.onPeers(
        [...this.peers.values()].map(({ presence, state, streams }) => ({
          presence,
          state,
          streams: { ...streams },
        })),
      )
  }

  private closePeer(peer: Peer): void {
    peer.controller.abort()
    clearTimeout(peer.timeout)
    peer.pc.close()
    peer.streams = {}
  }

  private fail(peer: Peer): void {
    if (peer.controller.signal.aborted) return
    this.closePeer(peer)
    peer.state = 'disconnected'
    this.notify()
  }
}
