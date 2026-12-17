import { roomClass } from './classes.js'
import { Button, Input, Select } from '../../primitives/index.js'
import { useState } from 'react'
import { Confirm, Feedback, Label } from './ui.js'
import {
  keyOf,
  succeeded,
  type FormatDate,
  type RoomAction,
  type RoomTranslate,
  type RoomView,
  type SpaceChild,
} from './types.js'

const bindingPattern = /^[a-f0-9-]{36}$/

export function ChildSpaceBinding({
  room,
  rooms,
  action,
  t,
}: {
  room: RoomView
  rooms: RoomView[]
  action: RoomAction
  t: RoomTranslate
}) {
  const parent = room.parent_space
  const [spaceId, setSpaceId] = useState('')
  const [spaceHost, setSpaceHost] = useState('')
  const [bindingId, setBindingId] = useState('')
  const [pending, setPending] = useState(false)
  const [clipboardStatus, setClipboardStatus] = useState<'copied' | 'failed'>()
  const spaces = rooms.filter(
    (candidate) => candidate.kind === 'space' && candidate.host_node_id !== room.host_node_id,
  )
  const selectedSpace = spaces.find(
    (space) => space.room_id === spaceId && space.host_node_id === spaceHost,
  )
  const roomId = parent?.room_id ?? spaceId.trim()
  const hostNodeId = parent?.host_node_id ?? spaceHost.trim()
  const valid = Boolean(roomId && hostNodeId && hostNodeId !== room.host_node_id)

  async function bind() {
    if (!valid || pending) return
    setClipboardStatus(undefined)
    setPending(true)
    try {
      const outcome = await action('room.space.bind', {
        space_room_id: roomId,
        space_host_node_id: hostNodeId,
      })
      const id = outcome?.result?.binding_id ?? outcome?.binding_id
      if (succeeded(outcome) && typeof id === 'string' && bindingPattern.test(id)) setBindingId(id)
    } finally {
      setPending(false)
    }
  }

  async function unbind() {
    if (pending) return
    setPending(true)
    try {
      const outcome = await action('room.space.unbind', {})
      if (succeeded(outcome) && (outcome?.result?.unbound ?? outcome?.unbound) === true) {
        setBindingId('')
        setClipboardStatus(undefined)
      }
    } finally {
      setPending(false)
    }
  }

  return (
    <details className={roomClass('cwr-card')}>
      <summary>{t('rooms.management.title')}</summary>
      <div className={roomClass('cwr-stack')}>
        <p>{t('rooms.management.childHelp')}</p>
        <p className={roomClass('cwim-muted')}>{t('rooms.management.pairing')}</p>
        {!parent && spaces.length > 0 && (
          <Label title={t('rooms.management.knownSpace')}>
            <Select
              value={selectedSpace ? keyOf(selectedSpace) : ''}
              disabled={pending}
              onChange={(nextValue) => {
                const space = spaces.find((candidate) => keyOf(candidate) === nextValue)
                setSpaceId(space?.room_id ?? '')
                setSpaceHost(space?.host_node_id ?? '')
                setBindingId('')
                setClipboardStatus(undefined)
              }}
              options={[
                { value: '', label: t('rooms.management.manualSpace') },
                ...spaces.map((space) => ({
                  value: keyOf(space),
                  label: `${space.name} · ${space.host_node_id}`,
                })),
              ]}
            />
          </Label>
        )}
        <div className={roomClass('cwr-grid')}>
          <Label title={t('rooms.management.spaceId')}>
            <Input
              value={parent?.room_id ?? spaceId}
              readOnly={Boolean(parent) || pending}
              maxLength={160}
              spellCheck={false}
              onChange={(event) => {
                setSpaceId(event.currentTarget.value)
                setBindingId('')
                setClipboardStatus(undefined)
              }}
            />
          </Label>
          <Label title={t('rooms.management.spaceHost')}>
            <Input
              value={parent?.host_node_id ?? spaceHost}
              readOnly={Boolean(parent) || pending}
              maxLength={160}
              spellCheck={false}
              onChange={(event) => {
                setSpaceHost(event.currentTarget.value)
                setBindingId('')
                setClipboardStatus(undefined)
              }}
            />
          </Label>
        </div>
        <div className={roomClass('cwr-row')}>
          {parent ? (
            <Button type="button" disabled={pending} onClick={() => void bind()}>
              {t('rooms.management.showToken')}
            </Button>
          ) : (
            <Confirm
              label={t('rooms.management.bind')}
              question={t('rooms.management.bindConfirm')}
              action={() => void bind()}
              t={t}
              disabled={!valid || pending}
            />
          )}
          {(parent || bindingId) && (
            <Confirm
              label={t('rooms.management.unbind')}
              question={t('rooms.management.unbindConfirm')}
              action={() => void unbind()}
              t={t}
              disabled={pending}
            />
          )}
        </div>
        {bindingId && (
          <>
            <Label title={t('rooms.management.bindingId')}>
              <Input
                value={bindingId}
                readOnly
                spellCheck={false}
                onFocus={(event) => event.currentTarget.select()}
              />
            </Label>
            <Button
              type="button"
              onClick={() => {
                void (async () => {
                  try {
                    await navigator.clipboard.writeText(bindingId)
                    setClipboardStatus('copied')
                  } catch {
                    setClipboardStatus('failed')
                  }
                })()
              }}
            >
              {t('rooms.management.copy')}
            </Button>
            {clipboardStatus && (
              <Feedback
                text={t(
                  clipboardStatus === 'copied'
                    ? 'rooms.management.copied'
                    : 'rooms.management.copyFailed',
                )}
              />
            )}
          </>
        )}
      </div>
    </details>
  )
}

