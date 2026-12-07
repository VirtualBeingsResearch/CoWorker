import { useEffect, useState } from 'react'
import { Migration } from './settings.js'
import type { FormatDate, RoomAction, RoomPeer, RoomTranslate } from './types.js'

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
  const [now, setNow] = useState(Date.now)
  const remaining = deadline - now
  useEffect(() => {
    if (deadline <= Date.now()) return
    const update = () => setNow(Date.now())
    const timer = setInterval(update, 30_000)
    const end = setTimeout(update, deadline - Date.now())
    document.addEventListener('visibilitychange', update)
    return () => {
      clearInterval(timer)
      clearTimeout(end)
      document.removeEventListener('visibilitychange', update)
    }
  }, [deadline])
  const minutes = Math.ceil(remaining / 60_000)
  const hosts = localHost ? peers.filter((peer) => peer.canHost) : []
  return (
    <aside className="cwr-card cwr-stack cwr-eviction" aria-label={t('rooms.eviction.title')}>
      <strong>{t('rooms.eviction.title')}</strong>
      <p>
        {t(remaining > 0 ? 'rooms.eviction.ends' : 'rooms.eviction.passed', {
          date: format(deadline),
        })}
      </p>
      {remaining > 0 && (
        <p className="cwim-muted">
          {t('rooms.eviction.remaining', {
            days: Math.floor(minutes / 1440),
            hours: Math.floor((minutes % 1440) / 60),
            minutes: minutes % 60,
          })}
        </p>
      )}
      {remaining > 0 &&
        (hosts.length ? (
          <Migration {...{ peers: hosts, t, action }} />
        ) : (
          <p>{t(localHost ? 'rooms.eviction.noHost' : 'rooms.eviction.remote')}</p>
        ))}
    </aside>
  )
}
