import { roomClass } from './classes.js'
import { Button, Modal, type ButtonProps } from '../../primitives/index.js'
import { useId, useRef } from 'react'
import type { RoomDmScope } from './roomDm.js'
import type { DirectRecipient, MemberProfile } from './memberProfile.js'
import type { RoomTranslate } from './types.js'

function Initial({ name }: { name: string }) {
  return (
    <span className={roomClass('cwr-profile-initial')} aria-hidden="true">
      {Array.from(name)[0] ?? '?'}
    </span>
  )
}

export function MemberProfileButton({
  name,
  onOpen,
  t,
  showInitial = true,
  variant = 'outline',
}: {
  name: string
  onOpen: () => void
  t: RoomTranslate
  showInitial?: boolean
  variant?: ButtonProps['variant']
}) {
  return (
    <Button
      className={roomClass('cwr-profile-button')}
      variant={variant}
      aria-label={t('rooms.profile.open', { name })}
      aria-haspopup="dialog"
      onClick={onOpen}
    >
      {showInitial && <Initial name={name} />}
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
      className={roomClass('cwr-profile-dialog')}
      aria-label={t('rooms.profile.title', { name })}
      aria-describedby={title}
      onDismiss={onClose}
    >
      <div className={roomClass('cwr-stack')}>
        <header className={roomClass('cwr-row')}>
          <Initial name={name} />
          <strong>
            <bdi>{name}</bdi>
          </strong>
        </header>
        <p id={title} className={roomClass('cwim-muted')}>
          <bdi>{address}</bdi>
        </p>
        {role && <p>{t(`rooms.role.${role}`)}</p>}
        {tags.length > 0 && (
          <ul className={roomClass('cwr-tags')} aria-label={t('rooms.profile.tags')}>
            {tags.map((tag) => (
              <li key={tag.tag_id}>
                <bdi>{tag.name}</bdi>
              </li>
            ))}
          </ul>
        )}
        <div className={roomClass('cwr-row')}>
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
