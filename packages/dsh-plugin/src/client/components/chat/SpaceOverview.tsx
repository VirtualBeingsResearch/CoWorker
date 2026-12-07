import * as React from 'react'
import type { HumanRoomView, ImCall } from '../../imViews.js'
import { Badge, Button, CheckboxControl, ErrorBanner, Field, Select, TextInput } from '../ui.js'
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
  const [previewTag, setPreviewTag] = React.useState('')
  /** Which rooms a member holding only the previewed tag would see. */
  const tagVisible = (child: { access_tags: string[]; tag_match_mode: 'any' | 'all' }): boolean => {
    if (!previewTag || child.access_tags.length === 0) return true
    return child.tag_match_mode === 'all'
      ? child.access_tags.every((id) => id === previewTag)
      : child.access_tags.includes(previewTag)
  }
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
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, maxWidth: 640 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <strong style={{ fontSize: 15, lineHeight: '22px' }}>{room.name}</strong>
        {room.description ? (
          <div
            style={{ fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)' }}
          >
            {room.description}
          </div>
        ) : null}
      </div>
      <section style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div className="cw-guide-section-head">
          <div className="cw-sidebar-heading">{t('room.spaceRooms')}</div>
          {room.role !== 'member' && room.visible_rooms.length > 0 ? (
            <Select
              size="sm"
              value={previewTag}
              ariaLabel={t('room.tagPreview')}
              options={[
                { value: '', label: t('room.tagPreviewAll') },
                ...room.tags.map((tag) => ({ value: tag.tag_id, label: tag.name })),
              ]}
              onChange={setPreviewTag}
            />
          ) : null}
        </div>
        {room.visible_rooms.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary)' }}>
            {t('chat.empty')}
          </div>
        ) : (
          room.visible_rooms.map((child) => (
            <div
              key={`${child.host_node_id}:${child.room_id}`}
              style={{
                display: 'flex',
                gap: 6,
                alignItems: 'center',
                opacity: tagVisible(child) ? undefined : 0.4,
              }}
            >
              <Button small variant="ghost" onClick={() => onOpenRoom?.(child.room_id)}>
                {child.name}
              </Button>
              {child.access_tags.map((id) => {
                const tag = room.tags.find((candidate) => candidate.tag_id === id)
                return tag ? <Badge key={id}>{tag.name}</Badge> : null
              })}
            </div>
          ))
        )}
      </section>
      {room.role === 'owner' ? (
        <>
          <SpaceTagManager room={room} call={call} t={t} refresh={refresh} />
          <section
            className="cw-card"
            style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
          >
            <div className="cw-sidebar-heading">{t('room.spaceAddRoom')}</div>
            <Field label={t('room.name')}>
              <TextInput value={name} onChange={(event) => setName(event.target.value)} />
            </Field>
            <Field label={t('room.type')}>
              <Select
                value={kind}
                ariaLabel={t('room.type')}
                options={[
                  { value: 'group', label: t('room.kind.group') },
                  { value: 'channel', label: t('room.kind.channel') },
                ]}
                onChange={(value) => setKind(value as 'group' | 'channel')}
              />
            </Field>
            {room.tags.length > 0 ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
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
              </div>
            ) : null}
            {error ? <ErrorBanner message={error} /> : null}
            <div className="cw-modal-footer">
              <Button
                small
                primary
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
            </div>
          </section>
        </>
      ) : null}
    </div>
  )
}
