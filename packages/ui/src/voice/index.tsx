import voiceCss from './styles.module.css'
import { voiceClass } from './classes.js'
export const voiceScope = voiceCss.scope
import { Button } from '../primitives/index.js'
import { CallBar, ParticipantGrid } from '../patterns/index.js'
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { Camera, CamOff, HangUp, Mic, MicOff, Screen, Signal, Wave } from '../icons/index.js'
import { VoiceDevices, type VoiceDeviceLabel } from './devices.js'
import {
  mediaKinds,
  type CallError,
  type CallSnapshot,
  type MediaKind,
  type MediaPeer,
  type VoiceApi,
  type VoiceAudioOutputController,
  type VoiceSessionController,
  type VoiceTextOverlayInput,
} from './model.js'
import { VoiceTextOverlay } from './overlay.js'
import { MAX_PARTICIPANTS, memberKey, splitMemberId, voiceKey } from './model.js'
import { VideoTrack } from './video.js'

export { VoiceDevices, type VoiceDeviceLabel, type VoiceDeviceSelections } from './devices.js'
export { VoiceTextOverlay } from './overlay.js'
export { VideoTrack } from './video.js'
export type { VoiceTextMessage, VoiceTextOverlayInput } from './model.js'

export type { VoiceApi, VoicePresenceInput, VoiceSignalInput, VoiceSnapshot } from './model.js'

type VoiceLabel =
  | 'title'
  | 'join'
  | 'leave'
  | 'joining'
  | 'joined'
  | 'joinBlocked'
  | 'connectionInfo'
  | 'participantCount'
  | 'roster'
  | 'microphoneLive'
  | 'cameraLive'
  | 'screenLive'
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
  | 'closeText'
  | 'preJoinMedia'
  | 'recentText'
  | 'pipEnter'
  | 'pipExit'
  | 'pipFailed'
  | VoiceDeviceLabel
  | CallError

type Translate = (key: `voice.${VoiceLabel}`, args?: Record<string, string>) => string

