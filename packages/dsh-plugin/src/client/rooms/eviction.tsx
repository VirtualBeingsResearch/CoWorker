import { useEffect, useState } from 'react'
import { Migration } from './settings.js'
import type { FormatDate, RoomAction, RoomPeer, RoomTranslate } from './types.js'

export function useRetirementCountdown(deadline?: number) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (deadline === undefined || deadline <= Date.now()) return
    const update = () => setNow(Date.now())
    const timer = setInterval(update, 30_000)
    const end = setTimeout(update, Math.min(deadline - Date.now(), 2_147_483_647))
    document.addEventListener('visibilitychange', update)
    return () => {
      clearInterval(timer)
      clearTimeout(end)
      document.removeEventListener('visibilitychange', update)
    }
  }, [deadline])
  const minutes = Math.ceil(((deadline ?? now) - now) / 60_000)
  return minutes > 0
    ? {
        days: Math.floor(minutes / 1440),
        hours: Math.floor((minutes % 1440) / 60),
        minutes: minutes % 60,
      }
    : undefined
}

export function EvictionNotice({
  deadline,
  format,
  localHost,
  peers,
  action,
  t,
}: {
  deadline: number
  format: FormatDate
  localHost: boolean
  peers: readonly RoomPeer[]
  action: RoomAction
  t: RoomTranslate
}) {
  const countdown = useRetirementCountdown(deadline)
  const hosts = localHost ? peers.filter((peer) => peer.canHost) : []
  return (
    <aside className="cwr-card cwr-stack cwr-eviction" aria-label={t('rooms.eviction.title')}>
      <strong>{t('rooms.eviction.title')}</strong>
      <p>
        {t(countdown ? 'rooms.eviction.ends' : 'rooms.eviction.passed', {
          date: format(deadline),
        })}
      </p>
      {countdown && <p className="cwim-muted">{t('rooms.eviction.remaining', countdown)}</p>}
      {countdown &&
        (hosts.length ? (
          <Migration {...{ peers: hosts, t, action }} />
        ) : (
          <p>{t(localHost ? 'rooms.eviction.noHost' : 'rooms.eviction.remote')}</p>
        ))}
    </aside>
  )
}
