import { afterEach, expect, it, vi } from 'vitest'
import { VoiceCall, type CallSnapshot } from '../src/client/voice/call.js'
import type { VoiceApi, VoicePresence, VoicePresenceInput } from '../src/client/voice/protocol.js'

class Track extends EventTarget {
  enabled = true
  readyState = 'live'

  constructor(readonly kind: 'audio' | 'video') {
    super()
  }

  stop = vi.fn(() => {
    this.readyState = 'ended'
  })
}

class Stream {
  constructor(private readonly tracks: Track[]) {}

  getTracks() {
    return this.tracks.slice()
  }

  getAudioTracks() {
    return this.tracks.filter(({ kind }) => kind === 'audio')
  }

  getVideoTracks() {
    return this.tracks.filter(({ kind }) => kind === 'video')
  }
}

class Sender {
  track: Track | null = null
  beforeReplace?: (track: Track | null) => void | Promise<void>
  private chain = Promise.resolve()

  replaceTrack = vi.fn((track: Track | null) => {
    // WebRTC runs replaceTrack on the peer connection's operations chain.
    const next = this.chain.then(async () => {
      await this.beforeReplace?.(track)
      this.track = track
    })
    this.chain = next.catch(() => {})
    return next
  })
}

const sdp = [
  'v=0',
  'a=fingerprint:sha-256 AA:BB',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'm=video 9 UDP/TLS/RTP/SAVPF 96',
  'm=video 9 UDP/TLS/RTP/SAVPF 96',
].join('\r\n')

function fixture(peerCount = 0) {
  const connections: PeerConnection[] = []
  class PeerConnection extends EventTarget {
    iceGatheringState = 'complete'
    localDescription?: RTCSessionDescriptionInit
    senders: Sender[] = []

    constructor() {
      super()
      connections.push(this)
    }

    addTransceiver() {
      const sender = new Sender()
      this.senders.push(sender)
      return { sender }
    }

    async createOffer() {
      return { type: 'offer', sdp } as const
    }

    async setLocalDescription(value: RTCSessionDescriptionInit) {
      this.localDescription = value
    }

    close = vi.fn()
  }
  const getUserMedia = vi.fn<(constraints: MediaStreamConstraints) => Promise<Stream>>()
  const getDisplayMedia = vi.fn<(constraints: DisplayMediaStreamOptions) => Promise<Stream>>()
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia, getDisplayMedia } })
  vi.stubGlobal('MediaStream', Stream)
  vi.stubGlobal('RTCPeerConnection', PeerConnection)

  const update = vi.fn<(snapshot: CallSnapshot) => void>()
  const dropped = vi.fn()
  let mine: VoicePresenceInput
  const api: VoiceApi = {
    async setVoicePresence(_room, _host, input) {
      mine = input
    },
    async sendVoiceSignal() {},
    async pollRoomVoice() {
      const presence = (node_id: string, session_id: string): VoicePresence => ({
        room_id: 'room',
        host_node_id: 'host',
        actor_id: 'user',
        timestamp: new Date().toISOString(),
        node_id,
        session_id,
        joined: true,
        muted: true,
        cam_on: false,
        screen_sharing: false,
      })
      return {
        cursor: 0,
        presence: [
          presence('a', mine.sessionId),
          ...Array.from({ length: peerCount }, (_, i) => presence(`z${i}`, `peer${i}`)),
        ],
        signals: [],
      }
    },
  }
  const call = new VoiceCall(
    'room',
    'host',
    { nodeId: 'a', actorId: 'user' },
    true,
    api,
    [],
    update,
    dropped,
  )
  const snapshot = () => update.mock.lastCall?.[0]
  return {
    call,
    snapshot,
    connections,
    getUserMedia,
    getDisplayMedia,
    update,
    dropped,
    addPeer() {
      peerCount += 1
    },
    async join() {
      call.start()
      await vi.waitFor(() => expect(snapshot()?.joining).toBe(false))
    },
  }
}

afterEach(() => vi.unstubAllGlobals())

