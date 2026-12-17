import { roomClass } from './classes.js'
import { Button, DisclosureRow, Input, JsonTree, Select, Textarea } from '../../primitives/index.js'
import { useRef, useState, type Ref } from 'react'
import { Board } from './board.js'
import { deleteConfirmKey, deleteLabelKey, leaveConfirmKey } from './confirmKeys.js'
import { ChildSpaceBinding } from './spaceManagement.js'
import { Check, Confirm, Label, RoomSection } from './ui.js'
import {
  succeeded,
  type MigrationAttempt,
  type RoomAction,
  type RoomPeer,
  type RoomTranslate,
  type RoomView,
} from './types.js'

export { deleteConfirmKey, deleteLabelKey, leaveConfirmKey } from './confirmKeys.js'

type SettingsProps = { room: RoomView; action: RoomAction; t: RoomTranslate }

export function RoomSettings({
  room,
  action,
  t,
  alias,
  setAlias,
  peers,
  rooms,
  localActor,
}: SettingsProps & {
  alias: string
  setAlias: (value: string) => void
  peers: readonly RoomPeer[]
  rooms: RoomView[]
  localActor: { nodeId: string }
}) {
  const [draft, setDraft] = useState<{ base: string; value: string }>()
  const [aliasSaved, setAliasSaved] = useState(false)
  const nickname = draft?.base === alias ? draft.value : alias
  if (draft && draft.base !== alias) setDraft(undefined)
  return (
    <div className={roomClass('cwr-stack')}>
      <RoomSection card title={t('rooms.settings.info')}>
        <dl className={roomClass('cwr-details')}>
          <dt>
            {t(room.kind === 'space' ? 'rooms.management.spaceId' : 'rooms.management.childId')}
          </dt>
          <dd>
            <bdi>{room.room_id}</bdi>
          </dd>
          <dt>{t('rooms.owner')}</dt>
          <dd>
            <bdi>{room.owner_member_id}</bdi>
          </dd>
          <dt>{t('rooms.host')}</dt>
          <dd>
            <bdi>{room.host_node_id}</bdi>
          </dd>
        </dl>
        {room.description && (
          <p className={roomClass('cwr-text')} dir="auto">
            {room.description}
          </p>
        )}
      </RoomSection>
      <RoomSection card title={t('rooms.settings.local')}>
        <form
          className={roomClass('cwr-stack')}
          onSubmit={(event) => {
            event.preventDefault()
            setAlias(nickname.trim())
            setDraft(undefined)
            setAliasSaved(true)
          }}
        >
          <Label title={t('rooms.alias')}>
            <Input
              value={nickname}
              maxLength={160}
              onChange={(event) => {
                setDraft({ base: alias, value: event.currentTarget.value })
                setAliasSaved(false)
              }}
            />
          </Label>
          <p className={roomClass('cwim-muted')}>{t('rooms.aliasHelp')}</p>
          <Button variant="primary" type="submit">
            {t('rooms.save')}
          </Button>
          <p className={roomClass('cwr-feedback')} role="status">
            {aliasSaved ? t('rooms.aliasSaved') : undefined}
          </p>
        </form>
        {!room.archived && (
          <Confirm
            destructive
            label={t('rooms.settings.leave')}
            question={t(leaveConfirmKey(room))}
            t={t}
            action={() => void action(room.kind === 'space' ? 'space.leave' : 'room.leave')}
          />
        )}
      </RoomSection>
      {room.host_node_id !== localActor.nodeId && (
        <MigrationRecovery
          peers={peers.filter((peer) => peer.canHost && peer.nodeId !== room.host_node_id)}
          {...{ action, t }}
        />
      )}
      {!room.archived && room.role !== 'member' && (
        <RoomSection card title={t('rooms.settings.global')}>
          <Metadata
            key={JSON.stringify([room.name, room.description, room.avatar])}
            room={room}
            t={t}
            action={action}
          />
          {room.kind !== 'space' && (
            <Announcement key={room.announcement_version} room={room} t={t} action={action} />
          )}
          {room.role === 'owner' && (
            <>
              <Policies room={room} t={t} action={action} />
              {room.kind !== 'space' && room.parent_space?.host_node_id !== room.host_node_id && (
                <ChildSpaceBinding {...{ room, rooms, action, t }} />
              )}
              <Confirm
                destructive
                label={t(deleteLabelKey(room))}
                question={t(deleteConfirmKey(room))}
                t={t}
                action={() => void action(room.kind === 'space' ? 'space.delete' : 'room.delete')}
              />
            </>
          )}
        </RoomSection>
      )}
    </div>
  )
}

