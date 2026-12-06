import * as React from 'react'
import { Button, Field, Select, SwitchControl, TextInput } from '../ui.js'
import { RoomMembersPanel } from './RoomMembersPanel.js'
import { SpaceTagManager } from './SpaceTagManager.js'
import { settingsTabs, type RoomPanelProps } from './roomPanels.js'

export function RoomSettingsPanel(props: RoomPanelProps): React.ReactElement {
  return <Settings key={`${props.room.host_node_id}:${props.room.room_id}`} {...props} />
}

function Settings(props: RoomPanelProps): React.ReactElement {
  const { room, call, t, refresh } = props
  const tabs = settingsTabs(room.role)
  const [selected, setSelected] = React.useState<'management' | 'personal'>('personal')
  const tab = tabs.includes(selected) ? selected : 'personal'
  const [name, setName] = React.useState(room.name)
  const [description, setDescription] = React.useState(room.description ?? '')
  const [announcement, setAnnouncement] = React.useState(room.announcement?.content ?? '')
  const [alias, setAlias] = React.useState(room.local_prefs?.local_alias ?? '')
  const [muted, setMuted] = React.useState(room.local_prefs?.muted ?? false)
  const [notifyMode, setNotifyMode] = React.useState(room.local_prefs?.notify_mode ?? 'all')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const send = async (endpoint: string, payload: Record<string, unknown>) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await call(endpoint, { room_id: room.room_id, host_node_id: room.host_node_id, ...payload })
      await refresh()
    } catch (failure) {
      setError(String(failure))
    } finally {
      setBusy(false)
    }
  }
  const canEditPolicy = room.role === 'owner' && !busy
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div role="tablist" aria-label={t('room.settings')} style={{ display: 'flex', gap: 6 }}>
        {tabs.map((value) => (
          <Button
            small
            key={value}
            role="tab"
            aria-selected={tab === value}
            variant={tab === value ? 'outline' : 'ghost'}
            onClick={() => setSelected(value)}
          >
            {t(`room.settingsTab.${value}`)}
          </Button>
        ))}
      </div>
      {tab === 'personal' ? (
        <section role="tabpanel" aria-label={t('room.settingsTab.personal')}>
          <Field label={t('room.localAlias')}>
            <TextInput value={alias} onChange={(event) => setAlias(event.target.value)} />
          </Field>
          <SwitchControl label={t('chat.mute')} checked={muted} onChange={setMuted} />
          <Field label={t('chat.notifications')}>
            <Select
              value={notifyMode}
              ariaLabel={t('chat.notifications')}
              options={(['all', 'mentions', 'off'] as const).map((value) => ({
                value,
                label: t(`chat.notificationLevel.${value}`),
              }))}
              onChange={(value) => setNotifyMode(value as typeof notifyMode)}
            />
          </Field>
          <Button
            small
            disabled={busy}
            onClick={() =>
              void send('im.updateLocalPrefs', {
                local_alias: alias.trim(),
                muted,
                notify_mode: notifyMode,
              })
            }
          >
            {t('settings.save')}
          </Button>
        </section>
      ) : (
        <section
          role="tabpanel"
          aria-label={t('room.settingsTab.management')}
          style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
        >
          <Field label={t('room.name')}>
            <TextInput value={name} onChange={(event) => setName(event.target.value)} />
          </Field>
          <Field label={t('room.description')}>
            <TextInput
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
          </Field>
          <Button
            small
            disabled={busy || !name.trim()}
            onClick={() => void send('im.updateRoomMeta', { name: name.trim(), description })}
          >
            {t('settings.save')}
          </Button>
          <Field label={t('room.postPolicy')}>
            <Select
              disabled={!canEditPolicy}
              value={room.post_policy}
              ariaLabel={t('room.postPolicy')}
              options={[
                { value: 'all', label: t('room.postPolicy.all') },
                { value: 'admins_only', label: t('room.postPolicy.adminsOnly') },
              ]}
              onChange={(post_policy) => void send('im.updateRoomSettings', { post_policy })}
            />
          </Field>
          {(
            [
              ['members_visible', 'room.membersVisible'],
              ['allow_member_dm', 'room.allowMemberDm'],
              ['read_receipts_enabled', 'room.readReceipts'],
              ['allow_comments', 'room.allowComments'],
            ] as const
          ).map(([field, label]) => (
            <SwitchControl
              key={field}
              label={t(label)}
              checked={room[field]}
              disabled={!canEditPolicy}
              onChange={(on) => void send('im.updateRoomSettings', { [field]: on })}
            />
          ))}
          {room.kind !== 'space' ? (
            <Field label={t('room.announcement')}>
              <TextInput
                value={announcement}
                onChange={(event) => setAnnouncement(event.target.value)}
              />
              <Button
                small
                disabled={busy || !announcement.trim()}
                onClick={() =>
                  void send('im.roomAction', {
                    action: 'announcement.set',
                    params: { content: announcement.trim() },
                  })
                }
              >
                {t('settings.save')}
              </Button>
              {room.announcement ? (
                <Button
                  small
                  variant="ghost"
                  disabled={busy}
                  onClick={() =>
                    void send('im.roomAction', { action: 'announcement.clear', params: {} })
                  }
                >
                  {t('room.announcementClear')}
                </Button>
              ) : null}
            </Field>
          ) : (
            <SpaceTagManager {...props} />
          )}
          <RoomMembersPanel {...props} />
          <dl>
            <dt>{t('room.hostNode')}</dt>
            <dd>{room.host_node_id}</dd>
            <dt>{t('room.owner')}</dt>
            <dd>{room.owner_member_id}</dd>
          </dl>
        </section>
      )}
      {error ? <div role="alert">{error}</div> : null}
    </div>
  )
}
