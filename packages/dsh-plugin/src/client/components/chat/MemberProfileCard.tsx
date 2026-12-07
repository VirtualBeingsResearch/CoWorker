import * as React from 'react'
import type { HumanRoomMember, HumanRoomView } from '../../imViews.js'
import { Badge, Button, Modal, ShieldCheckIcon } from '../ui.js'
import type { Translate } from './shared.js'

/**
 * Member profile card: identity, role and Tag pills (never shown in the chat
 * stream itself), plus the E2EE member-DM entry when the room allows it.
 * Speakers outside the visible roster project a reduced card from the message.
 */
export function MemberProfileCard(props: {
  room: HumanRoomView
  speaker: { actor: string; node_id: string } | null
  t: Translate
  onClose: () => void
  onDm?: (nodeId: string) => void
}): React.ReactElement | null {
  const { room, speaker, t, onClose, onDm } = props
  const member: HumanRoomMember | null = React.useMemo(() => {
    if (!speaker) return null
    const memberId = `${speaker.actor}@${speaker.node_id}`
    return (
      room.members.find((entry) => entry.member_id === memberId) ?? {
        member_id: memberId,
        actor: speaker.actor,
        node_id: speaker.node_id,
        role: 'member' as const,
        tag_ids: [],
        history_visible_from_seq: 0,
        last_read_seq: 0,
      }
    )
  }, [room.members, speaker])
  if (!member) return null
  const mine = member.node_id === room.self_node_id && member.actor === room.actor
  const tags = member.tag_ids.flatMap((id) => {
    const tag = room.tags.find((candidate) => candidate.tag_id === id)
    return tag ? [<Badge key={tag.tag_id}>{tag.name}</Badge>] : []
  })
  const dmAllowed = room.allow_member_dm && !mine && Boolean(onDm)
  return (
    <Modal
      title={t('room.memberProfile')}
      closeLabel={t('common.close')}
      onClose={onClose}
      width={360}
    >
      <div className="cw-profile-card">
        <strong className="cw-profile-name">{member.actor}</strong>
        <div className="cw-peer-meta">{member.member_id}</div>
        <div className="cw-peer-meta">{member.node_id}</div>
        <div className="cw-profile-row">
          <Badge>{t(`room.role.${member.role}`)}</Badge>
          {tags}
        </div>
        {dmAllowed ? (
          <>
            <div>
              <Button
                primary
                small
                onClick={() => {
                  onDm?.(member.node_id)
                  onClose()
                }}
              >
                {t('room.memberDm')}
              </Button>
            </div>
            <div className="cw-profile-e2ee">
              <ShieldCheckIcon size={13} />
              <span>{t('room.dmE2ee')}</span>
            </div>
          </>
        ) : null}
        <div className="cw-modal-footer">
          <Button onClick={onClose}>{t('common.close')}</Button>
        </div>
      </div>
    </Modal>
  )
}
