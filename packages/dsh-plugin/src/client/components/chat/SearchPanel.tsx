import * as React from 'react'
import { Button, CheckboxControl, Field, Select, TextInput } from '../ui.js'
import type { HumanRoomMessage } from '../../imViews.js'
import { object, scope, failureText } from './receipts.js'
import type { RoomPanelProps } from './roomPanels.js'

export function SearchPanel({
  room,
  call,
  t,
  onJump,
}: RoomPanelProps & { onJump: (m: HumanRoomMessage) => void }): React.ReactElement {
  const [query, setQuery] = React.useState(''),
    [speaker, setSpeaker] = React.useState(''),
    [tag, setTag] = React.useState(''),
    [files, setFiles] = React.useState(false)
  const [results, setResults] = React.useState<HumanRoomMessage[] | null>(null),
    [busy, setBusy] = React.useState(false),
    [error, setError] = React.useState('')
  const run = async () => {
    setBusy(true)
    setError('')
    try {
      const member = room.members.find((m) => m.member_id === speaker)
      const res = await call('im.searchMessages', {
        ...scope(room),
        query,
        has_attachments: files,
        ...(member ? { speaker_actor: member.actor, speaker_node_id: member.node_id } : {}),
        ...(tag ? { tag_id: tag } : {}),
        limit: 100,
      })
      const list = Array.isArray(res) ? res : object(res)['messages']
      setResults(
        Array.isArray(list)
          ? list.filter((m) => !m.recalled_at && m.seq >= room.history_visible_from_seq)
          : [],
      )
    } catch (e) {
      setError(failureText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        if (!busy) void run()
      }}
    >
      <Field label={t('room.search')}>
        <TextInput value={query} onChange={(e) => setQuery(e.target.value)} autoFocus />
      </Field>
      <Field label={t('room.members')}>
        <Select
          ariaLabel={t('room.members')}
          value={speaker}
          onChange={setSpeaker}
          options={[
            { value: '', label: '—' },
            ...room.members.map((m) => ({ value: m.member_id, label: m.member_id })),
          ]}
        />
      </Field>
      <Field label={t('room.tags')}>
        <Select
          ariaLabel={t('room.tags')}
          value={tag}
          onChange={setTag}
          options={[
            { value: '', label: '—' },
            ...room.tags.map((x) => ({ value: x.tag_id, label: x.name })),
          ]}
        />
      </Field>
      <CheckboxControl checked={files} onChange={setFiles} label={t('room.searchAttachments')} />
      <Button type="submit" disabled={busy}>
        {t('room.searchAction')}
      </Button>
      {error && <p role="alert">{error}</p>}
      {results?.length === 0 && <p>{t('room.searchEmpty')}</p>}
      {results?.map((m) => (
        <Button type="button" variant="ghost" key={m.message_id} onClick={() => onJump(m)}>
          {m.speaker_name || m.speaker_actor} · {m.content.slice(0, 160)}
        </Button>
      ))}
    </form>
  )
}
