export const MAX_PARTICIPANTS = 6
export const PRESENCE_INTERVAL_MS = 10_000
export const PRESENCE_TTL_MS = 30_000
export const MAX_SDP_BYTES = 48 * 1024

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

export function selectParticipants(
  snapshot: readonly VoicePresence[],
  roomId: string,
  hostNodeId: string,
  now: number,
): VoicePresence[] {
  const byMember = new Map<string, VoicePresence>()
  for (const row of snapshot) {
    const age = now - Date.parse(row.timestamp)
    if (
      row.room_id !== roomId ||
      row.host_node_id !== hostNodeId ||
      !row.session_id ||
      !row.node_id ||
      !row.actor_id ||
      !Number.isFinite(age) ||
      age < -PRESENCE_TTL_MS ||
      age > PRESENCE_TTL_MS
    )
      continue
    const member = memberKey(row.node_id, row.actor_id)
    const existing = byMember.get(member)
    if (!existing || row.timestamp >= existing.timestamp) byMember.set(member, row)
  }
  return [...byMember]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, row]) => row)
    .filter((row) => row.joined)
    .slice(0, MAX_PARTICIPANTS)
}

export function isOfferer(local: VoiceIdentity, remote: VoicePresence): boolean {
  return memberKey(local.nodeId, local.actorId) < memberKey(remote.node_id, remote.actor_id)
}

export function readDescription(
  signal: VoiceSignal,
  peer: VoicePresence,
  local: VoiceIdentity,
  localSession: string,
): { type: 'offer' | 'answer'; sdp: string } | undefined {
  const { signal_type: type, data } = signal
  if (
    signal.room_id !== peer.room_id ||
    signal.host_node_id !== peer.host_node_id ||
    signal.node_id !== peer.node_id ||
    signal.from_actor !== peer.actor_id ||
    signal.to_actor !== local.actorId ||
    signal.session_id !== peer.session_id ||
    signal.target_session_id !== localSession ||
    type !== (isOfferer(local, peer) ? 'answer' : 'offer') ||
    typeof data.sdp !== 'string' ||
    !validDescription(data.sdp)
  )
    return undefined
  return { type, sdp: data.sdp }
}

const encoder = new TextEncoder()

export function validDescription(sdp: string): boolean {
  if (sdp.length > MAX_SDP_BYTES || encoder.encode(sdp).byteLength > MAX_SDP_BYTES) return false
  const media = [...sdp.matchAll(/^m=(\S+) \d+ UDP\/TLS\/RTP\/SAVPF /gm)].map((match) => match[1])
  // Each call reserves one audio, one camera and one screen slot. Require
  // exactly those DTLS media sections before constructing a browser connection.
  return (
    sdp.startsWith('v=0') &&
    /^a=fingerprint:sha-256 [\dA-F:]+\r?$/im.test(sdp) &&
    sdp.match(/^m=/gm)?.length === 3 &&
    media.join(',') === 'audio,video,video'
  )
}