export interface VoiceRoomProps {
  roomId: string
  hostNodeId: string
  memberId: string
  canSpeak: boolean
  membershipNotice?: string
  /** A room page hosts the voice surface in a wider column than a plain panel. */
  placement?: 'room'
  textOverlay?: VoiceTextOverlayInput
  onCallFailure?: (message: string) => void
  api: VoiceApi
  t: Translate
  iceServers?: readonly RTCIceServer[]
  sessions: VoiceSessionController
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
  placement,
  textOverlay,
  onCallFailure,
  api,
  t,
  iceServers = [],
  sessions,
}: VoiceRoomProps) {
  const title = useId()
  const joinHint = useId()
  const getRoomSnapshot = useCallback(() => {
    const snapshot = sessions.getSnapshot()
    if (!snapshot) return undefined
    const { session } = snapshot
    return session.memberId === memberId &&
      session.call.roomId === roomId &&
      session.call.hostNodeId === hostNodeId
      ? snapshot
      : false
  }, [sessions, memberId, roomId, hostNodeId])
  const snapshot = useSyncExternalStore(sessions.subscribe, getRoomSnapshot)
  const session = snapshot ? snapshot.session : undefined
  const call = snapshot ? snapshot.call : undefined
  const joinDisabled = snapshot === false
  const choicePending = useRef(false)
  const [outputId, setOutputId] = useState('')
  const [choosing, setChoosing] = useState(false)
  const [inputFailed, setInputFailed] = useState(false)
  const [outputFailed, setOutputFailed] = useState(false)
  const [error, setError] = useState<CallError | 'errorUnsupported'>()
  const identity = splitMemberId(memberId)
  const supported =
    globalThis.isSecureContext &&
    typeof RTCPeerConnection === 'function' &&
    !!globalThis.crypto?.randomUUID

  async function chooseDevice(kind: MediaDeviceKind, id: string) {
    if (!session || sessions.getActive() !== session || choicePending.current) return
    const { call: current, output: player } = session
    if (kind !== 'audiooutput' && !canSpeak) return
    choicePending.current = true
    setChoosing(true)
    try {
      if (kind === 'audiooutput') {
        const ok = await player.select(id)
        if (sessions.getActive() !== session) return
        setOutputFailed(!ok)
        if (ok) setOutputId(id)
      } else {
        const ok = await current.setInputDevice(kind === 'audioinput' ? 'microphone' : 'camera', id)
        if (sessions.getActive() === session) setInputFailed(!ok)
      }
    } finally {
      if (sessions.getActive() === session) {
        choicePending.current = false
        setChoosing(false)
      }
    }
  }

  function join() {
    if (sessions.getActive() || !identity) return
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
    sessions.start(
      roomId,
      hostNodeId,
      identity,
      canSpeak,
      api,
      iceServers,
      (failure) => {
        setError(failure)
        onCallFailure?.(t(`voice.${failure}`))
      },
      () => setOutputFailed(true),
    )
  }

  const joinGuide = !supported
    ? 'voice.errorUnsupported'
    : joinDisabled
      ? 'voice.joinBlocked'
      : canSpeak
        ? 'voice.listenHelp'
        : 'voice.listenOnly'
  const callError = error ?? call?.error

  return (
    <section
      className={voiceClass('cwim-voice')}
      aria-labelledby={title}
      data-call-active={call ? 'true' : 'false'}
      data-text-open={textOverlay && !textOverlay.hidden ? 'true' : undefined}
      data-cw-voice-root=""
      data-cw-voice-placement={placement}
    >
      {!call && (
        <div className={voiceClass('cwim-voice-emblem')} aria-hidden="true">
          <svg viewBox="0 0 48 48" fill="none">
            <path
              d="M9 25v-3a15 15 0 0 1 30 0v3M9 24H7a3 3 0 0 0-3 3v7a3 3 0 0 0 3 3h6V24H9Zm30 0h2a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3h-6V24h4Z"
              stroke="currentColor"
              strokeWidth="2.4"
              strokeLinejoin="round"
            />
            <path
              d="M19 29v-5m5 9V19m5 11v-8"
              stroke="currentColor"
              strokeWidth="2.4"
              strokeLinecap="round"
            />
          </svg>
        </div>
      )}
      <header className={voiceClass('cwim-voice-header')}>
        <div className={voiceClass('cwim-voice-heading')}>
          <div className={voiceClass('cwim-voice-title')}>
            <h3 id={title}>{t('voice.title')}</h3>
            {call && <CallStatus call={call} t={t} />}
          </div>
          {!call && (
            <p id={joinHint} className={voiceClass('cwim-voice-muted')}>
              {t(joinGuide)}
            </p>
          )}
        </div>
        {!call && supported && !joinDisabled && (
          <ul
            className={voiceClass('cwim-voice-prejoin-media')}
            aria-label={t('voice.preJoinMedia')}
          >
            <li>
              <span>{t('voice.deviceMicrophone')}</span>
              <span>{t('voice.mediaOff')}</span>
            </li>
            <li>
              <span>{t('voice.deviceCamera')}</span>
              <span>{t('voice.mediaOff')}</span>
            </li>
            <li>
              <span>{t('voice.screen')}</span>
              <span>{t('voice.mediaOff')}</span>
            </li>
          </ul>
        )}
        <div className={voiceClass('cwim-voice-actions')}>
          <Button
            size="sm"
            variant={call ? 'danger' : 'primary'}
            disabled={!call && (!identity || !supported || joinDisabled)}
            aria-describedby={call ? undefined : joinHint}
            onClick={session ? () => sessions.leave(session) : join}
          >
            {t(call ? 'voice.leave' : 'voice.join')}
          </Button>
          {textOverlay && (
            <Button
              size="sm"
              onClick={textOverlay.hidden ? textOverlay.openText : textOverlay.closeText}
            >
              {t(textOverlay.hidden ? 'voice.openText' : 'voice.closeText')}
            </Button>
          )}
        </div>
        <details className={voiceClass('cwim-voice-info')}>
          <summary>{t('voice.connectionInfo')}</summary>
          <p>{t('voice.meshHelp', { count: String(MAX_PARTICIPANTS) })}</p>
        </details>
      </header>
      {membershipNotice && <p className={voiceClass('cwim-voice-muted')}>{membershipNotice}</p>}
      {callError && (
        <p className={voiceClass('cwim-voice-error')} role="alert">
          {t(`voice.${callError}`)}
        </p>
      )}
      {call && !call.joining && (
        <>
          {canSpeak && call.canSpeak ? (
            <div className={voiceClass('cwim-voice-controls')}>
              {mediaKinds.map((kind) => (
                <CaptureButton
                  key={kind}
                  kind={kind}
                  {...captureButtonState(call, kind)}
                  t={t}
                  toggle={() => void session?.call.toggle(kind)}
                />
              ))}
            </div>
          ) : (
            <p className={voiceClass('cwim-voice-muted')}>{t('voice.listenOnly')}</p>
          )}
          <VoiceDevices
            canSpeak={canSpeak && call.canSpeak}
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
            <p className={voiceClass('cwim-voice-error')} role="status">
              {t('voice.deviceInputFailed')}
            </p>
          )}
          {outputFailed && (
            <div className={voiceClass('cwim-voice-controls')}>
              <p className={voiceClass('cwim-voice-error')} role="status">
                {t('voice.deviceOutputFailed')}
              </p>
              <Button aria-disabled={choosing} onClick={() => void chooseDevice('audiooutput', '')}>
                {t('voice.deviceResetSpeaker')}
              </Button>
            </div>
          )}
          {!call.peers.length && (
            <p className={voiceClass('cwim-voice-muted')}>{t('voice.empty')}</p>
          )}
          <div className={voiceClass('cwim-voice-stage')}>
            <ParticipantGrid
              label={t('voice.roster')}
              className={voiceClass('cwim-voice-participants')}
            >
              <li className={voiceClass('cwim-voice-tile')}>
                <ParticipantStatus
                  name={t('voice.you')}
                  state={canSpeak && call.canSpeak ? undefined : t('voice.listenOnly')}
                  muted={!call.preview.microphone}
                  camera={!!call.preview.camera}
                  screen={!!call.preview.screen}
                  t={t}
                />
                {call.preview.camera && (
                  <VideoTrack stream={call.preview.camera} label={t('voice.camera')} t={t} />
                )}
                {call.preview.screen && (
                  <VideoTrack stream={call.preview.screen} label={t('voice.screen')} t={t} />
                )}
              </li>
              {session &&
                call.peers.map((peer) => (
                  <PeerTile
                    key={voiceKey(peer.presence)}
                    peer={peer}
                    output={session.output}
                    t={t}
                  />
                ))}
            </ParticipantGrid>
            <VoiceTextOverlay input={textOverlay} label={t('voice.recentText')} />
          </div>
        </>
      )}
    </section>
  )
}

