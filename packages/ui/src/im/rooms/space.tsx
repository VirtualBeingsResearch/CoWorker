import { roomClass } from './classes.js'
import { Button, Checkbox, Input, Select } from '../../primitives/index.js'
import { useEffect, useRef, useState } from 'react'
import { rosterHidden, rosterMembers, rosterNames, type ProfileSource } from './memberProfile.js'
import { MemberProfileButton } from './memberProfileCard.js'
import { CrossHostManagement } from './spaceManagement.js'
import { Check, Confirm, Feedback, Label, RoomSection } from './ui.js'
import {
  KINDS,
  keyOf,
  localizedOutcome,
  matchesTags,
  succeeded,
  type ActorMember,
  type FormatDate,
  type RoomAction,
  type RoomKind,
  type RoomTag,
  type RoomTranslate,
  type RoomView,
  type SpaceChild,
} from './types.js'

export function Tags({ tags, ids, t }: { tags: RoomTag[]; ids: string[]; t: RoomTranslate }) {
  const selected = tags.filter((tag) => ids.includes(tag.tag_id))
  return selected.length ? (
    <ul className={roomClass('cwr-tags')}>
      {selected.map((tag) => (
        <li key={tag.tag_id} title={tag.description}>
          <bdi>{tag.name}</bdi>
        </li>
      ))}
    </ul>
  ) : (
    <p className={roomClass('cwim-muted')}>{t('rooms.space.noTags')}</p>
  )
}

function TagSelect({
  title,
  tags,
  ids,
  onChange,
}: {
  title: string
  tags: RoomTag[]
  ids: string[]
  onChange: (ids: string[]) => void
}) {
  if (!tags.length) return null
  return (
    <fieldset className={roomClass('cwr-tag-select')}>
      <legend>{title}</legend>
      {tags.map((tag) => (
        <Check
          key={tag.tag_id}
          label={tag.name}
          checked={ids.includes(tag.tag_id)}
          change={(enabled) =>
            onChange(enabled ? [...ids, tag.tag_id] : ids.filter((id) => id !== tag.tag_id))
          }
        />
      ))}
    </fieldset>
  )
}

