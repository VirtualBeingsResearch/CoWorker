import { roomClass } from './classes.js'
import { NoticeBanner } from '../../patterns/index.js'
import { useEffect, useState } from 'react'
import type { FormatDate, RoomTranslate } from './types.js'

export function useRetirementCountdown(deadline?: number) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (deadline === undefined) return
    const update = () => setNow(Date.now())
    const end = setTimeout(update, Math.min(Math.max(0, deadline - Date.now()), 2_147_483_647))
    const timer = deadline > Date.now() ? setInterval(update, 30_000) : undefined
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
  countdown,
  t,
}: {
  deadline: number
  format: FormatDate
  countdown: ReturnType<typeof useRetirementCountdown>
  t: RoomTranslate
}) {
  return (
    <NoticeBanner
      as="aside"
      tone="warning"
      title={t('rooms.eviction.title')}
      aria-label={t('rooms.eviction.title')}
    >
      <p>
        {t(countdown ? 'rooms.eviction.ends' : 'rooms.eviction.passed', {
          date: format(deadline),
        })}
      </p>
      {countdown && (
        <p className={roomClass('cwim-muted')}>{t('rooms.eviction.remaining', countdown)}</p>
      )}
    </NoticeBanner>
  )
}
