import { VoiceMesh, mediaKinds, type MediaKind, type MediaPeer, type MediaSlots } from './mesh.js'
import {
  MAX_PARTICIPANTS,
  PRESENCE_INTERVAL_MS,
  memberKey,
  selectParticipants,
  type VoiceApi,
  type VoiceIdentity,
  type VoicePresenceInput,
  type VoiceSignal,
} from './protocol.js'

export type CallError = 'errorMedia' | 'errorSignaling' | 'errorCapacity' | 'errorOtherTab'
export interface CallSnapshot {
  joining: boolean
  peers: MediaPeer[]
  preview: MediaSlots<MediaStream>
  pending?: MediaKind
  error?: CallError
}

const POLL_MS = 1_000
const REQUEST_TIMEOUT_MS = 4_000
const AUTHORIZATION_TIMEOUT_MS = 12_000
const MAX_PENDING_SIGNALS = MAX_PARTICIPANTS * 2

export class VoiceCall {
  private readonly sessionId = crypto.randomUUID()
  private readonly scope = new AbortController()
  private readonly mesh: VoiceMesh
  private readonly preview: MediaSlots<MediaStream> = {}
  private readonly captureListeners: MediaSlots<AbortController> = {}
  private captureEpoch = 0
  private readonly queue = new Map<number, VoiceSignal>()
  private readonly localKey: string
  private cursor = 0
  private heartbeatDue = 0
  private lastAuthorized = performance.now()
  private peers: MediaPeer[] = []
  private timer?: ReturnType<typeof setTimeout>
  private publish?: Promise<unknown>
  private pending?: MediaKind
  private error?: CallError
  private joining = true
  private announced = false

  constructor(
    readonly roomId: string,
    readonly hostNodeId: string,
    local: VoiceIdentity,
    private canSpeak: boolean,
    private readonly api: VoiceApi,
    iceServers: readonly RTCIceServer[],
    private readonly update: (snapshot: CallSnapshot) => void,
    private readonly dropped: (error: CallError) => void,
  ) {
    this.localKey = memberKey(local.nodeId, local.actorId)
    this.mesh = new VoiceMesh(
      local,
      this.sessionId,
      iceServers,
      (input, signal) =>
        api.sendVoiceSignal(
          roomId,
          hostNodeId,
          input,
          AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        ),
      (peers) => {
        this.peers = peers
        this.notify()
      },
    )
  }

  start(): void {
    this.notify()
    if (!navigator.locks) {
      void this.tick()
      return
    }
    const { signal } = this.scope
    void navigator.locks
      .request(`coworker-im:voice:${this.localKey}`, { ifAvailable: true }, (lock) => {
        if (signal.aborted) return
        if (!lock) {
          this.fail('errorOtherTab')
          return
        }
        return new Promise<void>((release) => {
          signal.addEventListener('abort', () => release(), { once: true })
          void this.tick()
        })
      })
      .catch(() => this.fail('errorSignaling'))
  }

  setSpeakPermission(allowed: boolean): void {
    if (this.canSpeak && !allowed) this.captureEpoch += 1
    this.canSpeak = allowed
    if (!allowed) {
      for (const kind of mediaKinds) this.stopCapture(kind)
    }
  }