export function SpaceOverview({
  room,
  rooms,
  select,
  action,
  t,
  localNodeId,
  format,
  newRoomId,
}: {
  room: RoomView
  rooms: RoomView[]
  select: (key: string) => void
  action: RoomAction
  t: RoomTranslate
  localNodeId: string
  format: FormatDate
  newRoomId: () => string
}) {
  const [preview, setPreview] = useState<string[] | null>(null)
  const canManage = !room.archived && room.role !== 'member'
  const canPreview = room.role !== 'member' && room.tags.length > 0
  const previewing = canPreview && preview !== null
  const children = room.visible_rooms.filter((child) => !previewing || matchesTags(child, preview))
  return (
    <div className={roomClass('cwr-stack')}>
      {room.description && (
        <p className={roomClass('cwr-text')} dir="auto">
          {room.description}
        </p>
      )}
      <RoomSection title={t('rooms.space.myTags')}>
        <Tags tags={room.tags} ids={room.self_tag_ids} t={t} />
      </RoomSection>
      <RoomSection title={t('rooms.space.rooms')}>
        {canPreview && (
          <div className={roomClass('cwr-card cwr-stack')}>
            {previewing && (
              <TagSelect
                title={t('rooms.space.preview')}
                tags={room.tags}
                ids={preview}
                onChange={setPreview}
              />
            )}
            <Button
              type="button"
              className={roomClass('cwr-start')}
              aria-expanded={previewing}
              onClick={() => setPreview(previewing ? null : [])}
            >
              {t(previewing ? 'rooms.space.previewOff' : 'rooms.space.preview')}
            </Button>
            {previewing && (
              <p className={roomClass('cwim-muted')} role="status">
                {t('rooms.space.previewCount', { count: children.length })}
              </p>
            )}
          </div>
        )}
        {children.length === 0 && (
          <p className={roomClass('cwim-muted')}>
            {t(previewing ? 'rooms.space.none' : 'rooms.space.noRooms')}
          </p>
        )}
        <ul className={roomClass('cwr-list')}>
          {children.map((child) => {
            const joined = rooms.some((entry) => keyOf(entry) === keyOf(child))
            return (
              <li key={keyOf(child)} className={roomClass('cwr-card')}>
                <div className={roomClass('cwr-row cwr-space-room-heading')}>
                  <strong>
                    <bdi>{child.name}</bdi>
                  </strong>
                  <span className={roomClass('cwim-muted')}>{t(`rooms.kind.${child.kind}`)}</span>
                  {joined && !previewing && (
                    <Button
                      type="button"
                      aria-label={t('rooms.space.openNamed', { name: child.name })}
                      onClick={() => select(keyOf(child))}
                    >
                      {t('rooms.space.openChild')}
                    </Button>
                  )}
                </div>
                {!joined && !previewing && (
                  <p className={roomClass('cwim-muted')}>
                    {t(
                      child.host_node_id === room.host_node_id
                        ? 'rooms.space.syncLocalChild'
                        : 'rooms.space.syncChild',
                    )}
                  </p>
                )}
                {canManage && !previewing && (
                  <ChildAccess child={child} tags={room.tags} t={t} action={action} />
                )}
                {canManage && !previewing && child.host_node_id !== room.host_node_id && (
                  <CrossHostManagement {...{ child, action, t, format }} />
                )}
              </li>
            )
          })}
        </ul>
        <p className={roomClass('cwim-muted')}>{t('rooms.space.tagVisibility')}</p>
        {canManage && !previewing && (
          <>
            <ChildForm
              room={room}
              rooms={rooms}
              action={action}
              t={t}
              canCreate={room.host_node_id === localNodeId}
              newRoomId={newRoomId}
            />
            <ExternalChildForm room={room} action={action} t={t} />
          </>
        )}
      </RoomSection>
      {canManage && (
        <RoomSection title={t('rooms.space.manageTags')}>
          {room.tags.map((tag) => (
            <TagForm key={JSON.stringify(tag)} tag={tag} room={room} t={t} action={action} />
          ))}
          <TagForm room={room} t={t} action={action} />
        </RoomSection>
      )}
    </div>
  )
}

function ChildAccess({
  child,
  tags,
  t,
  action,
}: {
  child: SpaceChild
  tags: RoomTag[]
  t: RoomTranslate
  action: RoomAction
}) {
  const [draft, setDraft] = useState<{ ids: string[]; match: 'any' | 'all' }>()
  const [pending, setPending] = useState(false)
  const [feedback, setFeedback] = useState<string>()
  const { ids, match } = draft ?? { ids: child.access_tags, match: child.tag_match_mode }
  return (
    <details>
      <summary>{t('rooms.space.access')}</summary>
      <form
        className={roomClass('cwr-stack')}
        onSubmit={async (event) => {
          event.preventDefault()
          if (pending || !draft) return
          setPending(true)
          setFeedback(undefined)
          try {
            const result = await action('space.room.set_tags', {
              room_id: child.room_id,
              host_node_id: child.host_node_id,
              access_tags: ids,
              tag_match_mode: match,
            })
            setFeedback(localizedOutcome(t, result) ?? t('rooms.err.failed'))
            if (succeeded(result)) setDraft(undefined)
          } finally {
            setPending(false)
          }
        }}
      >
        <fieldset className={roomClass('cwr-stack')} disabled={pending}>
          <legend>{t('rooms.space.access')}</legend>
          <TagSelect
            title={t('rooms.space.manageTags')}
            tags={tags}
            ids={ids}
            onChange={(next) => {
              setDraft({ ids: next, match })
              setFeedback(undefined)
            }}
          />
          <TagMatch
            t={t}
            match={match}
            setMatch={(next) => {
              setDraft({ ids, match: next })
              setFeedback(undefined)
            }}
          />
          {!ids.length && <p className={roomClass('cwim-muted')}>{t('rooms.space.everyone')}</p>}
          <Button className={roomClass('cwr-start')} type="submit" disabled={!draft}>
            {t(pending ? 'rooms.working' : 'rooms.save')}
          </Button>
        </fieldset>
        <Feedback text={feedback} />
      </form>
    </details>
  )
}

