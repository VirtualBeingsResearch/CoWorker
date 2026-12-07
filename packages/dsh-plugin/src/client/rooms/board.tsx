import { useState } from 'react'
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
  const entries = Object.entries(slot.entries)
  const cards = entries.flatMap(([key, entry]) => {
    const card = cardOf(entry.data)
    return card ? [{ key, card }] : []
  })
  function update(key: string, data: Card) {
    return action('ext.upsert', { slot_key: slot.slot_key, key, data })
  }
  return (
    <div className="cwr-stack">
      <div className="cwr-grid">
        {statuses.map((status) => (
          <section
            key={status}
            className="cwr-card cwr-stack"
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
                    className="cwr-card cwr-stack"
                    key={key}
                    draggable={write}
                    onDragStart={(event) => {
                      void event.dataTransfer.setData('application/x-coworker-board-card', key)
                      event.dataTransfer.effectAllowed = 'move'
                    }}
                  >
                    <bdi>{card.title}</bdi>
                    {message && (
                      <button
                        type="button"
                        className="cwim-button"
                        aria-expanded={expanded === key}
                        onClick={() => setExpanded(expanded === key ? undefined : key)}
                      >
                        {t('rooms.board.source')}
                      </button>
                    )}
                    {message && expanded === key && (
                      <blockquote>
                        <bdi>{message.content}</bdi>
                      </blockquote>
                    )}
                    {write && (
                      <>
                        <Label title={t('rooms.board.move')}>
                          <select
                            value={status}
                            onChange={(event) => {
                              const next = statuses.find(
                                (entry) => entry === event.currentTarget.value,
                              )
                              if (next) void update(key, { ...card, status: next })
                            }}
                          >
                            {statuses.map((entry) => (
                              <option key={entry} value={entry}>
                                {t(`rooms.board.${entry}`)}
                              </option>
                            ))}
                          </select>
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
        <p role="status" className="cwim-muted">
          {t('rooms.board.unsupported')}
        </p>
      )}
      {write && (
        <form
          className="cwr-stack"
          onSubmit={(event) => {
            event.preventDefault()
            if (!title.trim()) return
            void update(crypto.randomUUID(), {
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
          <div className="cwr-grid">
            <Label title={t('rooms.board.title')}>
              <input
                value={title}
                required
                maxLength={160}
                onChange={(event) => setTitle(event.currentTarget.value)}
              />
            </Label>
            <Label title={t('rooms.board.link')}>
              <select value={link} onChange={(event) => setLink(event.currentTarget.value)}>
                <option value="">{t('rooms.board.noLink')}</option>
                {room.messages
                  .filter((message) => !message.recalled_at && message.content.trim())
                  .slice(-20)
                  .reverse()
                  .map((message) => (
                    <option key={message.message_id} value={message.message_id}>
                      {message.content.slice(0, 80)}
                    </option>
                  ))}
              </select>
            </Label>
          </div>
          <button type="submit" className="cwim-button">
            {t('rooms.board.add')}
          </button>
        </form>
      )}
    </div>
  )
}
