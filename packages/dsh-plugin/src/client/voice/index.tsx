import { Button } from '@coworker/ui/primitives'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { VoiceAudioOutput } from './audioOutput.js'
import { VoiceCall, type CallError, type CallSnapshot } from './call.js'
import { VoiceDevices, type VoiceDeviceLabel } from './devices.js'
import { mediaKinds, type MediaKind, type MediaPeer } from './mesh.js'
import { VoiceTextOverlay } from './overlay.js'
import { MAX_PARTICIPANTS, memberKey, splitMemberId, voiceKey, type VoiceApi } from './protocol.js'
import type { VoiceTextOverlayInput } from './textPreview.js'
import { VideoTrack } from './video.js'

export type { VoiceTextMessage, VoiceTextOverlayInput } from './textPreview.js'

export type { VoiceApi, VoicePresenceInput, VoiceSignalInput, VoiceSnapshot } from './protocol.js'

type VoiceLabel =
  | 'title'
  | 'join'
  | 'leave'
  | 'joining'
  | 'joined'
  | 'joinBlocked'
  | 'mediaOn'
  | 'mediaOff'
  | 'mediaStarting'
  | 'listenHelp'
  | 'meshHelp'
  | 'listenOnly'
  | 'empty'
  | 'you'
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
  | VoiceDeviceLabel
  | CallError

type Translate = (key: `voice.${VoiceLabel}`, args?: Record<string, string>) => string

