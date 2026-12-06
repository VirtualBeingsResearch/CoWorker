import * as React from 'react'
import type { HumanRoomView, ImCall } from '../imViews.js'
import { Button, Field, TextInput } from './ui.js'
import type { Translate } from './chat/SpaceTagManager.js'

export function RoomMigrationWizard(props: {
  room: HumanRoomView
  call: ImCall
  t: Translate
  refresh: () => Promise<void>
}): React.ReactElement {
  const { room, call, t, refresh } = props
  const [target, setTarget] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const migrate = async (): Promise<void> => {
    if (busy || !target.trim() || room.role !== 'owner') return
    setBusy(true)
    setError(null)
    try {
      await call('im.roomAction', {
        room_id: room.room_id,
        host_node_id: room.host_node_id,
        action: 'room.migrate',
        params: { target_host_node_id: target.trim() },
      })
      await refresh()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section aria-label={t('room.migration.sectionTitle')}>
      <Field label={t('room.migration.targetHost')}>
        <TextInput value={target} onChange={(event) => setTarget(event.target.value)} />
      </Field>
      <Button
        small
        disabled={busy || room.role !== 'owner' || !target.trim()}
        onClick={() => void migrate()}
      >
        {t('migration.start', { count: 1 })}
      </Button>
      {error ? <div role="alert">{error}</div> : null}
    </section>
  )
}
