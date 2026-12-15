/** Pure voice-call view models shared by the UI and the host's WebRTC runtime. */
export const MAX_PARTICIPANTS = 6

export interface VoicePresenceInput {
  sessionId: string
  joined: boolean
  muted: boolean
  camOn: boolean
  screenSharing: boolean
  liveStreaming: boolean
}

export interface VoiceSignalInput {
  sessionId: string
  targetSessionId: string
  targetNodeId: string
  targetActor: string
  signalType: 'offer' | 'answer'
  data: { sdp: string }
}

export interface VoicePresence {
  room_id: string
  host_node_id: string
  node_id: string
  actor_id: string
  session_id: string
  joined: boolean
  muted: boolean
  cam_on: boolean
  screen_sharing: boolean
  timestamp: string
}

export interface VoiceSignal {
  room_id: string
  host_node_id: string
  node_id: string
  from_actor: string
  to_actor: string
  session_id: string
  target_session_id: string
  signal_type: string
  data: Record<string, unknown>
  cursor: number
}

export interface VoiceSnapshot {
  cursor: number
  presence: VoicePresence[]
  signals: VoiceSignal[]
}

export interface VoiceApi {
  setVoicePresence(
    roomId: string,
    hostNodeId: string,
    input: VoicePresenceInput,
    signal: AbortSignal,
  ): Promise<unknown>
  sendVoiceSignal(
    roomId: string,
    hostNodeId: string,
    input: VoiceSignalInput,
    signal: AbortSignal,
  ): Promise<unknown>
  pollRoomVoice(
    roomId: string,
    hostNodeId: string,
    cursor: number,
    signal: AbortSignal,
  ): Promise<VoiceSnapshot>
}

export interface VoiceIdentity {
  actorId: string
  nodeId: string
}

export function splitMemberId(memberId: string): VoiceIdentity | undefined {
  const separator = memberId.lastIndexOf('@')
  if (separator < 1 || separator === memberId.length - 1) return undefined
  return { actorId: memberId.slice(0, separator), nodeId: memberId.slice(separator + 1) }
}

export function memberKey(nodeId: string, actorId: string): string {
  return `${actorId}@${nodeId}`
}

export function voiceKey(presence: VoicePresence): string {
  return JSON.stringify([presence.node_id, presence.actor_id, presence.session_id])
}

export const mediaKinds = ['microphone', 'camera', 'screen'] as const
export type MediaKind = (typeof mediaKinds)[number]
export type MediaSlots<T> = Partial<Record<MediaKind, T>>

export interface MediaPeer {
  presence: VoicePresence
  state: 'connecting' | 'connected' | 'disconnected'
  streams: MediaSlots<MediaStream>
}

export type CallError = 'errorMedia' | 'errorSignaling' | 'errorCapacity' | 'errorOtherTab'
export type InputKind = 'microphone' | 'camera'

export interface CallSnapshot {
  joining: boolean
  canSpeak: boolean
  peers: MediaPeer[]
  preview: MediaSlots<MediaStream>
  inputDevices?: Partial<Record<InputKind, string>>
  pending?: MediaKind
  error?: CallError
}

export interface VoiceCallController {
  readonly roomId: string
  readonly hostNodeId: string
  toggle(kind: MediaKind): Promise<void> | void
  setInputDevice(kind: InputKind, deviceId: string): Promise<boolean>
}

export interface VoiceAudioOutputController {
  attach(element: HTMLAudioElement): (() => void) | undefined
  select(deviceId: string): Promise<boolean>
}

export interface VoiceSession {
  call: VoiceCallController
  output: VoiceAudioOutputController
  memberId: string
}

export interface VoiceSessionSnapshot {
  session: VoiceSession
  call: CallSnapshot
}

/** The mutable controller the host keeps across panels. */
export interface VoiceSessionController {
  getSnapshot(): VoiceSessionSnapshot | undefined
  getActive(): VoiceSession | undefined
  subscribe(listener: () => void): () => void
  start(
    roomId: string,
    hostNodeId: string,
    local: VoiceIdentity,
    canSpeak: boolean,
    api: VoiceApi,
    iceServers: readonly RTCIceServer[],
    onFailure: (error: CallError) => void,
    onOutputFailure: () => void,
  ): void
  leave(session?: VoiceSession): void
}

export interface VoiceTextMessage {
  id: string
  seq: number
  author: string
  text: string
}

export interface VoiceTextOverlayInput {
  hidden: boolean
  messages: readonly VoiceTextMessage[]
  openText: () => void
  closeText: () => void
}

export interface VisibleMessage extends VoiceTextMessage {
  expiresAt: number
}

const PREVIEW_DURATION_MS = 6_500
const MAX_VISIBLE_MESSAGES = 3

export function updateTextPreview(
  visible: readonly VisibleMessage[],
  watermark: number | undefined,
  messages: readonly VoiceTextMessage[],
  hidden: boolean,
  now: number,
): VisibleMessage[] {
  if (watermark === undefined || !hidden) return []
  const active = new Map(
    visible
      .filter((message) => message.expiresAt > now)
      .map((message) => [message.id, message.expiresAt]),
  )
  const byId = new Map<string, VisibleMessage>()
  for (const message of messages) {
    const expiresAt =
      active.get(message.id) ?? (message.seq > watermark ? now + PREVIEW_DURATION_MS : undefined)
    if (expiresAt !== undefined && message.text.trim())
      byId.set(message.id, { ...message, expiresAt })
  }
  return [...byId.values()].slice(-MAX_VISIBLE_MESSAGES)
}
