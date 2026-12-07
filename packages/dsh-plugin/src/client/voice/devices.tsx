import { useEffect, useState } from 'react'

export type VoiceDeviceLabel =
  | 'devices'
  | 'deviceMicrophone'
  | 'deviceCamera'
  | 'deviceSpeaker'
  | 'deviceDefault'
  | 'deviceUnnamed'
  | 'deviceUnavailable'
  | 'deviceListFailed'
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
  choose,
  t,
}: {
  canSpeak: boolean
  microphoneOn: boolean
  cameraOn: boolean
  selected: VoiceDeviceSelections
  disabled: boolean
  choose: (kind: MediaDeviceKind, id: string) => void
  t: (key: `voice.${VoiceDeviceLabel}`, args?: Record<string, string>) => string
}) {
  const [open, setOpen] = useState(false)
  const [devices, setDevices] = useState<MediaDeviceInfo[]>()
  const [failed, setFailed] = useState(false)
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

  if (typeof media?.enumerateDevices !== 'function') return null
  const kinds: MediaDeviceKind[] = canSpeak
    ? ['audioinput', 'videoinput', 'audiooutput']
    : ['audiooutput']
  const available = (devices ?? []).filter(({ deviceId }) => deviceId && deviceId !== 'default')
  const hasSpeakerOptions = available.some(({ kind }) => kind === 'audiooutput')
  return (
    <details className="cwim-voice-devices" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{t('voice.devices')}</summary>
      <div className="cwim-voice-device-fields" aria-busy={disabled}>
        {kinds.map((kind) => {
          if (kind === 'audiooutput' && !outputSupported) return null
          const value = selected[kind] ?? ''
          const options = available.filter((device) => device.kind === kind)
          return (
            <label key={kind}>
              <span>{t(deviceLabels[kind])}</span>
              <select
                value={value}
                aria-disabled={disabled}
                onChange={(event) => {
                  if (!disabled) choose(kind, event.currentTarget.value)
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
      {failed && <p role="status">{t('voice.deviceListFailed')}</p>}
      {canSpeak && <p className="cwim-voice-muted">{t('voice.devicePermissionHelp')}</p>}
      {(!outputSupported || (devices && !hasSpeakerOptions)) && (
        <p className="cwim-voice-muted">{t('voice.deviceOutputUnsupported')}</p>
      )}
    </details>
  )
}

const deviceLabels = {
  audioinput: 'voice.deviceMicrophone',
  videoinput: 'voice.deviceCamera',
  audiooutput: 'voice.deviceSpeaker',
} as const