function MigrationRecovery({
  peers,
  t,
  action,
}: {
  peers: readonly RoomPeer[]
  t: RoomTranslate
  action: RoomAction
}) {
  const [host, setHost] = useState('')
  const [roomId, setRoomId] = useState('')
  const [pending, setPending] = useState(false)
  if (!peers.length) return null
  return (
    <DisclosureRow className={roomClass('cwr-card')} summary={t('rooms.settings.recover')}>
      <form
        className={roomClass('cwr-stack')}
        onSubmit={async (event) => {
          event.preventDefault()
          if (!host || !roomId.trim() || pending) return
          setPending(true)
          try {
            await action('room.migration.recover', {
              new_room_id: roomId.trim(),
              new_host_node_id: host,
            })
          } finally {
            setPending(false)
          }
        }}
      >
        <p className={roomClass('cwim-muted')}>{t('rooms.settings.recoverHelp')}</p>
        <Label title={t('rooms.host')}>
          <Select
            required
            value={host}
            onChange={(nextValue) => setHost(nextValue)}
            options={[
              { value: '', label: '' },
              ...peers.map((peer) => ({ value: peer.nodeId, label: peer.name || peer.nodeId })),
            ]}
          />
        </Label>
        <Label title={t('rooms.settings.recoverRoomId')}>
          <Input
            required
            maxLength={48}
            value={roomId}
            onChange={(event) => setRoomId(event.currentTarget.value)}
          />
        </Label>
        <Button variant="primary" type="submit" disabled={pending || !host || !roomId.trim()}>
          {t(pending ? 'rooms.working' : 'rooms.settings.recover')}
        </Button>
      </form>
    </DisclosureRow>
  )
}