  async toggle(kind: MediaKind): Promise<void> {
    if (this.scope.signal.aborted || this.joining || !this.canSpeak) return
    if (this.preview[kind]) {
      this.stopCapture(kind)
      return
    }
    if (this.pending) return
    this.pending = kind
    const epoch = this.captureEpoch
    this.error = undefined
    this.notify()
    try {
      // Call directly from the button gesture, including the transient activation
      // required by Chromium's screen selection dialog.
      const stream =
        kind === 'screen'
          ? await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })
          : await navigator.mediaDevices.getUserMedia(
              kind === 'microphone'
                ? { audio: true, video: false }
                : {
                    audio: false,
                    video: { width: { ideal: 640, max: 1280 }, frameRate: { ideal: 24, max: 30 } },
                  },
            )
      const track = (kind === 'microphone' ? stream.getAudioTracks() : stream.getVideoTracks())[0]
      if (
        this.scope.signal.aborted ||
        epoch !== this.captureEpoch ||
        !this.canSpeak ||
        !track ||
        track.readyState !== 'live'
      ) {
        for (const unused of stream.getTracks()) unused.stop()
        return
      }
      for (const unused of stream.getTracks()) if (unused !== track) unused.stop()
      this.preview[kind] = new MediaStream([track])
      const listener = new AbortController()
      this.captureListeners[kind] = listener
      track.addEventListener('ended', () => this.stopCapture(kind), {
        once: true,
        signal: listener.signal,
      })
      this.mesh.setTrack(kind, track)
      this.heartbeatDue = 0
    } catch {
      if (!this.scope.signal.aborted && this.canSpeak) this.error = 'errorMedia'
    } finally {
      this.pending = undefined
      this.notify()
    }
  }

  close(): void {
    if (this.scope.signal.aborted) return
    this.scope.abort()
    clearTimeout(this.timer)
    for (const kind of mediaKinds) this.stopCapture(kind)
    this.mesh.close()
    this.queue.clear()
    if (this.announced) {
      // Device cleanup is synchronous. Best-effort presence removal also works
      // after the poll scope closes, and the server expires it after a crash.
      void (this.publish ?? Promise.resolve())
        .catch(() => undefined)
        .then(() =>
          this.api.setVoicePresence(
            this.roomId,
            this.hostNodeId,
            this.presence(false),
            AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          ),
        )
        .catch(() => undefined)
    }
  }

  private stopCapture(kind: MediaKind): void {
    const stream = this.preview[kind]
    if (!stream) return
    this.captureListeners[kind]?.abort()
    delete this.captureListeners[kind]
    for (const track of stream.getTracks()) track.stop()
    delete this.preview[kind]
    this.mesh.setTrack(kind, undefined)
    this.heartbeatDue = 0
    this.notify()
  }

  private presence(joined: boolean): VoicePresenceInput {
    return {
      sessionId: this.sessionId,
      joined,
      muted: !this.preview.microphone,
      camOn: !!this.preview.camera,
      screenSharing: !!this.preview.screen,
      liveStreaming: false,
    }
  }

  private async tick(): Promise<void> {
    const { signal } = this.scope
    if (signal.aborted) return
    const deadline = () => AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
    try {
      if (performance.now() >= this.heartbeatDue) {
        this.heartbeatDue = performance.now() + PRESENCE_INTERVAL_MS
        this.announced = true
        this.publish = this.api.setVoicePresence(
          this.roomId,
          this.hostNodeId,
          this.presence(true),
          deadline(),
        )
        await this.publish
      }
      const snapshot = await this.api.pollRoomVoice(
        this.roomId,
        this.hostNodeId,
        this.cursor,
        deadline(),
      )
      if (signal.aborted) return
      if (snapshot.cursor < this.cursor) this.queue.clear()
      this.cursor = snapshot.cursor
      const participants = selectParticipants(
        snapshot.presence,
        this.roomId,
        this.hostNodeId,
        Date.now(),
      )
      const mine = participants.find(
        ({ node_id, actor_id }) => memberKey(node_id, actor_id) === this.localKey,
      )
      if (!mine || mine.session_id !== this.sessionId) {
        const latest = snapshot.presence.find(
          ({ node_id, actor_id, joined }) =>
            joined && memberKey(node_id, actor_id) === this.localKey,
        )
        if (latest)
          this.fail(latest.session_id === this.sessionId ? 'errorCapacity' : 'errorOtherTab')
        else throw new Error('missing_local_presence')
        return
      }
      this.lastAuthorized = performance.now()
      this.joining = false
      for (const entry of snapshot.signals) {
        if (entry.target_session_id !== this.sessionId) continue
        this.queue.set(entry.cursor, entry)
        if (this.queue.size > MAX_PENDING_SIGNALS)
          this.queue.delete(this.queue.keys().next().value!)
      }
      this.mesh.reconcile(
        participants.filter((row) => row !== mine),
        [...this.queue.values()],
      )
    } catch {
      if (!signal.aborted) {
        this.heartbeatDue = 0
        if (this.joining || performance.now() - this.lastAuthorized >= AUTHORIZATION_TIMEOUT_MS) {
          this.fail('errorSignaling')
        }
      }
    } finally {
      if (!signal.aborted) this.timer = setTimeout(() => void this.tick(), POLL_MS)
    }
  }

  private fail(error: CallError): void {
    if (this.scope.signal.aborted) return
    this.close()
    this.dropped(error)
  }

  private notify(): void {
    if (this.scope.signal.aborted) return
    this.update({
      joining: this.joining,
      peers: this.peers,
      preview: { ...this.preview },
      pending: this.pending,
      error: this.error,
    })
  }
}
