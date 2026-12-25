/*
 * A conversation's messages: their bylines, status and exposure to reading.
 */
import { useId, useMemo, type ReactNode } from 'react'
import { roomClass } from './classes.js'
import { TimelineFeed } from '../../patterns/Data.js'
import { AttachmentChip, AttachmentStrip } from '../../patterns/index.js'
import { MessageBubble } from '../../patterns/MessageBubble.js'
import { JumpToBottomButton } from '../../patterns/Chat.js'
import { useStickyMessageScroll } from '../../hooks/stickyMessageScroll.js'
import type { Translate } from '../../i18n.js'
import { useMessageExposure } from './messageExposure.js'
import type { AttachmentRef, HumanImMessage } from './types.js'

export function Timeline({
  messages,
  busy,
  failed,
  actor,
  t,
  locale,
  readVisible,
  onRead,
  renderAttachments,
}: {
  messages: HumanImMessage[]
  busy: boolean
  failed: boolean
  actor: string
  t: Translate
  locale: string
  readVisible: boolean
  onRead: (id: string) => void
  renderAttachments?: (props: { messageId: string; attachments: AttachmentRef[] }) => ReactNode
}) {
  const title = useId()
  const { viewport, onScroll, atBottom, scrollToBottom } = useStickyMessageScroll(messages, {
    threshold: 48,
  })
  useMessageExposure(
    viewport,
    '[data-cwi-received]',
    JSON.stringify(messages.filter((row) => row.direction === 'inbound').map((row) => row.id)),
    readVisible,
    (target) => {
      const id = target.dataset.cwiReceived
      if (id) onRead(id)
    },
  )
  const timestamp = useMemo(() => {
    const options: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' }
    try {
      return new Intl.DateTimeFormat(locale, options)
    } catch {
      return new Intl.DateTimeFormat(undefined, options)
    }
  }, [locale])

  return (
    <div className={roomClass('cwim-timeline')}>
      <h3 id={title}>{t('chat.recent')}</h3>
      <TimelineFeed
        ref={viewport}
        aria-labelledby={title}
        aria-relevant="additions text"
        tabIndex={0}
        className={roomClass('cwim-message-log')}
        onScroll={onScroll}
      >
        {messages.length ? (
          <ol>
            {messages.map((row) => {
              const attachments = row.attachments ?? []
              const hasAttachments = attachments.length > 0
              const showStatus = row.status === 'queued' || row.status === 'failed'
              return (
                <li
                  key={`${row.direction}:${row.id}`}
                  data-cwi-received={
                    row.direction === 'inbound' && row.status === 'received' ? row.id : undefined
                  }
                  className={roomClass(`cwim-message cwim-${row.direction}`)}
                >
                  <MessageBubble
                    align={row.direction === 'outbound' ? 'end' : 'start'}
                    surfaceClassName={roomClass('cwim-bubble')}
                    header={
                      <div className={roomClass('cwim-message-byline')}>
                        <strong>
                          <bdi>{row.direction === 'outbound' ? t('chat.fromYou') : actor}</bdi>
                        </strong>
                        <time dateTime={row.timestamp}>
                          {timestamp.format(Date.parse(row.timestamp))}
                        </time>
                      </div>
                    }
                    text={row.text}
                    hideEmpty={hasAttachments}
                    attachments={
                      hasAttachments
                        ? (renderAttachments?.({ messageId: row.id, attachments }) ?? (
                            <AttachmentStrip className={roomClass('cwim-files')}>
                              {attachments.map((attachment) => (
                                <AttachmentChip
                                  key={attachment.attachmentId}
                                  name={attachment.filename}
                                  size={attachment.size}
                                />
                              ))}
                            </AttachmentStrip>
                          ))
                        : undefined
                    }
                    copyLabel={t('chat.copyMessage')}
                    copiedLabel={t('chat.copied')}
                    copyCodeLabel={t('chat.copyCode')}
                    copiedCodeLabel={t('chat.copied')}
                    footer={
                      showStatus ? (
                        <span
                          className={roomClass(`cwim-message-status cwim-status-${row.status}`)}
                        >
                          {t(`status.${row.status}`)}
                        </span>
                      ) : undefined
                    }
                  />
                </li>
              )
            })}
          </ol>
        ) : (
          !failed && (
            <p className={roomClass('cwim-muted cwim-timeline-empty')}>
              {t(busy ? 'chat.loading' : 'chat.empty')}
            </p>
          )
        )}
      </TimelineFeed>
      {!atBottom && <JumpToBottomButton label={t('chat.jumpToLatest')} onClick={scrollToBottom} />}
    </div>
  )
}
