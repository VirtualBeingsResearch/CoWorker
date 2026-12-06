import * as React from 'react'
import type { HumanRoomView, ImCall } from '../../imViews.js'
import { Badge, Button, CheckboxControl, Field, Select, TextInput } from '../ui.js'
import { SpaceTagManager } from './SpaceTagManager.js'
import type { Translate } from './SpaceTagManager.js'

export function SpaceOverview(props: {
  room: HumanRoomView
  call: ImCall
  t: Translate
  refresh: () => Promise<void>
  onOpenRoom?: (roomId: string) => void
}): React.ReactElement {
  const { room, call, t, refresh, onOpenRoom } = props
  const [tagIds, setTagIds] = React.useState<string[]>([])
  const [name, setName] = React.useState('')
  const [kind, setKind] = React.useState<'group' | 'channel'>('group')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const manage = async (endpoint: string, payload: Record<string, unknown>): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await call(endpoint, { room_id: room.room_id, host_node_id: room.host_node_id, ...payload })
      await refresh()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <strong>{room.name}</strong>
      <div>{room.description}</div>
      <Field label={t('room.spaceRooms')}>
        {room.visible_rooms.map((child) => (
          <div
            key={`${child.host_node_id}:${child.room_id}`}
            style={{ display: 'flex', gap: 6, alignItems: 'center' }}
          >
            <Button small variant="ghost" onClick={() => onOpenRoom?.(child.room_id)}>
              {child.name}
            </Button>
            {child.access_tags.map((id) => {
              const tag = room.tags.find((candidate) => candidate.tag_id === id)
              return tag ? <Badge key={id}>{tag.name}</Badge> : null
            })}
          </div>
        ))}
      </Field>
      {room.role === 'owner' ? (
        <>
          <SpaceTagManager room={room} call={call} t={t} refresh={refresh} />
          <Field label={t('room.spaceAddRoom')}>
            <TextInput value={name} onChange={(event) => setName(event.target.value)} />
            <Select
              value={kind}
              ariaLabel={t('room.type')}
              options={[
                { value: 'group', label: t('room.kind.group') },
                { value: 'channel', label: t('room.kind.channel') },
              ]}
              onChange={(value) => setKind(value as 'group' | 'channel')}
            />
            {room.tags.map((tag) => (
              <CheckboxControl
                key={tag.tag_id}
                checked={tagIds.includes(tag.tag_id)}
                label={tag.name}
                onChange={(checked) =>
                  setTagIds((ids) =>
                    checked
                      ? [...new Set([...ids, tag.tag_id])]
                      : ids.filter((id) => id !== tag.tag_id),
                  )
                }
              />
            ))}
            <Button
              small
              disabled={busy || !name.trim()}
              onClick={() =>
                void manage('im.space.room.create', {
                  space_id: room.room_id,
                  host_node_id: room.host_node_id,
                  kind,
                  name: name.trim(),
                  access_tags: tagIds,
                }).then(() => {
                  setName('')
                  setTagIds([])
                })
              }
            >
              {t('room.spaceCreateRoom')}
            </Button>
          </Field>
        </>
      ) : null}
      {error ? <div role="alert">{error}</div> : null}
    </div>
  )
}
