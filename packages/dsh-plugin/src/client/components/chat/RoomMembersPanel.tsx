import * as React from 'react'
import type { HumanRoomMember } from '../../imViews.js'
import { Badge, Button, CheckboxControl, Select } from '../ui.js'
import type { RoomPanelProps } from './roomPanels.js'

/** Never invent a full roster: the protocol projection/visibility controls what can be listed. */
export function RoomMembersPanel({ room, t, call, refresh }: RoomPanelProps): React.ReactElement {
  const [profile, setProfile] = React.useState<string | null>(null)
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const person = room.members.find((member) => member.member_id === profile)
  const canList = room.role !== 'member' || room.members_visible
  if (!canList)
    return (
      <p>
        {t('room.membersHidden')} · {room.member_count}
      </p>
    )
  const badges = (member: HumanRoomMember) =>
    member.tag_ids.flatMap((id) => {
      const tag = room.tags.find((item) => item.tag_id === id)
      return tag ? [<Badge key={tag.tag_id}>{tag.name}</Badge>] : []
    })
  const update = async (endpoint: string, extra: Record<string, unknown>) => {
    if (!person || busy) return
    setBusy(true)
    setError('')
    try {
      await call(endpoint, {
        room_id: room.room_id,
        host_node_id: room.host_node_id,
        member_id: person.member_id,
        ...extra,
      })
      await refresh()
    } catch (failure) {
      setError(String(failure))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section aria-label={t('room.memberList')}>
      {room.members.map((member) => (
        <div key={member.member_id}>
          <Button small variant="ghost" onClick={() => setProfile(member.member_id)}>
            {member.actor}
          </Button>
          <span>{t(`room.role.${member.role}`)}</span> {badges(member)}
        </div>
      ))}
      {person ? (
        <section className="cw-card" aria-label={t('room.memberProfile')}>
          <strong>{person.actor}</strong>
          <p>{person.member_id}</p>
          <p>{person.node_id}</p>
          {badges(person)}
          {room.kind === 'space' && room.role !== 'member'
            ? room.tags.map((tag) => (
                <CheckboxControl
                  key={tag.tag_id}
                  label={tag.name}
                  disabled={busy}
                  checked={person.tag_ids.includes(tag.tag_id)}
                  onChange={(on) =>
                    void update('im.setMemberTags', {
                      tag_ids: on
                        ? [...new Set([...person.tag_ids, tag.tag_id])]
                        : person.tag_ids.filter((id) => id !== tag.tag_id),
                    })
                  }
                />
              ))
            : null}
          {room.role === 'owner' && person.role !== 'owner' ? (
            <Select
              ariaLabel={t('room.memberActions')}
              disabled={busy}
              value={person.role}
              options={['member', 'admin'].map((value) => ({
                value,
                label: t(`room.role.${value}`),
              }))}
              onChange={(role) => void update('im.setMemberRole', { role })}
            />
          ) : null}
          <Button small onClick={() => setProfile(null)}>
            {t('common.close')}
          </Button>
        </section>
      ) : null}
      {error ? <div role="alert">{error}</div> : null}
    </section>
  )
}
