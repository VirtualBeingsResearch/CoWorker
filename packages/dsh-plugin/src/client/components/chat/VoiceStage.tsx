import * as React from 'react'
import type { HumanRoomView, ImCall } from '../../imViews.js'
import type { Translate } from './shared.js'
import { Badge, Button, colors } from '../ui.js'

export interface VoiceStageProps {
  room: HumanRoomView
  call: ImCall
  t: Translate
  refresh: () => Promise<void>
}

type Signal = {
  type: string
  sdp?: string
  candidate?: RTCIceCandidateInit
  from_node_id?: string
  peer_node_id?: string
}
type Peer = {
  node_id: string
  actor?: string
  name?: string
  audio?: boolean
  video?: boolean
  screen?: boolean
}
function StreamMedia(props: {
  stream: MediaStream
  video: boolean
  muted?: boolean
}): React.ReactElement {
  const ref = React.useRef<HTMLMediaElement | null>(null)
  React.useEffect(() => {
    if (ref.current) ref.current.srcObject = props.stream
  }, [props.stream])
  return props.video
    ? React.createElement('video', {
        ref: ref as React.RefObject<HTMLVideoElement>,
        autoPlay: true,
        playsInline: true,
        muted: props.muted,
        style: { width: '100%', maxHeight: 260, objectFit: 'contain' },
      })
    : React.createElement('audio', {
        ref: ref as React.RefObject<HTMLAudioElement>,
        autoPlay: true,
        playsInline: true,
        muted: props.muted,
      })
}

