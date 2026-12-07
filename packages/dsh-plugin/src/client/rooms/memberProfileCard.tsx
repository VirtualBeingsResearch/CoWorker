import { useId, useLayoutEffect, useRef } from 'react'
import type { RoomDmScope } from '../roomDm.js'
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
    <button
      type="button"
      className="cwim-button cwr-profile-button"
      aria-label={t('rooms.profile.open', { name })}
      aria-haspopup="dialog"
      onClick={onOpen}
    >
      <Initial name={name} />
      <bdi>{name}</bdi>
    </button>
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
  const dialog = useRef<HTMLDialogElement>(null)
  const close = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    const element = dialog.current
    if (!element) return
    element.showModal()
    close.current?.focus()
    return () => element.close()
  }, [])
  const { name, address, role, tags, directRecipient, roomRecipient } = profile
  return (
    <dialog
      ref={dialog}
      className="cwr-profile-dialog"
      aria-label={t('rooms.profile.title', { name })}
      aria-describedby={title}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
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
            <button
              type="button"
              className="cwim-button cwim-primary"
              onClick={() => {
                onClose()
                openDirect(directRecipient)
              }}
            >
              {t('rooms.profile.direct')}
            </button>
          )}
          {roomRecipient && (
            <button
              type="button"
              className="cwim-button cwim-primary"
              onClick={() => {
                onClose()
                openRoomDm(roomRecipient)
              }}
            >
              {t('rooms.dm.open')}
            </button>
          )}
          <button type="button" className="cwim-button" ref={close} onClick={onClose}>
            {t('rooms.profile.close')}
          </button>
        </div>
      </div>
    </dialog>
  )
}
