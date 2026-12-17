import { roomClass } from './classes.js'
import { Button, Input, Select } from '../../primitives/index.js'
import { useId, useRef, useState } from 'react'
import { succeeded, type RoomAction, type RoomTranslate, type RoomView } from './types.js'
import { Confirm, Label } from './ui.js'

const statuses = ['todo', 'doing', 'done'] as const
type Status = (typeof statuses)[number]
type Card = { title: string; status: Status; message_id?: string }

function cardOf(data: unknown): Card | undefined {
  if (
    !data ||
    typeof data !== 'object' ||
    !('title' in data) ||
    typeof data.title !== 'string' ||
    !('status' in data)
  )
    return
  const status = statuses.find((entry) => entry === data.status)
  if (!status) return
  return {
    title: data.title,
    status,
    ...('message_id' in data && typeof data.message_id === 'string'
      ? { message_id: data.message_id }
      : {}),
  }
}

export function Board({
  slot,
  room,
  write,
  t,
  action,
}: {
  slot: RoomView['extensions'][string]
  room: RoomView
  write: boolean
  t: RoomTranslate
  action: RoomAction
}) {
  const [title, setTitle] = useState('')
  const [link, setLink] = useState('')
  const [expanded, setExpanded] = useState<string>()
  const id = useId()
  const sequence = useRef(0)
  const entries = Object.entries(slot.entries)
  const cards = entries.flatMap(([key, entry]) => {
    const card = cardOf(entry.data)
    return card ? [{ key, card }] : []
  })
  function update(key: string, data: Card) {
    return action('ext.upsert', { slot_key: slot.slot_key, key, data })
  }
  return (
    <div className={roomClass('cwr-stack')}>
      <div className={roomClass('cwr-grid')}>
        {statuses.map((status) => (
          <section
            key={status}
            className={roomClass('cwr-card cwr-stack')}
            onDragOver={
              write
                ? (event) => {
                    if (event.dataTransfer.types.includes('application/x-coworker-board-card'))
                      event.preventDefault()
                  }
                : undefined
            }
            onDrop={
              write
                ? (event) => {
                    event.preventDefault()
                    const key = event.dataTransfer.getData('application/x-coworker-board-card')
                    const card = cards.find((entry) => entry.key === key)?.card
                    if (card && card.status !== status) void update(key, { ...card, status })
                  }
                : undefined
            }
          >
            <strong>{t(`rooms.board.${status}`)}</strong>
            {cards
              .filter((entry) => entry.card.status === status)
              .map(({ key, card }) => {
                const message = room.messages.find(
                  (item) => item.message_id === card.message_id && !item.recalled_at,
                )
                return (
                  <article
                    className={roomClass('cwr-card cwr-stack')}
                    key={key}
                    draggable={write}
                    onDragStart={(event) => {
                      void event.dataTransfer.setData('application/x-coworker-board-card', key)
                      event.dataTransfer.effectAllowed = 'move'
                    }}
                  >
                    <bdi>{card.title}</bdi>
                    {message && (
                      <Button
                        type="button"
                        aria-expanded={expanded === key}
                        onClick={() => setExpanded(expanded === key ? undefined : key)}
                      >
                        {t('rooms.board.source')}
                      </Button>
                    )}
                    {message && expanded === key && (
                      <blockquote>
                        <bdi>{message.content}</bdi>
                      </blockquote>
                    )}
                    {write && (
                      <>
                        <Label title={t('rooms.board.move')}>
                          <Select
                            value={status}
                            onChange={(nextValue) => {
                              const next = statuses.find((entry) => entry === nextValue)
                              if (next) void update(key, { ...card, status: next })
                            }}
                            options={[
                              ...statuses.map((entry) => ({
                                value: entry,
                                label: t(`rooms.board.${entry}`),
                              })),
                            ]}
                          />
                        </Label>
                        <Confirm
                          label={t('rooms.delete')}
                          question={t('rooms.ext.removeConfirm')}
                          t={t}
                          action={() => void action('ext.delete', { slot_key: slot.slot_key, key })}
                        />
                      </>
                    )}
                  </article>
                )
              })}
          </section>
        ))}
      </div>
      {cards.length !== entries.length && (
        <p role="status" className={roomClass('cwim-muted')}>
          {t('rooms.board.unsupported')}
        </p>
      )}
      {write && (
        <form
          className={roomClass('cwr-stack')}
          onSubmit={(event) => {
            event.preventDefault()
            if (!title.trim()) return
            void update(`${id}-${sequence.current++}`, {
              title: title.trim(),
              status: 'todo',
              ...(link ? { message_id: link } : {}),
            }).then((result) => {
              if (!succeeded(result)) return
              setTitle('')
              setLink('')
            })
          }}
        >
          <div className={roomClass('cwr-grid')}>
            <Label title={t('rooms.board.title')}>
              <Input
                value={title}
                required
                maxLength={160}
                onChange={(event) => setTitle(event.currentTarget.value)}
              />
            </Label>
            <Label title={t('rooms.board.link')}>
              <Select
                value={link}
                onChange={(nextValue) => setLink(nextValue)}
                options={[
                  { value: '', label: t('rooms.board.noLink') },
                  ...room.messages
                    .filter((message) => !message.recalled_at && message.content.trim())
                    .slice(-20)
                    .reverse()
                    .map((message) => ({
                      value: message.message_id,
                      label: message.content.slice(0, 80),
                    })),
                ]}
              />
            </Label>
          </div>
          <Button type="submit">{t('rooms.board.add')}</Button>
        </form>
      )}
    </div>
  )
}
