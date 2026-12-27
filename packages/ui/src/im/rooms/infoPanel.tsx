import { roomClass } from './classes.js'
import { Button, SegmentedTabPanel, SegmentedTabs } from '../../primitives/index.js'
import { useId, useState } from 'react'
import { Close, Members } from '../../icons/index.js'
import { Feedback, useOperation } from './ui.js'
import { RoomLeaveAction } from './leave.js'
import { RoomSettings } from './settings.js'
import type { RoomAction, RoomPeer, RoomTranslate, RoomView } from './types.js'

type InfoTab = 'profile' | 'manage'

export function RoomInfoPanel({
  room,
  t,
  action,
  alias,
  setAlias,
  peers,
  rooms,
  localActor,
  ownId,
  onClose,
  onInvite,
  onMembers,
}: {
  room: RoomView
  t: RoomTranslate
  action: RoomAction
  alias: string
  setAlias: (value: string) => void
  peers: readonly RoomPeer[]
  rooms: RoomView[]
  localActor: { nodeId: string }
  ownId: string
  onClose: () => void
  onInvite: () => void
  onMembers: () => void
}) {
  const title = useId()
  const tabs = useId()
  const [tab, setTab] = useState<InfoTab>('profile')
  const op = useOperation(t)
  // Every action from the drawer reports through this panel's feedback line,
  // including the shared leave control and the owner's delete confirmation.
  const trackedAction: RoomAction = (name, params) =>
    op.run(async () => (await action(name, params)) ?? { status: 'rejected' })
  const hostLabel =
    room.host_node_id === localActor.nodeId
      ? t('rooms.local')
      : (peers.find((peer) => peer.nodeId === room.host_node_id)?.name ?? room.host_node_id)
  const showInvite =
    !room.archived && (room.role !== 'member' || room.invite_policy !== 'admins_only')
  const inviteLabel = {
    all_members: t('rooms.info.inviteAll'),
    admins_only: t('rooms.info.inviteAdmins'),
    opt_in: t('rooms.info.inviteOptIn'),
  }[room.invite_policy]
  return (
    <section className={roomClass('cwi-info')} aria-labelledby={title}>
      <header className={roomClass('cwi-info-head')}>
        <h2 id={title} tabIndex={-1}>
          {t('rooms.info.title')}
        </h2>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={roomClass('cwr-icon-action')}
          aria-label={t('rooms.close')}
          title={t('rooms.close')}
          onClick={onClose}
        >
          <Close />
        </Button>
      </header>
      <SegmentedTabs
        tabsId={tabs}
        label={t('rooms.info.title')}
        value={tab}
        onChange={setTab}
        className={roomClass('cwi-info-tabs')}
        options={[
          { value: 'profile', label: t('rooms.info.profile') },
          { value: 'manage', label: t('rooms.info.manage') },
        ]}
      />
      <SegmentedTabPanel
        tabsId={tabs}
        value="profile"
        active={tab === 'profile'}
        className={roomClass('cwi-info-scroll')}
      >
        <section className={roomClass('cwi-info-section')} aria-label={t('rooms.info.basic')}>
          <h3>{t('rooms.info.basic')}</h3>
          <dl className={roomClass('cwi-info-fields')}>
            <div>
              <dt>{t('rooms.info.name')}</dt>
              <dd>
                <bdi>{alias || room.name}</bdi>
              </dd>
            </div>
            <div>
              <dt>{t('rooms.info.type')}</dt>
              <dd>{t(`rooms.kind.${room.kind}`)}</dd>
            </div>
            <div>
              <dt>{t('rooms.owner')}</dt>
              <dd>
                <bdi>
                  {room.owner_member_id}
                  {room.owner_member_id === ownId && (
                    <span className={roomClass('cwi-info-you')}>{t('rooms.info.you')}</span>
                  )}
                </bdi>
              </dd>
            </div>
            <div>
              <dt>{t('rooms.info.host')}</dt>
              <dd>
                <bdi>{room.host_node_id}</bdi>
              </dd>
              {hostLabel !== room.host_node_id && (
                <dd className={roomClass('cwi-info-hint')}>
                  <bdi>{hostLabel}</bdi>
                </dd>
              )}
            </div>
          </dl>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={roomClass('cwi-info-row')}
            onClick={onMembers}
          >
            <Members />
            {t('rooms.members', { count: room.member_count })}
          </Button>
        </section>
        {!!room.tags.length && (
          <section className={roomClass('cwi-info-section')} aria-label={t('rooms.info.tags')}>
            <h3>{t('rooms.info.tags')}</h3>
            <ul className={roomClass('cwi-info-tag-row')}>
              {room.tags.map((tag) => (
                <li key={tag.tag_id} className={roomClass('cwi-info-tag')}>
                  <bdi>#{tag.name}</bdi>
                </li>
              ))}
            </ul>
          </section>
        )}
        <section className={roomClass('cwi-info-section')} aria-label={t('rooms.info.access')}>
          <h3>{t('rooms.info.access')}</h3>
          <dl className={roomClass('cwi-info-fields')}>
            <div>
              <dt>{t('rooms.info.membersVisible')}</dt>
              <dd>
                {room.members_visible
                  ? t('rooms.info.membersVisibleOn', { count: room.member_count })
                  : t('rooms.info.off')}
              </dd>
            </div>
            <div>
              <dt>{t('rooms.info.memberDm')}</dt>
              <dd>{room.allow_member_dm ? t('rooms.info.on') : t('rooms.info.off')}</dd>
            </div>
            <div>
              <dt>{t('rooms.settings.invitePolicy')}</dt>
              <dd>{inviteLabel}</dd>
            </div>
          </dl>
        </section>
      </SegmentedTabPanel>
      <SegmentedTabPanel
        tabsId={tabs}
        value="manage"
        active={tab === 'manage'}
        className={roomClass('cwi-info-scroll')}
      >
        <RoomSettings
          {...{ room, alias, setAlias, rooms, peers, localActor }}
          action={trackedAction}
          t={t}
        />
      </SegmentedTabPanel>
      <Feedback text={op.pending ? t('rooms.working') : op.feedback} />
      <footer className={roomClass('cwi-info-footer')}>
        {showInvite && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={roomClass('cwi-info-row')}
            onClick={onInvite}
          >
            <Members />
            {t('rooms.info.invite')}
          </Button>
        )}
        {showInvite && <div className={roomClass('cwi-info-divider')} role="presentation" />}
        <RoomLeaveAction {...{ room, action: trackedAction, t, peers, localActor }} />
      </footer>
    </section>
  )
}