function CallStatus({ call, t }: { call: CallSnapshot; t: Translate }) {
  return (
    <span role="status" className={voiceClass('cwim-voice-state')} data-joined={!call.joining}>
      {t(call.joining ? 'voice.joining' : 'voice.joined')}
    </span>
  )
}

export function VoiceCallBar({
  sessions,
  roomTitle,
  canSpeak,
  openRoom,
  t,
}: {
  sessions: VoiceSessionController
  roomTitle: string
  canSpeak: boolean
  openRoom: () => void
  t: (
    key: `voice.${VoiceLabel}` | 'conversations.activeCall',
    args?: Record<string, string>,
  ) => string
}) {
  const snapshot = useSyncExternalStore(sessions.subscribe, sessions.getSnapshot)
  if (!snapshot) return null
  const { session, call } = snapshot
  return (
    <CallBar
      ariaLabel={t('conversations.activeCall')}
      roomLabel={t('conversations.activeCall')}
      roomTitle={roomTitle}
      onOpenRoom={openRoom}
      className={voiceClass('cwim-voice-call-bar')}
      roomClassName={voiceClass('cwim-voice-call-room')}
      rowClassName={voiceClass('cwim-voice-call-row')}
      controlsClassName={voiceClass('cwim-voice-call-controls')}
      errorClassName={voiceClass('cwim-voice-error')}
      status={<CallStatus call={call} t={t} />}
      meta={
        <span className={voiceClass('cwim-visually-hidden')}>
          {t('voice.participantCount', {
            count: String(call.peers.length + 1),
            limit: String(MAX_PARTICIPANTS),
          })}
        </span>
      }
      controls={
        <>
          {canSpeak &&
            call.canSpeak &&
            mediaKinds.map((kind) => (
              <CaptureButton
                key={kind}
                kind={kind}
                compact
                size="sm"
                t={t}
                {...captureButtonState(call, kind)}
                toggle={() => void session.call.toggle(kind)}
              />
            ))}
          <Button
            variant="danger"
            size="sm"
            className={voiceClass('cwim-voice-call-leave')}
            aria-label={t('voice.leave')}
            onClick={() => sessions.leave(session)}
          >
            <HangUp />
          </Button>
          <span className={voiceClass('cwim-voice-call-signal')} aria-hidden="true">
            <Signal />
          </span>
        </>
      }
      error={call.error ? t(`voice.${call.error}`) : undefined}
    />
  )
}