it('only remembers inactive selections and uses exact constraints on explicit capture', async () => {
  const f = fixture()
  try {
    await f.join()
    expect(await f.call.setInputDevice('microphone', 'preferred-mic')).toBe(true)
    expect(await f.call.setInputDevice('camera', 'preferred-camera')).toBe(true)
    expect(f.snapshot()?.inputDevices).toEqual({
      microphone: 'preferred-mic',
      camera: 'preferred-camera',
    })
    expect(f.getUserMedia).not.toHaveBeenCalled()

    f.getUserMedia.mockResolvedValueOnce(new Stream([new Track('audio')]))
    await f.call.toggle('microphone')
    expect(f.getUserMedia).toHaveBeenLastCalledWith({
      audio: { deviceId: { exact: 'preferred-mic' } },
      video: false,
    })

    f.getUserMedia.mockResolvedValueOnce(new Stream([new Track('video')]))
    await f.call.toggle('camera')
    expect(f.getUserMedia).toHaveBeenLastCalledWith({
      audio: false,
      video: {
        deviceId: { exact: 'preferred-camera' },
        width: { ideal: 640, max: 1280 },
        frameRate: { ideal: 24, max: 30 },
      },
    })

    await f.call.toggle('camera')
    expect(await f.call.setInputDevice('camera', '')).toBe(true)
    expect(f.getUserMedia).toHaveBeenCalledTimes(2)
    f.getUserMedia.mockResolvedValueOnce(new Stream([new Track('video')]))
    await f.call.toggle('camera')
    expect(f.getUserMedia).toHaveBeenLastCalledWith({
      audio: false,
      video: { width: { ideal: 640, max: 1280 }, frameRate: { ideal: 24, max: 30 } },
    })
  } finally {
    f.call.close()
  }
})

it('switches existing peer senders in place and ignores the retired track ending', async () => {
  const f = fixture(2)
  const old = new Track('video')
  const next = new Track('video')
  const extra = new Track('audio')
  const screen = new Track('video')
  try {
    await f.join()
    f.getUserMedia
      .mockResolvedValueOnce(new Stream([old]))
      .mockResolvedValueOnce(new Stream([next, extra]))
    f.getDisplayMedia.mockResolvedValueOnce(new Stream([screen]))
    await f.call.toggle('screen')
    await f.call.toggle('camera')
    const staged = Promise.withResolvers<void>()
    f.connections[1]!.senders[1]!.beforeReplace = (track) =>
      track === next ? staged.promise : undefined
    const switching = f.call.setInputDevice('camera', 'new-camera')
    const first = f.connections[0]!
    await vi.waitFor(() => expect(first.senders[1]!.track).toBe(next))
    expect(next.enabled).toBe(false)
    expect(old.stop).not.toHaveBeenCalled()
    expect(f.snapshot()?.preview.camera?.getTracks()).toEqual([old])
    staged.resolve()
    expect(await switching).toBe(true)
    old.dispatchEvent(new Event('ended'))
    expect(f.snapshot()?.inputDevices?.camera).toBe('new-camera')
    expect(f.snapshot()?.preview.camera?.getTracks()).toEqual([next])
    expect(next.enabled).toBe(true)
    expect(old.stop).toHaveBeenCalledTimes(1)
    expect(extra.stop).toHaveBeenCalledTimes(1)
    for (const connection of f.connections) {
      expect(connection.senders[1]!.track).toBe(next)
      expect(connection.senders[2]!.track).toBe(screen)
      expect(connection.close).not.toHaveBeenCalled()
    }
    expect(f.connections).toHaveLength(2)
    expect(f.dropped).not.toHaveBeenCalled()
  } finally {
    f.call.close()
  }
})

it('includes senders negotiated while a switch is pending', async () => {
  const f = fixture(1)
  const old = new Track('audio')
  const next = new Track('audio')
  const staged = Promise.withResolvers<void>()
  try {
    await f.join()
    f.getUserMedia
      .mockResolvedValueOnce(new Stream([old]))
      .mockResolvedValueOnce(new Stream([next]))
    await f.call.toggle('microphone')
    const first = f.connections[0]!.senders[0]!
    first.beforeReplace = (track) => (track === next ? staged.promise : undefined)
    const switching = f.call.setInputDevice('microphone', 'new-mic')
    await vi.waitFor(() => expect(first.replaceTrack).toHaveBeenCalledWith(next))
    f.addPeer()
    await vi.waitFor(() => expect(f.connections[1]?.senders[0]?.track).toBe(old), { timeout: 3000 })
    staged.resolve()
    expect(await switching).toBe(true)
    expect(f.connections[1]?.senders[0]?.track).toBe(next)
    expect(old.stop).toHaveBeenCalledTimes(1)
  } finally {
    staged.resolve()
    f.call.close()
  }
})