export function Migration({
  hostRef,
  peers,
  remote = false,
  feedback,
  attempt,
  saveAttempt,
  trackSend,
  wasRejected,
  newRoomId,
  t,
  action,
}: {
  hostRef: Ref<HTMLInputElement>
  peers: readonly RoomPeer[]
  remote?: boolean
  feedback?: string
  attempt?: MigrationAttempt
  saveAttempt: (attempt: MigrationAttempt) => void
  trackSend: (sending: boolean) => void
  wasRejected: (nodeId: string, roomId: string) => boolean
  newRoomId: () => string
  t: RoomTranslate
  action: RoomAction
}) {
  const [targetId, setTarget] = useState(attempt?.nodeId ?? '')
  const [pending, setPending] = useState(false)
  const statusRef = useRef<HTMLParagraphElement>(null)
  const running = useRef(false)
  const target = peers.find((peer) => peer.nodeId === targetId)
  const rejected =
    attempt && (attempt.status === 'conflict' || wasRejected(attempt.nodeId, attempt.roomId))
  const activeState = rejected ? undefined : attempt?.status
  if (!peers.length) return null

  async function submit(nodeId: string) {
    if (running.current || activeState === 'migrated') return
    const roomId = !rejected && attempt?.nodeId === nodeId ? attempt.roomId : newRoomId()
    const request = { nodeId, roomId }
    running.current = true
    saveAttempt({ ...request, status: activeState })
    setPending(true)
    trackSend(true)
    requestAnimationFrame(() => statusRef.current?.focus())
    try {
      const result = await action('room.migrate', {
        new_room_id: roomId,
        new_host_node_id: nodeId,
      })
      if (!succeeded(result)) {
        if (result)
          saveAttempt({
            ...request,
            status: result.error_code === 'migration_destination_conflict' ? 'conflict' : undefined,
          })
        return
      }
      const status = result?.result?.migration_status
      saveAttempt({
        ...request,
        status:
          status === 'migrated'
            ? 'migrated'
            : status === 'pending' || result?.notice
              ? 'requested'
              : 'queued',
      })
    } finally {
      running.current = false
      setPending(false)
      trackSend(false)
    }
  }

  return (
    <DisclosureRow
      className={roomClass('cwr-card')}
      summary={t('rooms.settings.migrate')}
      data-room-migration=""
    >
      <div className={roomClass('cwr-stack')}>
        <p className={roomClass('cwim-muted')}>{t('rooms.settings.migrateHelp')}</p>
        {remote && <p className={roomClass('cwim-muted')}>{t('rooms.settings.migrateRemote')}</p>}
        <Label title={t('rooms.settings.newHost')}>
          <Select
            value={target?.nodeId ?? ''}
            disabled={pending || activeState !== undefined}
            onChange={(nextValue) => setTarget(nextValue)}
            triggerRef={hostRef}
            options={[
              { value: '', label: '' },
              ...peers.map((peer) => ({
                value: peer.nodeId,
                label: peer.name ? `${peer.name} · ${peer.nodeId}` : peer.nodeId,
              })),
            ]}
          />
        </Label>
        <p tabIndex={-1} ref={statusRef} className={roomClass('cwr-feedback')} role="status">
          {pending
            ? t('rooms.working')
            : rejected
              ? t('rooms.err.migrationConflict')
              : activeState === 'migrated'
                ? t('rooms.settings.migrateConfirmed')
                : activeState === 'requested'
                  ? t('rooms.settings.migrateRequested')
                  : activeState === 'queued'
                    ? t('rooms.settings.migrateQueued')
                    : feedback}
        </p>
        {remote && activeState && activeState !== 'migrated' && target && !pending && (
          <Button type="button" onClick={() => void submit(target.nodeId)}>
            {t('rooms.settings.migrateRetry')}
          </Button>
        )}
        {target && !pending && !activeState && (
          <Confirm
            key={target.nodeId}
            label={t('rooms.settings.migrate')}
            question={t('rooms.settings.migrateConfirm', { host: target.name || target.nodeId })}
            t={t}
            action={() => void submit(target.nodeId)}
          />
        )}
      </div>
    </DisclosureRow>
  )
}

function Metadata({ room, t, action }: SettingsProps) {
  const [name, setName] = useState(room.name)
  const [description, setDescription] = useState(room.description ?? '')
  const [avatar, setAvatar] = useState(room.avatar ?? '')
  return (
    <form
      className={roomClass('cwr-stack cwr-card')}
      onSubmit={(event) => {
        event.preventDefault()
        if (name.trim())
          void action(room.kind === 'space' ? 'space.update_meta' : 'room.update_meta', {
            name: name.trim(),
            description,
            avatar,
          })
      }}
    >
      <Label title={t('rooms.name')}>
        <Input
          required
          value={name}
          maxLength={160}
          onChange={(event) => setName(event.currentTarget.value)}
        />
      </Label>
      <Label title={t('rooms.description')}>
        <Textarea
          value={description}
          rows={3}
          maxLength={2048}
          onChange={(event) => setDescription(event.currentTarget.value)}
        />
      </Label>
      <Label title={t('rooms.settings.avatar')}>
        <Input
          type="url"
          value={avatar}
          maxLength={2048}
          onChange={(event) => setAvatar(event.currentTarget.value)}
        />
      </Label>
      <Button type="submit" variant="primary">
        {t('rooms.save')}
      </Button>
    </form>
  )
}

function Announcement({ room, t, action }: SettingsProps) {
  const [text, setText] = useState(room.announcement?.content ?? '')
  return (
    <form
      className={roomClass('cwr-stack cwr-card')}
      onSubmit={(event) => {
        event.preventDefault()
        if (text.trim()) void action('announcement.set', { content: text })
      }}
    >
      <Label title={t('rooms.settings.announcement')}>
        <Textarea
          value={text}
          rows={3}
          maxLength={4096}
          onChange={(event) => setText(event.currentTarget.value)}
        />
      </Label>
      <div className={roomClass('cwr-row')}>
        <Button type="submit" variant="primary" disabled={!text.trim()}>
          {t('rooms.settings.publishAnnouncement')}
        </Button>
        {room.announcement && (
          <Button type="button" onClick={() => void action('announcement.clear')}>
            {t('rooms.settings.clearAnnouncement')}
          </Button>
        )}
      </div>
    </form>
  )
}

