import { useEffect, useState } from 'react'
import type { VoiceIceServer } from '../wire.js'
import type { ImApi } from './api.js'
import type { Translate } from './index.js'
import { Feedback } from '@coworker/ui/patterns'
import { VoiceRoom, type VoiceRoomProps } from '@coworker/ui/voice'

export function ConnectedVoiceRoom({
  api,
  t,
  ...props
}: Omit<VoiceRoomProps, 'iceServers' | 't'> & {
  connection: ImApi
  t: Translate
}) {
  const { connection, ...voiceProps } = props
  const [servers, setServers] = useState<VoiceIceServer[]>()
  const [error, setError] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    void connection
      .invoke<VoiceIceServer[]>('voice.iceServers', {}, controller.signal)
      .then((values) => {
        if (!controller.signal.aborted) setServers(values)
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setError(true)
          setServers([])
        }
      })
    return () => controller.abort()
  }, [connection])
  return (
    <>
      {error && <Feedback text={t('voice.networkError')} />}
      {servers ? (
        <VoiceRoom {...voiceProps} api={api} t={t} iceServers={servers} />
      ) : (
        <Feedback text={t('loading')} />
      )}
    </>
  )
}