it('keeps the previous input on capture failure and rolls back a partial sender switch', async () => {
  const f = fixture(2)
  const old = new Track('audio')
  const next = new Track('audio')
  try {
    await f.join()
    await f.call.setInputDevice('microphone', 'old-mic')
    f.getUserMedia.mockResolvedValueOnce(new Stream([old]))
    await f.call.toggle('microphone')
    const preview = f.snapshot()?.preview.microphone
    f.getUserMedia.mockRejectedValueOnce(
      new DOMException('Test device unavailable', 'NotReadableError'),
    )
    expect(await f.call.setInputDevice('microphone', 'unavailable')).toBe(false)
    expect(f.snapshot()?.preview.microphone).toBe(preview)
    expect(f.snapshot()?.inputDevices?.microphone).toBe('old-mic')
    expect(old.stop).not.toHaveBeenCalled()

    f.connections[1]!.senders[0]!.beforeReplace = (track) => {
      if (track === next)
        throw new DOMException('Test requires negotiation', 'InvalidModificationError')
    }
    f.getUserMedia.mockResolvedValueOnce(new Stream([next]))
    expect(await f.call.setInputDevice('microphone', 'unsupported')).toBe(false)
    expect(f.snapshot()?.inputDevices).toEqual({ microphone: 'old-mic' })
    expect(f.snapshot()?.preview.microphone).toBe(preview)
    expect(old.stop).not.toHaveBeenCalled()
    expect(next.stop).toHaveBeenCalledTimes(1)
    for (const connection of f.connections) {
      expect(connection.senders[0]!.track).toBe(old)
      expect(connection.close).not.toHaveBeenCalled()
    }
  } finally {
    f.call.close()
  }
})

it.each(['stop', 'revoke', 'leave'] as const)(
  'discards capture that arrives after %s',
  async (action) => {
    const f = fixture(1)
    const old = new Track('audio')
    const next = new Track('audio')
    try {
      await f.join()
      f.getUserMedia.mockResolvedValueOnce(new Stream([old]))
      await f.call.toggle('microphone')
      const capture = Promise.withResolvers<Stream>()
      f.getUserMedia.mockReturnValueOnce(capture.promise)
      const switching = f.call.setInputDevice('microphone', 'late')
      if (action === 'stop') await f.call.toggle('microphone')
      if (action === 'revoke') {
        f.call.setSpeakPermission(false)
        f.call.setSpeakPermission(true)
      }
      if (action === 'leave') f.call.close()
      capture.resolve(new Stream([next]))
      expect(await switching).toBe(false)
      expect(old.readyState).toBe('ended')
      expect(next.readyState).toBe('ended')
      expect(f.connections[0]!.senders[0]!.replaceTrack).not.toHaveBeenCalledWith(next)
      expect(f.snapshot()?.inputDevices?.microphone).toBeUndefined()
    } finally {
      f.call.close()
    }
  },
)

it('stops staged tracks immediately when permission is revoked during sender replacement', async () => {
  const f = fixture(1)
  const old = new Track('audio')
  const next = new Track('audio')
  const replace = Promise.withResolvers<void>()
  try {
    await f.join()
    f.getUserMedia
      .mockResolvedValueOnce(new Stream([old]))
      .mockResolvedValueOnce(new Stream([next]))
    await f.call.toggle('microphone')
    const sender = f.connections[0]!.senders[0]!
    sender.beforeReplace = (track) => (track === next ? replace.promise : undefined)
    const switching = f.call.setInputDevice('microphone', 'new-mic')
    await vi.waitFor(() => expect(sender.replaceTrack).toHaveBeenCalledWith(next))
    f.call.setSpeakPermission(false)
    expect(old.readyState).toBe('ended')
    expect(next.readyState).toBe('ended')
    expect(f.snapshot()?.preview.microphone).toBeUndefined()
    replace.resolve()
    expect(await switching).toBe(false)
    await vi.waitFor(() => expect(sender.track).toBeNull())
  } finally {
    replace.resolve()
    f.call.close()
  }
})