function Policies({ room, t, action }: SettingsProps) {
  const space = room.kind === 'space'
  const booleans = [
    ['members_visible', 'membersVisible'],
    ['allow_member_dm', 'memberDm'],
    ['read_receipts_enabled', 'receipts'],
    ['allow_comments', 'comments'],
    ['allow_multi_hop', 'multiHop'],
  ] as const
  const [form, setForm] = useState<Partial<RoomView>>({})
  function change<K extends keyof RoomView>(key: K, value: RoomView[K]) {
    setForm((current) => ({ ...current, [key]: value }))
  }
  return (
    <form
      className={roomClass('cwr-card cwr-stack')}
      onSubmit={(event) => {
        event.preventDefault()
        if (!Object.keys(form).length) return
        void action(space ? 'space.settings' : 'room.settings', form).then((result) => {
          if (succeeded(result)) setForm({})
        })
      }}
    >
      {booleans
        .filter(([key]) => !space || key === 'members_visible' || key === 'allow_multi_hop')
        .map(([key, label]) => (
          <Check
            key={key}
            label={t(`rooms.settings.${label}`)}
            checked={form[key] ?? room[key]}
            change={(value) => change(key, value)}
          />
        ))}
      <Label title={t('rooms.settings.invitePolicy')}>
        <Select
          value={form.invite_policy ?? room.invite_policy}
          onChange={(nextValue) => change('invite_policy', nextValue as RoomView['invite_policy'])}
          options={[
            { value: 'all_members', label: t('rooms.settings.all') },
            { value: 'admins_only', label: t('rooms.settings.admins') },
            { value: 'opt_in', label: t('rooms.settings.optIn') },
          ]}
        />
      </Label>
      {!space && (
        <>
          <Label title={t('rooms.settings.postPolicy')}>
            <Select
              value={form.post_policy ?? room.post_policy}
              onChange={(nextValue) => change('post_policy', nextValue as RoomView['post_policy'])}
              options={[
                { value: 'all', label: t('rooms.settings.all') },
                { value: 'admins_only', label: t('rooms.settings.admins') },
              ]}
            />
          </Label>
          <div className={roomClass('cwr-grid')}>
            <Label title={t('rooms.settings.slow')}>
              <Input
                type="number"
                min={0}
                step={1}
                value={form.slow_mode_seconds ?? room.slow_mode_seconds}
                onChange={(event) => change('slow_mode_seconds', event.currentTarget.valueAsNumber)}
              />
            </Label>
            <Label title={t('rooms.settings.attachmentLimit')}>
              <Input
                type="number"
                min={0}
                step={1}
                value={form.max_attachment_bytes ?? room.max_attachment_bytes}
                onChange={(event) =>
                  change('max_attachment_bytes', event.currentTarget.valueAsNumber)
                }
              />
            </Label>
          </div>
        </>
      )}
      {room.kind === 'voice' && (
        <Label title={t('rooms.settings.voicePolicy')}>
          <Select
            value={form.voice_speak_policy ?? room.voice_speak_policy}
            onChange={(nextValue) => {
              const value = nextValue
              if (value === 'all' || value === 'admins_only') change('voice_speak_policy', value)
            }}
            options={[
              { value: 'all', label: t('rooms.settings.all') },
              { value: 'admins_only', label: t('rooms.settings.admins') },
              ...(room.voice_speak_policy === 'request_to_speak'
                ? [
                    {
                      value: 'request_to_speak',
                      label: t('rooms.settings.legacyVoicePolicy'),
                      disabled: true,
                    },
                  ]
                : []),
            ]}
          />
        </Label>
      )}
      <Button type="submit" variant="primary" disabled={!Object.keys(form).length}>
        {t('rooms.save')}
      </Button>
    </form>
  )
}