function TagMatch({
  t,
  match,
  setMatch,
}: {
  t: RoomTranslate
  match: 'any' | 'all'
  setMatch: (value: 'any' | 'all') => void
}) {
  return (
    <Label title={t('rooms.space.match')}>
      <Select
        value={match}
        onChange={(nextValue) => setMatch(nextValue === 'all' ? 'all' : 'any')}
        options={[
          { value: 'any', label: t('rooms.space.any') },
          { value: 'all', label: t('rooms.space.all') },
        ]}
      />
    </Label>
  )
}

function ChildForm({
  room,
  rooms,
  t,
  action,
  canCreate,
  newRoomId,
}: {
  room: RoomView
  rooms: RoomView[]
  t: RoomTranslate
  action: RoomAction
  canCreate: boolean
  newRoomId: () => string
}) {
  const [kind, setKind] = useState<Exclude<RoomKind, 'space'>>('group')
  const [name, setName] = useState('')
  const [existing, setExisting] = useState('')
  const [ids, setIds] = useState<string[]>([])
  const [match, setMatch] = useState<'any' | 'all'>('any')
  const attachable = rooms.filter(
    (candidate) =>
      candidate.kind !== 'space' &&
      candidate.role === 'owner' &&
      !candidate.parent_space &&
      !room.visible_rooms.some((child) => keyOf(child) === keyOf(candidate)),
  )
  const selected = attachable.find((entry) => keyOf(entry) === existing)
  if (!canCreate && !attachable.length) return null
  return (
    <details className={roomClass('cwr-card')}>
      <summary>{t(canCreate ? 'rooms.space.createChild' : 'rooms.space.attachChild')}</summary>
      <form
        className={roomClass('cwr-stack')}
        onSubmit={(event) => {
          event.preventDefault()
          if (!selected && (!canCreate || !name.trim() || existing)) return
          const params = selected
            ? {
                room_id: selected.room_id,
                host_node_id: selected.host_node_id,
                kind: selected.kind,
                name: selected.name,
              }
            : { room_id: newRoomId(), kind, name: name.trim() }
          void action(selected ? 'space.room.attach' : 'space.room.create', {
            ...params,
            access_tags: ids,
            tag_match_mode: match,
          }).then((result) => {
            if (succeeded(result)) {
              setName('')
              setExisting('')
              setIds([])
            }
          })
        }}
      >
        {!!attachable.length && (
          <Label title={t('rooms.space.attachChild')}>
            <Select
              value={existing}
              onChange={(nextValue) => setExisting(nextValue)}
              options={[
                { value: '', label: t(canCreate ? 'rooms.space.createChild' : 'rooms.search.all') },
                ...attachable.map((entry) => ({ value: keyOf(entry), label: entry.name })),
              ]}
            />
          </Label>
        )}
        {canCreate && !existing && (
          <div className={roomClass('cwr-grid')}>
            <Label title={t('rooms.name')}>
              <Input
                value={name}
                onChange={(event) => setName(event.currentTarget.value)}
                maxLength={160}
                required
              />
            </Label>
            <Label title={t('rooms.kind')}>
              <Select
                value={kind}
                onChange={(nextValue) => setKind(nextValue as typeof kind)}
                options={[
                  ...KINDS.filter((value) => value !== 'space').map((value) => ({
                    value: value,
                    label: t(`rooms.kind.${value}`),
                  })),
                ]}
              />
            </Label>
          </div>
        )}
        <TagSelect title={t('rooms.space.access')} tags={room.tags} ids={ids} onChange={setIds} />
        <TagMatch t={t} match={match} setMatch={setMatch} />
        <Button
          variant="primary"
          type="submit"
          disabled={!selected && (!canCreate || !name.trim() || Boolean(existing))}
        >
          {t(existing || !canCreate ? 'rooms.space.attachChild' : 'rooms.space.createChild')}
        </Button>
      </form>
    </details>
  )
}

