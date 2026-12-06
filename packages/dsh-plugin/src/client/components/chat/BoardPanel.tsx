import * as React from 'react'
import type { HumanRoomView, ImCall } from '../../imViews.js'
import { Badge, Button, Field, TextInput } from '../ui.js'
import type { Translate } from './SpaceTagManager.js'

export function BoardPanel(props: {
  room: HumanRoomView
  call: ImCall
  t: Translate
  refresh: () => Promise<void>
}): React.ReactElement {
  const { room, call, t, refresh } = props
  const [title, setTitle] = React.useState('')
  const [content, setContent] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const entries = room.extensions['board']?.entries ?? {}
  const add = async (): Promise<void> => {
    if (busy || !title.trim()) return
    setBusy(true)
    setError(null)
    try {
      await call('im.roomAction', {
        room_id: room.room_id,
        host_node_id: room.host_node_id,
        action: 'ext.upsert',
        params: {
          slot_key: 'board',
          key: crypto.randomUUID(),
          data: { title: title.trim(), content },
        },
      })
      setTitle('')
      setContent('')
      await refresh()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <Field label={t('room.board.title')}>
        <TextInput value={title} onChange={(event) => setTitle(event.target.value)} />
      </Field>
      <Field label={t('room.board.content')}>
        <TextInput value={content} onChange={(event) => setContent(event.target.value)} />
      </Field>
      <Button small disabled={busy || !title.trim()} onClick={() => void add()}>
        {t('room.board.addItem')}
      </Button>
      {Object.entries(entries).map(([id, entry]) => (
        <section key={id}>
          <Badge>{t('room.board.info')}</Badge>
          <strong>{String((entry.data as Record<string, unknown>)?.['title'] ?? id)}</strong>
          <div>{String((entry.data as Record<string, unknown>)?.['content'] ?? '')}</div>
        </section>
      ))}
      {error ? <div role="alert">{error}</div> : null}
    </div>
  )
}