export function Extensions({ room, t, action }: SettingsProps) {
  const [error, setError] = useState(false)
  return (
    <div className={roomClass('cwr-stack')}>
      {!Object.keys(room.extensions).length && (
        <p className={roomClass('cwim-muted')}>{t('rooms.ext.empty')}</p>
      )}
      {Object.values(room.extensions).map((slot) => {
        const write =
          !room.archived &&
          (room.role === 'owner' ||
            slot.write_policy === 'members' ||
            (room.role === 'admin' && slot.write_policy === 'admins_only'))
        if (slot.slot_key === 'im.board.v1' && slot.schema_version === 1) {
          return (
            <RoomSection key={slot.slot_key} title={t('rooms.board.heading')}>
              <Board {...{ slot, room, write, t, action }} />
            </RoomSection>
          )
        }
        return (
          <RoomSection key={slot.slot_key} title={slot.slot_key}>
            <ul className={roomClass('cwr-list')}>
              {Object.entries(slot.entries).map(([key, entry]) => (
                <li className={roomClass('cwr-card')} key={key}>
                  <strong>
                    <bdi>{key}</bdi>
                  </strong>
                  <JsonTree label={key} value={entry.data} />
                  {write && (
                    <Confirm
                      label={t('rooms.delete')}
                      question={t('rooms.ext.removeConfirm')}
                      t={t}
                      action={() => void action('ext.delete', { slot_key: slot.slot_key, key })}
                    />
                  )}
                </li>
              ))}
            </ul>
            {write && (
              <form
                className={roomClass('cwr-stack')}
                onSubmit={(event) => {
                  event.preventDefault()
                  const form = new FormData(event.currentTarget)
                  try {
                    const data: unknown = JSON.parse(String(form.get('data')))
                    setError(false)
                    void action('ext.upsert', {
                      slot_key: slot.slot_key,
                      key: form.get('key'),
                      data,
                    })
                  } catch {
                    setError(true)
                  }
                }}
              >
                <Label title={t('rooms.ext.key')}>
                  <Input name="key" maxLength={160} required />
                </Label>
                <Label title={t('rooms.ext.data')}>
                  <Textarea name="data" required maxLength={65536} />
                </Label>
                <Button type="submit" variant="primary">
                  {t('rooms.ext.write')}
                </Button>
              </form>
            )}
          </RoomSection>
        )
      })}
      {error && (
        <p role="alert" className={roomClass('cwim-error')}>
          {t('rooms.err.parse')}
        </p>
      )}
      {room.role === 'owner' && (
        <DisclosureRow className={roomClass('cwr-card')} summary={t('rooms.ext.configure')}>
          <form
            className={roomClass('cwr-stack')}
            onSubmit={(event) => {
              event.preventDefault()
              const form = new FormData(event.currentTarget)
              void action('ext.configure', {
                slot_key: form.get('slot'),
                write_policy: form.get('policy'),
                schema_version: Number(form.get('version')),
                max_bytes: Number(form.get('bytes')),
              })
            }}
          >
            <Label title={t('rooms.ext.slot')}>
              <Input name="slot" required maxLength={160} />
            </Label>
            <Label title={t('rooms.ext.policy')}>
              <Select
                name="policy"
                defaultValue="members"
                options={[
                  { value: 'members', label: t('rooms.settings.all') },
                  { value: 'admins_only', label: t('rooms.settings.admins') },
                  { value: 'owner_only', label: t('rooms.role.owner') },
                ]}
              />
            </Label>
            <div className={roomClass('cwr-grid')}>
              <Label title={t('rooms.ext.version')}>
                <Input name="version" type="number" defaultValue={1} min={1} step={1} required />
              </Label>
              <Label title={t('rooms.ext.max')}>
                <Input name="bytes" type="number" defaultValue={65536} min={1} step={1} required />
              </Label>
            </div>
            <Button type="submit" variant="primary">
              {t('rooms.save')}
            </Button>
          </form>
        </DisclosureRow>
      )}
    </div>
  )
}
