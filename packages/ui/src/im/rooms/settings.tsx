import { roomClass } from './classes.js'
import {
  Button,
  DisclosureRow,
  Field,
  Input,
  JsonTree,
  Select,
  Switch,
  Textarea,
  useToast,
} from '../../primitives/index.js'
import { CopyButton, DangerZone, KeyValueList, useConfirm } from '../../patterns/index.js'
import { useState } from 'react'
import { Board } from './board.js'
import { deleteConfirmKey, deleteLabelKey } from './confirmKeys.js'
import { RoomLeaveAction } from './leave.js'
import { ChildSpaceBinding } from './spaceManagement.js'
import { Confirm, Label, RoomSection } from './ui.js'
import {
  succeeded,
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
  rooms,
  peers,
  localActor,
}: SettingsProps & {
  alias: string
  setAlias: (value: string) => void
  rooms: RoomView[]
  peers: readonly RoomPeer[]
  localActor: { nodeId: string }
}) {
  const confirm = useConfirm()
  const notify = useToast()
  const [draft, setDraft] = useState<{ base: string; value: string }>()
  const [aliasSaved, setAliasSaved] = useState(false)
  const nickname = draft?.base === alias ? draft.value : alias
  if (draft && draft.base !== alias) setDraft(undefined)

  const canDelete = !room.archived && room.role === 'owner'
  const showDangerZone = canDelete || room.host_node_id !== localActor.nodeId || !room.archived

  function requestDelete() {
    const expectedName = room.name.trim()
    void confirm({
      title: t(deleteLabelKey(room)),
      description: t(deleteConfirmKey(room)),
      tone: 'danger',
      cancelLabel: t('rooms.cancel'),
      confirmLabel: t('rooms.confirm'),
      ...(expectedName
        ? {
            confirmInput: {
              expected: expectedName,
              label: t('rooms.settings.deleteInputLabel', { name: expectedName }),
              placeholder: expectedName,
            },
          }
        : {}),
      onConfirm: async () => {
        await action(room.kind === 'space' ? 'space.delete' : 'room.delete')
      },
    })
  }

  return (
    <div className={roomClass('cwr-stack')}>
      <RoomSection card title={t('rooms.settings.info')}>
        <KeyValueList
          entries={[
            {
              id: 'roomId',
              term: t(
                room.kind === 'space' ? 'rooms.management.spaceId' : 'rooms.management.childId',
              ),
              value: (
                <span className={roomClass('cwr-row')}>
                  <bdi>{room.room_id}</bdi>
                  <CopyButton
                    iconOnly
                    size="sm"
                    variant="ghost"
                    value={room.room_id}
                    label={t('rooms.settings.copyId')}
                    copiedLabel={t('rooms.settings.copied')}
                    failedLabel={t('rooms.settings.copyFailed')}
                    onCopied={() => notify({ message: t('rooms.settings.copied') })}
                    onError={() => notify({ message: t('rooms.settings.copyFailed') })}
                  />
                </span>
              ),
            },
            {
              id: 'owner',
              term: t('rooms.owner'),
              value: (
                <span className={roomClass('cwr-row')}>
                  <bdi>{room.owner_member_id}</bdi>
                  <CopyButton
                    iconOnly
                    size="sm"
                    variant="ghost"
                    value={room.owner_member_id}
                    label={t('rooms.settings.copyOwner')}
                    copiedLabel={t('rooms.settings.copied')}
                    failedLabel={t('rooms.settings.copyFailed')}
                    onCopied={() => notify({ message: t('rooms.settings.copied') })}
                    onError={() => notify({ message: t('rooms.settings.copyFailed') })}
                  />
                </span>
              ),
            },
            {
              id: 'host',
              term: t('rooms.host'),
              value: (
                <span className={roomClass('cwr-row')}>
                  <bdi>{room.host_node_id}</bdi>
                  <CopyButton
                    iconOnly
                    size="sm"
                    variant="ghost"
                    value={room.host_node_id}
                    label={t('rooms.settings.copyHost')}
                    copiedLabel={t('rooms.settings.copied')}
                    failedLabel={t('rooms.settings.copyFailed')}
                    onCopied={() => notify({ message: t('rooms.settings.copied') })}
                    onError={() => notify({ message: t('rooms.settings.copyFailed') })}
                  />
                </span>
              ),
            },
          ]}
        />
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
            notify({ message: t('rooms.aliasSaved') })
          }}
        >
          <Field label={t('rooms.alias')} hint={t('rooms.aliasHelp')}>
            {(control) => (
              <Input
                {...control}
                value={nickname}
                maxLength={160}
                onChange={(event) => {
                  setDraft({ base: alias, value: event.currentTarget.value })
                  setAliasSaved(false)
                }}
              />
            )}
          </Field>
          <Button variant="primary" size="sm" type="submit">
            {t('rooms.save')}
          </Button>
          <p className={roomClass('cwr-feedback')} role="status">
            {aliasSaved ? t('rooms.aliasSaved') : undefined}
          </p>
        </form>
      </RoomSection>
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
            </>
          )}
        </RoomSection>
      )}
      {showDangerZone && (
        <DangerZone
          title={t('rooms.settings.dangerTitle')}
          description={t('rooms.settings.dangerDesc')}
        >
          <RoomLeaveAction {...{ room, action, t, peers, localActor }} />
          {canDelete && (
            <Button size="sm" variant="danger" onClick={requestDelete}>
              {t(deleteLabelKey(room))}
            </Button>
          )}
        </DangerZone>
      )}
    </div>
  )
}

