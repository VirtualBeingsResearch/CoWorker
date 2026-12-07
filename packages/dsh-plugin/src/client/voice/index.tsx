import { useEffect, useId, useRef, useState } from 'react'
import { VoiceCall, type CallError, type CallSnapshot } from './call.js'
import { mediaKinds, type MediaKind, type MediaPeer } from './mesh.js'
import { VoiceTextOverlay } from './overlay.js'
import { MAX_PARTICIPANTS, memberKey, splitMemberId, voiceKey, type VoiceApi } from './protocol.js'
import { voiceStyles } from './styles.js'
import type { VoiceTextOverlayInput } from './textPreview.js'
import { VideoTrack } from './video.js'

export type { VoiceTextMessage, VoiceTextOverlayInput } from './textPreview.js'

export type { VoiceApi, VoicePresenceInput, VoiceSignalInput, VoiceSnapshot } from './protocol.js'

type VoiceLabel =
  | 'title'
  | 'join'
  | 'leave'
  | 'joining'
  | 'listenHelp'
  | 'meshHelp'
  | 'listenOnly'
  | 'empty'
  | 'you'
  | 'micOn'
  | 'micOff'
  | 'camOn'
  | 'camOff'
  | 'screenOn'
  | 'screenOff'
  | 'camera'
  | 'screen'
  | 'muted'
  | 'connected'
  | 'connecting'
  | 'disconnected'
  | 'enableAudio'
  | 'errorUnsupported'
  | 'openText'
  | 'recentText'
  | 'pipEnter'
  | 'pipExit'
  | 'pipFailed'
  | CallError

type Translate = (key: `voice.${VoiceLabel}`, args?: Record<string, string>) => string

export interface VoiceRoomProps {
  roomId: string
  hostNodeId: string
  memberId: string
  canSpeak: boolean
  membershipNotice?: string
  textOverlay?: VoiceTextOverlayInput
  api: VoiceApi
  t: Translate
  iceServers?: readonly RTCIceServer[]
  joinDisabled?: boolean
  onCallChange?: (leave: (() => void) | undefined) => void
}

export function VoiceRoom(props: VoiceRoomProps) {
  return (
    <VoiceRoomPanel
      key={JSON.stringify([props.roomId, props.hostNodeId, props.memberId])}
      {...props}
    />
  )
}

function VoiceRoomPanel({
  roomId,
  hostNodeId,
  memberId,
  canSpeak,
  membershipNotice,
  textOverlay,
  api,
  t,
  iceServers = [],
  joinDisabled,
  onCallChange,
}: VoiceRoomProps) {
  const title = useId()
  const active = useRef<VoiceCall | undefined>(undefined)
  const [call, setCall] = useState<CallSnapshot>()
  const [error, setError] = useState<CallError | 'errorUnsupported'>()
  const identity = splitMemberId(memberId)
  const supported =
    globalThis.isSecureContext &&
    typeof RTCPeerConnection === 'function' &&
    !!globalThis.crypto?.randomUUID

  useEffect(() => {
    const leaveOnPageHide = () => {
      if (!active.current) return
      active.current.close()
      active.current = undefined
      setCall(undefined)
      onCallChange?.(undefined)
    }
    window.addEventListener('pagehide', leaveOnPageHide)
    return () => window.removeEventListener('pagehide', leaveOnPageHide)
  }, [onCallChange])
  useEffect(
    () => () => {
      active.current?.close()
      active.current = undefined
    },
    [],
  )
  useEffect(() => {
    active.current?.setSpeakPermission(canSpeak)
  }, [canSpeak])

  function leave() {
    active.current?.close()
    active.current = undefined
    setCall(undefined)
    onCallChange?.(undefined)
  }

  function join() {
    if (active.current || !identity || joinDisabled) return
    setError(undefined)
    if (!supported) {
      setError('errorUnsupported')
      return
    }
    const next = new VoiceCall(
      roomId,
      hostNodeId,
      identity,
      canSpeak,
      api,
      iceServers,
      setCall,
      (failure) => {
        if (active.current !== next) return
        active.current = undefined
        setCall(undefined)
        onCallChange?.(undefined)
        setError(failure)
      },
    )
    active.current = next
    onCallChange?.(leave)
    next.start()
  }

  return (
    <section className="cwim-voice" aria-labelledby={title}>
      <style>{voiceStyles}</style>
      <header className="cwim-voice-header">
        <div>
          <h3 id={title}>{t('voice.title')}</h3>
          <p className="cwim-voice-muted">
            {t('voice.meshHelp', { count: String(MAX_PARTICIPANTS) })}
          </p>
        </div>
        {call ? (
          <button type="button" className="cwim-voice-button cwim-voice-leave" onClick={leave}>
            {t('voice.leave')}
          </button>
        ) : (
          <button
            type="button"
            className="cwim-voice-button cwim-voice-join"
            disabled={!identity || !supported || joinDisabled}
            onClick={join}
          >
            {t('voice.join')}
          </button>
        )}
      </header>
      {textOverlay?.hidden && (
        <div className="cwim-voice-controls">
          <button type="button" className="cwim-voice-button" onClick={textOverlay.openText}>
            {t('voice.openText')}
          </button>
        </div>
      )}
      {membershipNotice && <p className="cwim-voice-muted">{membershipNotice}</p>}
      {!supported && !error && <p className="cwim-voice-muted">{t('voice.errorUnsupported')}</p>}
      {!call && supported && <p className="cwim-voice-muted">{t('voice.listenHelp')}</p>}
      {(error ?? call?.error) && (
        <p className="cwim-voice-error" role="alert">
          {t(`voice.${error ?? call?.error}` as `voice.${VoiceLabel}`)}
        </p>
      )}
      {call?.joining && (
        <p role="status" className="cwim-voice-muted">
          {t('voice.joining')}
        </p>
      )}
      {call && !call.joining && (
        <>
          {canSpeak ? (
            <div className="cwim-voice-controls">
              {mediaKinds.map((kind) => (
                <CaptureButton
                  key={kind}
                  kind={kind}
                  enabled={!!call.preview[kind]}
                  disabled={!call.preview[kind] && (!!call.pending || !captureAvailable(kind))}
                  pending={call.pending === kind}
                  t={t}
                  toggle={() => void active.current?.toggle(kind)}
                />
              ))}
            </div>
          ) : (
            <p className="cwim-voice-muted">{t('voice.listenOnly')}</p>
          )}
          {!call.peers.length && <p className="cwim-voice-muted">{t('voice.empty')}</p>}
          <div className="cwim-voice-stage">
            <ul className="cwim-voice-participants">
              {(call.preview.camera || call.preview.screen) && (
                <li className="cwim-voice-tile">
                  <strong>{t('voice.you')}</strong>
                  {call.preview.camera && (
                    <VideoTrack stream={call.preview.camera} label={t('voice.camera')} t={t} />
                  )}
                  {call.preview.screen && (
                    <VideoTrack stream={call.preview.screen} label={t('voice.screen')} t={t} />
                  )}
                </li>
              )}
              {call.peers.map((peer) => (
                <PeerTile key={voiceKey(peer.presence)} peer={peer} t={t} />
              ))}
            </ul>
            <VoiceTextOverlay input={textOverlay} label={t('voice.recentText')} />
          </div>
        </>
      )}
    </section>
  )
}

