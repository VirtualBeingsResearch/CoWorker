import { useEffect, useRef, useState } from 'react'
import { getProfile } from '../api/client'
import type { ProfileInfo } from '../api/types'
import { useAdminI18n } from '../i18n/admin'

const POLL_INTERVAL = 30_000

export function useProfile(communicationToken = '', communicationTokenRequired = false) {
  const { t } = useAdminI18n()
  const tRef = useRef(t)
  useEffect(() => {
    tRef.current = t
  }, [t])
  const [data, setData] = useState<ProfileInfo>({})
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout>

    if (communicationTokenRequired && !communicationToken) {
      setError(tRef.current('status.enter_a_communication_token_to_view_the'))
      return () => {
        active = false
        clearTimeout(timer)
      }
    }

    const tick = async () => {
      try {
        const next = await getProfile(communicationToken)
        if (!active) return
        setData(next)
        setError(null)
      } catch (e) {
        if (!active) return
        setError(e instanceof Error ? e.message : tRef.current('status.profile_api_error'))
      } finally {
        if (active) timer = setTimeout(tick, POLL_INTERVAL)
      }
    }
    tick()

    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [communicationToken, communicationTokenRequired])

  return { data, error }
}