function Metadata({ room, t, action }: SettingsProps) {
  const notify = useToast()
  const [name, setName] = useState(room.name)
  const [description, setDescription] = useState(room.description ?? '')
  const [avatar, setAvatar] = useState(room.avatar ?? '')
  const [nameError, setNameError] = useState('')
  return (
    <form
      className={roomClass('cwr-stack cwr-card')}
      onSubmit={(event) => {
        event.preventDefault()
        if (!name.trim()) {
          setNameError(t('rooms.settings.nameRequired'))
          return
        }
        setNameError('')
        void action(room.kind === 'space' ? 'space.update_meta' : 'room.update_meta', {
          name: name.trim(),
          description,
          avatar,
        }).then((result) => {
          if (succeeded(result)) notify({ message: t('rooms.saved') })
        })
      }}
    >
      <Field label={t('rooms.name')} required error={nameError || undefined}>
        {(control) => (
          <Input
            {...control}
            value={name}
            maxLength={160}
            onChange={(event) => {
              setName(event.currentTarget.value)
              if (nameError) setNameError('')
            }}
          />
        )}
      </Field>
      <Field label={t('rooms.description')}>
        {(control) => (
          <Textarea
            {...control}
            value={description}
            rows={3}
            maxLength={2048}
            onChange={(event) => setDescription(event.currentTarget.value)}
          />
        )}
      </Field>
      <Field label={t('rooms.settings.avatar')}>
        {(control) => (
          <Input
            {...control}
            type="url"
            value={avatar}
            maxLength={2048}
            onChange={(event) => setAvatar(event.currentTarget.value)}
          />
        )}
      </Field>
      <Button type="submit" size="sm" variant="primary">
        {t('rooms.save')}
      </Button>
    </form>
  )
}

function Announcement({ room, t, action }: SettingsProps) {
  const notify = useToast()
  const [text, setText] = useState(room.announcement?.content ?? '')
  return (
    <form
      className={roomClass('cwr-stack cwr-card')}
      onSubmit={(event) => {
        event.preventDefault()
        if (text.trim()) {
          void action('announcement.set', { content: text }).then((result) => {
            if (succeeded(result)) notify({ message: t('rooms.saved') })
          })
        }
      }}
    >
      <Field label={t('rooms.settings.announcement')}>
        {(control) => (
          <Textarea
            {...control}
            value={text}
            rows={3}
            maxLength={4096}
            onChange={(event) => setText(event.currentTarget.value)}
          />
        )}
      </Field>
      <div className={roomClass('cwr-row')}>
        <Button type="submit" size="sm" variant="primary" disabled={!text.trim()}>
          {t('rooms.settings.publishAnnouncement')}
        </Button>
        {room.announcement && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void action('announcement.clear')}
          >
            {t('rooms.settings.clearAnnouncement')}
          </Button>
        )}
      </div>
    </form>
  )
}

function Policies({ room, t, action }: SettingsProps) {
  const notify = useToast()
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
          if (succeeded(result)) {
            setForm({})
            notify({ message: t('rooms.saved') })
          }
        })
      }}
    >
      {booleans
        .filter(([key]) => !space || key === 'members_visible' || key === 'allow_multi_hop')
        .map(([key, label]) => (
          <Switch
            key={key}
            className={roomClass('cwr-switch')}
            checked={form[key] ?? room[key]}
            onChange={(event) => change(key, event.currentTarget.checked)}
          >
            {t(`rooms.settings.${label}`)}
          </Switch>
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
      <Button type="submit" size="sm" variant="primary" disabled={!Object.keys(form).length}>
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
                      action={() => action('ext.delete', { slot_key: slot.slot_key, key })}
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
                <Button type="submit" size="sm" variant="primary">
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
            <Button type="submit" size="sm" variant="primary">
              {t('rooms.save')}
            </Button>
          </form>
        </DisclosureRow>
      )}
    </div>
  )
}