function ExternalChildForm({
  room,
  t,
  action,
}: {
  room: RoomView
  t: RoomTranslate
  action: RoomAction
}) {
  const [kind, setKind] = useState<Exclude<RoomKind, 'space'>>('group')
  const [ids, setIds] = useState<string[]>([])
  const [match, setMatch] = useState<'any' | 'all'>('any')
  const [pending, setPending] = useState(false)
  return (
    <details className={roomClass('cwr-card')}>
      <summary>{t('rooms.management.attachExternal')}</summary>
      <form
        className={roomClass('cwr-stack')}
        onSubmit={async (event) => {
          event.preventDefault()
          if (pending) return
          const form = event.currentTarget
          const fields = new FormData(form)
          const roomId = String(fields.get('room') ?? '').trim()
          const host = String(fields.get('host') ?? '').trim()
          const name = String(fields.get('name') ?? '').trim()
          if (!roomId || !host || host === room.host_node_id || !name) return
          setPending(true)
          try {
            const outcome = await action('space.room.attach', {
              room_id: roomId,
              host_node_id: host,
              name,
              kind,
              access_tags: ids,
              tag_match_mode: match,
            })
            if ((outcome?.result?.child ?? outcome?.child) && succeeded(outcome)) {
              form.reset()
              setIds([])
              setMatch('any')
              setKind('group')
            }
          } finally {
            setPending(false)
          }
        }}
      >
        <div className={roomClass('cwr-grid')}>
          <Label title={t('rooms.management.childId')}>
            <Input name="room" required maxLength={160} spellCheck={false} readOnly={pending} />
          </Label>
          <Label title={t('rooms.host')}>
            <Input
              name="host"
              required
              maxLength={160}
              spellCheck={false}
              readOnly={pending}
              onChange={(event) =>
                event.currentTarget.setCustomValidity(
                  event.currentTarget.value.trim() === room.host_node_id
                    ? t('rooms.management.otherHost')
                    : '',
                )
              }
            />
          </Label>
        </div>
        <div className={roomClass('cwr-grid')}>
          <Label title={t('rooms.name')}>
            <Input name="name" required maxLength={120} readOnly={pending} />
          </Label>
          <Label title={t('rooms.kind')}>
            <Select
              value={kind}
              disabled={pending}
              onChange={(nextValue) => setKind(nextValue as typeof kind)}
              options={[
                ...KINDS.filter((option) => option !== 'space').map((option) => ({
                  value: option,
                  label: t(`rooms.kind.${option}`),
                })),
              ]}
            />
          </Label>
        </div>
        <TagSelect title={t('rooms.space.access')} tags={room.tags} ids={ids} onChange={setIds} />
        <TagMatch t={t} match={match} setMatch={setMatch} />
        <Button type="submit" disabled={pending}>
          {t(pending ? 'rooms.working' : 'rooms.space.attachChild')}
        </Button>
      </form>
    </details>
  )
}

