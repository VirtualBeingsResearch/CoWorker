import { MediaDevicePicker, type MediaDeviceSelection } from '../patterns/index.js'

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

export type VoiceDeviceSelections = MediaDeviceSelection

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
  return (
    <MediaDevicePicker
      canSpeak={canSpeak}
      microphoneOn={microphoneOn}
      cameraOn={cameraOn}
      selected={selected}
      disabled={disabled}
      changing={changing}
      choose={choose}
      labels={{
        title: t('voice.devices'),
        microphone: t('voice.deviceMicrophone'),
        camera: t('voice.deviceCamera'),
        speaker: t('voice.deviceSpeaker'),
        defaultDevice: t('voice.deviceDefault'),
        unnamedDevice: (index) => t('voice.deviceUnnamed', { number: String(index) }),
        unavailable: t('voice.deviceUnavailable'),
        listFailed: t('voice.deviceListFailed'),
        loading: t('voice.deviceLoading'),
        changing: t('voice.deviceChanging'),
        permissionHelp: t('voice.devicePermissionHelp'),
        outputUnsupported: t('voice.deviceOutputUnsupported'),
      }}
    />
  )
}
