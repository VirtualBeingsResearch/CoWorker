import { Select } from '../primitives/index.js'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import deviceCss from './MediaDevicePicker.module.css'

export type MediaDeviceSelection = Partial<
  Record<'audioinput' | 'videoinput' | 'audiooutput', string>
>

export type MediaDevicePickerLabels = {
  title: string
  microphone: string
  camera: string
  speaker: string
  defaultDevice: string
  unnamedDevice: (index: number) => string
  unavailable: string
  listFailed: string
  loading: string
  changing: string
  permissionHelp: string
  outputUnsupported: string
}

export function MediaDevicePicker({
  canSpeak,
  microphoneOn,
  cameraOn,
  selected,
  disabled,
  changing,
  choose,
  labels,
}: {
  canSpeak: boolean
  microphoneOn?: boolean
  cameraOn?: boolean
  selected: MediaDeviceSelection
  disabled: boolean
  changing: boolean
  choose: (kind: MediaDeviceKind, id: string) => void
  labels: MediaDevicePickerLabels
}) {
  const [open, setOpen] = useState(false)
  const [devices, setDevices] = useState<MediaDeviceInfo[]>()
  const [failed, setFailed] = useState(false)
  const restoreFocus = useRef<HTMLInputElement | null>(null)
  const controls = useRef(new Map<MediaDeviceKind, HTMLInputElement>())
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
  const kindLabels = {
    audioinput: labels.microphone,
    videoinput: labels.camera,
    audiooutput: labels.speaker,
  } as const
  return (
    <details className={deviceCss.devices} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{labels.title}</summary>
      <div className={deviceCss.body}>
        <div className={deviceCss.fields} aria-busy={loading || disabled}>
          {kinds.map((kind) => {
            if (kind === 'audiooutput' && !outputSupported) return null
            const value = selected[kind] ?? ''
            const options = available.filter((device) => device.kind === kind)
            return (
              <label key={kind}>
                <span>{kindLabels[kind]}</span>
                <Select
                  value={value}
                  disabled={loading || disabled}
                  triggerRef={(control) => {
                    if (control) controls.current.set(kind, control)
                    else controls.current.delete(kind)
                  }}
                  onChange={(id) => {
                    if (loading || disabled) return
                    const control = controls.current.get(kind)
                    restoreFocus.current =
                      control && control.ownerDocument.activeElement === control ? control : null
                    choose(kind, id)
                  }}
                  options={[
                    { value: '', label: labels.defaultDevice },
                    ...(value && !options.some((device) => device.deviceId === value)
                      ? [{ value, label: labels.unavailable, disabled: true }]
                      : []),
                    ...options.map((device, index) => ({
                      value: device.deviceId,
                      label: device.label || labels.unnamedDevice(index + 1),
                    })),
                  ]}
                />
              </label>
            )
          })}
        </div>
        <p className={`${deviceCss.status} ${deviceCss.muted}`} role="status">
          {changing ? labels.changing : loading ? labels.loading : undefined}
        </p>
        {failed && <p role="status">{labels.listFailed}</p>}
        {canSpeak && <p className={deviceCss.muted}>{labels.permissionHelp}</p>}
        {(!outputSupported || (devices && !hasSpeakerOptions)) && (
          <p className={deviceCss.muted}>{labels.outputUnsupported}</p>
        )}
      </div>
    </details>
  )
}
