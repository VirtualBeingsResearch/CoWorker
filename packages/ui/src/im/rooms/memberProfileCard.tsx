import { Button, Modal } from '../../primitives/index.js'
import { useId, useRef } from 'react'
import type { RoomDmScope } from './roomDm.js'
import type { DirectRecipient, MemberProfile } from './memberProfile.js'
import type { RoomTranslate } from './types.js'

function Initial({ name }: { name: string }) {
  return (
    <span className="cwr-profile-initial" aria-hidden="true">
      {Array.from(name)[0] ?? '?'}
    </span>
  )
}

export function MemberProfileButton({
  name,
  onOpen,
  t,
}: {
  name: string
  onOpen: () => void
  t: RoomTranslate
}) {
  return (
    <Button
      className="cwr-profile-button"
      aria-label={t('rooms.profile.open', { name })}
      aria-haspopup="dialog"
      onClick={onOpen}
    >
      <Initial name={name} />
      <bdi>{name}</bdi>
    </Button>
  )
}

export function MemberProfileCard({
  profile,
  onClose,
  openDirect,
  openRoomDm,
  t,
}: {
  profile: MemberProfile
  onClose: () => void
  openDirect: (recipient: DirectRecipient) => void
  openRoomDm: (recipient: RoomDmScope) => void
  t: RoomTranslate
}) {
  const title = useId()
  const close = useRef<HTMLButtonElement>(null)
  const { name, address, role, tags, directRecipient, roomRecipient } = profile
  return (
    <Modal
      initialFocus={close}
      className="cwr-profile-dialog"
      aria-label={t('rooms.profile.title', { name })}
      aria-describedby={title}
      onDismiss={onClose}
    >
      <div className="cwr-stack">
        <header className="cwr-row">
          <Initial name={name} />
          <strong>
            <bdi>{name}</bdi>
          </strong>
        </header>
        <p id={title} className="cwim-muted">
          <bdi>{address}</bdi>
        </p>
        {role && <p>{t(`rooms.role.${role}`)}</p>}
        {tags.length > 0 && (
          <ul className="cwr-tags" aria-label={t('rooms.profile.tags')}>
            {tags.map((tag) => (
              <li key={tag.tag_id}>
                <bdi>{tag.name}</bdi>
              </li>
            ))}
          </ul>
        )}
        <div className="cwr-row">
          {directRecipient && (
            <Button
              variant="primary"
              onClick={() => {
                onClose()
                openDirect(directRecipient)
              }}
            >
              {t('rooms.profile.direct')}
            </Button>
          )}
          {roomRecipient && (
            <Button
              variant="primary"
              onClick={() => {
                onClose()
                openRoomDm(roomRecipient)
              }}
            >
              {t('rooms.dm.open')}
            </Button>
          )}
          <Button ref={close} onClick={onClose}>
            {t('rooms.profile.close')}
          </Button>
        </div>
      </div>
    </Modal>
  )
}
