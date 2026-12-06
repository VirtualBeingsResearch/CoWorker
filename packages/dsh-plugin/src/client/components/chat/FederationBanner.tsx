import * as React from 'react'
import type { RoomPanelProps } from './roomPanels.js'

export function FederationBanner({ room, t }: RoomPanelProps): React.ReactElement | null {
  const ownerNode = room.owner_member_id.split('@').at(-1)
  const deadline = typeof room['eviction_at'] === 'number' ? room['eviction_at'] : null
  const [now, setNow] = React.useState(Date.now)
  React.useEffect(() => {
    if (!deadline) return
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [deadline])
  const via = room['connected_mode'] === 'via_old_host' || room['relay_via_old_host'] === true
  if (ownerNode === room.host_node_id && !via && !deadline && room.reachable) return null
  return (
    <section className="cw-federation-banner" role="status">
      {ownerNode !== room.host_node_id && (
        <div>{t('stage.ownerHost', { owner: room.owner_member_id, host: room.host_node_id })}</div>
      )}
      {via && <div>{t('stage.relayViaHost')}</div>}
      {!room.reachable && <div>{t('stage.unreachable')}</div>}
      {deadline && room.role === 'owner' && (
        <strong>
          {t('stage.eviction', { days: Math.max(0, Math.ceil((deadline - now) / 86_400_000)) })}
        </strong>
      )}
    </section>
  )
}