function TagForm({
  tag,
  room,
  t,
  action,
}: {
  tag?: RoomTag
  room: RoomView
  t: RoomTranslate
  action: RoomAction
}) {
  const [name, setName] = useState(tag?.name ?? '')
  const [color, setColor] = useState(tag?.color ?? '')
  const [description, setDescription] = useState(tag?.description ?? '')
  return (
    <details className={roomClass('cwr-card')}>
      <summary>{tag ? <bdi>{tag.name}</bdi> : t('rooms.space.tagCreate')}</summary>
      <form
        className={roomClass('cwr-stack')}
        onSubmit={(event) => {
          event.preventDefault()
          if (!name.trim()) return
          void action(tag ? 'space.tag.update' : 'space.tag.create', {
            tag_id: tag?.tag_id,
            name: name.trim(),
            ...(color ? { color } : {}),
            description,
          }).then((result) => {
            if (!tag && succeeded(result)) {
              setName('')
              setColor('')
              setDescription('')
            }
          })
        }}
      >
        {tag && (
          <p className={roomClass('cwim-muted')}>
            {t('rooms.space.tagUsage', {
              members: room.members.filter((member) => member.tag_ids.includes(tag.tag_id)).length,
              rooms: room.visible_rooms.filter((child) => child.access_tags.includes(tag.tag_id))
                .length,
            })}
          </p>
        )}
        <div className={roomClass('cwr-grid')}>
          <Label title={t('rooms.space.tagName')}>
            <Input
              value={name}
              onChange={(event) => setName(event.currentTarget.value)}
              maxLength={80}
              required
            />
          </Label>
          <Label title={t('rooms.space.tagColor')}>
            <Input
              value={color}
              onChange={(event) => setColor(event.currentTarget.value)}
              pattern="#[0-9A-Fa-f]{6}"
              placeholder="#3668AB"
            />
          </Label>
        </div>
        <Label title={t('rooms.description')}>
          <Input
            value={description}
            onChange={(event) => setDescription(event.currentTarget.value)}
            maxLength={256}
          />
        </Label>
        <div className={roomClass('cwr-row')}>
          <Button type="submit">{t('rooms.save')}</Button>
          {tag && (
            <Confirm
              label={t('rooms.delete')}
              question={t('rooms.space.tagDeleteConfirm')}
              t={t}
              action={() => void action('space.tag.delete', { tag_id: tag.tag_id })}
            />
          )}
        </div>
      </form>
    </details>
  )
}

const SPACE_TAG_BATCH_LIMIT = 64