export function VoiceRoomRoster({
  sessions,
  roomId,
  hostNodeId,
  t,
}: {
  sessions: VoiceSessionController
  roomId: string
  hostNodeId: string
  t: Translate
}) {
  const getRoster = useCallback(() => {
    const snapshot = sessions.getSnapshot()
    if (
      snapshot &&
      !snapshot.call.joining &&
      snapshot.session.call.roomId === roomId &&
      snapshot.session.call.hostNodeId === hostNodeId
    ) {
      return snapshot.call
    }
  }, [sessions, roomId, hostNodeId])
  const call = useSyncExternalStore(sessions.subscribe, getRoster)
  if (!call) return null
  const initial = (name: string) => Array.from(name.trim())[0]?.toUpperCase() ?? '•'
  const roster = [
    {
      key: 'you',
      name: t('voice.you'),
      initial: initial(t('voice.you')),
      muted: !call.preview.microphone,
      state: undefined,
    },
    ...call.peers.map(({ presence, state }) => {
      const name = memberKey(presence.node_id, presence.actor_id)
      return {
        key: voiceKey(presence),
        name,
        initial: initial(name),
        muted: presence.muted,
        state: state === 'connected' ? undefined : t(`voice.${state}`),
      }
    }),
  ]
  return (
    <div
      className={voiceClass('cwim-voice-row-roster')}
      data-cw-voice-roster=""
      aria-label={t('voice.roster')}
    >
      <span className={voiceClass('cwim-voice-row-wave')} aria-hidden="true">
        <Wave />
      </span>
      <ul className={voiceClass('cwim-voice-row-chips')}>
        {roster.map(({ key, name, initial: glyph }) => (
          <li
            key={key}
            className={voiceClass('cwim-voice-row-chip')}
            data-cw-voice-roster-chip=""
            title={name}
            aria-hidden="true"
          >
            {glyph}
          </li>
        ))}
      </ul>
      <span className={voiceClass('cwim-voice-row-state')}>{t('voice.joined')}</span>
      <span className={voiceClass('cwim-voice-row-icons')} aria-hidden="true">
        {roster.some(({ muted }) => muted) ? <MicOff /> : <Mic />}
        <Wave />
      </span>
      <ul className={voiceClass('cwim-visually-hidden')}>
        {roster.map(({ key, name, muted, state }) => (
          <li key={key}>
            {name}
            {state ? ` · ${state}` : ''}
            {` · ${t(muted ? 'voice.muted' : 'voice.microphoneLive')}`}
          </li>
        ))}
      </ul>
    </div>
  )
}

function ParticipantStatus({
  name,
  state,
  muted,
  camera,
  screen,
  t,
}: {
  name: string
  state?: string
  muted: boolean
  camera: boolean
  screen: boolean
  t: Translate
}) {
  return (
    <div className={voiceClass('cwim-voice-participant')}>
      <bdi className={voiceClass('cwim-voice-participant-name')} title={name}>
        {name}
      </bdi>
      <div className={voiceClass('cwim-voice-participant-state')}>
        {state && <span>{state}</span>}
        <span>{t(muted ? 'voice.muted' : 'voice.microphoneLive')}</span>
        {camera && <span>{t('voice.cameraLive')}</span>}
        {screen && <span>{t('voice.screenLive')}</span>}
      </div>
    </div>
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

function captureButtonState(call: CallSnapshot, kind: MediaKind) {
  const enabled = Boolean(call.preview[kind])
  return {
    enabled,
    disabled: call.joining || (!enabled && (Boolean(call.pending) || !captureAvailable(kind))),
    pending: call.pending === kind,
  }
}

function CaptureButton({
  kind,
  size,
  compact,
  enabled,
  disabled,
  pending,
  toggle,
  t,
}: {
  kind: MediaKind
  size?: 'sm' | 'md'
  compact?: boolean
  enabled: boolean
  disabled: boolean
  pending: boolean
  toggle: () => void
  t: Translate
}) {
  const stateText = t(
    pending && !enabled ? 'voice.mediaStarting' : enabled ? 'voice.mediaOn' : 'voice.mediaOff',
  )
  if (compact) {
    const glyph = enabled ? (
      kind === 'microphone' ? (
        <Mic />
      ) : kind === 'camera' ? (
        <Camera />
      ) : (
        <Screen />
      )
    ) : kind === 'microphone' ? (
      <MicOff />
    ) : kind === 'camera' ? (
      <CamOff />
    ) : (
      <Screen />
    )
    return (
      <Button
        className={voiceClass('cwim-voice-toggle cwim-voice-toggle-compact')}
        size={size}
        onClick={() => {
          if (!disabled) toggle()
        }}
        aria-label={t(captureLabels[kind])}
        title={`${t(captureLabels[kind])} · ${stateText}`}
        aria-busy={pending || undefined}
        aria-pressed={enabled}
        aria-disabled={disabled || undefined}
      >
        {glyph}
      </Button>
    )
  }
  return (
    <Button
      className={voiceClass('cwim-voice-toggle')}
      size={size}
      onClick={() => {
        if (!disabled) toggle()
      }}
      aria-label={t(captureLabels[kind])}
      aria-busy={pending || undefined}
      aria-pressed={enabled}
      aria-disabled={disabled || undefined}
    >
      {t(captureLabels[kind])}
      <span className={voiceClass('cwim-voice-toggle-state')} aria-hidden="true">
        {stateText}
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
  output?: VoiceAudioOutputController
  t: Translate
}) {
  const { presence, state, streams } = peer
  return (
    <li className={voiceClass('cwim-voice-tile')}>
      <ParticipantStatus
        name={memberKey(presence.node_id, presence.actor_id)}
        state={t(`voice.${state}`)}
        muted={presence.muted}
        camera={presence.cam_on}
        screen={presence.screen_sharing}
        t={t}
      />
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
  output?: VoiceAudioOutputController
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
