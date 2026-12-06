import * as React from 'react'
import { Button, Field, Select, TextInput } from '../ui.js'
import { canWriteSlot, type RoomPanelProps } from './roomPanels.js'

export function ExtensionSlotPanel({ room, call, t, refresh }: RoomPanelProps): React.ReactElement {
  const [slotKey, setSlotKey] = React.useState(Object.keys(room.extensions)[0] ?? '')
  const [entryKey, setEntryKey] = React.useState('')
  const [json, setJson] = React.useState('{}')
  const [policy, setPolicy] = React.useState('admins_only')
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const slot = room.extensions[slotKey.trim()]
  const writable = !!slot && canWriteSlot(room.role, slot)
  const apply = async (action: 'ext.upsert' | 'ext.delete' | 'ext.configure', key = entryKey) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const params =
        action === 'ext.configure'
          ? { write_policy: policy }
          : {
              key: key.trim(),
              ...(action === 'ext.upsert' ? { data: JSON.parse(json) as unknown } : {}),
            }
      await call('im.roomAction', {
        room_id: room.room_id,
        host_node_id: room.host_node_id,
        action,
        params: { slot_key: slotKey.trim(), ...params },
      })
      await refresh()
    } catch (failure) {
      setError(String(failure))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section aria-label={t('room.extension.title')}>
      {Object.values(room.extensions).map((item) => (
        <Button
          small
          key={item.slot_key}
          onClick={() => {
            setSlotKey(item.slot_key)
            setPolicy(item.write_policy)
            setEntryKey('')
            setJson('{}')
          }}
        >
          {item.slot_key}
        </Button>
      ))}
      <Field label={t('room.extension.slot')}>
        <TextInput
          value={slotKey}
          disabled={room.role !== 'owner'}
          onChange={(event) => setSlotKey(event.target.value)}
        />
      </Field>
      {room.role === 'owner' ? (
        <Field label={t('room.extension.policy')}>
          <Select
            value={policy}
            ariaLabel={t('room.extension.policy')}
            options={['members', 'admins_only', 'owner_only'].map((value) => ({
              value,
              label: t(`room.extension.policy.${value}`),
            }))}
            onChange={setPolicy}
          />
          <Button
            small
            disabled={busy || !slotKey.trim()}
            onClick={() => void apply('ext.configure')}
          >
            {t('room.extension.configure')}
          </Button>
        </Field>
      ) : null}
      {slot ? (
        <>
          <div>{t('room.extension.entries', { count: Object.keys(slot.entries).length })}</div>
          {Object.entries(slot.entries).map(([key, value]) => (
            <section key={key}>
              <strong>{key}</strong>
              <pre>{JSON.stringify(value.data, null, 2)}</pre>
              {writable ? (
                <>
                  <Button
                    small
                    onClick={() => {
                      setEntryKey(key)
                      setJson(JSON.stringify(value.data, null, 2))
                    }}
                  >
                    {t('chat.edit')}
                  </Button>
                  <Button
                    small
                    danger
                    disabled={busy}
                    onClick={() => void apply('ext.delete', key)}
                  >
                    {t('room.board.delete')}
                  </Button>
                </>
              ) : null}
            </section>
          ))}
          {writable ? (
            <>
              <Field label={t('room.extension.key')}>
                <TextInput value={entryKey} onChange={(event) => setEntryKey(event.target.value)} />
              </Field>
              <Field label={t('room.extension.data')}>
                <textarea value={json} onChange={(event) => setJson(event.target.value)} />
              </Field>
              <Button
                small
                disabled={busy || !entryKey.trim()}
                onClick={() => void apply('ext.upsert')}
              >
                {t('settings.save')}
              </Button>
            </>
          ) : null}
        </>
      ) : null}
      {error ? <div role="alert">{error}</div> : null}
    </section>
  )
}
