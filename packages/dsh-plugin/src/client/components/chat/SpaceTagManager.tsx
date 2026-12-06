import * as React from 'react'
import type { HumanRoomView, ImCall } from '../../imViews.js'
import { Badge, Button, Field, TextInput } from '../ui.js'

export type Translate = (key: string, vars?: Record<string, string | number>) => string

/** Admin/owner room tags stay in lists, profiles and spaces, never the transcript. */
export function SpaceTagManager(props: {
  room: HumanRoomView
  call: ImCall
  t: Translate
  refresh: () => Promise<void>
}): React.ReactElement {
  const { room, call, t, refresh } = props
  const [name, setName] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const manage = async (endpoint: string, payload: Record<string, unknown>): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await call(endpoint, { room_id: room.room_id, host_node_id: room.host_node_id, ...payload })
      await refresh()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section aria-label={t('room.tags')}>
      <Field label={t('room.tagName')}>
        <TextInput value={name} onChange={(event) => setName(event.target.value)} />
      </Field>
      <Button
        small
        disabled={busy || !name.trim()}
        onClick={() => {
          void manage('im.upsertSpaceTag', { name: name.trim() }).then(() => setName(''))
        }}
      >
        {t('room.tagCreate')}
      </Button>
      {room.tags.map((tag) => (
        <div key={tag.tag_id} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <Badge>{tag.name}</Badge>
          {tag.description ? <span>{tag.description}</span> : null}
          <Button
            small
            danger
            disabled={busy}
            onClick={() => void manage('im.deleteSpaceTag', { tag_id: tag.tag_id })}
          >
            {t('room.tagDelete')}
          </Button>
        </div>
      ))}
      {error ? <div role="alert">{error}</div> : null}
    </section>
  )
}