export function MemberList({
  room,
  ownId,
  t,
  action,
  onProfile,
}: {
  room: RoomView
  ownId: string
  t: RoomTranslate
  action: RoomAction
  onProfile: (source: ProfileSource) => void
}) {
  const [filter, setFilter] = useState('')
  const [batchMode, setBatchMode] = useState(false)
  const [selection, setSelection] = useState<ReadonlySet<string>>(() => new Set())
  const [batchTag, setBatchTag] = useState('')
  const [operation, setOperation] = useState<'add' | 'remove'>('add')
  const [saving, setSaving] = useState(false)
  const [batchFeedback, setBatchFeedback] = useState<string>()
  const batchStatus = useRef<HTMLParagraphElement>(null)
  const submitting = useRef(false)
  const batchFields = useRef<HTMLInputElement>(null)
  const hidden = rosterHidden(room)
  const filterTag = !hidden && room.tags.some((tag) => tag.tag_id === filter) ? filter : ''
  const members = rosterMembers(room, ownId).filter(
    (member) => !filterTag || member.tag_ids.includes(filterTag),
  )
  const canBatch =
    !room.archived && room.kind === 'space' && room.role !== 'member' && room.tags.length > 0
  const batch = canBatch && batchMode
  const visibleMemberIds = new Set(members.map((member) => member.member_id))
  const selectedIds = [...selection].filter((id) => visibleMemberIds.has(id))
  const tag = room.tags.find((item) => item.tag_id === batchTag)
  const names = rosterNames(room)
  useEffect(() => {
    if (selectedIds.length === selection.size) return
    setSelection(new Set(selectedIds))
  }, [selectedIds, selection])

  async function submitBatch() {
    if (!batch || !tag || !selectedIds.length || submitting.current) return
    submitting.current = true
    setSaving(true)
    setBatchFeedback(t('rooms.working'))
    requestAnimationFrame(() => batchStatus.current?.focus({ preventScroll: true }))
    try {
      const outcome = await action('space.member.patch_tags', {
        member_ids: selectedIds,
        tag_id: tag.tag_id,
        operation,
      })
      const count = outcome?.result?.changed_count ?? outcome?.changed_count
      if (outcome?.status === 'accepted' && !outcome.error_code) {
        setSelection(new Set())
        setBatchFeedback(
          typeof count === 'number' ? t('rooms.space.batchChanged', { count }) : t('rooms.saved'),
        )
      } else {
        setBatchFeedback(localizedOutcome(t, outcome) ?? t('rooms.err.failed'))
      }
    } finally {
      submitting.current = false
      setSaving(false)
    }
  }

  return (
    <div className={roomClass('cwr-stack')}>
      {hidden && <p className={roomClass('cwim-muted')}>{t('rooms.member.hidden')}</p>}
      <div className={roomClass('cwr-row')}>
        {!hidden && !!room.tags.length && (
          <Label title={t('rooms.space.filter')}>
            <Select
              value={filterTag}
              disabled={saving}
              onChange={(nextValue) => {
                setFilter(nextValue)
                setSelection(new Set())
              }}
              options={[
                { value: '', label: t('rooms.search.all') },
                ...room.tags.map((item) => ({ value: item.tag_id, label: item.name })),
              ]}
            />
          </Label>
        )}
        {canBatch && (
          <Button
            type="button"
            aria-expanded={batch}
            disabled={saving}
            onClick={() => {
              setBatchMode(!batch)
              setSelection(new Set())
              if (!batch) requestAnimationFrame(() => batchFields.current?.focus())
            }}
          >
            {t(batch ? 'rooms.space.batchClose' : 'rooms.space.batchOpen')}
          </Button>
        )}
      </div>
      {batch && (
        <div className={roomClass('cwr-card cwr-stack')}>
          <p role="status">
            {t('rooms.space.batchCount', { count: selectedIds.length, max: SPACE_TAG_BATCH_LIMIT })}
          </p>
          <div className={roomClass('cwr-grid')}>
            <Label title={t('rooms.space.batchTag')}>
              <Select
                triggerRef={batchFields}
                value={tag?.tag_id ?? ''}
                disabled={saving}
                onChange={(nextValue) => setBatchTag(nextValue)}
                options={[
                  { value: '', label: t('rooms.space.batchChoose') },
                  ...room.tags.map((item) => ({ value: item.tag_id, label: item.name })),
                ]}
              />
            </Label>
            <Label title={t('rooms.space.batchOperation')}>
              <Select
                value={operation}
                disabled={saving}
                onChange={(nextValue) => setOperation(nextValue === 'remove' ? 'remove' : 'add')}
                options={[
                  { value: 'add', label: t('rooms.space.batchAdd') },
                  { value: 'remove', label: t('rooms.space.batchRemove') },
                ]}
              />
            </Label>
          </div>
          <div className={roomClass('cwr-row')}>
            <Confirm
              key={JSON.stringify([operation, tag?.tag_id, selectedIds])}
              label={t(saving ? 'rooms.working' : 'rooms.space.batchApply')}
              question={t(
                operation === 'add'
                  ? 'rooms.space.batchConfirmAdd'
                  : 'rooms.space.batchConfirmRemove',
                { tag: tag?.name ?? '', count: selectedIds.length },
              )}
              disabled={saving || !tag || !selectedIds.length}
              action={() => void submitBatch()}
              t={t}
            />
            <Button
              type="button"
              disabled={saving || !selectedIds.length}
              onClick={() => setSelection(new Set())}
            >
              {t('rooms.space.batchClear')}
            </Button>
          </div>
          <p ref={batchStatus} tabIndex={-1} className={roomClass('cwr-feedback')} role="status">
            {batchFeedback}
          </p>
        </div>
      )}
      {!members.length && (
        <p className={roomClass('cwim-muted')}>{t('rooms.space.noMembersMatch')}</p>
      )}
      <ul className={roomClass('cwr-list')}>
        {members.map((member) => (
          <li className={roomClass('cwr-card')} key={member.member_id}>
            <div className={roomClass('cwr-row')}>
              {batch && (
                <Checkbox
                  aria-label={t('rooms.space.batchSelectMember', {
                    member: names.get(member.member_id) ?? member.member_id,
                  })}
                  checked={selection.has(member.member_id)}
                  disabled={
                    saving ||
                    (!selection.has(member.member_id) &&
                      selectedIds.length >= SPACE_TAG_BATCH_LIMIT)
                  }
                  onChange={(event) => {
                    const checked = event.currentTarget.checked
                    setSelection((current) => {
                      const next = new Set([...current].filter((id) => visibleMemberIds.has(id)))
                      if (checked && next.size < SPACE_TAG_BATCH_LIMIT) next.add(member.member_id)
                      if (!checked) next.delete(member.member_id)
                      return next
                    })
                  }}
                />
              )}
              <MemberProfileButton
                name={names.get(`${member.actor}@${member.node_id}`) ?? member.member_id}
                onOpen={() => onProfile({ memberId: member.member_id })}
                t={t}
              />
              <span>{t(`rooms.role.${member.role}`)}</span>
            </div>
            {!!room.tags.length && (!hidden || member.member_id === ownId) && (
              <Tags tags={room.tags} ids={member.tag_ids} t={t} />
            )}
            {!room.archived &&
              room.kind === 'space' &&
              room.role !== 'member' &&
              !!room.tags.length && (
                <AssignTags
                  key={JSON.stringify(member.tag_ids)}
                  member={member}
                  tags={room.tags}
                  action={action}
                  t={t}
                />
              )}
            {!room.archived &&
              room.role !== 'member' &&
              member.role !== 'owner' &&
              member.member_id !== ownId && (
                <div className={roomClass('cwr-row')}>
                  {(room.role === 'owner' || member.role === 'member') && (
                    <Confirm
                      label={t('rooms.member.remove')}
                      question={t('rooms.member.removeConfirm', { member: member.member_id })}
                      action={() =>
                        void action(room.kind === 'space' ? 'space.members.kick' : 'members.kick', {
                          member_id: member.member_id,
                        })
                      }
                      t={t}
                    />
                  )}
                  {room.role === 'owner' && (
                    <>
                      <Button
                        type="button"
                        onClick={() =>
                          void action(
                            room.kind === 'space' ? 'space.members.set_role' : 'members.set_role',
                            {
                              member_id: member.member_id,
                              role: member.role === 'admin' ? 'member' : 'admin',
                            },
                          )
                        }
                      >
                        {t(
                          member.role === 'admin' ? 'rooms.member.demote' : 'rooms.member.promote',
                        )}
                      </Button>
                      <Confirm
                        label={t('rooms.member.transfer')}
                        question={t('rooms.member.transferConfirm', { member: member.member_id })}
                        action={() =>
                          void action(
                            room.kind === 'space' ? 'space.transfer_owner' : 'room.transfer_owner',
                            { member_id: member.member_id },
                          )
                        }
                        t={t}
                      />
                    </>
                  )}
                </div>
              )}
          </li>
        ))}
      </ul>
    </div>
  )
}

function AssignTags({
  member,
  tags,
  t,
  action,
}: {
  member: ActorMember
  tags: RoomTag[]
  t: RoomTranslate
  action: RoomAction
}) {
  const [ids, setIds] = useState(member.tag_ids)
  return (
    <details>
      <summary>{t('rooms.space.assign')}</summary>
      <form
        className={roomClass('cwr-stack')}
        onSubmit={(event) => {
          event.preventDefault()
          void action('space.member.set_tags', { member_id: member.member_id, tag_ids: ids })
        }}
      >
        <TagSelect title={t('rooms.space.assign')} tags={tags} ids={ids} onChange={setIds} />
        <Button type="submit">{t('rooms.save')}</Button>
      </form>
    </details>
  )
}