const captureLabels = {
  microphone: ['voice.micOn', 'voice.micOff'],
  camera: ['voice.camOn', 'voice.camOff'],
  screen: ['voice.screenOn', 'voice.screenOff'],
} as const

function captureAvailable(kind: MediaKind): boolean {
  return kind === 'screen'
    ? typeof navigator.mediaDevices?.getDisplayMedia === 'function'
    : typeof navigator.mediaDevices?.getUserMedia === 'function'
}

function CaptureButton({
  kind,
  enabled,
  disabled,
  pending,
  toggle,
  t,
}: {
  kind: MediaKind
  enabled: boolean
  disabled: boolean
  pending: boolean
  toggle: () => void
  t: Translate
}) {
  const [onLabel, offLabel] = captureLabels[kind]
  return (
    <button
      type="button"
      className="cwim-voice-button"
      onClick={toggle}
      aria-busy={pending}
      aria-pressed={enabled}
      disabled={disabled}
    >
      {t(enabled ? offLabel : onLabel)}
    </button>
  )
}

function PeerTile({ peer, t }: { peer: MediaPeer; t: Translate }) {
  const { presence, state, streams } = peer
  return (
    <li className="cwim-voice-tile">
      <strong>{memberKey(presence.node_id, presence.actor_id)}</strong>
      <span className="cwim-voice-muted">{t(`voice.${state}`)}</span>
      {presence.muted && <span className="cwim-voice-muted">{t('voice.muted')}</span>}
      <RemoteAudio stream={presence.muted ? undefined : streams.microphone} t={t} />
      {presence.cam_on && streams.camera && (
        <VideoTrack stream={streams.camera} label={t('voice.camera')} t={t} />
      )}
      {presence.screen_sharing && streams.screen && (
        <VideoTrack stream={streams.screen} label={t('voice.screen')} t={t} />
      )}
    </li>
  )
}

function RemoteAudio({ stream, t }: { stream?: MediaStream; t: Translate }) {
  const audio = useRef<HTMLAudioElement>(null)
  const [blocked, setBlocked] = useState(false)
  useEffect(() => {
    const element = audio.current
    if (!element) return
    element.srcObject = stream ?? null
    setBlocked(false)
    let current = true
    if (stream)
      void element.play().catch(() => {
        if (current) setBlocked(true)
      })
    return () => {
      current = false
      element.srcObject = null
    }
  }, [stream])
  return (
    <>
      <audio ref={audio} autoPlay />
      {blocked && (
        <button
          type="button"
          className="cwim-voice-button"
          onClick={() => {
            void audio.current?.play().then(
              () => setBlocked(false),
              () => setBlocked(true),
            )
          }}
        >
          {t('voice.enableAudio')}
        </button>
      )}
    </>
  )
}
