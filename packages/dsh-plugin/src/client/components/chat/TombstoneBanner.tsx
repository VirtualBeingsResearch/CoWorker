import * as React from 'react'
import { Button } from '../ui.js'
import { object } from './receipts.js'
import type { RoomStageProps } from './RoomStage.js'

export function TombstoneBanner({
  room,
  t,
  onOpenRoom,
}: RoomStageProps): React.ReactElement | null {
  const notice = object(room['migration'] ?? room['migrated_to'])
  const node = notice['new_host_node_id'] ?? object(notice['new_host'])['node_id']
  const id = notice['new_room_id']
  if (typeof node !== 'string' || typeof id !== 'string') return null
  return (
    <section className="cw-migration-banner" role="status">
      <strong>{t('migration.tombstone.title')}</strong>
      <p>{t('migration.tombstone.description', { host: node, room: id })}</p>
      {onOpenRoom && (
        <Button onClick={() => onOpenRoom(id, node)}>{t('migration.tombstone.open')}</Button>
      )}
    </section>
  )
}