/** WebRTC voice/video stage. Signalling is transient and never persisted in room messages. */
export function VoiceStage(props: VoiceStageProps): React.ReactElement {
  const { room, call, t } = props
  const [joined, setJoined] = React.useState(false)
  const [muted, setMuted] = React.useState(false)
  const [camera, setCamera] = React.useState(false)
  const [sharing, setSharing] = React.useState(false)
  const [live, setLive] = React.useState(false)
  const [peers, setPeers] = React.useState<Peer[]>([])
  const [remoteStreams, setRemoteStreams] = React.useState<Record<string, MediaStream>>({})
  const localVideo = React.useRef<HTMLVideoElement | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [overlay, setOverlay] = React.useState<string | null>(null)
  const localStream = React.useRef<MediaStream | null>(null)
  const screenStream = React.useRef<MediaStream | null>(null)
  const connections = React.useRef(new Map<string, RTCPeerConnection>())
  const overlayTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const roomKey = `${room.room_id}:${room.host_node_id}`

  const showOverlay = React.useCallback((value: string) => {
    setOverlay(value)
    if (overlayTimer.current) clearTimeout(overlayTimer.current)
    overlayTimer.current = setTimeout(() => setOverlay(null), 6_000)
  }, [])

  const sendSignal = React.useCallback(
    async (toActor: string, signal: Record<string, unknown>) => {
      const peer = peers.find((candidate) => candidate.actor === toActor)
      await call('im.voiceSignal', {
        room_id: room.room_id,
        host_node_id: room.host_node_id,
        session_id: `${room.room_id}:${room.host_node_id}`,
        to_actor: toActor,
        ...(peer?.node_id ? { to_node_id: peer.node_id } : {}),
        signal_type: String(signal['type'] ?? ''),
        data: signal,
      })
    },
    [call, peers, room.host_node_id, room.room_id],
  )

  const updatePresence = React.useCallback(
    async (patch: {
      joined?: boolean
      muted?: boolean
      cam_on?: boolean
      screen_sharing?: boolean
      live_streaming?: boolean
    }): Promise<void> => {
      await call('im.voicePresence', {
        room_id: room.room_id,
        host_node_id: room.host_node_id,
        actor_id: room.actor,
        target_node_ids: peers.map((peer) => peer.node_id).filter(Boolean),
        joined,
        muted,
        cam_on: camera,
        screen_sharing: sharing,
        live_streaming: live,
        ...patch,
      })
    },
    [
      call,
      camera,
      joined,
      live,
      muted,
      peers,
      room.actor,
      room.host_node_id,
      room.room_id,
      sharing,
    ],
  )

  const ensureConnection = React.useCallback(
    (peerNodeId: string): RTCPeerConnection => {
      const old = connections.current.get(peerNodeId)
      if (old) return old
      const pc = new RTCPeerConnection()
      for (const track of localStream.current?.getTracks() ?? [])
        pc.addTrack(track, localStream.current as MediaStream)
      pc.onicecandidate = (event) => {
        if (event.candidate)
          void sendSignal(peerNodeId, { type: 'ice', candidate: event.candidate.toJSON() }).catch(
            () => undefined,
          )
      }
      pc.ontrack = (event) => {
        const stream = event.streams[0] ?? new MediaStream([event.track])
        setRemoteStreams((current) => ({ ...current, [peerNodeId]: stream }))
        showOverlay(t('voice.ephemeral'))
      }
      connections.current.set(peerNodeId, pc)
      return pc
    },
    [sendSignal, showOverlay, t],
  )

  const negotiate = React.useCallback(
    async (peerNodeId: string) => {
      const pc = ensureConnection(peerNodeId)
      const offer = await pc.createOffer()
      await pc.setLocalDescription(offer)
      await sendSignal(peerNodeId, { type: 'offer', sdp: offer.sdp })
    },
    [ensureConnection, sendSignal],
  )

  React.useEffect(() => {
    if (typeof window === 'undefined') return
    const listener = (event: Event): void => {
      const detail = (event as CustomEvent).detail as Record<string, unknown> | undefined
      const envelope =
        detail?.['data'] && typeof detail['data'] === 'object'
          ? (detail['data'] as Record<string, unknown>)
          : (detail ?? {})
      const type = String(envelope['type'] ?? detail?.['type'] ?? '')
      const payload = (envelope['payload'] ?? detail?.['payload']) as
        Record<string, unknown> | undefined
      if (
        !payload ||
        (type !== 'peer.voice.presence' &&
          type !== 'peer.voice.signal' &&
          !type.endsWith('.voice.presence') &&
          !type.endsWith('.voice.signal'))
      )
        return
      if (
        String(payload['room_id'] ?? '') !== room.room_id ||
        String(payload['host_node_id'] ?? '') !== room.host_node_id
      )
        return
      const fromNode = String(envelope['from_node_id'] ?? payload['from_node_id'] ?? '')
      if (type.endsWith('presence')) {
        const actor = String(payload['actor_id'] ?? '')
        if (actor)
          setPeers((current) =>
            payload['joined'] === false
              ? current.filter((peer) => peer.actor !== actor)
              : [
                  ...current.filter((peer) => peer.actor !== actor),
                  {
                    node_id: fromNode,
                    actor,
                    name: actor,
                    audio: payload['muted'] !== true,
                    video: payload['cam_on'] === true,
                    screen: payload['screen_sharing'] === true,
                  },
                ],
          )
        if (payload['joined'] === false && actor) {
          const peer = peers.find((candidate) => candidate.actor === actor)
          if (peer)
            setRemoteStreams((current) => {
              const next = { ...current }
              delete next[peer.actor ?? '']
              return next
            })
        }
        if (
          actor &&
          actor !== room.actor &&
          room.actor.localeCompare(actor) < 0 &&
          joined &&
          payload['joined'] === true
        )
          void negotiate(actor).catch(() => undefined)
        return
      }
      const from = String(payload['from_actor'] ?? '')
      if (payload['to_actor'] !== room.actor || !from) return
      const raw = {
        ...(payload['data'] && typeof payload['data'] === 'object'
          ? (payload['data'] as Record<string, unknown>)
          : {}),
        type: String(payload['signal_type'] ?? ''),
      } as Signal
      const pc = ensureConnection(from)
      void (async () => {
        try {
          if (raw.type === 'offer' && raw.sdp) {
            await pc.setRemoteDescription({ type: 'offer', sdp: raw.sdp })
            const answer = await pc.createAnswer()
            await pc.setLocalDescription(answer)
            await sendSignal(from, { type: 'answer', sdp: answer.sdp })
          } else if (raw.type === 'answer' && raw.sdp)
            await pc.setRemoteDescription({ type: 'answer', sdp: raw.sdp })
          else if (raw.type === 'ice' && raw.candidate) await pc.addIceCandidate(raw.candidate)
          showOverlay(t('voice.ephemeral'))
        } catch {
          /* stale peer signals are harmless */
        }
      })()
    }
    window.addEventListener('coworker:im-event', listener)
    return () => window.removeEventListener('coworker:im-event', listener)
  }, [
    ensureConnection,
    joined,
    negotiate,
    room.host_node_id,
    room.room_id,
    sendSignal,
    showOverlay,
    t,
  ])

  const join = async (): Promise<void> => {
    if (joined) return
    setError(null)
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false })
      const value = await call('im.listVoicePeers', {
        room_id: room.room_id,
        host_node_id: room.host_node_id,
      })
      const records = Array.isArray(value)
        ? value
        : value &&
            typeof value === 'object' &&
            Array.isArray((value as Record<string, unknown>)['peers'])
          ? ((value as Record<string, unknown>)['peers'] as unknown[])
          : []
      setPeers(
        records
          .map((entry) => {
            const peer = entry as Record<string, unknown>
            return {
              node_id: String(peer['node_id'] ?? peer['from_node_id'] ?? ''),
              actor: String(peer['actor_id'] ?? ''),
              name: String(peer['name'] ?? peer['actor_id'] ?? ''),
              audio: peer['muted'] !== true,
              video: peer['cam_on'] === true,
              screen: peer['screen_sharing'] === true,
            }
          })
          .filter((peer) => peer.actor && peer.actor !== room.actor),
      )
      localStream.current = stream
      await updatePresence({
        joined: true,
        muted: false,
        cam_on: false,
        screen_sharing: false,
        live_streaming: false,
      })
      setJoined(true)
      showOverlay(t('voice.join'))
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    }
  }
  const leave = async (): Promise<void> => {
    try {
      await updatePresence({ joined: false })
    } catch {
      /* best effort */
    }
    for (const pc of connections.current.values()) pc.close()
    connections.current.clear()
    setRemoteStreams({})
    localStream.current?.getTracks().forEach((track) => track.stop())
    screenStream.current?.getTracks().forEach((track) => track.stop())
    localStream.current = null
    screenStream.current = null
    setPeers([])
    setJoined(false)
    setSharing(false)
    setLive(false)
    showOverlay(t('voice.leave'))
  }
  const toggleMute = (): void => {
    const next = !muted
    localStream.current?.getAudioTracks().forEach((track) => {
      track.enabled = !next
    })
    setMuted(next)
    void updatePresence({ muted: next })
  }
  const toggleCamera = async (): Promise<void> => {
    if (!joined) return
    if (!camera) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ video: true })
        const track = stream.getVideoTracks()[0]
        if (track) {
          localStream.current?.addTrack(track)
          for (const pc of connections.current.values())
            pc.addTrack(track, localStream.current as MediaStream)
        }
        setCamera(true)
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : String(failure))
      }
    } else {
      localStream.current?.getVideoTracks().forEach((track) => track.stop())
      setCamera(false)
    }
    await updatePresence({ cam_on: !camera })
  }
  const toggleShare = async (): Promise<void> => {
    if (!joined) return
    if (!sharing) {
      try {
        const stream = await navigator.mediaDevices.getDisplayMedia({ video: true })
        screenStream.current = stream
        const track = stream.getVideoTracks()[0]
        if (track)
          for (const pc of connections.current.values()) {
            const sender = pc.getSenders().find((item) => item.track?.kind === 'video')
            if (sender) await sender.replaceTrack(track)
            else pc.addTrack(track, stream)
          }
        setSharing(true)
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : String(failure))
      }
    } else {
      screenStream.current?.getTracks().forEach((track) => track.stop())
      setSharing(false)
    }
    await updatePresence({ screen_sharing: !sharing })
  }
  React.useEffect(() => {
    if (localVideo.current) localVideo.current.srcObject = camera ? localStream.current : null
  }, [camera, joined])

  React.useEffect(
    () => () => {
      void leave()
    },
    [],
  )

  return React.createElement(
    'section',
    { className: 'cw-voice-stage', 'data-room-key': roomKey, 'aria-label': t('chat.voice') },
    React.createElement(
      'div',
      { className: 'cw-voice-stage-header' },
      React.createElement('strong', null, room.name),
      React.createElement(
        Badge,
        { tone: joined ? 'success' : 'neutral' },
        `${peers.length + (joined ? 1 : 0)} ${t('voice.participant')}`,
      ),
    ),
    error
      ? React.createElement(
          'div',
          { role: 'alert', style: { color: colors.danger, fontSize: 11 } },
          error,
        )
      : null,
    overlay
      ? React.createElement('div', { className: 'cw-voice-overlay', role: 'status' }, overlay)
      : null,
    React.createElement(
      'div',
      { className: 'cw-voice-stage-controls' },
      !joined
        ? React.createElement(
            Button,
            { primary: true, onClick: () => void join() },
            t('voice.join'),
          )
        : React.createElement(
            Button,
            { danger: true, onClick: () => void leave() },
            t('voice.leave'),
          ),
      joined
        ? React.createElement(
            React.Fragment,
            null,
            React.createElement(
              Button,
              { small: true, onClick: toggleMute },
              muted ? t('voice.unmute') : t('voice.mute'),
            ),
            React.createElement(
              Button,
              { small: true, onClick: () => void toggleCamera() },
              camera ? t('voice.cameraOff') : t('voice.cameraOn'),
            ),
            React.createElement(
              Button,
              { small: true, onClick: () => void toggleShare() },
              sharing ? t('voice.stopShare') : t('voice.share'),
            ),
            React.createElement(
              Button,
              {
                small: true,
                onClick: () => {
                  const next = !live
                  setLive(next)
                  showOverlay(t(next ? 'voice.live' : 'voice.stopLive'))
                  void updatePresence({ live_streaming: next })
                },
              },
              live ? t('voice.stopLive') : t('voice.live'),
            ),
          )
        : null,
    ),
    React.createElement(
      'div',
      { className: 'cw-voice-peer-grid' },
      joined
        ? React.createElement(
            'article',
            { className: 'cw-voice-peer cw-voice-local' },
            React.createElement('strong', null, room.actor),
            camera
              ? React.createElement('video', {
                  ref: localVideo,
                  autoPlay: true,
                  muted: true,
                  playsInline: true,
                  style: { width: '100%', maxHeight: 260, objectFit: 'cover' },
                })
              : null,
            sharing ? React.createElement(Badge, { tone: 'success' }, t('voice.share')) : null,
            live ? React.createElement(Badge, { tone: 'warning' }, t('voice.live')) : null,
          )
        : null,
      peers.map((peer) =>
        React.createElement(
          'article',
          {
            key: peer.actor || peer.node_id,
            className: 'cw-voice-peer',
            'data-peer-node-id': peer.node_id,
          },
          React.createElement('strong', null, peer.name || peer.actor || peer.node_id),
          (() => {
            const stream = remoteStreams[peer.actor ?? '']
            return stream
              ? React.createElement(
                  React.Fragment,
                  null,
                  React.createElement(StreamMedia, { stream, video: false }),
                  peer.video || peer.screen
                    ? React.createElement(StreamMedia, { stream, video: true })
                    : null,
                )
              : React.createElement('span', null, peer.audio ? t('voice.unmuted') : t('voice.mute'))
          })(),
          peer.screen ? React.createElement(Badge, { tone: 'success' }, t('voice.share')) : null,
          peer.video ? React.createElement(Badge, { tone: 'neutral' }, t('voice.cameraOn')) : null,
        ),
      ),
    ),
  )
}