export type VoiceCallControls = {
  leave: () => void
  microphone?: { enabled: boolean; disabled: boolean; pending: boolean; toggle: () => void }
}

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
  onCallChange?: (roomId: string, hostNodeId: string, controls?: VoiceCallControls) => void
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
  const joinHint = useId()
  const active = useRef<VoiceCall | undefined>(undefined)
  const output = useRef<VoiceAudioOutput | undefined>(undefined)
  const choicePending = useRef(false)
  const [outputId, setOutputId] = useState('')
  const [choosing, setChoosing] = useState(false)
  const [inputFailed, setInputFailed] = useState(false)
  const [outputFailed, setOutputFailed] = useState(false)
  const [call, setCall] = useState<CallSnapshot>()
  const [error, setError] = useState<CallError | 'errorUnsupported'>()
  const identity = splitMemberId(memberId)
  const supported =
    globalThis.isSecureContext &&
    typeof RTCPeerConnection === 'function' &&
    !!globalThis.crypto?.randomUUID

  const leave = useCallback(() => {
    active.current?.close()
    active.current = undefined
    output.current?.close()
    output.current = undefined
    setCall(undefined)
    onCallChange?.(roomId, hostNodeId)
  }, [hostNodeId, onCallChange, roomId])

  useEffect(() => {
    window.addEventListener('pagehide', leave)
    return () => window.removeEventListener('pagehide', leave)
  }, [leave])
  useEffect(
    () => () => {
      const wasActive = Boolean(active.current)
      active.current?.close()
      active.current = undefined
      output.current?.close()
      output.current = undefined
      if (wasActive) onCallChange?.(roomId, hostNodeId)
    },
    [hostNodeId, onCallChange, roomId],
  )
  useEffect(() => {
    active.current?.setSpeakPermission(canSpeak)
  }, [canSpeak])

  const toggleMicrophone = useCallback(() => void active.current?.toggle('microphone'), [])
  const callActive = Boolean(call)
  const microphoneEnabled = Boolean(call?.preview.microphone)
  const microphonePending = call?.pending === 'microphone'
  const microphoneDisabled =
    !call ||
    call.joining ||
    (!microphoneEnabled && (Boolean(call.pending) || !captureAvailable('microphone')))
  useEffect(() => {
    if (!callActive) return
    onCallChange?.(roomId, hostNodeId, {
      leave,
      microphone: canSpeak
        ? {
            enabled: microphoneEnabled,
            disabled: microphoneDisabled,
            pending: microphonePending,
            toggle: toggleMicrophone,
          }
        : undefined,
    })
  }, [
    callActive,
    canSpeak,
    hostNodeId,
    leave,
    microphoneDisabled,
    microphoneEnabled,
    microphonePending,
    onCallChange,
    roomId,
    toggleMicrophone,
  ])

  async function chooseDevice(kind: MediaDeviceKind, id: string) {
    const current = active.current
    const player = output.current
    if (!current || !player || choicePending.current) return
    if (kind !== 'audiooutput' && !canSpeak) return
    choicePending.current = true
    setChoosing(true)
    try {
      if (kind === 'audiooutput') {
        const ok = await player.select(id)
        if (active.current !== current) return
        setOutputFailed(!ok)
        if (ok) setOutputId(id)
      } else {
        const ok = await current.setInputDevice(kind === 'audioinput' ? 'microphone' : 'camera', id)
        if (active.current === current) setInputFailed(!ok)
      }
    } finally {
      if (active.current === current) {
        choicePending.current = false
        setChoosing(false)
      }
    }
  }

  function join() {
    if (active.current || !identity || joinDisabled) return
    setError(undefined)
    if (!supported) {
      setError('errorUnsupported')
      return
    }
    choicePending.current = false
    setChoosing(false)
    setOutputId('')
    setInputFailed(false)
    setOutputFailed(false)
    const speaker = new VoiceAudioOutput(() => {
      if (output.current === speaker) setOutputFailed(true)
    })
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
        speaker.close()
        output.current = undefined
        setCall(undefined)
        onCallChange?.(roomId, hostNodeId)
        setError(failure)
      },
    )
    active.current = next
    output.current = speaker
    next.start()
  }

  const joinGuide = !supported
    ? 'voice.errorUnsupported'
    : joinDisabled
      ? 'voice.joinBlocked'
      : 'voice.listenHelp'
  const callError = error ?? call?.error

  return (
    <section className="cwim-voice" aria-labelledby={title}>
      <header className="cwim-voice-header">
        <div className="cwim-voice-heading">
          <div className="cwim-voice-title">
            <h3 id={title}>{t('voice.title')}</h3>
            <span
              role="status"
              className="cwim-voice-state"
              data-joined={Boolean(call && !call.joining)}
            >
              {call && t(call.joining ? 'voice.joining' : 'voice.joined')}
            </span>
          </div>
          <p className="cwim-voice-muted">
            {t('voice.meshHelp', { count: String(MAX_PARTICIPANTS) })}
          </p>
          {!call && (
            <p id={joinHint} className="cwim-voice-muted">
              {t(joinGuide)}
            </p>
          )}
        </div>
        <div className="cwim-voice-actions">
          <Button
            variant={call ? 'danger' : 'primary'}
            disabled={!call && (!identity || !supported || joinDisabled)}
            aria-describedby={call ? undefined : joinHint}
            onClick={call ? leave : join}
          >
            {t(call ? 'voice.leave' : 'voice.join')}
          </Button>
          {textOverlay?.hidden && (
            <Button onClick={textOverlay.openText}>{t('voice.openText')}</Button>
          )}
        </div>
      </header>
      {membershipNotice && <p className="cwim-voice-muted">{membershipNotice}</p>}
      {callError && (
        <p className="cwim-voice-error" role="alert">
          {t(`voice.${callError}`)}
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
          <VoiceDevices
            canSpeak={canSpeak}
            microphoneOn={!!call.preview.microphone}
            cameraOn={!!call.preview.camera}
            selected={{
              audioinput: call.inputDevices?.microphone ?? '',
              videoinput: call.inputDevices?.camera ?? '',
              audiooutput: outputId,
            }}
            disabled={choosing || !!call.pending}
            changing={choosing}
            choose={(kind, id) => void chooseDevice(kind, id)}
            t={t}
          />
          {canSpeak && inputFailed && (
            <p className="cwim-voice-error" role="status">
              {t('voice.deviceInputFailed')}
            </p>
          )}
          {outputFailed && (
            <div className="cwim-voice-controls">
              <p className="cwim-voice-error" role="status">
                {t('voice.deviceOutputFailed')}
              </p>
              <Button aria-disabled={choosing} onClick={() => void chooseDevice('audiooutput', '')}>
                {t('voice.deviceResetSpeaker')}
              </Button>
            </div>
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
                <PeerTile key={voiceKey(peer.presence)} peer={peer} output={output.current} t={t} />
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
  microphone: 'voice.deviceMicrophone',
  camera: 'voice.deviceCamera',
  screen: 'voice.screen',
} as const

function captureAvailable(kind: MediaKind): boolean {
  return kind === 'screen'
    ? typeof navigator.mediaDevices?.getDisplayMedia === 'function'
    : typeof navigator.mediaDevices?.getUserMedia === 'function'
}

export function CaptureButton({
  kind,
  size,
  enabled,
  disabled,
  pending,
  toggle,
  t,
}: {
  kind: MediaKind
  size?: 'sm' | 'md'
  enabled: boolean
  disabled: boolean
  pending: boolean
  toggle: () => void
  t: Translate
}) {
  return (
    <Button
      className="cwim-voice-toggle"
      size={size}
      onClick={() => {
        if (!disabled) toggle()
      }}
      aria-busy={pending || undefined}
      aria-pressed={enabled}
      aria-disabled={disabled || undefined}
    >
      {t(captureLabels[kind])}
      <span className="cwim-voice-toggle-state" aria-hidden="true">
        {t(
          pending && !enabled
            ? 'voice.mediaStarting'
            : enabled
              ? 'voice.mediaOn'
              : 'voice.mediaOff',
        )}
      </span>
    </Button>
  )
}

function PeerTile({
  peer,
  output,
  t,
}: {
  peer: MediaPeer
  output?: VoiceAudioOutput
  t: Translate
}) {
  const { presence, state, streams } = peer
  return (
    <li className="cwim-voice-tile">
      <strong>{memberKey(presence.node_id, presence.actor_id)}</strong>
      <span className="cwim-voice-muted">{t(`voice.${state}`)}</span>
      {presence.muted && <span className="cwim-voice-muted">{t('voice.muted')}</span>}
      <RemoteAudio stream={presence.muted ? undefined : streams.microphone} output={output} t={t} />
      {presence.cam_on && streams.camera && (
        <VideoTrack stream={streams.camera} label={t('voice.camera')} t={t} />
      )}
      {presence.screen_sharing && streams.screen && (
        <VideoTrack stream={streams.screen} label={t('voice.screen')} t={t} />
      )}
    </li>
  )
}

function RemoteAudio({
  stream,
  output,
  t,
}: {
  stream?: MediaStream
  output?: VoiceAudioOutput
  t: Translate
}) {
  const audio = useRef<HTMLAudioElement>(null)
  const [blocked, setBlocked] = useState(false)
  useEffect(() => {
    const element = audio.current
    if (!element) return
    const detach = output?.attach(element)
    return () => {
      detach?.()
    }
  }, [output])
  useEffect(() => {
    const element = audio.current
    if (!element) return
    const listeners = new AbortController()
    let attempt = 0
    function playAudibly() {
      if (!element || !stream || element.muted) return
      const revision = ++attempt
      void element.play().then(
        () => {
          if (!listeners.signal.aborted && attempt === revision) setBlocked(false)
        },
        () => {
          if (!listeners.signal.aborted && attempt === revision && !element.muted) setBlocked(true)
        },
      )
    }
    element.addEventListener('volumechange', playAudibly, { signal: listeners.signal })
    element.srcObject = stream ?? null
    setBlocked(false)
    playAudibly()
    return () => {
      listeners.abort()
      element.srcObject = null
    }
  }, [stream])
  return (
    <>
      <audio ref={audio} />
      {blocked && (
        <Button
          onClick={() => {
            const element = audio.current
            if (!element || element.muted) return
            void element.play().then(
              () => setBlocked(false),
              () => setBlocked(true),
            )
          }}
        >
          {t('voice.enableAudio')}
        </Button>
      )}
    </>
  )
}