type ManagementState = { managed: boolean; applied: boolean; version?: number; expiresAt?: number }

export function CrossHostManagement({
  child,
  action,
  t,
  format,
}: {
  child: SpaceChild
  action: RoomAction
  t: RoomTranslate
  format: FormatDate
}) {
  const [bindingId, setBindingId] = useState('')
  const [pending, setPending] = useState(false)
  const [status, setStatus] = useState<ManagementState>()
  const [stopRequested, setStopRequested] = useState(false)
  const params = { room_id: child.room_id, host_node_id: child.host_node_id }

  async function readStatus() {
    const outcome = await action('space.room.management', params)
    const result = outcome?.result ?? outcome
    if (
      !succeeded(outcome) ||
      typeof result?.managed !== 'boolean' ||
      typeof result.applied !== 'boolean'
    )
      return
    setStatus({
      managed: result.managed,
      applied: result.applied,
      version: typeof result.version === 'number' ? result.version : undefined,
      expiresAt: typeof result.expires_at === 'number' ? result.expires_at : undefined,
    })
  }

  async function refresh() {
    if (pending) return
    setPending(true)
    try {
      await readStatus()
    } finally {
      setPending(false)
    }
  }

  async function change(next: string | null) {
    if (pending || (next !== null && !bindingPattern.test(next))) return
    setPending(true)
    try {
      const outcome = await action('space.room.manage', { ...params, binding_id: next })
      const result = outcome?.result ?? outcome
      if (!succeeded(outcome) || typeof result?.managed !== 'boolean') return
      setBindingId('')
      setStatus({ managed: result.managed, applied: false })
      setStopRequested(next === null && !result.managed)
      await readStatus()
    } finally {
      setPending(false)
    }
  }

  return (
    <details
      onToggle={(event) => {
        if (event.currentTarget.open && !status) void refresh()
      }}
    >
      <summary>{t('rooms.management.title')}</summary>
      <div className={roomClass('cwr-stack')}>
        <p>{t('rooms.management.spaceHelp')}</p>
        <div className={roomClass('cwr-row')}>
          <Feedback
            text={t(
              status?.applied
                ? 'rooms.management.applied'
                : status?.managed
                  ? 'rooms.management.awaiting'
                  : status
                    ? 'rooms.management.disabled'
                    : 'rooms.management.unknown',
            )}
          />
          <Button type="button" disabled={pending} onClick={() => void refresh()}>
            {t(pending ? 'rooms.working' : 'rooms.management.refresh')}
          </Button>
        </div>
        {status?.applied && (
          <div className={roomClass('cwr-row')}>
            {status.version !== undefined && (
              <span>{t('rooms.management.version', { version: status.version })}</span>
            )}
            {status.expiresAt !== undefined && (
              <span>{t('rooms.management.expires', { date: format(status.expiresAt) })}</span>
            )}
          </div>
        )}
        {stopRequested && !status?.managed && <p>{t('rooms.management.stopHelp')}</p>}
        <form
          className={roomClass('cwr-stack')}
          onSubmit={(event) => {
            event.preventDefault()
            void change(bindingId.trim())
          }}
        >
          <Label title={t('rooms.management.bindingId')}>
            <Input
              type="password"
              autoComplete="off"
              value={bindingId}
              maxLength={36}
              spellCheck={false}
              disabled={pending}
              onChange={(event) => setBindingId(event.currentTarget.value)}
            />
          </Label>
          <Button type="submit" disabled={pending || !bindingPattern.test(bindingId.trim())}>
            {t('rooms.management.enable')}
          </Button>
        </form>
        {(status?.managed || !status) && (
          <Confirm
            label={t('rooms.management.stop')}
            question={t('rooms.management.stopConfirm')}
            action={() => void change(null)}
            t={t}
            disabled={pending}
          />
        )}
      </div>
    </details>
  )
}
