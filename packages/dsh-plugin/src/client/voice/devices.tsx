import { useEffect, useLayoutEffect, useRef, useState } from 'react'

export type VoiceDeviceLabel =
  | 'devices'
  | 'deviceMicrophone'
  | 'deviceCamera'
  | 'deviceSpeaker'
  | 'deviceDefault'
  | 'deviceUnnamed'
  | 'deviceUnavailable'
  | 'deviceListFailed'
  | 'deviceLoading'
  | 'deviceChanging'
  | 'devicePermissionHelp'
  | 'deviceOutputFailed'
  | 'deviceResetSpeaker'
  | 'deviceOutputUnsupported'
  | 'deviceInputFailed'

export type VoiceDeviceSelections = Partial<
  Record<'audioinput' | 'videoinput' | 'audiooutput', string>
>

export function VoiceDevices({
  canSpeak,
  microphoneOn,
  cameraOn,
  selected,
  disabled,
  changing,
  choose,
  t,
}: {
  canSpeak: boolean
  microphoneOn: boolean
  cameraOn: boolean
  selected: VoiceDeviceSelections
  disabled: boolean
  changing: boolean
  choose: (kind: MediaDeviceKind, id: string) => void
  t: (key: `voice.${VoiceDeviceLabel}`, args?: Record<string, string>) => string
}) {
  const [open, setOpen] = useState(false)
  const [devices, setDevices] = useState<MediaDeviceInfo[]>()
  const [failed, setFailed] = useState(false)
  const restoreFocus = useRef<HTMLSelectElement | null>(null)
  const outputSupported = typeof HTMLMediaElement.prototype.setSinkId === 'function'
  const media = navigator.mediaDevices
  useEffect(() => {
    if (!open || typeof media?.enumerateDevices !== 'function') return
    let current = true
    let query = 0
    async function read() {
      const revision = ++query
      try {
        const rows = await media.enumerateDevices()
        if (current && query === revision) {
          setDevices(rows)
          setFailed(false)
        }
      } catch {
        if (current && query === revision) setFailed(true)
      }
    }
    void read()
    media.addEventListener('devicechange', read)
    return () => {
      current = false
      media.removeEventListener('devicechange', read)
    }
  }, [open, media, microphoneOn, cameraOn, selected.audioinput, selected.videoinput])

  useLayoutEffect(() => {
    if (!open) {
      restoreFocus.current = null
      return
    }
    if (disabled) return
    const control = restoreFocus.current
    restoreFocus.current = null
    if (control?.isConnected && control.ownerDocument.activeElement === control.ownerDocument.body)
      control.focus()
  }, [disabled, open])

  if (typeof media?.enumerateDevices !== 'function') return null
  const loading = devices === undefined && !failed
  const kinds: MediaDeviceKind[] = canSpeak
    ? ['audioinput', 'videoinput', 'audiooutput']
    : ['audiooutput']
  const available = (devices ?? []).filter(({ deviceId }) => deviceId && deviceId !== 'default')
  const hasSpeakerOptions = available.some(({ kind }) => kind === 'audiooutput')
  return (
    <details className="cwim-voice-devices" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{t('voice.devices')}</summary>
      <div className="cwim-voice-device-body">
        <div className="cwim-voice-device-fields" aria-busy={loading || disabled}>
          {kinds.map((kind) => {
            if (kind === 'audiooutput' && !outputSupported) return null
            const value = selected[kind] ?? ''
            const options = available.filter((device) => device.kind === kind)
            return (
              <label key={kind}>
                <span>{t(deviceLabels[kind])}</span>
                <select
                  value={value}
                  disabled={loading || disabled}
                  onChange={(event) => {
                    if (loading || disabled) return
                    const control = event.currentTarget
                    restoreFocus.current =
                      control.ownerDocument.activeElement === control ? control : null
                    choose(kind, control.value)
                  }}
                >
                  <option value="">{t('voice.deviceDefault')}</option>
                  {value && !options.some((device) => device.deviceId === value) && (
                    <option value={value} disabled>
                      {t('voice.deviceUnavailable')}
                    </option>
                  )}
                  {options.map((device, index) => (
                    <option key={device.deviceId} value={device.deviceId}>
                      {device.label || t('voice.deviceUnnamed', { number: String(index + 1) })}
                    </option>
                  ))}
                </select>
              </label>
            )
          })}
        </div>
        <p className="cwim-voice-device-status cwim-voice-muted" role="status">
          {changing ? t('voice.deviceChanging') : loading ? t('voice.deviceLoading') : undefined}
        </p>
        {failed && <p role="status">{t('voice.deviceListFailed')}</p>}
        {canSpeak && <p className="cwim-voice-muted">{t('voice.devicePermissionHelp')}</p>}
        {(!outputSupported || (devices && !hasSpeakerOptions)) && (
          <p className="cwim-voice-muted">{t('voice.deviceOutputUnsupported')}</p>
        )}
      </div>
    </details>
  )
}

const deviceLabels = {
  audioinput: 'voice.deviceMicrophone',
  videoinput: 'voice.deviceCamera',
  audiooutput: 'voice.deviceSpeaker',
} as const
