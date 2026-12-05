import * as React from 'react'
import {
  IconCopyOutlineRegular,
  IconRightUpOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { CoworkerStore } from '../../store.js'
import type { CoworkerUiState, RoomView } from '../../types.js'
import { Badge, Button, colors, copyText } from '../ui.js'
import type { Translate } from './shared.js'

/**
 * Read-only redirect shown above a migrated room's transcript.
 *
 * When the new host is another connected CoWorker, one click jumps straight to
 * its copy of the room. Otherwise the banner exposes the node id and endpoints
 * so the human can add that host in Settings.
 */
export function TombstoneBanner(props: {
  t: Translate
  state: CoworkerUiState
  actions: CoworkerStore
  room: RoomView
}): React.ReactElement | null {
  const { t, state, actions, room } = props
  const tombstone = room.migrated_to
  const [copied, setCopied] = React.useState<'node' | 'endpoint' | null>(null)
  const [jumpFailed, setJumpFailed] = React.useState(false)
  React.useEffect(() => {
    setCopied(null)
    setJumpFailed(false)
  }, [room.id, tombstone?.new_host_node_id, tombstone?.new_room_id])
  if (!tombstone) return null
  const targetNodeId = tombstone.new_host_node_id
  const target = state.coworkers.find(
    (coworker) =>
      coworker.online &&
      (coworker.nodeId === targetNodeId ||
        state.peersByCoworker[coworker.id]?.nodeId === targetNodeId),
  )
  const hostLabel = tombstone.new_host_name || targetNodeId
  const endpoints = tombstone.new_host_endpoints ?? []
  const firstEndpoint = endpoints[0] ?? ''

  const copy = (value: string, key: 'node' | 'endpoint'): void => {
    if (!value) return
    void copyText(value).then((ok) => {
      if (ok) setCopied(key)
    })
  }

  return (
    <div className="cw-migration-banner" role="status">
      <div className="cw-migration-banner-row">
        <Badge tone="warning">{t('room.migratedBadge')}</Badge>
        <strong style={{ fontSize: 12 }}>{t('migration.tombstone.title')}</strong>
        <span style={{ flex: 1 }} />
        {target ? (
          <Button
            small
            primary
            icon={<IconRightUpOutlineRegular size={14} />}
            onClick={() => {
              setJumpFailed(false)
              void actions
                .jumpToMigratedRoom(tombstone)
                .then((opened) => setJumpFailed(!opened))
                .catch(() => setJumpFailed(true))
            }}
          >
            {t('migration.tombstone.open')}
          </Button>
        ) : null}
      </div>
      <div className="cw-migration-banner-text">
        {t('migration.tombstone.description', {
          host: hostLabel,
          room: tombstone.new_room_id,
        })}
      </div>
      <div className="cw-migration-banner-text">
        {t('migration.tombstone.endpoints')}:{' '}
        {endpoints.length > 0 ? endpoints.join(', ') : t('migration.tombstone.noEndpoint')}
      </div>
      {target ? null : (
        <div className="cw-migration-banner-text">
          {t('migration.tombstone.notConnected')}
        </div>
      )}
      {jumpFailed && target ? (
        <div className="cw-migration-banner-text">{t('migration.tombstone.jumpFailed')}</div>
      ) : null}
      {target ? null : (
        <div className="cw-migration-banner-row">
          <Button
            small
            variant="ghost"
            icon={<IconCopyOutlineRegular size={14} />}
            onClick={() => copy(targetNodeId, 'node')}
          >
            {copied === 'node'
              ? t('migration.tombstone.copied')
              : t('migration.tombstone.copyNodeId')}
          </Button>
          {firstEndpoint ? (
            <Button
              small
              variant="ghost"
              icon={<IconCopyOutlineRegular size={14} />}
              onClick={() => copy(firstEndpoint, 'endpoint')}
            >
              {copied === 'endpoint'
                ? t('migration.tombstone.copied')
                : t('migration.tombstone.copyEndpoint')}
            </Button>
          ) : null}
          <span style={{ fontSize: 10, color: colors.labelTertiary }}>
            {t('migration.tombstone.addHostHint')}
          </span>
        </div>
      )}
    </div>
  )
}
