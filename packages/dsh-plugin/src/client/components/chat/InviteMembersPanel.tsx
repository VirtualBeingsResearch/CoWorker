import * as React from 'react'
import type { HumanRoomMember, HumanRoomView, ImCall } from '../../imViews.js'
import { Badge, Button, Field, TextInput } from '../ui.js'
import type { Translate } from './SpaceTagManager.js'

export function InviteMembersPanel(props: {
  room: HumanRoomView
  call: ImCall
  t: Translate
  refresh: () => Promise<void>
}): React.ReactElement {
  const { room, call, t, refresh } = props
  const [actor, setActor] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const invite = async (): Promise<void> => {
    if (!actor.trim() || busy) return
    setBusy(true)
    setError(null)
    try {
      await call('im.roomAction', {
        room_id: room.room_id,
        host_node_id: room.host_node_id,
        action: 'members.invite',
        params: { actor: actor.trim() },
      })
      setActor('')
      await refresh()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }
  const memberName = (member: HumanRoomMember): string => member.actor
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <Field label={t('room.invite.title')}>
        <TextInput
          value={actor}
          placeholder={t('room.invite.actorPlaceholder')}
          onChange={(event) => setActor(event.target.value)}
        />
      </Field>
      <Button small disabled={busy || !actor.trim()} onClick={() => void invite()}>
        {t('room.invite.action')}
      </Button>
      {room.members_visible ? (
        <section aria-label={t('room.memberList')}>
          {room.members.map((member) => (
            <div key={member.member_id} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <span style={{ flex: 1 }}>{memberName(member)}</span>
              <Badge>{t(`room.role.${member.role}`)}</Badge>
              {member.tag_ids.map((id) => {
                const tag = room.tags.find((candidate) => candidate.tag_id === id)
                return tag ? <Badge key={id}>{tag.name}</Badge> : null
              })}
            </div>
          ))}
        </section>
      ) : null}
      {error ? <div role="alert">{error}</div> : null}
    </div>
  )
}
